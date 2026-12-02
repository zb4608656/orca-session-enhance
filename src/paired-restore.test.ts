import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import { hostResults } from './fixtures'
import type { RemoteDesktop } from './paired-restore'
import type { QueryOrca } from './remote'
import activate from './worker'

const id = 'shared-chat', worktreeId = 'repo::/srv/main'
const place = { kind: 'chat', orcaSessionId: id, worktreeId, workspace: 'main', repo: '项目',
  hostId: 'local', agent: 'codex', title: '部署检查' }
const servers = [{ id: 'one', name: '一号' }, { id: 'two', name: '二号' }]

function fixture() {
  const state = { open: true, duplicate: false, offline: false, paired: true, moved: false, gone: false,
    panel: 'plugin', collapsed: false, opens: 0, workspaceGates: 0, onSelect: async () => {} }
  const lookups: string[][] = [], selected: string[] = []
  const visits: string[][] = []
  const snapshot = (treeText: string) => ({ snapshot: { window: { id: 17 }, treeText } })
  const query: QueryOrca = async (args) => {
    if (args[0] === 'environment') return { environments: state.paired ? servers : [servers[0], { id: 'other', name: 'two' }] }
    if (args[0] === 'project') {
      assert.deepEqual(args, ['project', 'setups', '--host', 'local', '--environment', 'two'])
      return { setups: [
        { hostId: 'ssh:other', repoId: 'repo', projectId: 'other-project' },
        { hostId: 'local', repoId: 'namesake', projectId: 'other-project' },
        { hostId: 'local', repoId: 'repo', projectId: 'project-two' }
      ] }
    }
    if (args[0] === 'agent') {
      const env = args.at(-1)!
      if (state.offline && env === 'two') throw Error('unreachable')
      if (args[1] === 'list') return { truncated: false, agents: state.open ?
        (state.duplicate ? [place, { ...place, orcaSessionId: 'namesake' }] : [place]) : [] }
      assert.equal(args[1], 'show')
      lookups.push([env, args[2]])
      if (args[2] === id) {
        if (state.gone) throw Object.assign(Error(), { code: 'agent_unknown' })
        return { kind: 'chat', orcaSessionId: id, places: state.open ?
          [{ ...place, worktreeId: state.moved ? 'elsewhere' : worktreeId }] : [] }
      }
      const addresses = args[2] === 'provider-right' ? [id] : args[2] === 'provider-shared' ? [id, 'namesake'] : ['namesake']
      throw Object.assign(Error(), { code: 'agent_provider_id', addresses })
    }
    assert.equal(args[0], 'computer')
    if (args[1] === 'list-windows') return { windows: [{ id: 17 }] }
    if (args[1] === 'click') {
      const index = args.at(-1)
      if (index === '3') state.panel = 'history'
      else if (index === '4') state.panel = 'plugin'
      else throw Error('unexpected control')
      return {}
    }
    if (args.includes('--query')) return snapshot(args.at(-1) === 'orca-session-enhance'
      ? '1 container\n  2 container\n    4 button Session Enhance for Orca: orca-session-enhance' : '')
    if (args.at(-1) === '2') return snapshot('2 container\n  3 button 代理\n  4 button Session Enhance for Orca: orca-session-enhance')
    return snapshot('1 container' + (state.panel === 'history' ?
      '\n  10 pop up button 会话历史主机：二号\n  11 text field (settable) 搜索会话, Value: 原有筛选' : ''))
  }
  const navigate: RemoteDesktop = async (p, signal) => {
    assert.equal(p.host, 'runtime:two')
    assert.equal(p.workspace, worktreeId)
    selected.push(p.action)
    signal.throwIfAborted()
    switch (p.action) {
      case 'workspace':
        if (state.collapsed) {
          if (!p.projectKeys) return 'workspace-hidden'
          assert.deepEqual(p.projectKeys, ['project:project-two::setup:repo', 'repo:repo', 'project:project-two'])
          state.collapsed = false
        } else { assert.equal(p.projectKeys, undefined) }
        state.workspaceGates++
        await state.onSelect()
        signal.throwIfAborted()
        return true
      case 'current': return true
      case 'tab':
        assert.equal(p.title, place.title)
        return true
      case 'providers': return ['provider-wrong', 'provider-shared', 'provider-right']
      case 'open':
        visits.push(p.providers)
        state.open = true
        state.opens++
        return true
    }
  }
  const host = mockHost({ results: hostResults([], [], {}) })
  return { state, query, navigate, host, lookups, selected, visits }
}

test('remote restore survives panel disposal and simultaneous clicks, with no workspace mount and the same ID on two servers', async () => {
  const f = fixture(), panel = new AbortController()
  const worker = await mountWorker({ default(api: OrcaWorkerApi) {
    function handle(...[name, handler]: Parameters<OrcaWorkerApi['panels']['handle']>) {
      return api.panels.handle(name, (input, ctx: PanelRequestContext) =>
        handler(input, name === 'session.open' ? { ...ctx, signal: panel.signal } : ctx))
    }
    activate({ ...api, panels: { ...api.panels, handle } }, f.query, f.navigate)
  } }, { host: f.host })
  const row = (await worker.request('sessions.remote'))!.rows.find(r => r.hostId === 'runtime:two')!
  assert.equal(row.action, 'resume')
  let release!: () => void, entered!: () => void
  const waiting = new Promise<void>(r => { entered = r })
  const gate = new Promise<void>(r => { release = r })
  f.state.onSelect = async () => { entered(); await gate }
  const open = () => worker.request('session.open', { key: row.key, action: 'resume' })
  const first = open()
  await waiting
  try { await assert.rejects(open(), /正在恢复/); panel.abort() }
  finally { release() }
  assert.ok(!(await first).warning)
  assert.deepEqual(f.selected, ['workspace', 'tab'])
  assert.ok(f.lookups.every(([env]) => env === 'two'))
  assert.deepEqual(f.host.callsOf('workspace.open'), [])
  assert.deepEqual(f.host.callsOf('agent.resume'), [])
  await worker.deactivate()
})

test('a restored Chat survives restart and reopens its closed tab by the verified provider ID; duplicate live titles use the same path', async () => {
  const f = fixture()
  const module = { default: (api: OrcaWorkerApi) => activate(api, f.query, f.navigate) }
  let worker = await mountWorker(module, { host: f.host })
  const { key } = (await worker.request('sessions.remote'))!.rows.find(r => r.hostId === 'runtime:two')!
  const open = () => worker.request('session.open', { key, action: 'resume' })
  assert.ok(!(await open()).warning)
  await worker.deactivate()
  f.state.open = false
  f.state.collapsed = true
  worker = await mountWorker(module, { host: mockHost({ results: hostResults([], [], {}), storage: JSON.parse(JSON.stringify(f.host.data().storage)) }) })
  assert.equal((await worker.request('sessions.remote'))!.rows[0].state, 'history')
  assert.ok((await open()).message.includes('重新打开'))
  assert.equal(f.state.collapsed, false)
  f.state.duplicate = true
  assert.ok((await open()).message.includes('跳转'))
  assert.deepEqual(f.visits, [['provider-right'], ['provider-right']])
  assert.equal(f.state.panel, 'plugin')
  assert.equal(f.state.opens, 2)
  assert.ok(f.lookups.every(([env]) => env === 'two'))
  await worker.deactivate()
})

test('offline, missing, moved and unpaired remote Chats leave the desktop and terminal untouched', async () => {
  const f = fixture()
  const worker = await mountWorker({ default: (api: OrcaWorkerApi) => activate(api, f.query, f.navigate) }, { host: f.host })
  const { key } = (await worker.request('sessions.remote'))!.rows.find(r => r.hostId === 'runtime:two')!
  for (const [field, reason] of [['offline', '连接'], ['gone', '找不到'], ['moved', '位置已变化']] as const) {
    f.state[field] = true
    const result = await worker.request('session.open', { key, action: 'resume' })
    assert.ok(result.warning && result.message.includes(reason))
    f.state[field] = false
  }
  f.state.paired = false
  assert.ok((await worker.request('session.open', { key, action: 'resume' })).message.includes('解除配对'))
  assert.deepEqual(f.selected, [])
  assert.deepEqual(f.host.callsOf('agent.resume'), [])
  await worker.deactivate()
})
