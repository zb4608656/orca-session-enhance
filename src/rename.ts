import type { OrcaWorkerApi } from 'orca/worker'
import type { OpenResult, Summary, Workspace } from './model'
import { pairedServers, type QueryOrca } from './remote'
import { chatEnvironment, chatIsOpen, indexedOrigin, ownsWorkspace, record } from './restore'

async function renameChat(query: QueryOrca, env: string, id: string, name: string, signal: AbortSignal): Promise<OpenResult> {
  const result = await query(['chat', 'rename', `--session=${id}`, `--name=${name}`, '--environment', env], signal)
  if (!record(result) || result.applied !== true || typeof result.name !== 'string') throw new Error('Orca 未确认原对话改名。')
  if (result.name !== name) return { warning: true, message: `名称已保存在本机。Orca 将原对话的名称保存为「${result.name}」。` }
  return { message: '已同步原对话名称。' }
}

function singlePaneTab(node: unknown, tabId: string, handle: string): boolean {
  if (!record(node)) return false
  if (node.type === 'split') return singlePaneTab(node.first, tabId, handle) || singlePaneTab(node.second, tabId, handle)
  return node.type === 'group' && Array.isArray(node.tabs) && node.tabs.some((tab) =>
    record(tab) && tab.tabId === tabId && record(tab.panes) && tab.panes.type === 'terminal' && tab.panes.handle === handle)
}

export async function renameOriginal(orca: OrcaWorkerApi, query: QueryOrca, summary: Summary, ws: Workspace | undefined,
  terminalId: string | null | undefined, name: string, signal: AbortSignal): Promise<OpenResult> {
  const id = summary.sessionId
  if (!id) throw new Error('未能确认原会话 ID。')
  if (summary.remoteChat) {
    const env = chatEnvironment(summary)
    // The CLI also accepts a server name. An unpaired server's old ID must never resolve by name.
    if (!env || !pairedServers(await query(['environment', 'list'], signal)).some((server) => server.id === env) ||
        !await chatIsOpen(query, summary, undefined, id, signal)) {
      throw new Error(`未能在服务器「${summary.remoteChat.serverName}」的原工作区确认这条对话。`)
    }
    return renameChat(query, env, id, name, signal)
  }
  if (!ws) throw new Error('原工作区当前不可用。')
  const origin = await indexedOrigin(query, summary, ws, signal)
  if (origin?.kind === 'chat') {
    // A closed local chat can still be named when its history proves both the Orca ID and workspace.
    if (!origin.workspaceConfirmed && !await chatIsOpen(query, summary, ws, origin.chatId, signal)) {
      throw new Error('未能确认原对话所属的工作区。')
    }
    return renameChat(query, 'local', origin.chatId, name, signal)
  }
  if (!terminalId && origin?.kind !== 'terminal') throw new Error('Orca 尚未识别这条会话的原始对话或终端。')

  const selector = ws.id.startsWith('identity:') ? ws.id : `id:${ws.id}`
  const listing = await query(['terminal', 'list', '--worktree', selector, '--include-visual-layouts', '--environment', 'local'], signal)
  if (!record(listing) || !Array.isArray(listing.terminals)) throw new Error('未能读取原终端。')
  const { agents } = await orca.host.call('agents.list', { workspaceId: ws.id }, { signal })
  const matches = agents.filter((a) => a.sessionId === id && a.agent === summary.agent && a.terminalId)
  if (matches.length > 1) throw new Error('原会话正在多个终端中运行，无法确定要改名的窗格。')
  const handle = matches[0]?.terminalId
  if (!handle || (terminalId && terminalId !== handle)) throw new Error('原终端已关闭或已切换会话。')
  const panes = listing.terminals.filter(record)
  const locations = panes.filter((p) => p.handle === handle && ownsWorkspace(ws, p.worktreeId) &&
    (!p.executionHostId || p.executionHostId === summary.hostId) && !p.orphaned)
  const pane = locations[0]
  if (locations.length !== 1 || typeof pane.tabId !== 'string' || typeof pane.leafId !== 'string') throw new Error('未能确认原终端的位置。')
  const tabId = pane.tabId
  const solo = listing.truncated === false && panes.filter((p) => p.tabId === tabId).length === 1 &&
    Array.isArray(listing.visualLayouts) && listing.visualLayouts.some((layout) => record(layout) &&
      layout.worktreeId === pane.worktreeId && singlePaneTab(layout.root, tabId, handle))
  const result = await query(['terminal', solo ? 'rename' : 'set-pane-title', `--terminal=${handle}`, `--title=${name}`,
    '--environment', 'local'], signal)
  const receipt = record(result) && result[solo ? 'rename' : 'paneTitle']
  if (!record(receipt) || receipt.handle !== handle || receipt.tabId !== tabId || receipt.title !== name ||
      (!solo && receipt.leafId !== pane.leafId)) throw new Error('Orca 未确认原终端改名。')
  return { message: solo ? '已同步原终端标签名称。' : '已同步原终端窗格名称。' }
}
