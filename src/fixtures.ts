import type { History, LiveAgent, Workspace } from './model'

const now = Date.now()
const minute = 60_000

export function workspace(id: string, project: string, hostId = 'local', terminals = 0): Workspace {
  return {
    id, kind: 'worktree', name: id, projectId: project, project, path: `/projects/${project}/${id}`,
    hostId, branch: 'main',
    status: { state: terminals ? 'working' : 'inactive', unread: false, terminalCount: terminals, lastActivityAt: now }
  }
}

export function history(id: number, title: string, agent = 'codex', workspaceId: string | null = 'work'): History {
  return {
    sessionId: `session-${id}`, hostId: 'local', workspaceId, title, agent,
    updatedAt: now - id * minute, createdAt: now - (id + 1) * minute, branch: 'main',
    running: false, messageCount: 3, totalTokens: 90
  }
}

export const sampleWorkspaces = [workspace('work', 'Orca 插件', 'local', 1), workspace('notes', '个人笔记')]
export const sampleHistory = [
  history(1, '给设置页面添加快捷键'),
  history(2, '检查插件的浅色主题', 'claude'),
  history(5, '十一月读书笔记', 'codex', 'notes')
]
export const sampleAgent: LiveAgent = {
  agent: 'codex', sessionId: 'session-1', terminalId: 'terminal-live', state: 'waiting',
  stateStartedAt: now, title: 'Codex'
}
export function hostResults(
  sessions = sampleHistory, workspaces = sampleWorkspaces,
  agents: Record<string, LiveAgent[]> = { work: [sampleAgent] }
): Record<string, unknown> {
  let active = workspaces[0]
  return {
    'workspace.list': { workspaces, truncated: false },
    'workspace.readContext': () => active
      ? { workspaceId: active.id, displayName: active.name, branch: active.branch ?? '', terminals: [] }
      : null,
    'agent.listSessions': { sessions, truncated: sessions.length === 200 },
    'agents.list': ({ workspaceId }: { workspaceId: string }) => ({ agents: agents[workspaceId] ?? [] }),
    'terminal.focus': { focused: true },
    'workspace.open': ({ workspaceId }: { workspaceId: string }) => {
      const target = workspaces.find((ws) => ws.id === workspaceId)
      if (!target) throw new Error('no workspace has this id')
      active = target
      return { opened: true }
    },
    'agent.resume': { terminalId: 'terminal-resumed', started: true }
  }
}
