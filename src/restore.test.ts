import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { history, hostResults, sampleWorkspaces, workspace } from './fixtures'
import type { QueryOrca } from './remote'
import activate from './worker'

const entry = history(7, '原来的对话', 'codex', 'notes')
const chatId = 'orca-chat-7'
const workspaces = sampleWorkspaces
const pane = { orcaSessionId: chatId, kind: 'chat', agent: 'codex', hostId: 'local', worktreeId: 'notes' }
const hit = { sessionId: entry.sessionId, agent: 'codex', source: { presence: 'present' },
  structuredSession: { sessionId: chatId, workspaceId: 'notes' } }

// A history row has both the ordinary restore button and alternatives which fork the conversation.
function desktop(initiallyOpen: boolean, indexed = true, panelName = 'Session Enhance for Orca: orca-session-enhance') {
  const clicks: string[] = []
  let filter = '保留我的搜索'
  let historyVisible = false
  let open = initiallyOpen
  let stale = true
  let nativeTitle = entry.title
  const otherPanel = 'button Another Plugin: orca-session-enhance'
  const nav = `2 container\n\t3 button 代理\n\t4 button ${panelName}\n\t5 ${otherPanel}`
  const anchor = `1 container\n\t2 container\n\t\t4 button ${panelName}\n\t\t5 ${otherPanel}`
  const snap = (treeText: string) => ({ snapshot: { window: { id: 88 }, treeText } })
  const query: QueryOrca = async (args) => {
    if (args[0] === 'search') return indexed ? { kind: 'results', hits: [{ ...hit, title: nativeTitle }] } : { kind: 'unavailable' }
    if (args[0] === 'chat') {
      assert.deepEqual(args, ['chat', 'rename', `--session=${chatId}`, '--name=Codex', '--environment', 'local'])
      nativeTitle = 'Codex'
      return { applied: true, name: nativeTitle }
    }
    if (args[0] === 'agent') {
      assert.deepEqual(args, ['agent', 'show', chatId, '--environment', 'local'])
      return { orcaSessionId: chatId, kind: 'chat', places: open ? [pane] : [] }
    }
    assert.equal(args[0], 'computer')
    if (args[1] === 'list-windows') return { windows: [{ id: 88 }] }
    assert.equal(args[args.indexOf('--window-id') + 1], '88')
    const index = args[args.indexOf('--element-index') + 1]
    if (args[1] === 'click') {
      clicks.push(index)
      if (index === '3') historyVisible = true
      if (index === '4') historyVisible = false
      if (index === '16') { assert.equal(filter, `path:${entry.sessionId}`); open = true }
      return {}
    }
    if (args[1] === 'set-value') {
      assert.equal(index, '10')
      filter = args[args.indexOf('--value') + 1]
      return {}
    }
    if (args.includes('--query')) return snap(args.at(-1) === 'orca-session-enhance' ? anchor : '')
    if (index === '2') return snap(nav)
    assert.equal(index, '1')
    const visible = filter === `path:${entry.sessionId}` || filter === '保留我的搜索'
    const oldResult = !visible && stale
    if (oldResult) stale = false
    return snap(historyVisible ? `1 container
  9 pop up button 会话历史主机：本地 Mac
  10 text field (settable) 搜索会话, Value: ${filter}` + (visible || oldResult ? `
  11 text 1 个结果
  12 container
    13 container 拖动以在新标签页中恢复
      14 text ${nativeTitle}
    15 container
      ${filter === `path:${entry.sessionId}` ? '16' : '20'} button ${open ? '跳转到原始窗格' : '在工作树中恢复'}
      17 button 在新终端中恢复
      18 button 在新聊天中恢复
    19 text Codex` : '\n  11 text 0 个结果') : anchor)
  }
  return { query, clicks, filter: () => filter }
}

for (const initiallyOpen of [true, false]) {
  test(`restore the original ${initiallyOpen ? 'open' : 'closed'} chat by ID across workspaces and restore the prior filter`, async () => {
    const ui = desktop(initiallyOpen)
    const host = mockHost({ results: hostResults([entry], workspaces, {}) })
    const worker = await mountWorker({ default: (api: OrcaWorkerApi) => activate(api, ui.query) }, { host })
    const row = (await worker.request('sessions.load')).rows[0]
    const renamed = await worker.request('session.edit', { key: row.key, edit: { field: 'alias', value: 'Codex' } })
    assert.equal(renamed.sync?.message, '已同步原对话名称。')
    const view = { search: 'Codex', host: { value: 'local', label: '本机' }, section: 'archive' as const, pages: { groups: 1 } }
    const result = await worker.request('session.open', { key: row.key, action: 'resume', view })
    assert.equal(result.message, initiallyOpen ? '已请求跳转到原会话窗格。' : '原对话已在所属工作区打开。')
    assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'notes' }])
    assert.deepEqual(host.callsOf('agent.resume'), [])
    assert.deepEqual(ui.clicks, ['3', '16', '4'])
    assert.equal(ui.filter(), '保留我的搜索')
    assert.deepEqual((await worker.request('sessions.load')).restoreFeedback, { ...result, view })
    assert.equal((await worker.request('sessions.load')).restoreFeedback, undefined)
    await worker.deactivate()
  })
}

test('an unavailable index delegates to the original history action and never guesses terminal', async () => {
  const ui = desktop(false, false, 'orca-session-enhance')
  const host = mockHost({ results: hostResults([entry], workspaces, {}) })
  const worker = await mountWorker({ default: (api: OrcaWorkerApi) => activate(api, ui.query) }, { host })
  const row = (await worker.request('sessions.load')).rows[0]
  const result = await worker.request('session.open', { key: row.key, action: 'resume' })
  assert.ok(result.message.includes('已请求'))
  assert.deepEqual(ui.clicks, ['3', '16', '4'])
  assert.deepEqual(host.callsOf('agent.resume'), [])
  await worker.deactivate()
})

test('an ambiguous indexed ID or a conflicting owner never opens a workspace or resumes a terminal', async () => {
  let duplicate = true
  const query: QueryOrca = async () => ({ kind: 'results', hits: duplicate ? [hit, hit] :
    [{ ...hit, structuredSession: { sessionId: chatId, workspaceId: 'other' } }] })
  const host = mockHost({ results: hostResults([entry], workspaces, {}) })
  const worker = await mountWorker({ default: (api: OrcaWorkerApi) => activate(api, query) }, { host })
  const { key } = (await worker.request('sessions.load')).rows[0]
  await assert.rejects(worker.request('session.open', { key, action: 'resume' }), /多条/)
  duplicate = false
  await assert.rejects(worker.request('session.open', { key, action: 'resume' }), /另一个工作区/)
  assert.deepEqual(host.callsOf('workspace.open'), [])
  assert.deepEqual(host.callsOf('agent.resume'), [])
  await worker.deactivate()
})

test('a paired chat targets its live ID on the owning server, refusing duplicate names, incomplete or offline lists', async () => {
  let mode = 'open'
  const owner = { ...workspace('identity:desktop', '项目', 'runtime:paired'), projectId: 'repo-1', path: '/srv/main' }
  const place = { ...pane, title: '检查部署', worktreeId: 'repo-1::/srv/main', workspace: 'main', repo: '项目' }
  const clicks: string[] = []
  const query: QueryOrca = async (args) => {
    if (args[0] === 'environment') return { environments: [{ id: 'paired', name: '配对机' }] }
    if (args[0] === 'agent') {
      if (args[1] === 'show') return { kind: 'chat', orcaSessionId: chatId, places: [place] }
      assert.deepEqual(args, ['agent', 'list', '--environment', 'paired'])
      if (mode === 'offline') throw new Error('offline')
      return { agents: mode === 'duplicate' ? [place, { ...place, orcaSessionId: 'other' }] : [place], truncated: mode === 'partial' }
    }
    if (args[1] === 'list-windows') return { windows: [{ id: 88 }] }
    if (args[1] === 'click') clicks.push(args.at(-1)!)
    return { snapshot: { window: { id: 88 }, treeText: '1 container\n  8 sortable 检查部署 关闭选项卡 检查部署' } }
  }
  const host = mockHost({ results: hostResults([], [owner], {}) })
  const worker = await mountWorker({ default: (api: OrcaWorkerApi) => activate(api, query, null) }, { host })
  const row = (await worker.request('sessions.remote'))!.rows[0]
  for (mode of ['open', 'duplicate', 'partial', 'offline']) {
    const result = await worker.request('session.open', { key: row.key, action: 'resume' })
    assert.equal(!!result.warning, mode !== 'open')
  }
  assert.deepEqual(clicks, ['8'])
  assert.deepEqual(host.callsOf('agent.resume'), [])
  await worker.deactivate()
})
