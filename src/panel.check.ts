import { defineCheck } from 'orca/testing'
import { hostResults, sampleAgent, sampleHistory, sampleWorkspaces } from './fixtures'
import { identity, sessionKey } from './identity.mjs'

const key = identity('session', 'local', 'codex', 'session-1')
const project = sampleWorkspaces[0]
const pinned = {
  summary: {
    title: sampleHistory[0].title, sessionId: 'session-1', agent: 'codex', hostId: 'local',
    projectId: identity('project', 'local', project.projectId!), projectName: project.project!,
    workspaceId: project.id, branch: 'main', updatedAt: sampleHistory[0].updatedAt
  },
  labels: { alias: '设置页快捷键', pinned: true, archived: false }
}
const requests = { 'sessions.remote': () => null, 'sync.status': () => null, 'sync.options': () => [
  { id: 'local', name: '本机', ssh: '', target: 'server-a' }, { id: 'server-a', name: '构建机', ssh: 'build', target: 'local' }
] }
const remote = {
  summary: { ...pinned.summary, sessionId: 'chat-8', hostId: 'runtime:server-a', agent: 'opencode2',
    projectId: 'remote-project', projectName: 'Orca 插件 · 构建机', workspaceId: 'repo::/srv/orca',
    remoteChat: { serverName: '构建机', workspaceName: '预发布' } },
  labels: { alias: '检查部署', pinned: false, archived: false }
}
const remoteKey = sessionKey(remote.summary)
export default defineCheck({
  projects: { requests, results: hostResults(), storage: { ['library.v1.' + key[0]]: { [key]: pinned } } },
  'today-after-resume': { requests: { ...requests, 'sessions.load': () => ({
    rows: [{ ...pinned.summary, ...pinned.labels, key, updatedAt: Date.now(), surface: 'terminal', state: 'waiting',
      canOrganize: true, canOpenWorkspace: true, action: 'resume' }],
    next: null, notices: [], restoreFeedback: { message: '已切换到运行中的终端。', view: {
      search: '', host: { value: 'all', label: '全部服务器' }, section: 'today', pages: {}
    } }
  }) } },
  'manual-order': { requests, results: hostResults(), storage: {
    'projects.order.v1': [identity('project', 'local', sampleWorkspaces[1].projectId!), pinned.summary.projectId]
  } },
  empty: { requests, results: hostResults([], [], {}) },
  'sync-result': { requests: { ...requests, 'sync.status': () => ({
    id: 'sync-1', state: 'done', message: '接续 Chat 已就绪 · 构建机。', path: '/home/dev/orca-sync/copy-a/项目', chatId: 'chat-a'
  }) }, results: hostResults() },
  'history-off': {
    requests, results: { ...hostResults([], sampleWorkspaces, { work: [{ ...sampleAgent, title: '检查发布', agent: 'unknown' }] }),
      'agent.listSessions': () => { throw new Error('history unavailable') } }
  },
  'saved-only': { requests, results: hostResults([], [], {}), storage: { ['library.v1.' + key[0]]: { [key]: pinned } } },
  'paired-chat': { requests, results: hostResults(), storage: { ['library.v1.' + remoteKey[0]]: { [remoteKey]: remote } } }
})
