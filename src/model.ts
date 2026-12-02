import type { HostParams, HostResult } from 'orca/host'

export const SESSIONS_PANEL_TITLE = 'orca-session-enhance'

export type LiveAgent = HostResult<'agents.list'>['agents'][number]
export type Workspace = HostResult<'workspace.list'>['workspaces'][number]
export type History = HostResult<'agent.listSessions'>['sessions'][number]

// These are the fields that survive closing Orca. Pane handles and live status belong to the worker.
export type Summary = {
  hostId: string
  agent: string | null
  sessionId: string | null
  title: string
  projectId: string
  projectName: string
  workspaceId: string | null
  branch: string | null
  updatedAt: number
  remoteChat?: { serverName: string; workspaceName: string; sourceHostId?: string }
}
export type Labels = { alias: string; originalTitle?: string; clearedTitle?: string; pinned: boolean; archived: boolean }
export type Saved = { summary: Summary; labels: Labels }
export type Edit =
  | { field: 'alias'; value: string }
  | { field: 'pinned' | 'archived'; value: boolean }
export const ALIAS_LIMIT = 120
export const DEFAULT_LABELS: Labels = { alias: '', pinned: false, archived: false }

export type Session = Labels & {
  key: string
  title: string
  agent: string | null
  hostId: string
  projectId: string
  projectName: string
  branch: string | null
  remoteChat?: Summary['remoteChat']
  chatId?: string
  surface: 'terminal' | 'chat' | null
  updatedAt: number
  state: LiveAgent['state'] | 'running' | 'history' | 'unknown'
  canOrganize: boolean
  canOpenWorkspace: boolean
  action: 'resume' | null
}
export type OpenAction = 'resume' | 'workspace' | 'focus'
export type OpenResult = { message: string; warning?: boolean }
export type HostOption = { value: string; label: string }
export type RestoreView = { search: string; host: HostOption; section: Section; pages: Record<string, number> }
export type Page = {
  rows: Session[]; notices: string[]; projectOrder?: string[]; needsRemoteSync?: boolean; servers?: HostOption[]; restoreFeedback?: OpenResult & { view?: RestoreView }
} & ({ next: null; snapshot?: never } | { next: number; snapshot: string })
export type Group = { key: string; name: string; rows: Session[] }
export type Section = 'recent' | 'today' | 'archive'
export type ProjectOption = { key: string; name: string }
export type ProjectList = { byActivity: ProjectOption[]; order: string[] }
export type ProjectMove = { key: string; target: string; side: 'before' | 'after' }
export type SyncHost = { id: string; name: string; ssh: string; target: string }
export type SyncProject = { id: string; name: string; path: string; kind: 'git' | 'folder' }
export type SyncRequest = {
  source: string; target: string; sourceSsh: string; targetSsh: string
} & ({ session: string } | { project: string })
export type SyncStatus = {
  id: string; state: 'running' | 'done' | 'failed'; message: string
  warning?: boolean; path?: string; chatId?: string; retry?: SyncRequest
}

declare module 'orca' {
  interface PluginRequests {
    'sessions.load': { output: Page }
    'sessions.remote': { output: Page | null }
    'sessions.page': { input: { offset: number; snapshot: string }; output: Page }
    'session.edit': { input: { key: string; edit: Edit }; output: Labels & { sync?: OpenResult } }
    'session.open': { input: { key: string; action: OpenAction; view?: RestoreView }; output: OpenResult }
    'projects.list': { output: ProjectList }
    'projects.move': { input: ProjectMove; output: ProjectList }
    'projects.reset': { output: ProjectList }
    'organizer.panel': { input: { id: 'sessions' | 'project-order' }; output: null }
    'sync.options': { output: SyncHost[] }
    'sync.projects': { input: { source: string; search?: string; offset?: number }; output: { rows: SyncProject[]; total: number } }
    'sync.start': { input: SyncRequest; output: SyncStatus }
    'sync.status': { output: SyncStatus | null }
  }
  interface PluginPanelEvents {
    'library.changed': { key: string; labels: Labels }
    'projects.ordered': { order: string[] }
  }
}

// Mirrors the agent.resume parameter in Orca's public Host API.
type ResumeAgent = HostParams<'agent.resume'>['agent']
const RESUMABLE: ReadonlySet<string> = new Set<ResumeAgent>([
  'claude', 'codebuddy', 'codex', 'qoder', 'qoder-cn', 'qwen-code', 'antigravity',
  'opencode', 'opencode2', 'pi', 'mimo-code', 'droid', 'grok', 'devin', 'omp', 'prime-agent',
  'copilot', 'cursor', 'kimi', 'muse', 'zcode', 'dsh', 'jcode', 'kiro', 'hermes'
])
export function canResume(agent: string | null): agent is ResumeAgent {
  return agent !== null && RESUMABLE.has(agent)
}

export const openLabel = {
  resume: '恢复会话',
  workspace: '打开所属工作区'
}
export const stateLabel: Record<Session['state'], string> = {
  working: '进行中', blocked: '等待授权', waiting: '等你回复', done: '就绪', running: '运行中', history: '历史', unknown: '状态未知'
}

export type Item = { summary: Summary; terminalId: string | null; state: Session['state'] }

// Orca's shared Agent display names. The host sends IDs, including custom ones.
const agentNames = new Map([
  ['aider', 'Aider'], ['amp', 'Amp'], ['ante', 'Ante'], ['antigravity', 'Antigravity'],
  ['aug', 'Auggie'], ['autohand', 'Autohand Code'], ['claude', 'Claude'], ['claude-agent-teams', 'Claude Agent Teams'],
  ['cline', 'Cline'], ['codebuddy', 'CodeBuddy'], ['codebuff', 'Codebuff'], ['codex', 'Codex'],
  ['command-code', 'Command Code'], ['continue', 'Continue'], ['copilot', 'GitHub Copilot'], ['crush', 'Charm'],
  ['cursor', 'Cursor'], ['devin', 'Devin'], ['droid', 'Droid'], ['dsb', 'DeepSeek Build'], ['dsh', 'DeepSeek Harness'],
  ['freebuff', 'Freebuff'], ['goose', 'Goose'], ['grok', 'Grok'], ['hermes', 'Hermes'], ['jcode', 'Jcode'],
  ['kilo', 'Kilocode'], ['kimi', 'Kimi'], ['kiro', 'Kiro'], ['mimo-code', 'MiMo Code'], ['mistral-vibe', 'Mistral Vibe'],
  ['muse', 'Muse'], ['omp', 'OMP'], ['openclaude', 'OpenClaude'], ['openclaw', 'OpenClaw'],
  ['opencode', 'OpenCode'], ['opencode2', 'OpenCode 2'], ['pi', 'Pi'], ['prime-agent', 'Prime Agent'],
  ['qoder', 'Qoder CLI'], ['qoder-cn', 'Qoder CLI China'], ['qodercli', 'Qoder CLI'], ['qwen-code', 'Qwen Code'],
  ['rovo', 'Rovo Dev'], ['trae', 'Trae'], ['zcode', 'ZCode'], ['unknown', '未知 Agent']
])

export function agentLabel(agent: string | null) {
  const id = agent?.trim() || 'unknown'
  return agentNames.get(id.toLowerCase()) ?? id
}

const sharedAgentIcons = new Map([
  ['claude-agent-teams', 'claude'], ['dsb', 'dsh'], ['opencode2', 'opencode'],
  ['qoder-cn', 'qoder'], ['qodercli', 'qoder']
])
const monochromeIcons = new Set(['aider', 'codex', 'copilot', 'opencode', 'pi', 'unknown'])

export function agentIcon(agent: string | null, theme: 'light' | 'dark') {
  const id = agent?.trim().toLowerCase() || 'unknown'
  const icon = sharedAgentIcons.get(id) ?? (agentNames.has(id) ? id : 'unknown')
  const variant = theme === 'dark' && monochromeIcons.has(icon) ? '-dark' : ''
  return `assets/agents/${icon}${variant}.png`
}

export function sessionName(row: Session) {
  // A reset can reach the panel before the native history index catches up.
  return row.alias || (row.originalTitle && row.title === row.clearedTitle ? row.originalTitle : row.title)
}

// Unranked projects keep their incoming activity order.
export function orderedProjects<T extends ProjectOption>(projects: T[], order: readonly string[]): T[] {
  if (!order.length) return projects
  const rank = new Map(order.map((id, index) => [id, index]))
  return [...projects].sort((a, b) => Number(b.key === 'pinned') - Number(a.key === 'pinned') ||
    (rank.get(a.key) ?? order.length) - (rank.get(b.key) ?? order.length))
}

export function localDay(now = Date.now()) {
  const date = new Date(now)
  return { start: date.setHours(0, 0, 0, 0), end: date.setHours(24, 0, 0, 0) }
}

export function groupSessions(rows: Session[], section: Section, search: string, order: readonly string[] = [], day = localDay()): Group[] {
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const groups = new Map<string, Group>()
  for (const row of rows) {
    if (words.length) {
      const text = [row.alias, row.originalTitle, row.title, row.chatId, row.projectName, row.agent, agentLabel(row.agent), row.branch, row.hostId,
        row.remoteChat?.serverName, row.remoteChat?.sourceHostId === 'local' ? null : row.remoteChat?.sourceHostId,
        row.remoteChat?.workspaceName].join(' ').toLowerCase()
      if (!words.every((word) => text.includes(word))) continue
    } else if (row.archived !== (section === 'archive') ||
      (section === 'today' && !(row.updatedAt >= day.start && row.updatedAt < day.end))) {
      continue
    }
    const pinned = !words.length && !row.archived && row.pinned
    const key = pinned ? 'pinned' : row.projectId
    let group = groups.get(key)
    if (!group) {
      group = { key, name: pinned ? '已置顶' : row.projectName, rows: [] }
      groups.set(key, group)
    }
    group.rows.push(row)
  }
  for (const group of groups.values()) {
    group.rows.sort((a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key))
  }
  return orderedProjects([...groups.values()].sort((a, b) =>
    Number(b.key === 'pinned') - Number(a.key === 'pinned') ||
    b.rows[0].updatedAt - a.rows[0].updatedAt || a.name.localeCompare(b.name) || a.key.localeCompare(b.key)
  ), order)
}
