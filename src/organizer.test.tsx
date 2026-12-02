import { assert, hostError, mockHost, mount, mountWorker, test, type TestPanel, type TestWorker } from 'orca/testing'
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import { hostResults, history, sampleAgent, sampleHistory, sampleWorkspaces, workspace } from './fixtures'
import { groupSessions, type Page } from './model'
import { sessionKey } from './identity.mjs'
import type { QueryOrca } from './remote'
import * as panel from './panel'
import activate from './worker'

function remoteWorker(query: QueryOrca) {
  return { default: (orca: OrcaWorkerApi) => activate(orca, query, null) }
}

// Every worker in these tests uses fixtures, including the desktop and paired-server commands.
const main = remoteWorker(async ([command, , path, , agent]) => {
  if (command === 'environment') return { environments: [] }
  if (command !== 'search') throw new Error(`Unexpected test command: ${command}`)
  return { kind: 'results', hits: [{ agent, sessionId: path.slice(5), source: { presence: 'present' }, resumeCommand: 'fixture' }] }
})

function mountPanel(worker: TestWorker, persisted = {}, syncRemote = false) {
  return mount(panel, {
    locale: 'zh-CN', persisted,
    host: mockHost({ requests: {
      'sessions.load': () => worker.request('sessions.load'),
      'sessions.remote': () => syncRemote ? worker.request('sessions.remote') : null,
      'sessions.page': (input) => worker.request('sessions.page', input),
      'session.edit': (input) => worker.request('session.edit', input),
      'session.open': (input) => worker.request('session.open', input),
      'organizer.panel': (input) => worker.request('organizer.panel', input)
    } })
  })
}

// A custom title and image are children of the same pressable list item.
function sessionItem(view: TestPanel, title: string) {
  const text = view.find({ type: 'Text', text: title })
  const item = view.findAll({ type: 'ListItem' }).find((row) => text?.path.startsWith(`${row.path}/`))
  assert.ok(item, `Missing session: ${title}`)
  return item
}

test('an old alias can be saved unchanged, retried and cleared from the panel after the native history title changes', async () => {
  const entry = sampleHistory[2]
  const alias = '--交接=周末'
  const summary = { ...entry, projectId: 'p', projectName: '个人笔记' }
  const key = sessionKey(summary)
  const record = { summary, labels: { alias, pinned: false, archived: false } }
  let title = entry.title, online = false
  const writes: string[][] = []
  const module = remoteWorker(async (args) => {
    if (args[0] === 'search') return { kind: 'results', hits: [{ ...entry, title, source: { presence: 'present' },
      structuredSession: { sessionId: 'original-chat', workspaceId: entry.workspaceId } }] }
    if (args[0] !== 'chat') throw new Error('unexpected command')
    writes.push(args)
    if (!online) return { applied: false, name: title }
    title = args[3].slice('--name='.length)
    return { applied: true, name: title }
  })
  const results = { ...hostResults([entry], sampleWorkspaces, {}),
    'agent.listSessions': () => ({ sessions: [{ ...entry, title }], truncated: false }) }
  const host = mockHost({ results, storage: { ['library.v1.' + key[0]]: { [key]: record } } })
  let worker = await mountWorker(module, { host })
  let view = await mountPanel(worker)
  async function edit() {
    await view.press({ label: `整理「${alias}」` })
    assert.ok(view.find({ text: `原标题：${entry.title}` }))
    await view.press({ text: '改名' })
    assert.equal(view.valueOf({ label: '会话别名' }), alias)
  }
  await edit()
  await view.press({ text: '保存' })
  assert.equal(title, entry.title)
  assert.ok(view.find({ text: /尚未确认同步.*重试/ }))
  await view.unmount()
  await worker.deactivate()
  online = true
  worker = await mountWorker(module, { host: mockHost({ results, storage: JSON.parse(JSON.stringify(host.data().storage)) }) })
  view = await mountPanel(worker)
  await edit()
  await view.press({ text: '保存' })
  assert.equal(title, alias)
  assert.ok(view.find({ text: '已同步原对话名称。' }))
  await view.type({ label: '搜索所有会话' }, entry.title)
  assert.ok(view.find({ type: 'Text', text: alias }))
  await view.press({ label: `整理「${alias}」` })
  await view.press({ text: '置顶' })
  await edit()
  await view.type({ label: '会话别名' }, '', { replace: true, submit: true })
  assert.equal(title, entry.title)
  assert.ok(view.find({ type: 'Text', text: entry.title }))
  assert.deepEqual(writes, [alias, alias, entry.title].map((name) =>
    ['chat', 'rename', '--session=original-chat', `--name=${name}`, '--environment', 'local']))
  title = '后来在 Orca 中改的名称'
  await view.press({ label: '刷新会话' })
  assert.ok(view.find({ type: 'Text', text: title }))
  await view.unmount()
  await worker.deactivate()
})

test('archive, restart with 200 different recent sessions, search by alias or original, and restore', async () => {
  const host = mockHost({ results: hostResults() })
  let worker = await mountWorker(main, { host })
  let view = await mountPanel(worker)
  const title = sampleHistory[0].title
  await view.press({ label: `整理「${title}」` })
  await view.press({ text: '改名' })
  await view.type({ label: '会话别名' }, '每周维护', { replace: true, submit: true })
  await view.press({ label: '整理「每周维护」' })
  await view.press({ text: '置顶' })
  assert.ok(view.find({ label: '已置顶 · 1' }))
  assert.match(sessionItem(view, '每周维护').text, /Codex/)
  await view.press({ label: '整理「每周维护」' })
  await view.press({ text: '归档' })
  assert.equal(view.find({ type: 'Text', text: '每周维护' }), null)
  await view.select({ label: '会话范围' }, 'archive')
  assert.match(sessionItem(view, '每周维护').text, /Codex/)
  const disk = JSON.stringify(host.data().storage)
  assert.ok(!disk.includes('terminal-live') && !disk.includes('terminalId'))
  await view.unmount()
  await worker.deactivate()

  const newer = Array.from({ length: 200 }, (_, i) => history(i + 100, `新会话 ${i}`))
  const restarted = mockHost({ storage: JSON.parse(disk), results: hostResults(newer, sampleWorkspaces, {}) })
  worker = await mountWorker(main, { host: restarted })
  view = await mountPanel(worker)
  await view.type({ label: '搜索所有会话' }, title)
  assert.ok(view.find({ type: 'Text', text: '每周维护' }))
  assert.ok(view.find({ text: '已归档' }))
  await view.type({ label: '搜索所有会话' }, '每周维护', { replace: true })
  await view.press({ label: '整理「每周维护」' })
  await view.press({ text: '移回近期' })
  await view.type({ label: '搜索所有会话' }, '', { replace: true })
  assert.ok(view.find({ label: '已置顶 · 1' }))
  await view.press({ label: '整理「每周维护」' })
  await view.press({ text: '恢复会话' })
  assert.deepEqual(restarted.callsOf('agent.resume'), [{ agent: 'codex', workspaceId: 'work', sessionId: 'session-1' }])
  assert.deepEqual(restarted.callsOf('terminal.focus'), [{ terminalId: 'terminal-resumed' }])
  assert.ok(view.find({ text: '已在终端继续会话。' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(worker.refusals, [])
  await view.unmount()
  await worker.deactivate()
})

test('same session ID across agents and hosts stays separate; a new pane acquires its history identity', async () => {
  const remote = workspace('remote', 'Orca 插件', 'ssh:other', 1)
  const local = sampleWorkspaces[0]
  const entries = [history(1, '本机 Codex'), history(1, '本机 Claude', 'claude')]
  const agents = { work: [sampleAgent], remote: [{ ...sampleAgent, terminalId: 'terminal-remote' }] }
  const host = mockHost({ results: hostResults([], [local, remote], agents) })
  const worker = await mountWorker(main, { host })
  const initial = await worker.request('sessions.load')
  const localKey = initial.rows.find((r) => r.hostId === 'local')!.key
  await worker.request('session.edit', { key: localKey, edit: { field: 'alias', value: '只改本机' } })
  host.respond('agent.listSessions', { sessions: entries, truncated: false })
  const { rows } = await worker.request('sessions.load')
  assert.equal(rows.length, 3)
  assert.equal(new Set(rows.map((r) => r.key)).size, 3)
  assert.equal(rows.find((r) => r.title === '本机 Codex')?.alias, '只改本机')
  assert.ok(rows.filter((r) => r.key !== localKey).every((r) => r.alias === ''))
  const remoteRow = rows.find((r) => r.hostId === 'ssh:other')!
  await worker.request('session.open', { key: remoteRow.key, action: 'resume' })
  assert.deepEqual(host.callsOf('terminal.focus'), [{ terminalId: 'terminal-remote' }])
  assert.deepEqual(host.callsOf('agent.resume'), [])
  await worker.deactivate()
})

test('restore or clear the last label on an aged-out record without losing it; serialize simultaneous changes', async () => {
  const host = mockHost({ results: hostResults() })
  const worker = await mountWorker(main, { host })
  const key = (await worker.request('sessions.load')).rows[0].key
  await Promise.all([
    worker.request('session.edit', { key, edit: { field: 'alias', value: '  整理  ' } }),
    worker.request('session.edit', { key, edit: { field: 'archived', value: true } })
  ])
  host.respond('agent.listSessions', { sessions: [], truncated: false })
  host.respond('agents.list', { agents: [] })
  let result = await worker.request('sessions.load')
  assert.equal(result.rows[0].alias, '整理')
  assert.equal(result.rows[0].archived, true)
  await worker.request('session.edit', { key, edit: { field: 'alias', value: '' } })
  await worker.request('session.edit', { key, edit: { field: 'archived', value: false } })
  result = await worker.request('sessions.load')
  assert.equal(groupSessions(result.rows, 'recent', '')[0].rows[0].title, sampleHistory[0].title)
  assert.deepEqual(host.callsOf('agent.resume'), [])
  await worker.deactivate()
})

test('unavailable history, unidentified live pane, and workspace-only chat give honest actions', async () => {
  const ws = sampleWorkspaces[0]
  const agent = { ...sampleAgent, agent: null, sessionId: null }
  const host = mockHost({ results: hostResults([], [ws], { work: [agent] }) })
  host.respond('agent.listSessions', () => { throw new Error('history off') })
  const worker = await mountWorker(main, { host })
  const list = await worker.request('sessions.load')
  assert.ok(list.notices.some((n) => n.includes('Agent Session History')))
  const pane = list.rows[0]
  assert.equal(pane.action, 'resume')
  await assert.rejects(worker.request('session.edit', { key: pane.key, edit: { field: 'pinned', value: true } }), /会话 ID/)
  const chat = history(8, '聊天记录', 'cursor-chat')
  host.respond('agent.listSessions', { sessions: [chat], truncated: false })
  const row = (await worker.request('sessions.load')).rows.find((r) => r.title === '聊天记录')!
  assert.equal(row.action, 'resume')
  await worker.request('session.open', { key: row.key, action: 'workspace' })
  assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'work' }])
  assert.deepEqual(host.callsOf('agent.resume'), [])
  await worker.deactivate()
})

test('a failed storage write leaves the previous labels visible and a later edit succeeds', async () => {
  const host = mockHost({ results: hostResults() })
  const worker = await mountWorker(main, { host })
  const key = (await worker.request('sessions.load')).rows[0].key
  await worker.request('session.edit', { key, edit: { field: 'alias', value: '旧别名' } })
  host.respond('storage.set', () => { throw new Error('磁盘已满') })
  await assert.rejects(worker.request('session.edit', { key, edit: { field: 'alias', value: '失败的修改' } }), /磁盘已满/)
  assert.equal((await worker.request('sessions.load')).rows.find((r) => r.key === key)?.alias, '旧别名')
  host.respond('storage.set', { ok: true })
  assert.equal((await worker.request('session.edit', { key, edit: { field: 'alias', value: '新别名' } })).alias, '新别名')
  await worker.deactivate()
})

test('saved history keeps its project when the workspace is removed and never opens an ID on another host', async () => {
  const host = mockHost({ results: hostResults() })
  const worker = await mountWorker(main, { host })
  const key = (await worker.request('sessions.load')).rows[0].key
  await worker.request('session.edit', { key, edit: { field: 'pinned', value: true } })
  host.respond('workspace.list', { truncated: false, workspaces: [workspace('work', '另一个项目', 'ssh:other')] })
  host.respond('agent.listSessions', { truncated: false, sessions: [] })
  const saved = (await worker.request('sessions.load')).rows[0]
  assert.equal(saved.projectName, 'Orca 插件')
  assert.equal(saved.action, null)
  await assert.rejects(worker.request('session.open', { key, action: 'resume' }), /工作区/)
  assert.deepEqual(host.callsOf('agent.resume'), [])
  host.respond('workspace.list', { truncated: false, workspaces: [workspace('work', '项目新名字')] })
  const returned = (await worker.request('sessions.load')).rows[0]
  assert.equal(returned.projectName, '项目新名字')
  assert.equal(returned.action, 'resume')
  assert.ok(returned.canOpenWorkspace)
  await worker.deactivate()
})

test('project collapse survives reopening, and search temporarily reveals a hit in a collapsed group', async () => {
  const worker = await mountWorker(main, { host: mockHost({ results: hostResults() }) })
  let view = await mountPanel(worker)
  await view.toggle({ label: 'Orca 插件 · 2' })
  const persisted = view.persisted.plugin
  await view.unmount()
  view = await mountPanel(worker, { plugin: persisted })
  const title = sampleHistory[0].title
  assert.equal(view.find({ type: 'Text', text: title }), null)
  await view.type({ label: '搜索所有会话' }, '设置 CODEx')
  assert.ok(view.find({ type: 'Text', text: title }))
  await view.type({ label: '搜索所有会话' }, '', { replace: true })
  assert.equal(view.find({ type: 'Text', text: title }), null)
  await view.unmount()
  await worker.deactivate()
})

test('one click resumes an indexed terminal; failures leave workspace navigation and permission feedback available', async () => {
  const entry = sampleHistory[2]
  const host = mockHost({ results: hostResults([entry], sampleWorkspaces, {}) })
  host.respond('agent.resume', () => { throw hostError('action_failed', 'Orca could not prepare this session to resume') })
  const worker = await mountWorker(main, { host })
  const key = (await worker.request('sessions.load')).rows[0].key
  await worker.request('session.edit', { key, edit: { field: 'alias', value: '读书清单' } })
  const view = await mountPanel(worker)
  await view.press(sessionItem(view, '读书清单'))
  assert.deepEqual(host.callsOf('agent.resume'), [{ workspaceId: 'notes', agent: 'codex', sessionId: entry.sessionId }])
  assert.ok(view.find({ text: /Orca 未能恢复原终端会话/ }))
  assert.deepEqual(host.callsOf('terminal.focus'), [])
  assert.deepEqual(host.callsOf('workspace.open'), [])
  await view.press({ text: '打开所属工作区' })
  assert.ok(view.find({ text: '已切换到工作区「个人笔记 / notes」。' }))
  host.respond('agent.resume', () => { throw hostError('action_failed', 'Orca could not complete this action') })
  await view.press({ text: '恢复会话' })
  assert.ok(view.find({ text: /Orca 未能恢复原终端会话/ }))
  host.respond('agent.resume', () => { throw hostError('consent_required', '需要重新授权插件') })
  await view.press({ text: '恢复会话' })
  assert.ok(view.find({ text: /需要重新授权插件/ }))
  assert.ok(view.find({ text: '打开所属工作区' }))
  assert.deepEqual(host.callsOf('terminal.focus'), [])
  assert.deepEqual(view.errors, [])
  await view.unmount()
  await worker.deactivate()
})

test('workspace acknowledgement checks the exact active id, including delayed or missing confirmation', async () => {
  const host = mockHost({ results: hostResults() })
  const worker = await mountWorker(main, { host })
  const key = (await worker.request('sessions.load')).rows.find((r) => r.title === sampleHistory[2].title)!.key
  const open = () => worker.request('session.open', { key, action: 'workspace' })
  const context = { displayName: 'notes', branch: 'main', terminals: [] }
  let reads = 0
  host.respond('workspace.readContext', () => ({ ...context, workspaceId: ++reads < 3 ? 'other' : 'notes' }))
  assert.deepEqual(await open(), { message: '已切换到工作区「个人笔记 / notes」。' })
  assert.equal(reads, 3)
  host.respond('workspace.readContext', () => { throw hostError('unavailable', 'context unavailable') })
  const pending = await open()
  assert.ok(pending.warning && pending.message.includes('尚未确认切换'))
  host.respond('workspace.open', () => { throw hostError('action_failed', 'no workspace has this id') })
  await assert.rejects(open(), /no workspace has this id/)
  assert.equal(host.callsOf('workspace.open').length, 3)
  assert.deepEqual(host.callsOf('agent.resume'), [])
  await worker.deactivate()
})

test('an indexed terminal without a pane handle reuses an existing CLI from the row', async () => {
  const entry = { ...sampleHistory[0], running: true, updatedAt: new Date().setHours(0, 0, 0, 0) }
  const host = mockHost({ results: hostResults([entry], sampleWorkspaces, {}) })
  host.respond('agent.resume', { terminalId: 'already-open', started: false })
  const worker = await mountWorker(main, { host })
  const view = await mountPanel(worker)
  await view.select({ label: '会话范围' }, 'today')
  await view.press(sessionItem(view, entry.title))
  assert.deepEqual(host.callsOf('workspace.open'), [])
  assert.deepEqual(host.callsOf('agent.resume'), [{ workspaceId: 'work', agent: 'codex', sessionId: entry.sessionId }])
  assert.deepEqual(host.callsOf('terminal.focus'), [{ terminalId: 'already-open' }])
  assert.ok(view.find({ text: '已切换到现有终端。' }))
  await view.unmount()
  await worker.deactivate()
})

const paired = [{ id: 'server-a', name: 'dev' }, { id: 'server-b', name: 'mini' }]
const chat = {
  kind: 'chat', orcaSessionId: 'session-1', hostId: 'local', agent: 'codex', state: 'waiting',
  worktreeId: 'repo-1::/work/main', workspace: '主工作区', repo: '项目', title: '检查部署',
  updatedAt: 100, lastAssistantMessage: '对话正文不应出现在面板或存储中'
}

test('session rows show each agent as an icon in either theme and remain searchable by name or ID', async () => {
  const entries = [history(1, '导出报表'), history(2, '整理笔记', 'claude'), history(3, '同步配置', 'Build.Bot'),
    history(4, '打包桌面端', 'opencode'), history(5, '检查索引', 'dsh')]
  const pane = { ...sampleAgent, agent: null, sessionId: null, title: '对比 Codex 输出' }
  const module = remoteWorker(async ([command]) => command === 'environment' ? { environments: [paired[0]] } :
    { agents: [{ ...chat, agent: 'opencode2' }], truncated: false })
  const worker = await mountWorker(module, { host: mockHost({ results: hostResults(entries, sampleWorkspaces, { work: [pane] }) }) })
  const view = await mountPanel(worker, {}, true)
  for (const theme of ['light', 'dark'] as const) {
    await view.emit('theme', { colorScheme: theme })
    const tone = theme === 'dark' ? '-dark' : ''
    for (const [title, name, icon] of [
      ['导出报表', 'Codex', `codex${tone}`], ['整理笔记', 'Claude', 'claude'], ['同步配置', 'Build.Bot', `unknown${tone}`],
      ['打包桌面端', 'OpenCode', `opencode${tone}`], ['检查索引', 'DeepSeek Harness', 'dsh'],
      [pane.title, '未知 Agent', `unknown${tone}`], [chat.title, 'OpenCode 2', `opencode${tone}`]
    ]) {
      const row = sessionItem(view, title)
      const image = view.find({ type: 'Image', text: name })
      assert.ok(image?.path.startsWith(`${row.path}/`), `${title} should contain the ${name} icon`)
      assert.equal(image?.props.src, `assets/agents/${icon}.png`)
      assert.equal(view.find({ type: 'Text', text: name }), null)
    }
  }
  for (const [search, title] of [
    ['dev OpenCode 2', chat.title], ['opencode2', chat.title], ['DeepSeek Harness', '检查索引'],
    ['dsh', '检查索引'], ['build.bot', '同步配置'], ['未知 Agent', pane.title]
  ]) {
    await view.type({ label: '搜索所有会话' }, search, { replace: true })
    assert.equal(view.findAll({ type: 'ListItem' }).length, 1, search)
    assert.ok(view.find({ type: 'Text', text: title }), search)
  }
  await view.unmount()
  await worker.deactivate()
})

test('paired chats are scoped to a server and ID across restart and server renames; provider IDs stay independent', async () => {
  const ws = { ...workspace('identity:desktop-copy', '项目', 'runtime:server-a'), projectId: 'repo-1', path: '/work/main' }
  const midnight = new Date().setHours(0, 0, 0, 0)
  const local = { ...history(1, '旧 CLI 会话'), workspaceId: ws.id, hostId: ws.hostId!, updatedAt: midnight - 1 }
  const results = hostResults([local], [ws], {})
  const first = mockHost({ results })
  let available = true
  let serverName = 'dev'
  const calls: string[][] = []
  const titles = new Map<string, string>()
  const module = remoteWorker(async (args) => {
    calls.push(args)
    if (args[0] === 'environment') return { environments: [{ ...paired[0], name: serverName }, paired[1]] }
    if (!available) throw new Error('offline')
    const server = args.at(-1)!
    const place = { ...chat, title: titles.get(server) ?? chat.title, updatedAt: midnight }
    if (args[1] === 'show') return { kind: 'chat', orcaSessionId: chat.orcaSessionId, places: [place] }
    if (args[0] === 'chat') {
      const name = args[3].slice('--name='.length)
      titles.set(server, name)
      return { name, applied: true }
    }
    return { agents: [place, { ...chat, updatedAt: 5, title: '旧标题' }, { ...chat, kind: 'terminal' }], truncated: false }
  })
  let worker = await mountWorker(module, { host: first })
  let view = await mountPanel(worker, {}, true)
  const scope = { label: '会话范围' }
  const filter = { label: '按服务器筛选' }
  await view.select(scope, 'today')
  await view.select(filter, 'runtime:server-b')
  assert.equal(view.findAll({ type: 'Text', text: '检查部署' }).length, 1)
  assert.equal(view.find({ type: 'Text', text: '旧 CLI 会话' }), null)
  await view.select(filter, 'all')
  await view.type({ label: '搜索所有会话' }, 'dev 主工作区')
  assert.ok(view.find({ type: 'Text', text: '检查部署' }))
  await view.type({ label: '搜索所有会话' }, '旧 CLI', { replace: true })
  assert.ok(view.find({ type: 'Text', text: local.title }))
  await view.type({ label: '搜索所有会话' }, '', { replace: true })
  assert.equal(view.valueOf(scope), 'today')
  assert.equal(view.find({ type: 'Text', text: local.title }), null)
  await view.select(filter, 'runtime:server-a')
  await view.press({ label: '整理「检查部署」' })
  assert.ok(view.find({ text: '恢复会话' }))
  await view.press({ text: '改名' })
  await view.type({ label: '会话别名' }, '上线核对', { replace: true, submit: true })
  assert.ok(view.find({ text: '已同步原对话名称。' }))
  await view.press({ label: '整理「上线核对」' })
  await view.press({ text: '置顶' })
  assert.ok(view.find({ label: '已置顶 · 1' }))
  await view.press({ label: '整理「上线核对」' })
  await view.press({ text: '归档' })
  assert.ok(view.find({ label: '这台机器今天还没有会话活动' }))
  const { rows } = await worker.request('sessions.load')
  assert.equal(rows.length, 3)
  const mine = rows.find((r) => r.alias === '上线核对')!
  assert.ok(mine.archived && mine.pinned && mine.action === 'resume')
  assert.ok(rows.filter((r) => r.key !== mine.key).every((r) => !r.pinned && !r.archived))
  await worker.request('session.open', { key: mine.key, action: 'workspace' })
  assert.deepEqual(first.callsOf('workspace.open'), [{ workspaceId: ws.id }])
  assert.deepEqual(first.callsOf('agent.resume'), [])
  await view.select(filter, 'all')
  await view.type({ label: '搜索所有会话' }, 'mini', { replace: true })
  await view.press(sessionItem(view, '检查部署'))
  assert.ok(view.find({ text: /服务器「mini」.*工作区「主工作区」.*对话「检查部署」/ }))
  assert.equal(view.find({ text: '打开所属工作区' }), null)
  const disk = JSON.stringify(first.data().storage)
  assert.ok(!disk.includes(chat.lastAssistantMessage) && !JSON.stringify(rows).includes(chat.lastAssistantMessage))
  assert.deepEqual(calls.slice(0, 5), [['environment', 'list'], ['agent', 'list', '--environment', 'server-a'],
    ['agent', 'list', '--environment', 'server-b'], ['environment', 'list'], ['agent', 'show', 'session-1', '--environment', 'server-a']])
  assert.deepEqual(calls.filter(([verb]) => verb === 'chat'), [
    ['chat', 'rename', '--session=session-1', '--name=上线核对', '--environment', 'server-a']
  ])
  assert.deepEqual([...titles], [['server-a', '上线核对']])
  await view.unmount()
  await worker.deactivate()

  serverName = '构建机'
  available = false
  worker = await mountWorker(module, { host: mockHost({ storage: JSON.parse(disk), results }) })
  view = await mountPanel(worker, {}, true)
  await view.select({ label: '会话范围' }, 'archive')
  assert.ok(view.find({ type: 'Text', text: '上线核对' }))
  assert.ok(view.find({ text: /「构建机」的会话未能同步/ }))
  available = true
  await view.press({ label: '刷新会话' })
  await view.type({ label: '搜索所有会话' }, '构建机 上线核对')
  assert.ok(view.find({ type: 'Text', text: '上线核对' }))
  await view.press({ label: '整理「上线核对」' })
  await view.press({ text: '移回近期' })
  await view.type({ label: '搜索所有会话' }, '', { replace: true })
  await view.select(scope, 'today')
  assert.ok(view.find({ label: '已置顶 · 1' }))
  assert.ok(view.find({ type: 'Text', text: '上线核对' }))
  assert.equal((await worker.request('sessions.load')).rows.find((r) => r.key === mine.key)?.archived, false)
  assert.deepEqual(view.errors, [])
  await view.unmount()
  await worker.deactivate()
})

test('a failed server retains its last titles, a healthy server refreshes, and unpairing clears unsaved rows', async () => {
  let offline = false
  let unpaired = false
  let directoryUnavailable = false
  const query: QueryOrca = async (args) => {
    if (args[0] === 'environment') {
      if (directoryUnavailable) throw new Error('CLI unavailable')
      return { environments: unpaired ? [paired[1]] : paired }
    }
    if (offline && args[3] === 'server-a') throw new Error('timeout')
    const title = offline ? '已更新' : '原标题'
    return { agents: [{ ...chat, title, agent: null }], truncated: args[3] === 'server-b' && offline }
  }
  const worker = await mountWorker(remoteWorker(query), { host: mockHost({ results: hostResults() }) })
  const sync = async () => (await worker.request('sessions.remote')) as Page
  await worker.request('sessions.load')
  let result = await sync()
  assert.equal(result.rows.filter((row) => row.remoteChat).length, 2)
  offline = true
  result = await sync()
  const stale = result.rows.find((row) => row.remoteChat?.serverName === 'dev')!
  assert.equal(stale.state, 'unknown')
  assert.equal(stale.title, '原标题')
  assert.ok(stale.canOrganize)
  assert.ok(result.rows.some((row) => row.remoteChat?.serverName === 'mini' && row.title === '已更新'))
  assert.ok(result.notices.some((n) => n.includes('「dev」的会话未能同步')))
  assert.ok(result.notices.some((n) => n.includes('「mini」只返回了部分会话')))
  directoryUnavailable = true
  result = await sync()
  assert.ok(result.rows.filter((row) => row.remoteChat).every((row) => row.state === 'unknown'))
  assert.ok(result.rows.some((row) => row.hostId === 'local'))
  directoryUnavailable = false
  unpaired = true
  result = await sync()
  assert.equal(result.rows.filter((row) => row.remoteChat).length, 1)
  assert.ok(result.rows.some((row) => row.remoteChat?.serverName === 'mini'))
  await worker.deactivate()
})

test('an open panel can edit an unsaved chat after the worker idles, without opening an ambiguous folder', async () => {
  const folder = { ...workspace('folder:shared', '目录', 'runtime:server-a'), kind: 'folder' as const }
  const results = hostResults([], [folder, { ...folder, hostId: 'local' }], {})
  const module = remoteWorker(async (args) => args[0] === 'environment' ? { environments: [paired[0]] } :
    { agents: [{ ...chat, worktreeId: folder.id }], truncated: false })
  let worker = await mountWorker(module, { host: mockHost({ results }) })
  const row = (await worker.request('sessions.remote'))!.rows[0]
  assert.equal(row.action, null)
  await worker.deactivate()
  const fresh = mockHost({ results })
  worker = await mountWorker(module, { host: fresh })
  assert.ok((await worker.request('sessions.load')).needsRemoteSync)
  assert.ok((await worker.request('session.edit', { key: row.key, edit: { field: 'pinned', value: true } })).pinned)
  await assert.rejects(worker.request('session.open', { key: row.key, action: 'workspace' }), /工作区/)
  const list = await worker.request('sessions.load')
  assert.equal(list.needsRemoteSync, false)
  assert.equal(list.rows[0].pinned, true)
  assert.deepEqual(fresh.callsOf('workspace.open'), [])
  await worker.deactivate()
})

test('a terminal that starts a new session cannot be focused from the old row', async () => {
  const host = mockHost({ results: hostResults() })
  const worker = await mountWorker(main, { host })
  const row = (await worker.request('sessions.load')).rows.find((r) => r.surface === 'terminal')!
  host.respond('agents.list', { agents: [{ ...sampleAgent, sessionId: 'new-conversation' }] })
  await assert.rejects(worker.request('session.open', { key: row.key, action: 'resume' }))
  assert.deepEqual(host.callsOf('terminal.focus'), [])
  assert.deepEqual(host.callsOf('agent.resume'), [])
  await worker.deactivate()
})

test('opening or resuming from a stale panel checks which host now owns the workspace ID', async () => {
  const host = mockHost({ results: hostResults(sampleHistory, sampleWorkspaces, {}) })
  const worker = await mountWorker(main, { host })
  const row = (await worker.request('sessions.load')).rows[0]
  host.respond('workspace.list', { workspaces: [workspace('work', '复用工作区标识', 'ssh:other')], truncated: false })
  await assert.rejects(worker.request('session.open', { key: row.key, action: 'workspace' }))
  await assert.rejects(worker.request('session.open', { key: row.key, action: 'resume' }))
  assert.deepEqual(host.callsOf('workspace.open'), [])
  assert.deepEqual(host.callsOf('agent.resume'), [])
  await worker.deactivate()
})

test('fresh history pointing to another host or no workspace does not revive an old destination', async () => {
  const entry = sampleHistory[0]
  const host = mockHost({ results: hostResults([entry], [sampleWorkspaces[0], workspace('moved', '别的项目', 'ssh:other')], {}) })
  const worker = await mountWorker(main, { host })
  const { key } = (await worker.request('sessions.load')).rows[0]
  await worker.request('session.edit', { key, edit: { field: 'pinned', value: true } })
  for (const workspaceId of ['moved', null]) {
    host.respond('agent.listSessions', { sessions: [{ ...entry, workspaceId }], truncated: false })
    const row = (await worker.request('sessions.load')).rows[0]
    assert.equal(row.pinned, true)
    assert.equal(row.canOpenWorkspace, false)
    await assert.rejects(worker.request('session.open', { key, action: 'resume' }), /工作区/)
  }
  await worker.deactivate()
})

test('a partial remote list retains omitted chats and a server rename reaches saved and offline rows', async () => {
  let mode: 'full' | 'partial' | 'closed' | 'offline' = 'full'
  let name = 'dev'
  const module = remoteWorker(async (args) => {
    if (args[0] === 'environment') return { environments: [{ ...paired[0], name }] }
    if (mode === 'offline') throw new Error('offline')
    const live = { ...chat, orcaSessionId: 'live', title: '仍然打开' }
    return {
      agents: mode === 'full' ? [chat, live, { ...chat, orcaSessionId: 'unsaved', title: '临时会话' }] : [live],
      truncated: mode === 'partial'
    }
  })
  const results = hostResults([], [], {})
  const host = mockHost({ results })
  let worker = await mountWorker(module, { host })
  const key = (await worker.request('sessions.remote'))!.rows.find((r) => r.title === chat.title)!.key
  await worker.request('session.edit', { key, edit: { field: 'archived', value: true } })
  name = '构建机'
  mode = 'partial'
  let rows = (await worker.request('sessions.remote'))!.rows
  assert.equal(rows.length, 3)
  assert.equal(rows.find((r) => r.title === '临时会话')?.state, 'unknown')
  assert.equal(rows.find((r) => r.key === key)?.state, 'unknown')
  assert.ok(rows.every((r) => r.projectName === '项目 · 构建机'))
  mode = 'closed'
  rows = (await worker.request('sessions.remote'))!.rows
  assert.equal(rows.length, 3)
  assert.equal(rows.find((r) => r.title === '临时会话')?.state, 'history')
  assert.equal(rows.find((r) => r.key === key)?.state, 'history')
  assert.equal(groupSessions(rows, 'archive', '').at(0)?.name, '项目 · 构建机')
  await worker.deactivate()
  mode = 'offline'
  worker = await mountWorker(module, { host: mockHost({ results, storage: JSON.parse(JSON.stringify(host.data().storage)) }) })
  const saved = (await worker.request('sessions.remote'))!.rows[0]
  assert.equal(saved.remoteChat?.serverName, name)
  assert.ok(saved.archived && saved.state === 'unknown')
  await worker.deactivate()
})

test('a paired server reporting an SSH workspace cannot open an identically named desktop worktree on the server itself', async () => {
  const ws = { ...workspace('identity:desktop', '项目', 'runtime:server-a'), projectId: 'repo-1', path: '/work/main' }
  const host = mockHost({ results: hostResults([], [ws], {}) })
  const module = remoteWorker(async (args) => args[0] === 'environment' ? { environments: [paired[0]] } :
    { agents: [{ ...chat, hostId: 'ssh:nested' }], truncated: false })
  const worker = await mountWorker(module, { host })
  const row = (await worker.request('sessions.remote'))!.rows[0]
  assert.ok(row.canOrganize && !row.canOpenWorkspace)
  await assert.rejects(worker.request('session.open', { key: row.key, action: 'workspace' }))
  assert.deepEqual(host.callsOf('workspace.open'), [])
  const view = await mountPanel(worker, {}, true)
  await view.type({ label: '搜索所有会话' }, 'ssh:nested')
  await view.press(sessionItem(view, chat.title))
  assert.ok(view.find({ text: /服务器「dev」.*主机「ssh:nested」.*工作区「主工作区」/ }))
  await view.unmount()
  await worker.deactivate()
})

test('an unreadable library entry leaves healthy labels usable and writes preserve the damaged data', async () => {
  const results = hostResults()
  const host = mockHost({ results })
  let worker = await mountWorker(main, { host })
  const [good, damaged] = (await worker.request('sessions.load')).rows
  await worker.request('session.edit', { key: good.key, edit: { field: 'pinned', value: true } })
  await worker.deactivate()
  const storage = JSON.parse(JSON.stringify(host.data().storage))
  const shard = 'library.v1.' + good.key[0]
  const badShard = 'library.v1.' + damaged.key[0]
  storage[shard].unknown = { legacy: '请保留' }
  storage[badShard] = { ...storage[badShard], [damaged.key]: '损坏的记录' }
  const restarted = mockHost({ results, storage })
  worker = await mountWorker(main, { host: restarted })
  const list = await worker.request('sessions.load')
  assert.ok(list.notices.some((notice) => notice.includes('整理记录')))
  assert.ok(list.rows.find((row) => row.key === good.key)?.pinned)
  await worker.request('session.edit', { key: good.key, edit: { field: 'alias', value: '仍能整理' } })
  await assert.rejects(worker.request('session.edit', { key: damaged.key, edit: { field: 'pinned', value: true } }))
  const disk = JSON.parse(JSON.stringify(restarted.data().storage))
  assert.deepEqual(disk[shard].unknown, { legacy: '请保留' })
  assert.equal(disk[badShard][damaged.key], '损坏的记录')
  assert.equal(disk[shard][good.key].labels.alias, '仍能整理')
  await worker.deactivate()
})

test('two overlapping loads from the same panel read their own remaining pages', async () => {
  const entries = (prefix: string) => Array.from({ length: 44 }, (_, i) => history(i + 1, `${prefix}${i}`))
  const host = mockHost({ results: hostResults(entries('旧'), sampleWorkspaces, {}) })
  const worker = await mountWorker(main, { host })
  const a = await worker.request('sessions.load')
  host.respond('agent.listSessions', { sessions: entries('新'), truncated: false })
  const b = await worker.request('sessions.load')
  assert.ok(a.next !== null && b.next !== null)
  // The panel returns the cursor from its own first page.
  const tailA = await worker.request('sessions.page', { offset: a.next!, snapshot: a.snapshot! })
  const tailB = await worker.request('sessions.page', { offset: b.next!, snapshot: b.snapshot! })
  assert.equal(tailA.rows[0].title, '旧32')
  assert.equal(tailB.rows[0].title, '新32')
  await worker.deactivate()
})

test('an empty or unreachable paired server can be selected even when the desktop has no sessions', async () => {
  let name = '空服务器'
  const module = remoteWorker(async (args) => {
    if (args[0] === 'environment') return { environments: [{ ...paired[0], name }, paired[1]] }
    if (args[3] === paired[1].id) throw new Error('offline')
    return { agents: [], truncated: false }
  })
  const worker = await mountWorker(module, { host: mockHost({ results: hostResults([], [], {}) }) })
  const view = await mountPanel(worker, {}, true)
  const filter = { label: '按服务器筛选' }
  assert.deepEqual(view.find(filter)?.props.options, [
    { value: 'all', label: '全部服务器' },
    ...[{ value: 'local', label: '本机' }, { value: 'runtime:server-a', label: name },
      { value: 'runtime:server-b', label: 'mini' }].sort((a, b) => a.label.localeCompare(b.label))
  ])
  await view.select(filter, 'runtime:server-a')
  assert.ok(view.find({ label: '这台机器没有近期会话' }))
  name = '新名字'
  await view.press({ label: '刷新会话' })
  assert.equal(view.valueOf(filter), 'runtime:server-a')
  assert.ok(JSON.stringify(view.find(filter)?.props.options).includes(name))
  await view.select(filter, 'runtime:server-b')
  assert.ok(view.find({ text: /「mini」的会话未能同步/ }))
  await view.unmount()
  await worker.deactivate()
})

test('a temporarily unreadable storage shard is retried on the next refresh', async () => {
  const results = hostResults()
  const host = mockHost({ results })
  let worker = await mountWorker(main, { host })
  const { key } = (await worker.request('sessions.load')).rows[0]
  await worker.request('session.edit', { key, edit: { field: 'alias', value: '已保存的别名' } })
  const storage = JSON.parse(JSON.stringify(host.data().storage))
  await worker.deactivate()
  let unavailable = true
  const restarted = mockHost({ storage, results: { ...results, 'storage.get': ({ key }: { key: string }) => {
    if (unavailable) throw new Error('storage temporarily unavailable')
    return { value: storage[key] ?? null }
  } } })
  worker = await mountWorker(main, { host: restarted })
  const first = await worker.request('sessions.load')
  assert.ok(first.notices.some((text) => text.includes('整理记录')))
  assert.equal(first.rows.find((r) => r.key === key)?.alias, '')
  unavailable = false
  const next = await worker.request('sessions.load')
  assert.equal(next.rows.find((r) => r.key === key)?.alias, '已保存的别名')
  assert.ok(!next.notices.some((text) => text.includes('整理记录')))
  await worker.deactivate()
})

test('another panel cannot read or consume a pending snapshot', async () => {
  const historyRows = Array.from({ length: 40 }, (_, i) => history(i + 1, `会话 ${i}`))
  let frame = 'first'
  // The test kit always uses one frame ID, even when the same panel is open twice.
  const module = { default(api: OrcaWorkerApi) {
    function handle(...[name, handler]: Parameters<OrcaWorkerApi['panels']['handle']>) {
      return api.panels.handle(name, (input, ctx: PanelRequestContext) =>
        handler(input, { ...ctx, panel: { ...ctx.panel, id: frame } }))
    }
    main.default({ ...api, panels: { ...api.panels, handle } })
  } }
  const worker = await mountWorker(module, { host: mockHost({ results: hostResults(historyRows, [], {}) }) })
  const list = await worker.request('sessions.load')
  const cursor = { snapshot: list.snapshot!, offset: list.next! }
  frame = 'second'
  await assert.rejects(worker.request('sessions.page', cursor), /过期/)
  frame = 'first'
  const tail = await worker.request('sessions.page', cursor)
  assert.equal(tail.rows.length, 8)
  await assert.rejects(worker.request('sessions.page', cursor), /过期/)
  await worker.deactivate()
})

test('closing the panel during a refresh does not start further page or remote requests', async () => {
  const empty: Page = { rows: [], next: null, notices: [] }
  let release!: (page: Page) => void
  const pending = new Promise<Page>((resolve) => { release = resolve })
  let started!: () => void
  const refreshing = new Promise<void>((resolve) => { started = resolve })
  let loads = 0, pages = 0, remotes = 0
  const view = await mount(panel, { host: mockHost({ requests: {
    'sessions.load': () => { if (++loads === 1) return empty; started(); return pending },
    'sessions.page': () => { pages++; return empty },
    'sessions.remote': () => { remotes++; return null }
  } }) })
  const action = view.press({ label: '刷新会话' })
  await refreshing
  try { await view.unmount() }
  finally { release({ ...empty, next: 32, snapshot: 'old' }) }
  await action
  assert.equal(pages, 0)
  assert.equal(remotes, 1)
})

test('move a project across pages, keep pins and session order, refresh and reopen the panel', async () => {
  const spaces = Array.from({ length: 12 }, (_, i) => workspace(`w${i + 1}`, `项目 ${i + 1}`))
  const entries = spaces.map((ws, i) => history(i + 1, `会议 ${i + 1}`, 'codex', ws.id))
  entries.push(history(14, '会议补充', 'claude', 'w12'), history(16, '置顶会议', 'codex', 'w2'))
  const results = hostResults(entries, spaces, {})
  const host = mockHost({ results })
  let worker = await mountWorker(main, { host })
  const { byActivity } = await worker.request('projects.list')
  assert.equal(byActivity.length, 12)
  const last = byActivity[11].key
  const pin = (await worker.request('sessions.load')).rows.find((r) => r.title === '置顶会议')!
  await worker.request('session.edit', { key: pin.key, edit: { field: 'pinned', value: true } })
  let view = await mountPanel(worker)
  const headings = () => view.findAll({ type: 'Collapsible' }).map((node) => node.label)
  assert.ok(!headings().includes('项目 12 · 2'))
  const { order } = await worker.request('projects.move', { key: last, target: byActivity[0].key, side: 'before' })
  assert.deepEqual(worker.posts.at(-1)?.payload, { order })
  await view.post('projects.ordered', { order })
  assert.deepEqual(headings().slice(0, 3), ['已置顶 · 1', '项目 12 · 2', '项目 1 · 1'])
  await view.toggle({ label: '项目 12 · 2' })
  assert.equal(view.find({ type: 'Text', text: '会议 12' }), null)
  await view.type({ label: '搜索所有会话' }, '会议')
  const labels = view.findAll({ type: 'Text' }).map((node) => node.text)
  assert.ok(labels.includes('项目 12 · 2') && labels.includes('会议 12'))
  assert.ok(labels.indexOf('项目 12 · 2') < labels.indexOf('项目 1 · 1'))
  assert.ok(labels.indexOf('会议 12') < labels.indexOf('会议补充'))
  const disk = JSON.stringify(host.data().storage)
  await view.unmount()
  await worker.deactivate()
  entries.unshift(history(0, '新项目', 'codex', 'new'))
  spaces.push(workspace('new', '最新项目'))
  worker = await mountWorker(main, { host: mockHost({ results: hostResults(entries, spaces, {}), storage: JSON.parse(disk) }) })
  view = await mountPanel(worker)
  await view.press({ label: '刷新会话' })
  assert.deepEqual(headings().slice(0, 3), ['已置顶 · 1', '项目 12 · 2', '项目 1 · 1'])
  await view.press({ text: '下一页' })
  assert.equal(headings().at(-1), '最新项目 · 1')
  await view.unmount()
  await worker.deactivate()
})

test('sort paired projects directly, keep an offline rank, and use it for archived and filtered sessions', async () => {
  let offline = false
  const module = remoteWorker(async (args) => {
    if (args[0] === 'environment') return { environments: paired }
    if (offline && args.at(-1) === paired[0].id) throw new Error('offline')
    return { agents: [chat], truncated: false }
  })
  const host = mockHost({ results: hostResults() })
  let worker = await mountWorker(module, { host })
  const catalog = await worker.request('projects.list') // Open the sort panel before the session panel.
  const dev = catalog.byActivity.find((p) => p.name === '项目 · dev')!.key
  const mini = catalog.byActivity.find((p) => p.name === '项目 · mini')!.key
  assert.ok(dev !== mini)
  const local = catalog.byActivity[0].key
  await worker.request('projects.move', { key: dev, target: local, side: 'before' })
  await worker.request('projects.move', { key: mini, target: dev, side: 'before' })
  const rows = (await worker.request('sessions.load')).rows
  for (const project of [mini, local]) {
    await worker.request('session.edit', { key: rows.find((r) => r.projectId === project)!.key, edit: { field: 'archived', value: true } })
  }
  const disk = JSON.stringify(host.data().storage)
  await worker.deactivate()
  offline = true
  worker = await mountWorker(module, { host: mockHost({ results: hostResults(), storage: JSON.parse(disk) }) })
  const missing = await worker.request('projects.list')
  assert.ok(!missing.byActivity.some((p) => p.key === dev))
  const same = await worker.request('projects.move', { key: mini, target: local, side: 'before' })
  assert.deepEqual(same.order.slice(0, 3), [mini, dev, local])
  const moved = await worker.request('projects.move', { key: local, target: mini, side: 'before' })
  assert.deepEqual(moved.order.slice(0, 3), [local, dev, mini])
  offline = false
  const returned = await worker.request('projects.list')
  assert.ok(returned.byActivity.some((p) => p.key === dev))
  assert.deepEqual(returned.order.slice(0, 3), [local, dev, mini])
  const view = await mountPanel(worker, {}, true)
  await view.select({ label: '会话范围' }, 'archive')
  assert.deepEqual(view.findAll({ type: 'Collapsible' }).map((n) => n.label), ['Orca 插件 · 1', '项目 · mini · 1'])
  await view.select({ label: '按服务器筛选' }, 'runtime:server-b')
  assert.equal(view.findAll({ type: 'Collapsible' }).length, 1)
  assert.ok(view.find({ label: '项目 · mini · 1' }))
  await view.unmount()
  await worker.deactivate()
})

test('ordered moves from two panels compose; a failed save or invalid target leaves the disk order intact', async () => {
  const spaces = ['A', 'B', 'C', 'D'].map((id) => workspace(id, id))
  const results = hostResults(spaces.map((s, i) => history(i, s.name, 'codex', s.id)), spaces, {})
  const host = mockHost({ results })
  const worker = await mountWorker(main, { host })
  const [a, b, c, d] = (await worker.request('projects.list')).byActivity.map((p) => p.key)
  const move = (key: string, target: string, side: 'before' | 'after') => worker.request('projects.move', { key, target, side })
  await move(a, a, 'after')
  await move(a, b, 'before')
  assert.deepEqual(worker.posts, [])
  await Promise.all([move(d, a, 'before'), move(c, d, 'after')])
  const previous = [d, c, a, b]
  assert.deepEqual((await worker.request('sessions.load')).projectOrder, previous)
  host.respond('storage.set', () => { throw new Error('磁盘已满') })
  await assert.rejects(move(b, c, 'before'), /磁盘已满/)
  await assert.rejects(move(a, 'missing', 'before'), /项目列表已变化/)
  assert.equal(worker.posts.length, 2)
  assert.deepEqual((await worker.request('projects.list')).order, previous)
  const reset = await worker.request('projects.reset')
  assert.deepEqual(reset.order, [])
  assert.equal(reset.byActivity[0].key, a)
  assert.deepEqual((await worker.request('sessions.load')).projectOrder, [])
  await worker.deactivate()
  const damaged = await mountWorker(main, { host: mockHost({ results, storage: { 'projects.order.v1': 'unexpected' } }) })
  const page = await damaged.request('sessions.load')
  assert.equal(page.rows.length, 4)
  assert.ok(page.notices.some((n) => n.includes('项目顺序')))
  await assert.rejects(damaged.request('projects.move', { key: d, target: a, side: 'before' }), /读取/)
  assert.equal(damaged.host.data().storage['projects.order.v1'], 'unexpected')
  await damaged.deactivate()
})

test('the sort button and return route open the installed publisher’s panel', async () => {
  const key = 'my-publisher.session-organizer'
  const panels = [{ id: 'sessions' }, { id: 'project-order' }]
  const calls: string[][] = []
  let ambiguous = false
  const module = remoteWorker(async (args) => {
    if (args[1] === 'list') return { plugins: [
      { pluginKey: key, status: 'running', panels }, { pluginKey: 'local.session-organizer', status: ambiguous ? 'running' : 'disabled', panels }
    ] }
    calls.push(args)
    return { kind: 'panel' }
  })
  const worker = await mountWorker(module, { host: mockHost({ results: hostResults() }) })
  const view = await mountPanel(worker)
  await view.press({ text: '排序' })
  await worker.request('organizer.panel', { id: 'sessions' })
  assert.deepEqual(calls, ['project-order', 'sessions'].map((id) => ['plugin', 'open', key, '--panel', id, '--environment', 'local']))
  ambiguous = true
  await view.press({ text: '排序' })
  assert.ok(view.find({ text: /请在 Orca 右侧栏选择「项目排序」/ }))
  assert.equal(calls.length, 2)
  await view.unmount()
  await worker.deactivate()
})

test('an older session refresh cannot undo a project order just received from another panel', async () => {
  const worker = await mountWorker(main, { host: mockHost({ results: hostResults() }) })
  const first = await worker.request('sessions.load')
  const { byActivity } = await worker.request('projects.list')
  let refreshing!: () => void
  const started = new Promise<void>((resolve) => { refreshing = resolve })
  let release!: (page: Page) => void
  const delayed = new Promise<Page>((resolve) => { release = resolve })
  let loads = 0
  const view = await mount(panel, { host: mockHost({ requests: {
    'sessions.load': () => { if (++loads === 1) return first; refreshing(); return delayed },
    'sessions.remote': () => null
  } }) })
  const reload = view.press({ label: '刷新会话' })
  await started
  const order = byActivity.map((p) => p.key).reverse()
  const posted = view.post('projects.ordered', { order })
  release(first)
  await Promise.all([posted, reload])
  assert.equal(view.findAll({ type: 'Collapsible' })[0].label, '个人笔记 · 1')
  await view.unmount()
  await worker.deactivate()
})
