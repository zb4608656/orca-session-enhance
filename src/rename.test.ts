import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { hostResults, sampleAgent, sampleHistory, sampleWorkspaces } from './fixtures'
import type { QueryOrca } from './remote'
import activate from './worker'

const moduleFor = (query: QueryOrca) => ({ default: (orca: OrcaWorkerApi) => activate(orca, query) })

test('terminal renames select a tab or a split pane and recheck the agent session just before writing', async () => {
  const pane = { handle: 'terminal-live', worktreeId: 'work', executionHostId: 'local', tabId: 'tab', leafId: 'left' }
  const neighbor = { ...pane, handle: 'other', leafId: 'right' }
  const leaf = { ...pane, type: 'terminal' }
  let split = false, partial = false, moved = false
  const writes: string[][] = []
  const base = hostResults()
  const host = mockHost({ results: base })
  const worker = await mountWorker(moduleFor(async (args) => {
    if (args[0] === 'search') return { kind: 'results', hits: [] }
    if (args[1] === 'list') {
      assert.deepEqual(args, ['terminal', 'list', '--worktree', 'id:work', '--include-visual-layouts', '--environment', 'local'])
      if (moved) host.respond('agents.list', { agents: [{ ...sampleAgent, sessionId: 'different' }] })
      const panes = split ? { type: 'pane-split', first: leaf, second: { ...neighbor, type: 'terminal' } } : leaf
      return { truncated: partial, terminals: split ? [pane, neighbor] : [pane], visualLayouts: [
        { worktreeId: 'work', root: { type: 'group', tabs: [{ tabId: 'tab', panes }] } }
      ] }
    }
    writes.push(args)
    return { [args[1] === 'rename' ? 'rename' : 'paneTitle']: { ...pane, title: args[3].slice('--title='.length) } }
  }), { host })
  const key = (await worker.request('sessions.load')).rows.find((r) => r.surface === 'terminal')!.key
  const edit = () => worker.request('session.edit', { key, edit: { field: 'alias', value: '工作终端' } })
  assert.equal((await edit()).sync?.message, '已同步原终端标签名称。')
  split = true
  assert.equal((await edit()).sync?.message, '已同步原终端窗格名称。')
  split = false
  partial = true
  assert.equal((await edit()).sync?.message, '已同步原终端窗格名称。')
  moved = true
  assert.ok((await edit()).sync?.warning)
  host.respond('workspace.list', { workspaces: [{ ...sampleWorkspaces[0], hostId: 'ssh:other' }], truncated: false })
  assert.ok((await edit()).sync?.warning)
  assert.deepEqual(writes, ['rename', 'set-pane-title', 'set-pane-title'].map((verb) =>
    ['terminal', verb, '--terminal=terminal-live', '--title=工作终端', '--environment', 'local']))
  assert.deepEqual(host.callsOf('terminal.focus'), [])
  await worker.deactivate()
})

test('a paired chat without a desktop mount checks the server ID, SSH host and workspace before every rename', async () => {
  const place = { kind: 'chat', orcaSessionId: 'shared-id', hostId: 'ssh:nested', agent: 'codex', worktreeId: 'r::/srv', title: '服务' }
  let state = 'offline'
  const commands: string[][] = []
  const worker = await mountWorker(moduleFor(async (args) => {
    if (args[0] === 'environment') return { environments: [{ id: state === 'unpaired' ? 'other' : 'server', name: 'server' }] }
    if (args[1] === 'list') return { agents: [place], truncated: false }
    if (args[1] === 'show') {
      assert.deepEqual(args, ['agent', 'show', 'shared-id', '--environment', 'server'])
      if (state === 'offline') throw new Error('offline')
      return { kind: 'chat', orcaSessionId: place.orcaSessionId, places: state === 'closed' ? [] : [
        { ...place, hostId: state === 'wrong-host' ? 'local' : place.hostId,
          worktreeId: state === 'wrong-workspace' ? 'other' : place.worktreeId }
      ] }
    }
    commands.push(args)
    return { applied: true, name: '上线' }
  }), { host: mockHost({ results: hostResults([], [], {}) }) })
  const { key, canOpenWorkspace } = (await worker.request('sessions.remote'))!.rows[0]
  assert.equal(canOpenWorkspace, false)
  const edit = () => worker.request('session.edit', { key, edit: { field: 'alias', value: '上线' } })
  for (state of ['offline', 'wrong-host', 'wrong-workspace', 'closed', 'unpaired']) {
    const result = await edit()
    assert.ok(result.sync?.warning)
    assert.equal(result.alias, '上线')
  }
  state = 'online'
  assert.equal((await edit()).sync?.message, '已同步原对话名称。')
  assert.deepEqual(commands, [['chat', 'rename', '--session=shared-id', '--name=上线', '--environment', 'server']])
  await worker.deactivate()
})

test('simultaneous edits finish in order and a failed storage write never changes the native chat', async () => {
  const entry = sampleHistory[2]
  let begin!: () => void, finish!: () => void
  const started = new Promise<void>((resolve) => { begin = resolve })
  const pending = new Promise<void>((resolve) => { finish = resolve })
  const applied: string[] = []
  const host = mockHost({ results: hostResults() })
  const worker = await mountWorker(moduleFor(async (args) => {
    if (args[0] === 'search') return { kind: 'results', hits: [{ ...entry, source: { presence: 'present' },
      structuredSession: { sessionId: 'chat', workspaceId: entry.workspaceId } }] }
    assert.equal(args[0], 'chat')
    const name = args[3].slice('--name='.length)
    if (name === '第一次') { begin(); await pending }
    applied.push(name)
    return { applied: true, name }
  }), { host })
  const rows = (await worker.request('sessions.load')).rows
  const key = rows.find((r) => r.title === entry.title)!.key
  const rename = (value: string) => worker.request('session.edit', { key, edit: { field: 'alias', value } })
  const a = rename('第一次')
  await started
  const b = rename('第二次')
  try {
    const other = rows.find((r) => r.key !== key)!
    assert.ok((await worker.request('session.edit', { key: other.key, edit: { field: 'pinned', value: true } })).pinned)
  } finally { finish() }
  await Promise.all([a, b])
  host.respond('storage.set', () => { throw new Error('磁盘已满') })
  await assert.rejects(rename('第三次'), /磁盘已满/)
  assert.deepEqual(applied, ['第一次', '第二次'])
  assert.equal((await worker.request('sessions.load')).rows.find((r) => r.key === key)?.alias, '第二次')
  await worker.deactivate()
})
