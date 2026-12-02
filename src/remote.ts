import { identity, sessionKey } from './identity.mjs'
import type { Item, Summary } from './model'

export type QueryOrca = (args: string[], signal: AbortSignal) => Promise<unknown>
type Listing = { items: Map<string, Item>; notices: string[]; complete: boolean }
type Server = { id: string; name: string }
export type PairedCatalog = {
  items: Map<string, Item>; notices: string[]
  servers: Map<string, { name: string; complete: boolean }>; directoryKnown: boolean
}

function object(data: unknown): data is Record<string, unknown> {
  return typeof data === 'object' && data !== null
}

export function pairedServers(data: unknown): Server[] {
  if (!object(data) || !Array.isArray(data.environments)) throw new Error('无法读取配对服务器列表。')
  const result = new Map<string, Server>()
  for (const env of data.environments) {
    if (!object(env) || typeof env.id !== 'string' || !env.id || env.id === 'local' || env.id.startsWith('-')) continue
    result.set(env.id, { id: env.id, name: typeof env.name === 'string' && env.name.trim() ? env.name : env.id })
  }
  return [...result.values()]
}

function chats(server: Server, data: unknown, previous?: Listing): Listing {
  if (!object(data) || !Array.isArray(data.agents)) throw new Error('无法读取服务器的会话列表。')
  const items = new Map<string, Item>()
  const hostId = `runtime:${server.id}`
  for (const row of data.agents) {
    if (!object(row) || row.kind !== 'chat' || typeof row.orcaSessionId !== 'string' || !row.orcaSessionId) continue
    const workspaceId = typeof row.worktreeId === 'string' ? row.worktreeId : null
    const workspaceName = typeof row.workspace === 'string' ? row.workspace : ''
    const project = typeof row.repo === 'string' && row.repo.trim() ? row.repo : workspaceName || '未关联项目'
    const repoId = workspaceId?.includes('::') ? workspaceId.split('::', 1)[0] : null
    const state = row.state
    const summary: Summary = {
      hostId, workspaceId, remoteChat: { serverName: server.name, workspaceName,
        ...(typeof row.hostId === 'string' ? { sourceHostId: row.hostId } : {}) },
      projectId: identity('project', hostId, repoId || workspaceId || project), projectName: `${project} · ${server.name}`,
      sessionId: row.orcaSessionId, agent: typeof row.agent === 'string' ? row.agent : null,
      title: typeof row.title === 'string' && row.title.trim() ? row.title.trim().slice(0, 512) : `未命名对话 ${row.orcaSessionId.slice(0, 8)}`,
      updatedAt: typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0, branch: null
    }
    const key = sessionKey(summary)
    if (items.has(key) && items.get(key)!.summary.updatedAt >= summary.updatedAt) continue
    items.set(key, { summary, terminalId: null,
      state: state === 'working' || state === 'waiting' || state === 'blocked' || state === 'done' ? state : 'unknown' })
  }
  const complete = data.truncated !== true
  if (!complete) retainUnknown(items, previous)
  else if (previous) {
    // Closing a tab removes it from `agent list`. Keep recently seen rows available for reopening.
    const closed = [...previous.items].filter(([key]) => !items.has(key))
      .sort((a, b) => b[1].summary.updatedAt - a[1].summary.updatedAt)
    for (const [key, item] of closed.slice(0, 100)) items.set(key, { ...item, state: 'history' })
  }
  return { items, complete, notices: complete ? [] : [`「${server.name}」只返回了部分会话。`] }
}

function retainUnknown(items: Map<string, Item>, previous: { items: Map<string, Item> } | undefined) {
  for (const [key, item] of previous?.items ?? []) {
    if (!items.has(key)) items.set(key, { ...item, state: 'unknown' })
  }
}

function unavailable(previous: { items: Map<string, Item> } | undefined, notice: string): Listing {
  const items = new Map<string, Item>()
  retainUnknown(items, previous)
  return { items, complete: false, notices: [notice] }
}

// Retain only summaries between refreshes. The CLI also returns a last reply, which stays out of the cache and storage.
export function pairedChats(query: QueryOrca) {
  let byServer = new Map<string, Listing>()
  const empty: PairedCatalog = { items: new Map(), notices: [], servers: new Map(), directoryKnown: false }
  let current: PairedCatalog | undefined
  let pending: Promise<PairedCatalog> | undefined
  async function scan(): Promise<PairedCatalog> {
    const signal = AbortSignal.timeout(18_000)
    let paired: Server[]
    try {
      paired = pairedServers(await query(['environment', 'list'], signal))
    } catch {
      return { ...unavailable(current, '无法读取配对服务器列表。请检查 Orca CLI 后刷新。'),
        servers: current?.servers ?? new Map(), directoryKnown: false }
    }
    const next = new Map<string, Listing>()
    let index = 0
    async function scanServer() {
      while (index < paired.length) {
        const server = paired[index++]
        try {
          signal.throwIfAborted()
          const result = await query(['agent', 'list', '--environment', server.id], signal)
          next.set(server.id, chats(server, result, byServer.get(server.id)))
        } catch {
          next.set(server.id, unavailable(byServer.get(server.id), `「${server.name}」的会话未能同步。请检查服务器连接后刷新。`))
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, paired.length) }, scanServer))
    byServer = next
    const items = new Map<string, Item>()
    const notices: string[] = []
    const directory: PairedCatalog['servers'] = new Map()
    for (const server of paired) {
      const listing = next.get(server.id)!
      directory.set(`runtime:${server.id}`, { name: server.name, complete: listing.complete })
      for (const [key, item] of listing.items) items.set(key, item)
      notices.push(...listing.notices)
    }
    return { items, notices, servers: directory, directoryKnown: true }
  }
  return {
    get current() { return current ?? empty },
    get synced() { return current !== undefined },
    refresh() {
      pending ??= scan().then((result) => (current = result)).finally(() => { pending = undefined })
      return pending
    }
  }
}
