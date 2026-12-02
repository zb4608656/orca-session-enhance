import type { QueryOrca } from './remote'
import { SESSIONS_PANEL_TITLE, type OpenResult, type Summary, type Workspace } from './model'

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export type Origin = { kind: 'chat'; chatId: string; workspaceConfirmed: boolean; historyTitle?: string } | { kind: 'terminal' } | null

// History exposes the provider ID; a native chat has a separate Orca ID. Only an exact hit can join them.
export function ownsWorkspace(ws: Workspace, id: unknown) {
  return id === ws.id || (!!ws.projectId && id === `${ws.projectId}::${ws.path}`)
}

export async function indexedOrigin(query: QueryOrca, summary: Summary, ws: Workspace, signal: AbortSignal): Promise<Origin> {
  if (summary.hostId !== 'local' || !summary.agent || !summary.sessionId) return null
  const answer = await query(['search', '--query', `path:${summary.sessionId}`, '--agent', summary.agent,
    '--environment', 'local', '--limit', '100'], signal).catch(() => null)
  if (!record(answer) || answer.kind !== 'results' || !Array.isArray(answer.hits) || answer.nextCursor ||
      (record(answer.truncated) && (answer.truncated.query || answer.truncated.candidates))) return null
  const hits = answer.hits.filter(record).filter((hit) => hit.sessionId === summary.sessionId && hit.agent === summary.agent)
  if (hits.length > 1) throw new Error('Orca 找到了多条同 ID 的记录，请在代理会话历史中核对。')
  if (!hits.length || !record(hits[0].source) || hits[0].source.presence !== 'present') return null
  const { structuredSession, resumeCommand } = hits[0]
  if (record(structuredSession) && typeof structuredSession.sessionId === 'string' && structuredSession.sessionId) {
    if (structuredSession.workspaceId && !ownsWorkspace(ws, structuredSession.workspaceId)) {
      throw new Error('原对话属于另一个工作区，请在代理会话历史中核对。')
    }
    return { kind: 'chat', chatId: structuredSession.sessionId, workspaceConfirmed: ownsWorkspace(ws, structuredSession.workspaceId),
      ...(typeof hits[0].title === 'string' ? { historyTitle: hits[0].title } : {}) }
  }
  return structuredSession == null && typeof resumeCommand === 'string' && resumeCommand.trim() ? { kind: 'terminal' } : null
}

type Node = { index: string; text: string; depth: number }
type Tree = { nodes: Node[]; windowId: string; truncated: boolean }
function tree(answer: unknown): Tree {
  const snap = record(answer) && answer.snapshot
  if (!record(snap) || !record(snap.window) || snap.window.id == null || typeof snap.treeText !== 'string') {
    throw new Error('无法读取 Orca 桌面窗口。')
  }
  const nodes: Node[] = []
  for (const line of snap.treeText.split('\n')) {
    const match = /^(\s*)(\d+) (.+)$/.exec(line)
    if (match) nodes.push({ index: match[2], text: match[3], depth: match[1].length })
  }
  return { nodes, windowId: String(snap.window.id), truncated: record(snap.truncation) && snap.truncation.truncated === true }
}
function only<T>(items: T[]) { return items.length === 1 ? items[0] : undefined }
function parent(nodes: Node[], child: Node) {
  return nodes.slice(0, nodes.indexOf(child)).reverse().find((row) => row.depth < child.depth)
}
function children(nodes: Node[], root: Node) {
  const tail = nodes.slice(nodes.indexOf(root) + 1)
  const end = tail.findIndex((row) => row.depth <= root.depth)
  return end < 0 ? tail : tail.slice(0, end)
}

const agentsButton = /^button (?:代理|Agents)$/
const searchField = /^text field \(settable\) (?:搜索会话|Search sessions)(?:, Value: (.*))?$/i
const jump = /^button (?:跳转到原始窗格|Jump to Original Pane)$/i
const resume = /^button (?:在(?:工作树|工作区|文件夹|新标签页)中恢复|Resume in (?:Worktree|Workspace|Folder|New Tab))$/i
const oneResult = /^text (?:1 个结果|1 result)$/i
const hostSelector = /^(?:pop up button|button) (?:会话历史主机|Session History host)[:：]/i
const localHost = /[:：]\s*(?:本地(?: Mac| Windows| Linux)?|本机|Local(?: Mac| Windows| Linux| PC| machine| computer)?)$/i
const compact = (text: string) => text.toLowerCase().replace(/[\s-]/g, '')
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 200))

function organizerButton(node: Node) {
  return node.text === `button ${SESSIONS_PANEL_TITLE}` ||
    node.text === `button Session Enhance for Orca: ${SESSIONS_PANEL_TITLE}`
}

// Drive only Orca's visible controls. All requests after the first snapshot stay in that window.
export function desktopRestore(query: QueryOrca, signal: AbortSignal) {
  let windowId: string | undefined
  let usedHistory = false
  let searchChange: { old: string; filter: string } | undefined
  async function call(verb: string, ...args: string[]) {
    signal.throwIfAborted()
    return query(['computer', verb, '--app', 'Orca', ...(windowId ? ['--window-id', windowId] : []),
      '--no-screenshot', ...args], signal)
  }
  async function snapshot(...args: string[]) {
    if (!windowId) {
      const windows = await query(['computer', 'list-windows', '--app', 'Orca'], signal)
      const window = record(windows) && Array.isArray(windows.windows) && only(windows.windows.filter(record))
      if (!window || window.id == null) throw new Error('无法唯一确定 Orca 窗口。')
      windowId = String(window.id)
    }
    const state = tree(await call('get-app-state', ...args))
    if (windowId !== state.windowId) throw new Error('Orca 窗口已切换。')
    return state
  }
  const read = async (...args: string[]) => (await snapshot(...args)).nodes
  const click = (node: Node) => call('click', '--element-index', node.index)
  const subtree = (node: Node) => read('--element-index', node.index)

  // Both the native sidebar and this plugin expose this navigation button independently of the app's language.
  async function sidebar() {
    const nodes = await read('--query', SESSIONS_PANEL_TITLE)
    const organizer = only(nodes.filter(organizerButton))
    const nav = organizer && parent(nodes, organizer)
    const area = nav && parent(nodes, nav)
    if (!nav || !area) throw new Error(`无法定位「${SESSIONS_PANEL_TITLE}」所在的右侧栏。`)
    return { nav, area }
  }

  async function history(summary: Summary, isCurrent: () => Promise<boolean>, alternateTitles: (string | undefined)[] = []) {
    const id = summary.sessionId
    if (!id || !/^[\w.-]+$/.test(id)) throw new Error('请在「代理会话历史」中按原会话 ID 查找。')
    const { nav, area } = await sidebar()
    const button = only((await subtree(nav)).filter((node) => agentsButton.test(node.text)))
    if (!button || !await isCurrent()) throw new Error('未能确认当前工作区中的「代理」侧栏。')
    await click(button)
    usedHistory = true
    const nodes = await subtree(area)
    let search = only(nodes.filter((node) => searchField.test(node.text)))
    if (!search) throw new Error('请打开「代理会话历史」并按原会话 ID 查找。')
    // Workspace activation selects the history scope. A remote or aggregate host must never answer a local click.
    const host = only(nodes.filter((node) => hostSelector.test(node.text)))
    if (!host || !localHost.test(host.text)) {
      throw new Error('请在「代理会话历史」选择本地主机后恢复。')
    }
    // Match the transcript path, so another conversation quoting this ID cannot become the target.
    const filter = `path:${id}`
    const old = searchField.exec(search.text)?.[1] ?? ''
    const normalize = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 512)
    const titles = new Set([summary.title, ...alternateTitles].filter((t): t is string => !!t).map(normalize))
    const agent = summary.agent === 'copilot' ? 'GitHub Copilot' : summary.agent === 'rovo' ? 'Rovo Dev' : summary.agent
    function matchingActions(rows: Node[]) {
      const actions = new Map<string, Node>()
      for (const node of rows) {
        if (!node.text.startsWith('text ') || !titles.has(normalize(node.text.slice(5)))) continue
        const titleBox = parent(rows, node)
        const row = titleBox && parent(rows, titleBox)
        if (!row) continue
        const controls = children(rows, row)
        if (controls.some((n) => searchField.test(n.text))) continue
        const action = only(controls.filter((n) => jump.test(n.text))) ?? only(controls.filter((n) => resume.test(n.text)))
        if (action && agent && controls.some((n) => n !== node && n.text.startsWith('text ') && compact(n.text.slice(5)) === compact(agent))) {
          actions.set(action.index, action)
        }
      }
      return [...actions.values()]
    }
    async function filtered(value: string) {
      const rows = await subtree(area)
      const field = only(rows.filter((node) => searchField.exec(node.text)?.[1] === value))
      if (!field || !rows.some((node) => node.text === host!.text)) throw new Error('会话历史的筛选条件或主机已改变。')
      return { rows, field }
    }
    if (old !== filter) {
      // Search results update after the input. An existing namesake must disappear before it can be trusted.
      if (matchingActions(nodes).length) {
        const empty = `path:${crypto.randomUUID()}`
        searchChange = { old, filter: empty }
        await call('set-value', '--element-index', search.index, '--value', empty)
        let cleared = false
        for (let attempt = 0; attempt < 10; attempt++) {
          const state = await filtered(empty)
          if (!matchingActions(state.rows).length) { search = state.field; cleared = true; break }
          await pause()
        }
        if (!cleared) throw new Error('旧的同名搜索结果仍在显示。')
      }
      searchChange = { old, filter }
      await call('set-value', '--element-index', search.index, '--value', filter)
    }
    for (let attempt = 0; attempt < 12; attempt++) {
      if (attempt) await pause()
      const { rows } = await filtered(filter)
      if (!rows.some((node) => oneResult.test(node.text))) continue
      const action = only(matchingActions(rows))
      if (action) {
        if (!await isCurrent()) throw new Error('当前工作区已切换。')
        await click(action)
        return jump.test(action.text) ? 'jump' : 'resume'
      }
    }
    throw new Error('未能唯一确认历史记录。可在「代理会话历史」中按原会话 ID 查找，再点该记录的恢复按钮。')
  }

  async function chatTab(title: string, isCurrent: () => Promise<boolean>): Promise<OpenResult | null> {
    if (!title || /[\r\n]/.test(title)) return null
    const { nodes, truncated } = await snapshot('--query', title)
    if (truncated) return null
    // Orca's tab strip exposes a sortable tab followed by its own close-button label.
    const tabs = nodes.filter((node) => node.text.startsWith('sortable ') &&
      [`${title} 关闭选项卡 ${title}`, `${title} Close tab ${title}`].some((suffix) => node.text.endsWith(suffix)))
    const tab = only(tabs)
    if (!tab || !await isCurrent()) return null
    const answer = await click(tab)
    const action = record(answer) && answer.action
    if (record(action) && record(action.verification) && action.verification.reason === 'suspected_noop') return null
    return { message: '已请求切换到原对话标签页。' }
  }

  async function remoteHistory(serverName: string, titles: string[], openVisible: () => Promise<boolean>) {
    const { nav, area } = await sidebar()
    const button = only((await subtree(nav)).filter((n) => agentsButton.test(n.text)))
    if (!button) return false
    if (!(await subtree(area)).some((n) => searchField.test(n.text))) await click(button)
    usedHistory = true
    const controls = async () => {
      const nodes = await subtree(area)
      const host = only(nodes.filter((n) => hostSelector.test(n.text)))
      if (host?.text.replace(hostSelector, '').trim() !== serverName) return undefined
      return only(nodes.filter((n) => searchField.test(n.text)))
    }
    let field = await controls()
    if (!field) return false
    const old = searchField.exec(field.text)?.[1] ?? ''
    if (await openVisible()) return true
    let previous = old
    for (const title of titles) {
      field = await controls()
      if (!field || (searchField.exec(field.text)?.[1] ?? '') !== previous) return false
      if (title === previous) continue
      searchChange = { old, filter: title }
      await call('set-value', '--element-index', field.index, '--value', title)
      previous = title
      for (let attempt = 0; attempt < 3; attempt++) {
        await pause()
        const current = await controls()
        if (!current || searchField.exec(current.text)?.[1] !== title) return false
        if (await openVisible()) return true
      }
    }
    return false
  }

  async function showOrganizer() {
    const { nav, area } = await sidebar()
    const nodes = await subtree(area)
    const search = only(nodes.filter((node) => searchField.test(node.text)))
    if (!search) return
    if (searchChange) {
      if (searchField.exec(search.text)?.[1] !== searchChange.filter) return
      if (searchChange.old) {
        await call('set-value', '--element-index', search.index, '--value', searchChange.old)
      } else {
        const clear = only(nodes.filter((node) => /^button (?:清除搜索|Clear search)$/i.test(node.text)))
        if (clear) await click(clear)
      }
    }
    const button = only((await subtree(nav)).filter(organizerButton))
    if (button) await click(button)
  }
  return { history, remoteHistory, chatTab, showOrganizer, get usedHistory() { return usedHistory } }
}

export function chatEnvironment(summary: Summary) {
  if (!summary.remoteChat) return summary.hostId === 'local' ? 'local' : null
  const id = summary.hostId.startsWith('runtime:') && summary.hostId.slice('runtime:'.length)
  return id && id !== 'local' && !id.startsWith('-') ? id : null
}

// Verify identity and uniqueness on the owning host before selecting a desktop tab by its visible name.
export async function openChatTitle(query: QueryOrca, summary: Summary, ws: Workspace | undefined, chatId: string, signal: AbortSignal) {
  const host = chatEnvironment(summary)
  if (!host || (summary.remoteChat && summary.remoteChat.sourceHostId !== 'local')) return null
  const catalog = await query(['agent', 'list', '--environment', host], signal)
  if (!record(catalog) || catalog.truncated !== false || !Array.isArray(catalog.agents)) return null
  const candidates = catalog.agents.filter(record).filter((row) => row.hostId === 'local' &&
    (ws ? ownsWorkspace(ws, row.worktreeId) : row.worktreeId === summary.workspaceId))
  const hit = only(candidates.filter((row) => row.kind === 'chat' && row.orcaSessionId === chatId && row.agent === summary.agent))
  if (!hit || typeof hit.title !== 'string' || !hit.title.trim() || candidates.filter((row) => row.title === hit.title).length !== 1) return null
  return hit.title
}

export async function chatIsOpen(query: QueryOrca, summary: Summary, ws: Workspace | undefined, chatId: string, signal: AbortSignal) {
  const env = chatEnvironment(summary)
  const owner = summary.remoteChat ? summary.remoteChat.sourceHostId : 'local'
  if (!env || !owner || !summary.workspaceId || !chatId || chatId.startsWith('-')) return false
  const answer = await query(['agent', 'show', chatId, '--environment', env], signal).catch(() => null)
  return record(answer) && answer.kind === 'chat' && answer.orcaSessionId === chatId && Array.isArray(answer.places) &&
    answer.places.some((p) => record(p) && p.kind === 'chat' && p.orcaSessionId === chatId &&
      p.hostId === owner && p.agent === summary.agent &&
      (ws ? ownsWorkspace(ws, p.worktreeId) : p.worktreeId === summary.workspaceId))
}
