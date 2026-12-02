import type { OpenResult, Summary } from './model'
import { pairedServers, type QueryOrca } from './remote'
import { chatEnvironment, desktopRestore, openChatTitle, record } from './restore'

export type RemoteDesktopRequest = {
  host: string; workspace: string; agent: string | null
} & ({ action: 'workspace'; projectKeys?: string[] } | { action: 'current' } | { action: 'tab'; title: string } |
  { action: 'providers'; titles: string[] } | { action: 'open'; titles: string[]; providers: string[] })
export type RemoteDesktop = (request: RemoteDesktopRequest, signal: AbortSignal) => Promise<unknown>

const warn = (message: string): OpenResult => ({ warning: true, message })

async function sidebarProjectKeys(query: QueryOrca, env: string, repoId: string, signal: AbortSignal) {
  const answer = await query(['project', 'setups', '--host', 'local', '--environment', env], signal).catch(() => null)
  signal.throwIfAborted()
  const setups = record(answer) && Array.isArray(answer.setups) ? answer.setups : []
  const projects = new Set(setups.filter(record).filter((s) => s.hostId === 'local' && s.repoId === repoId)
    .map((s) => s.projectId).filter((id): id is string => typeof id === 'string' && !!id))
  const repo = `repo:${repoId}`
  if (projects.size !== 1) return [repo]
  const project = `project:${[...projects][0]}`
  return [`${project}::setup:${repoId}`, repo, project]
}

export async function restorePairedChat(query: QueryOrca, summary: Summary, alternateTitles: (string | undefined)[],
  signal: AbortSignal, desktop: ReturnType<typeof desktopRestore>, navigate: RemoteDesktop | null,
  mountedTab: (title: string) => Promise<OpenResult | null>): Promise<OpenResult> {
  const env = chatEnvironment(summary), id = summary.sessionId, workspace = summary.workspaceId
  const remote = summary.remoteChat!
  if (!env || !id || id.startsWith('-') || !workspace || remote.sourceHostId !== 'local') {
    return warn('这条对话缺少可确认的服务器或工作区标识，请在原主机打开。')
  }
  const directory = pairedServers(await query(['environment', 'list'], signal))
  const server = directory.find((s) => s.id === env)
  if (!server) return warn(`服务器「${remote.serverName}」已解除配对。重新配对后可再试。`)
  const lookup = (sessionId: string) => query(['agent', 'show', sessionId, '--environment', env], signal)
  let located
  try { located = await lookup(id) }
  catch (error) {
    return record(error) && error.code === 'agent_unknown'
      ? warn(`服务器「${server.name}」已找不到原会话「${id}」。`)
      : warn(`无法从服务器「${server.name}」确认原会话，请检查连接后重试。`)
  }
  if (!record(located) || located.kind !== 'chat' || located.orcaSessionId !== id || !Array.isArray(located.places)) {
    return warn('服务器返回的会话标识或类型与原对话不符，请刷新后重试。')
  }
  const places = located.places.filter(record)
  const owns = (p: Record<string, unknown>) => p.kind === 'chat' && p.orcaSessionId === id &&
    p.hostId === remote.sourceHostId && p.worktreeId === workspace && p.agent === summary.agent
  if (places.length !== located.places.length || places.some((p) => !owns(p))) {
    return warn('服务器报告的对话位置已变化，请刷新后选择。')
  }
  const target = { host: summary.hostId, workspace, agent: summary.agent }
  const title = places.length ? await openChatTitle(query, summary, undefined, id, signal).catch(() => null) : null
  let selection = await navigate?.({ ...target, action: 'workspace' }, signal)
  const separator = workspace.indexOf('::')
  if (navigate && selection === 'workspace-hidden' && separator > 0) {
    const projectKeys = await sidebarProjectKeys(query, env, workspace.slice(0, separator), signal)
    selection = await navigate({ ...target, action: 'workspace', projectKeys }, signal)
  }
  if (navigate && selection === true) {
    if (title && await navigate({ ...target, action: 'tab', title }, signal) === true) {
      const live = await lookup(id)
      if (record(live) && live.kind === 'chat' && live.orcaSessionId === id &&
          Array.isArray(live.places) && live.places.some((p) => record(p) && owns(p) && p.title === title)) {
        return { message: `已切换到「${server.name}」的原对话。` }
      }
      return warn('切换期间服务器上的标签已变化，请刷新后重试。')
    }
    const titles = [...new Set([places[0]?.title, summary.title, ...alternateTitles]
      .filter((t): t is string => typeof t === 'string' && !!t.trim() && !/[\r\n]/.test(t)))]
    const checked = new Map<string, boolean>()
    const opened = await desktop.remoteHistory(server.name, titles, async () => {
      const candidates = await navigate({ ...target, action: 'providers', titles }, signal)
      if (!Array.isArray(candidates)) return false
      const providers: string[] = []
      for (const candidate of new Set(candidates)) {
        if (typeof candidate !== 'string' || !/^[\w][\w-]{0,255}$/.test(candidate)) continue
        if (!checked.has(candidate)) {
          let same = false
          try {
            const answer = await lookup(candidate)
            same = record(answer) && answer.kind === 'chat' && answer.orcaSessionId === id
          } catch (error) {
            same = record(error) && error.code === 'agent_provider_id' && Array.isArray(error.addresses) &&
              error.addresses.length === 1 && error.addresses[0] === id
          }
          checked.set(candidate, same)
        }
        if (checked.get(candidate)) providers.push(candidate)
      }
      return !!providers.length && await navigate({ ...target, action: 'open', titles, providers }, signal) === true
    })
    if (opened) {
      for (const delay of [0, 250, 700, 1500]) {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
        const reply: unknown = await lookup(id).catch(() => null)
        if (record(reply) && reply.kind === 'chat' && reply.orcaSessionId === id &&
            Array.isArray(reply.places) && reply.places.some((p) => record(p) && owns(p))) {
          return { message: places.length ? `已请求跳转到「${server.name}」的原对话。` : `已在「${server.name}」重新打开原对话。` }
        }
      }
      return warn(`已请求恢复，服务器「${server.name}」尚未确认原标签已打开。`)
    }
    return warn(`已到达「${server.name} / ${remote.workspaceName}」，会话历史中未能确认原对话「${id}」。`)
  }
  if (title) {
    const result = await mountedTab(title)
    if (result) return result
  }
  if (selection === 'project-without-workspace') {
    return warn(`已找到对应项目，但左侧工作树中仍未显示「${server.name} / ${remote.workspaceName}」。请检查工作树筛选。原对话 ID 为「${id}」。`)
  }
  return warn(`此桌面未能定位服务器「${server.name}」的工作区「${remote.workspaceName}」。原对话 ID 为「${id}」。`)
}
