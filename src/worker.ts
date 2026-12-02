import type { OrcaWorkerApi } from 'orca/worker'
import { queryOrca } from './cli.mjs'
import { identity } from './identity.mjs'
import { library } from './library'
import { projectOrdering } from './project-order'
import { pairedChats, type PairedCatalog, type QueryOrca } from './remote'
import { hasRemoteDesktop, remoteDesktop } from './remote-desktop.mjs'
import { restorePairedChat, type RemoteDesktop } from './paired-restore'
import { renameOriginal } from './rename'
import { syncHandlers } from './sync'
import { chatEnvironment, chatIsOpen, desktopRestore, indexedOrigin, record } from './restore'
import {
  canResume, DEFAULT_LABELS, SESSIONS_PANEL_TITLE, type Edit, type Item, type OpenResult, type Page,
  type RestoreView, type Saved, type Session, type Summary, type Workspace
} from './model'

type Catalog = { items: Map<string, Item>; workspaces: Map<string, Workspace>; notices: string[] }

const PAGE_SIZE = 32
const PAGE_LIFETIME = 120_000

function indexWorkspaces(rows: Workspace[]) {
  const workspaces = new Map<string, Workspace>()
  const ambiguous = new Set<string>()
  for (const ws of rows) {
    if (workspaces.has(ws.id)) ambiguous.add(ws.id)
    workspaces.set(ws.id, ws)
  }
  // workspace.open takes only an ID. Folder IDs can be shared by different hosts.
  for (const id of ambiguous) workspaces.delete(id)
  return workspaces
}

function describe(hostId: string, workspace: Workspace | undefined, branch: string | null) {
  const name = workspace?.project || workspace?.name || '未关联项目'
  return {
    hostId,
    workspaceId: workspace?.id ?? null,
    projectId: identity('project', hostId, workspace?.projectId || workspace?.id || null),
    projectName: hostId === 'local' ? name : `${name} · ${hostId}`,
    branch: branch ?? workspace?.branch ?? null
  }
}

async function discover(orca: OrcaWorkerApi): Promise<Catalog> {
  const items = new Map<string, Item>()
  const notices: string[] = []
  const [workspaceResult, historyResult] = await Promise.allSettled([
    orca.host.call('workspace.list', { includeStatus: true }),
    orca.host.call('agent.listSessions', { limit: 200 })
  ])
  const listed = workspaceResult.status === 'fulfilled' ? workspaceResult.value : null
  const history = historyResult.status === 'fulfilled' ? historyResult.value : null
  if (!listed) notices.push('暂时无法读取工作区，可刷新重试。')
  if (listed?.truncated) notices.push('Orca 只返回了部分工作区。')
  if (!history) notices.push('无法读取历史会话。请检查 Orca 的 Agent Session History 设置和插件权限。')
  if (history?.truncated) notices.push('Orca 的近期历史有数量上限；已整理的会话会继续保留。')
  const workspaces = indexWorkspaces(listed?.workspaces ?? [])

  for (const entry of history?.sessions ?? []) {
    const key = identity('session', entry.hostId, entry.agent, entry.sessionId)
    if (items.has(key)) continue
    const candidate = entry.workspaceId ? workspaces.get(entry.workspaceId) : undefined
    const ws = candidate && (candidate.hostId ?? 'local') === entry.hostId ? candidate : undefined
    items.set(key, {
      summary: {
        ...describe(entry.hostId, ws, entry.branch),
        workspaceId: entry.workspaceId,
        agent: entry.agent, sessionId: entry.sessionId,
        title: entry.title.trim() || entry.agent || '未命名会话', updatedAt: entry.updatedAt
      },
      state: entry.running ? 'running' : 'history', terminalId: null
    })
  }

  const candidates = [...workspaces.values()].filter((ws) => !ws.status || ws.status.terminalCount > 0)
  let partial = listed?.statusTruncated === true
  // Ask only workspaces that might have panes, in small batches to leave room for other plugins.
  for (let i = 0; i < candidates.length; i += 5) {
    const batch = candidates.slice(i, i + 5)
    const results = await Promise.allSettled(batch.map((ws) => orca.host.call('agents.list', { workspaceId: ws.id })))
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') { partial = true; continue }
      const ws = batch[index]
      const hostId = ws.hostId ?? 'local'
      for (const [position, agent] of result.value.agents.entries()) {
        const key = agent.sessionId && agent.agent
          ? identity('session', hostId, agent.agent, agent.sessionId)
          : identity('pane', hostId, ws.id, agent.terminalId ?? String(position))
        const previous = items.get(key)
        if (previous?.terminalId) continue
        items.set(key, {
          summary: {
            ...describe(hostId, ws, previous?.summary.branch ?? null),
            agent: agent.agent, sessionId: agent.sessionId ?? null,
            title: previous?.summary.title || agent.title?.trim() || agent.agent || '未命名会话',
            updatedAt: Math.max(previous?.summary.updatedAt ?? 0, agent.stateStartedAt)
          },
          state: agent.state, terminalId: agent.terminalId
        })
      }
    }
  }
  if (partial) notices.push('部分工作区的运行状态暂时不可用，可刷新重试。')
  return { items, workspaces, notices }
}

function desktopWorkspace(workspaces: Map<string, Workspace>, summary: Summary) {
  const id = summary.workspaceId
  if (!id) return undefined
  if (summary.remoteChat) {
    if (summary.remoteChat.sourceHostId !== 'local') return undefined
    // The server reports repoId::path; the desktop's workspace.open usually expects an identity: selector.
    const matches = [...workspaces.values()].filter((ws) => ws.hostId === summary.hostId &&
      (ws.id === id || (ws.projectId && `${ws.projectId}::${ws.path}` === id)))
    return matches.length === 1 ? matches[0] : undefined
  }
  const candidate = workspaces.get(id)
  return candidate && (candidate.hostId ?? 'local') === summary.hostId ? candidate : undefined
}

function toRow(key: string, catalog: Catalog, paired: PairedCatalog, saved: Saved | undefined, remoteNavigation: boolean) {
  const item = catalog.items.get(key) ?? paired.items.get(key)
  let summary = item?.summary ?? saved?.summary
  if (!summary) throw new Error('会话列表已变化，请刷新后重试。')
  const old = saved?.summary
  const remote = !!summary.remoteChat
  const ws = desktopWorkspace(catalog.workspaces, summary)
  if (!remote && ws) {
    summary = { ...summary, ...describe(summary.hostId, ws, summary.branch) }
  } else if (!remote && old && (!summary.workspaceId || summary.workspaceId === old.workspaceId)) {
    // History may outlive its workspace. Keep its last known project for search and display.
    summary = { ...summary, projectId: old.projectId, projectName: old.projectName, branch: summary.branch ?? old.branch }
  }
  const server = paired.servers.get(summary.hostId)
  if (summary.remoteChat && server && server.name !== summary.remoteChat.serverName) {
    // Old records store the server label as a suffix, including when either name contains " · ".
    const suffix = ` · ${summary.remoteChat.serverName}`
    const project = summary.projectName.endsWith(suffix) ? summary.projectName.slice(0, -suffix.length) : summary.projectName
    summary = { ...summary, projectName: `${project} · ${server.name}`, remoteChat: { ...summary.remoteChat, serverName: server.name } }
  }
  const canOpenWorkspace = !!ws
  const canOrganize = !!summary.sessionId && (remote || !!summary.agent)
  const canRestore = remote
    ? (remoteNavigation || !!ws) && !!chatEnvironment(summary) && summary.remoteChat?.sourceHostId === 'local' && !!summary.workspaceId && canOrganize
    : !!ws && (!!item?.terminalId || (canOrganize && summary.hostId === 'local'))
  const { sessionId: _id, workspaceId: _workspace, ...display } = summary
  const row: Session = {
    ...display, ...(remote && summary.sessionId ? { chatId: summary.sessionId } : {}),
    ...(saved?.labels ?? DEFAULT_LABELS), key, surface: remote ? 'chat' : item?.terminalId ? 'terminal' : null,
    state: item?.state ?? (remote && (!paired.directoryKnown || server?.complete === false) ? 'unknown' : 'history'),
    canOrganize, canOpenWorkspace, action: canRestore ? 'resume' : null
  }
  return { summary, row, workspace: ws, terminalId: item?.terminalId }
}

async function openWorkspace(orca: OrcaWorkerApi, workspace: Workspace, signal: AbortSignal): Promise<OpenResult> {
  async function activeId() {
    const readSignal = AbortSignal.any([signal, AbortSignal.timeout(1000)])
    return (await orca.host.call('workspace.readContext', undefined, { signal: readSignal }).catch(() => null))?.workspaceId
  }
  const before = await activeId()
  const label = workspace.project && workspace.project !== workspace.name
    ? `${workspace.project} / ${workspace.name}` : workspace.name
  const name = `「${label}」`
  await orca.host.call('workspace.open', { workspaceId: workspace.id }, { signal })
  // Acknowledgement can arrive before Orca publishes the new active workspace.
  for (const delay of [0, 200, 500, 1000]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
    signal.throwIfAborted()
    if (await activeId() === workspace.id) {
      return { message: before === workspace.id ? `当前已在工作区${name}。` : `已切换到工作区${name}。` }
    }
  }
  return { warning: true, message: `Orca 已接受打开工作区${name}的请求，尚未确认切换。可在左侧栏选择${name}。` }
}

export default function activate(orca: OrcaWorkerApi, query: QueryOrca = queryOrca,
  navigate: RemoteDesktop | null = hasRemoteDesktop ? remoteDesktop : null) {
  const saved = library(orca.storage)
  const remote = pairedChats(query)
  let latest: Catalog | undefined
  let inFlight: Promise<Catalog> | undefined
  function refresh() {
    inFlight ??= discover(orca).then((catalog) => (latest = catalog)).finally(() => { inFlight = undefined })
    return inFlight
  }
  async function find(key: string) {
    const [catalog, { records }] = await Promise.all([inFlight ?? latest ?? refresh(), saved.read()])
    // The host can retire an idle worker while its panel still displays unsaved remote rows.
    if (!catalog.items.has(key) && !records.has(key) && !remote.synced) await remote.refresh()
    return toRow(key, catalog, remote.current, records.get(key), !!navigate)
  }
  async function currentWorkspace(summary: Summary, signal: AbortSignal) {
    const live = await orca.host.call('workspace.list', undefined, { signal })
    return desktopWorkspace(indexWorkspaces(live.workspaces), summary)
  }
  syncHandlers(orca, query, async (key) => {
    const { summary } = await find(key)
    const workspace = summary.remoteChat ? undefined : await currentWorkspace(summary, AbortSignal.timeout(10_000))
    return { summary, workspace }
  })

  // Two outstanding loads (even from the same panel) can finish in either order.
  const snapshots = new Map<string, { panel: string; rows: Session[]; expires: number }>()
  function page(panel: string, rows: Session[], offset: number, snapshot?: string): Page {
    const batch = rows.slice(offset, offset + PAGE_SIZE)
    const next = offset + PAGE_SIZE
    if (next >= rows.length) {
      if (snapshot) snapshots.delete(snapshot)
      return { rows: batch, next: null, notices: [] }
    }
    if (!snapshot) {
      const now = Date.now()
      for (const [id, previous] of snapshots) if (previous.expires <= now) snapshots.delete(id)
      snapshot = crypto.randomUUID()
      snapshots.set(snapshot, { panel, rows, expires: now + PAGE_LIFETIME })
    }
    return { rows: batch, next, snapshot, notices: [] }
  }
  async function sessionCatalog(local: Catalog | Promise<Catalog>, sync?: Promise<PairedCatalog>) {
    const [catalog, synced, { records, complete }] = await Promise.all([local, sync, saved.read()])
    const paired = synced ?? remote.current
    const keys = new Set([...catalog.items.keys(), ...paired.items.keys(), ...records.keys()])
    const rows = Array.from(keys, (key) => toRow(key, catalog, paired, records.get(key), !!navigate).row)
    const notices = [...catalog.notices, ...paired.notices]
    if (!complete) notices.push('部分整理记录暂时无法读取，刷新后会重试。')
    return { rows, notices, servers: Array.from(paired.servers, ([value, { name: label }]) => ({ value, label })) }
  }
  const projectOrder = projectOrdering(orca, async (reload) => {
    const catalog = await sessionCatalog(reload ? refresh() : inFlight ?? latest ?? refresh(),
      reload || !remote.synced ? remote.refresh() : undefined)
    return catalog.rows
  })
  async function firstPage(panel: string, local: Promise<Catalog> | Catalog) {
    const [{ rows, notices, servers }, order] = await Promise.all([
      sessionCatalog(local), projectOrder().catch(() => undefined)
    ])
    if (!order) notices.push('暂时无法读取项目顺序，可刷新重试。')
    return { ...page(panel, rows, 0), ...(order ? { projectOrder: order } : {}), notices, servers, needsRemoteSync: !remote.synced }
  }
  orca.panels.handle('organizer.panel', async ({ id }, { signal }) => {
    if (id !== 'sessions' && id !== 'project-order') throw new Error('未知的面板。')
    const title = id === 'sessions' ? SESSIONS_PANEL_TITLE : '项目排序'
    const fallback = `请在 Orca 右侧栏选择「${title}」。`
    const result = await query(['plugin', 'list', '--environment', 'local'], signal).catch(() => null)
    const plugins = record(result) && Array.isArray(result.plugins) ? result.plugins.filter(record) : []
    const matches = plugins.filter((p) => p.status === 'running' && typeof p.pluginKey === 'string' &&
      p.pluginKey.endsWith('.session-organizer') && Array.isArray(p.panels) && p.panels.some((v) => record(v) && v.id === id))
    if (matches.length !== 1) throw new Error(fallback)
    signal.throwIfAborted()
    // Opening the other panel can unmount the caller before the CLI returns.
    await query(['plugin', 'open', String(matches[0].pluginKey), '--panel', id, '--environment', 'local'],
      AbortSignal.timeout(10_000)).catch(() => { throw new Error(fallback) })
    return null
  })
  let restoreFeedback: { result: OpenResult & { view?: RestoreView }; workspaceId: string; remoteHost?: string; expires: number } | undefined
  orca.panels.handle('sessions.load', async (_, { panel }) => {
    const first = await firstPage(panel.id, refresh())
    const pending = restoreFeedback
    if (!pending) return first
    if (pending.expires <= Date.now()) { restoreFeedback = undefined; return first }
    const current = pending.remoteHost && navigate
      ? await navigate({ action: 'current', host: pending.remoteHost, workspace: pending.workspaceId, agent: null }, AbortSignal.timeout(3000)).catch(() => false)
      : (await orca.host.call('workspace.readContext', undefined).catch(() => null))?.workspaceId === pending.workspaceId
    if (current !== true || restoreFeedback !== pending) return first
    restoreFeedback = undefined
    return { ...first, restoreFeedback: pending.result }
  })
  orca.panels.handle('sessions.remote', async (_, { panel }) => {
    const before = remote.current
    const after = await remote.refresh()
    if (!before.servers.size && !after.servers.size && !before.notices.length && !after.notices.length) {
      const { records } = await saved.read()
      if (![...records.values()].some((record) => record.summary.remoteChat)) return null
    }
    orca.log(`远程列表共 ${after.items.size} 条 Chat。${after.notices.join(' ')}`)
    return firstPage(panel.id, inFlight ?? latest ?? refresh())
  })
  orca.panels.handle('sessions.page', ({ offset, snapshot }, { panel }) => {
    const entry = snapshots.get(snapshot)
    if (!entry || entry.panel !== panel.id || entry.expires <= Date.now() ||
      !Number.isInteger(offset) || offset < PAGE_SIZE || offset % PAGE_SIZE !== 0 || offset >= entry.rows.length) {
      throw new Error('会话列表已过期，请刷新。')
    }
    return page(panel.id, entry.rows, offset, snapshot)
  })
  async function editSession(key: string, edit: Edit, signal: AbortSignal) {
    const { summary, row, terminalId } = await find(key)
    if (!row.canOrganize) throw new Error('这个终端尚未报告会话 ID，暂时无法保存整理信息。')
    signal.throwIfAborted()
    const labels = await saved.edit(key, summary, edit)
    orca.panels.post('library.changed', { key, labels })
    if (edit.field !== 'alias') return labels
    // Once saved, finish this user action even if the panel closes during the round trip.
    const timeout = AbortSignal.timeout(25_000)
    try {
      const ws = summary.remoteChat ? undefined : await currentWorkspace(summary, timeout)
      const sync = await renameOriginal(orca, query, summary, ws, terminalId, labels.alias || labels.originalTitle || summary.title, timeout)
      return { ...labels, sync }
    } catch (e) {
      const reason = e instanceof Error ? e.message : '原会话暂时不可用。'
      return { ...labels, sync: { warning: true,
        message: `名称已保存在本机，尚未确认同步。${reason} 可再次点「改名」并保存以重试。` } }
    }
  }
  // A slower request from one panel must not apply an older name after a newer one.
  const edits = new Map<string, Promise<unknown>>()
  orca.panels.handle('session.edit', async ({ key, edit }, { signal }) => {
    const work = (edits.get(key) ?? Promise.resolve()).catch(() => {}).then(() => editSession(key, edit, signal))
    edits.set(key, work)
    try { return await work }
    finally { if (edits.get(key) === work) edits.delete(key) }
  })
  let restoring = false
  async function restore(summary: Summary, row: Session, workspace: Workspace, signal: AbortSignal, view?: RestoreView): Promise<OpenResult> {
    const origin = await indexedOrigin(query, summary, workspace, signal)
    signal.throwIfAborted()
    if (origin?.kind === 'terminal' && canResume(summary.agent)) {
      return resumeTerminal(orca, summary, workspace, signal)
    }
    // Switching workspaces or opening Orca's history unmounts the requesting panel.
    const navigation = AbortSignal.timeout(30_000)
    const desktop = desktopRestore(query, navigation)
    const isCurrent = async () =>
      (await orca.host.call('workspace.readContext', undefined, { signal: navigation }))?.workspaceId === workspace.id
    if (!await isCurrent()) {
      const opened = await openWorkspace(orca, workspace, navigation)
      if (opened.warning) return opened
    }
    let result: OpenResult
    try {
      const action = await desktop.history(summary, isCurrent, [row.alias, row.originalTitle, origin?.kind === 'chat' ? origin.historyTitle : undefined])
      result = { message: action === 'jump' ? '已请求跳转到原会话窗格。' : '已请求 Orca 按原会话形式恢复。' }
      if (origin?.kind === 'chat' && action === 'resume') {
        let confirmed = false
        for (const delay of [0, 350, 800]) {
          if (delay) await new Promise((r) => setTimeout(r, delay))
          if (await chatIsOpen(query, summary, workspace, origin.chatId, navigation)) { confirmed = true; break }
        }
        result = confirmed ? { message: '原对话已在所属工作区打开。' }
          : { warning: true, message: '已请求恢复原对话，Orca 尚未确认对话已打开。请查看代理会话历史中的提示。' }
      }
    } catch (error) {
      orca.log(`代理会话历史未能完成恢复：${error instanceof Error ? error.message.split('\n')[0].slice(0, 180) : '桌面不可用'}`)
      result = { warning: true, message: `请打开「代理 → 代理会话历史」，搜索会话 ID「${summary.sessionId}」，选择「跳转到原始窗格」或该记录的恢复按钮。` }
    }
    if (desktop.usedHistory) {
      restoreFeedback = { result: { ...result, ...(view ? { view } : {}) }, workspaceId: workspace.id, expires: Date.now() + 30_000 }
      await desktop.showOrganizer().catch(() => {})
    }
    return result
  }

  orca.panels.handle('session.open', async ({ key, action, view }, { signal }) => {
    const { summary, terminalId, row } = await find(key)
    if (action === 'resume' && summary.remoteChat && row.action === 'resume') {
      signal.throwIfAborted()
      if (restoring) throw new Error('上一条会话正在恢复，请稍候。')
      restoring = true
      // Selecting the paired workspace can destroy this panel before the history button is pressed.
      const navigation = AbortSignal.timeout(60_000)
      const desktop = desktopRestore(query, navigation)
      try {
        let result: OpenResult
        try {
          result = await restorePairedChat(query, summary, [row.alias, row.originalTitle], navigation, desktop, navigate, async (title) => {
            const ws = await currentWorkspace(summary, navigation)
            if (!ws) return null
            const opened = await openWorkspace(orca, ws, navigation)
            if (opened.warning) return opened
            return desktop.chatTab(title, async () =>
              (await orca.host.call('workspace.readContext', undefined, { signal: navigation }))?.workspaceId === ws.id)
          })
        } catch (error) {
          const reason = navigation.aborted ? '恢复请求超时，请检查连接后重试。' : error instanceof Error ? error.message : '请刷新后重试。'
          result = { warning: true, message: `未能恢复服务器「${summary.remoteChat.serverName}」的原对话。${reason}` }
        }
        if (!result.warning) {
          try { await saved.edit(key, summary) }
          catch { result = { ...result, warning: true, message: `${result.message} 本机未能保存这条最近记录。` } }
        }
        if (desktop.usedHistory && summary.workspaceId) {
          restoreFeedback = { result: { ...result, ...(view ? { view } : {}) },
            workspaceId: summary.workspaceId, remoteHost: summary.hostId, expires: Date.now() + 30_000 }
          await desktop.showOrganizer().catch(() => {})
        }
        return result
      } finally { restoring = false }
    }
    const workspace = await currentWorkspace(summary, signal)
    if (!workspace) throw new Error('原工作区当前不可用。')
    if ((action === 'focus' || action === 'resume') && terminalId) {
      // A terminal handle survives /clear and can now belong to a different provider session.
      const { agents } = await orca.host.call('agents.list', { workspaceId: workspace.id }, { signal })
      const pane = agents.find((agent) => agent.terminalId === terminalId)
      if (pane) {
        if ((summary.agent && pane.agent !== summary.agent) || (summary.sessionId && pane.sessionId !== summary.sessionId)) {
          throw new Error('原终端的会话已变化，请刷新后选择。')
        }
        const { focused } = await orca.host.call('terminal.focus', { terminalId }, { signal })
        if (!focused) throw new Error('未能切换到这个终端，请刷新后重试。')
        return { message: '已切换到运行中的终端。' }
      }
      if (action === 'focus' || summary.hostId !== 'local') throw new Error('原终端已关闭，请刷新后选择。')
    }
    if (action === 'workspace') return openWorkspace(orca, workspace, signal)
    if (action !== 'resume' || row.action !== 'resume' || !row.canOrganize || !summary.sessionId) {
      throw new Error('会话状态已变化，请刷新后重试。')
    }
    if (restoring) throw new Error('上一条会话正在恢复，请稍候。')
    restoring = true
    try { return await restore(summary, row, workspace, signal, view) }
    finally { restoring = false }
  })
}

async function resumeTerminal(orca: OrcaWorkerApi, summary: Summary, workspace: Workspace, signal: AbortSignal): Promise<OpenResult> {
  if (!canResume(summary.agent) || !summary.sessionId) throw new Error('Orca 当前无法恢复此 Agent 的终端会话。')
  const result = await orca.host.call('agent.resume', {
    workspaceId: workspace.id, agent: summary.agent, sessionId: summary.sessionId
  }, { signal }).catch((error: unknown) => {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'action_failed') return null
    throw error
  })
  if (!result) return {
    warning: true,
    message: 'Orca 未能恢复原终端会话。请在「代理会话历史」中检查原记录是否仍可恢复。'
  }
  const { focused } = await orca.host.call('terminal.focus', { terminalId: result.terminalId }, { signal }).catch(() => ({ focused: false }))
  if (!focused) return { warning: true, message: '会话终端已就绪。请打开所属工作区查看终端标签页。' }
  return { message: result.started ? '已在终端继续会话。' : '已切换到现有终端。' }
}
