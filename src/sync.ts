import type { OrcaWorkerApi } from 'orca/worker'
import type { Summary, SyncHost, SyncProject, SyncRequest, SyncStatus, Workspace } from './model'
import { identity } from './identity.mjs'
import { chatEnvironment, indexedOrigin, ownsWorkspace, record } from './restore'
import { pairedServers, type QueryOrca } from './remote'
import { copyProject, validAlias, sshIdentity } from './sync-transport.mjs'

type Store = OrcaWorkerApi['storage']
type Resolve = (key: string) => Promise<{ summary: Summary; workspace?: Workspace }>
const jobKey = 'transfer.last.v1'
const prefsKey = (env: string) => 'transfer.host.' + identity(env)
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0
const safeId = (v: unknown): v is string => typeof v === 'string' && /^[\w][\w.-]{0,199}$/.test(v)
const absolute = (v: unknown): v is string =>
  text(v) && v.startsWith('/') && v !== '/' && !v.includes('\0') && !v.split('/').some((p) => p === '..' || p === '.')
function validRequest(value: unknown): value is SyncRequest {
  return (
    record(value) &&
    text(value.source) &&
    text(value.target) &&
    typeof value.sourceSsh === 'string' &&
    typeof value.targetSsh === 'string' &&
    ((text(value.session) && value.project === undefined) || (text(value.project) && value.session === undefined))
  )
}

async function hosts(query: QueryOrca, store: Store, signal: AbortSignal): Promise<SyncHost[]> {
  const servers = pairedServers(await query(['environment', 'list'], signal))
  return Promise.all(
    [{ id: 'local', name: '本机' }, ...servers].map(async ({ id, name }) => {
      const pref = await store.get(prefsKey(id))
      return {
        id,
        name,
        ssh: id === 'local' ? '' : record(pref) && text(pref.ssh) ? pref.ssh : validAlias(name) ? name : '',
        target: record(pref) && text(pref.target) ? pref.target : ''
      }
    })
  )
}

async function projects(query: QueryOrca, env: string, signal: AbortSignal): Promise<SyncProject[]> {
  const result = await query(['project', 'setups', '--host', 'local', '--environment', env], signal)
  if (!record(result) || !Array.isArray(result.setups) || result.truncated) throw new Error('无法完整读取来源的项目列表。')
  const rows: SyncProject[] = []
  for (const p of result.setups) {
    if (
      !record(p) ||
      p.hostId !== 'local' ||
      (p.executionHostId && p.executionHostId !== 'local') ||
      p.setupState !== 'ready' ||
      !text(p.repoId) ||
      !absolute(p.path) ||
      (p.kind !== 'git' && p.kind !== 'folder')
    )
      continue
    if (p.path.endsWith('/orca-sync/.orca-connection-check')) continue
    rows.push({
      id: p.repoId,
      path: p.path,
      name: text(p.displayName) ? p.displayName : p.path.split('/').pop()!,
      kind: p.kind
    })
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path))
}

async function showWorktree(query: QueryOrca, env: string, selector: string, signal: AbortSignal) {
  const result = await query(['worktree', 'show', '--worktree', selector, '--environment', env], signal)
  const w = record(result) && result.worktree
  if (
    !record(w) ||
    w.hostId !== 'local' ||
    !absolute(w.path) ||
    !text(w.id) ||
    !text(w.repoId) ||
    !record(w.address) ||
    w.address.environment !== env ||
    !text(w.address.worktree)
  ) {
    throw new Error('Orca 未能确认工作区所在的机器和路径。')
  }
  return { id: w.id, path: w.path, repo: w.repoId, selector: w.address.worktree }
}

export function transcript(answer: unknown, id: string, agent: string, kind: string, env: string) {
  if (
    !record(answer) ||
    answer.orcaSessionId !== id ||
    answer.agent !== agent ||
    answer.kind !== kind ||
    !Array.isArray(answer.entries)
  ) {
    throw new Error('Orca 返回的会话记录与来源不符。')
  }
  const notes = []
  if (answer.limited) notes.push('Orca 只提供了最近 100 条记录。')
  if (answer.entries.some((e) => record(e) && (e.truncated || e.textTruncated))) notes.push('部分消息正文已被 Orca 截断。')
  if (answer.state === 'working') notes.push('来源还有进行中的回复，本次记录截至同步时刻。')
  const messages = answer.entries.filter(record).filter((e) => e.kind === 'message' && typeof e.text === 'string')
  if (!messages.length) throw new Error('来源没有可读的对话正文。请等待第一条消息后重试。')
  const body = messages
    .map((e) => `### ${e.role === 'user' ? '用户' : e.role === 'assistant' ? '助手' : '消息'}\n\n${e.text}`)
    .join('\n\n')
  return {
    history: `\n## ${env} · ${id}\n\n${notes.length ? notes.join('') + '\n\n' : ''}${body}\n`,
    notice: notes.join('')
  }
}

async function sessionSource(
  query: QueryOrca,
  env: string,
  summary: Summary,
  ws: Workspace | undefined,
  signal: AbortSignal
) {
  if (
    !safeId(summary.agent) ||
    !safeId(summary.sessionId) ||
    !summary.workspaceId ||
    chatEnvironment(summary) !== env ||
    (summary.remoteChat ? summary.remoteChat.sourceHostId !== 'local' : !ws)
  )
    throw new Error('这条会话缺少可核实的来源工作区。')
  const selector = ws && !summary.remoteChat ? ws.id : summary.workspaceId
  const workspace = await showWorktree(
    query,
    env,
    /^(identity:|folder:|id:)/.test(selector) ? selector : `id:${selector}`,
    signal
  )
  if (
    summary.remoteChat
      ? summary.workspaceId !== workspace.id
      : !ws || ws.path !== workspace.path || !ownsWorkspace(ws, workspace.id)
  ) {
    throw new Error('会话所属工作区已变化，请刷新后选择。')
  }
  let id = summary.sessionId
  const locate = (candidate: string) => query(['agent', 'show', candidate, '--environment', env], signal)
  let location
  let indexed = false
  try {
    location = await locate(id)
  } catch (e) {
    if (summary.remoteChat) throw e
    if (
      record(e) &&
      e.code === 'agent_provider_id' &&
      Array.isArray(e.addresses) &&
      e.addresses.length === 1 &&
      safeId(e.addresses[0])
    ) {
      id = e.addresses[0]
    } else {
      const origin = await indexedOrigin(query, summary, ws!, signal)
      if (origin?.kind !== 'chat' || !origin.workspaceConfirmed || !safeId(origin.chatId))
        throw new Error('无法将历史记录对应到唯一的 Orca 会话 ID。')
      id = origin.chatId
      indexed = true
    }
    location = await locate('orca_session_id:' + id)
  }
  if (
    !record(location) ||
    location.orcaSessionId !== id ||
    !['chat', 'terminal'].includes(String(location.kind)) ||
    !Array.isArray(location.places) ||
    (summary.remoteChat && location.kind !== 'chat') ||
    location.places.some(
      (p) =>
        !record(p) ||
        p.orcaSessionId !== id ||
        p.agent !== summary.agent ||
        p.hostId !== 'local' ||
        p.worktreeId !== workspace.id ||
        p.kind !== location.kind
    )
  )
    throw new Error('会话位置或 Agent 与记录不符。')
  if (!location.places.length && !indexed && !summary.remoteChat) {
    const origin = await indexedOrigin(query, summary, ws!, signal)
    if (origin?.kind !== 'chat' || origin.chatId !== id || !origin.workspaceConfirmed)
      throw new Error('请先在原工作区打开这条会话，再同步。')
  }
  const read = await query(['agent', 'read', 'orca_session_id:' + id, '--limit', '100', '--environment', env], signal)
  return {
    path: workspace.path,
    kind: 'auto',
    agent: summary.agent,
    id,
    ...transcript(read, id, summary.agent, String(location.kind), env)
  }
}

async function registerCopy(query: QueryOrca, env: string, path: string, kind: string, signal: AbortSignal) {
  const list = await projects(query, env, signal)
  const matches = list.filter((p) => p.path === path)
  let id = matches[0]?.id
  if (matches.length > 1 || (id && matches[0].kind !== kind)) throw new Error('目标路径已有不同的 Orca 项目。')
  if (!id) {
    const reply = await query(['repo', 'add', '--path', path, '--kind', kind, '--environment', env], signal)
    const repo = record(reply) && reply.repo
    if (!record(repo) || !text(repo.id) || repo.path !== path || repo.kind !== kind)
      throw new Error('目标 Orca 未确认注册项目。')
    id = repo.id
  }
  const workspace = await showWorktree(query, env, `id:${id}::${path}`, signal)
  if (workspace.path !== path || workspace.repo !== id) throw new Error('目标工作区与传输副本不一致。')
  return workspace
}

async function continueChat(
  query: QueryOrca,
  store: Store,
  env: string,
  workspace: Awaited<ReturnType<typeof registerCopy>>,
  agent: string,
  copyKey: string,
  signal: AbortSignal
) {
  const key = 'transfer.chat.' + identity(env, copyKey)
  const prompt = `请阅读工作区中的 .orca-handoff/conversation.md，从最后一段接续原对话。继续用户已明确要求且尚未完成的工作。如果工作已完成或需要用户决定，请简要说明进度并等待。交接编号 ${copyKey}。`
  let existing = await store.get(key)
  if (record(existing) && safeId(existing.chatId)) {
    const previous = existing.chatId
    try {
      const shown = await query(['agent', 'show', 'orca_session_id:' + previous, '--environment', env], signal)
      if (
        !record(shown) ||
        shown.kind !== 'chat' ||
        shown.orcaSessionId !== previous ||
        !Array.isArray(shown.places) ||
        shown.places.some((p) => !record(p) || p.hostId !== 'local' || p.worktreeId !== workspace.id || p.agent !== agent)
      ) {
        throw new Error('已保存的接续会话位置发生变化，请在目标工作区核对。')
      }
      return previous
    } catch (e) {
      if (!record(e) || e.code !== 'agent_unknown') throw e
      await store.delete(key)
      existing = null
    }
  }
  const save = async (id: string) => {
    await store.set(key, { chatId: id })
    return id
  }
  let retry: string | undefined
  if (existing !== null) {
    const reply = await query(['agent', 'list', '--environment', env], signal)
    const found = []
    if (record(reply) && Array.isArray(reply.agents)) {
      for (const row of reply.agents) {
        if (
          !record(row) ||
          row.kind !== 'chat' ||
          row.agent !== agent ||
          row.hostId !== 'local' ||
          row.worktreeId !== workspace.id ||
          !safeId(row.orcaSessionId)
        )
          continue
        const read = await query(
          ['agent', 'read', 'orca_session_id:' + row.orcaSessionId, '--limit', '100', '--environment', env],
          signal
        )
        const sent = record(existing) && text(existing.prompt) ? existing.prompt : prompt
        if (
          record(read) &&
          read.orcaSessionId === row.orcaSessionId &&
          Array.isArray(read.entries) &&
          read.entries.some((e) => record(e) && e.role === 'user' && e.text === sent)
        )
          found.push(row.orcaSessionId)
      }
    }
    if (found.length === 1) return save(found[0])
    if (found.length || !record(existing) || !safeId(existing.operationId))
      throw new Error('上次启动已提交，尚无法唯一确认接续 Chat。请在目标工作区核对后再试。')
    retry = existing.operationId
  } else {
    const available = await query(['agent', 'installed', '--worktree', workspace.selector, '--environment', env], signal)
    if (!record(available) || !Array.isArray(available.agents) || !available.agents.some((a) => record(a) && a.id === agent))
      throw new Error(`请先在目标工作区配置 ${agent}，然后重试。`)
    await store.set(key, { pending: true, prompt })
  }
  const sent = record(existing) && text(existing.prompt) ? existing.prompt : prompt
  let launch
  try {
    launch = await query(
      [
        'agent',
        'launch',
        '--agent',
        agent,
        '--surface',
        'chat',
        '--worktree',
        workspace.selector,
        '--prompt',
        sent,
        '--environment',
        env,
        ...(retry ? ['--retry-launch', retry] : [])
      ],
      signal
    )
  } catch (error) {
    if (record(error) && safeId(error.operationId)) await store.set(key, { operationId: error.operationId, prompt: sent })
    else if (
      !retry &&
      record(error) &&
      ['invalid_argument', 'capability_denied', 'worktree_not_found'].includes(String(error.code))
    )
      await store.delete(key)
    throw error
  }
  if (record(launch) && safeId(launch.operationId)) await store.set(key, { operationId: launch.operationId, prompt: sent })
  if (record(launch) && record(launch.outcome) && launch.outcome.kind === 'terminal') {
    throw new Error('目标按终端方式启动了 Agent，请在目标工作区查看。接续 Chat 需要该 Agent 支持原生 Chat。')
  }
  if (
    !record(launch) ||
    launch.worktreeId !== workspace.id ||
    !record(launch.outcome) ||
    launch.outcome.kind !== 'structured' ||
    !safeId(launch.outcome.sessionId) ||
    !record(launch.prompt) ||
    launch.prompt.outcome !== 'journaled'
  ) {
    throw new Error('目标尚未确认新 Chat 和交接消息，请检查目标工作区后重试。')
  }
  return save(launch.outcome.sessionId)
}

async function checkServer(query: QueryOrca, env: string, alias: string, signal: AbortSignal) {
  const { path, head } = await sshIdentity(alias, signal)
  let reply
  try {
    reply = await query(['repo', 'show', '--repo', 'path:' + path, '--environment', env], signal)
  } catch (e) {
    if (!record(e) || e.code !== 'repo_not_found') throw e
    reply = await query(['repo', 'add', '--path', path, '--kind', 'git', '--environment', env], signal)
  }
  const repo = record(reply) && reply.repo
  if (!record(repo) || !safeId(repo.id) || repo.path !== path || repo.kind !== 'git') throw new Error('无法核对 SSH 主机。')
  let confirmed = false
  for (const delay of [0, 400, 1200, 3000]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
    const check = await query(['worktree', 'show', '--worktree', `id:${repo.id}::${path}`, '--environment', env], signal)
    const tree = record(check) && check.worktree
    if (
      record(tree) &&
      tree.hostId === 'local' &&
      tree.repoId === repo.id &&
      tree.path === path &&
      tree.head === head &&
      record(tree.address) &&
      tree.address.environment === env
    ) {
      confirmed = true
      break
    }
  }
  if (!confirmed) {
    throw new Error(`SSH「${alias}」和所选 Orca 服务器的文件系统不一致，请更正 SSH 别名。`)
  }
  if (!repo.hiddenAt)
    await query(['repo', 'hide', '--repo', 'id:' + repo.id, '--host', 'local', '--environment', env], signal)
}

export function syncHandlers(
  orca: OrcaWorkerApi,
  query: QueryOrca,
  find: Resolve,
  copy = copyProject,
  verify = checkServer
) {
  const store = orca.storage
  let active: SyncStatus | undefined
  let activeRequest: string | undefined
  async function status(): Promise<SyncStatus | null> {
    if (active) return active
    const last = await store.get(jobKey)
    if (active) return active
    if (!record(last) || !text(last.id) || !text(last.message)) return null
    if (last.state !== 'running' && last.state !== 'done' && last.state !== 'failed') return null
    return {
      id: last.id,
      state: last.state === 'running' ? 'failed' : last.state,
      message: last.state === 'running' ? '同步进程已中断。重试会检查已有副本和启动回执。' : last.message,
      ...(last.warning === true ? { warning: true } : {}),
      ...(absolute(last.path) ? { path: last.path } : {}),
      ...(safeId(last.chatId) ? { chatId: last.chatId } : {}),
      ...(validRequest(last.retry) ? { retry: last.retry } : {})
    }
  }
  async function run(input: SyncRequest, job: SyncStatus) {
    const signal = AbortSignal.timeout(30 * 60_000)
    try {
      await store.set(jobKey, { ...job, retry: input })
      const options = await hosts(query, store, signal)
      const source = options.find((h) => h.id === input.source),
        target = options.find((h) => h.id === input.target)
      if (!source || !target || source.id === target.id) throw new Error('请选择两台不同且仍已配对的机器。')
      const ssh = (host: SyncHost, alias: string) => {
        if (host.id === 'local') return null
        if (!validAlias(alias)) throw new Error(`请指定「${host.name}」的 SSH 别名。`)
        return alias
      }
      const from = ssh(source, input.sourceSsh),
        to = ssh(target, input.targetSsh)
      job.message = '正在核对 SSH 与配对服务器的身份…'
      if (from) await verify(query, source.id, from, signal)
      if (to) await verify(query, target.id, to, signal)
      let path: string,
        kind: string,
        history = '',
        notice = '',
        agent = '',
        canonical = ''
      if ('session' in input) {
        const { summary, workspace } = await find(input.session)
        const s = await sessionSource(query, source.id, summary, workspace, signal)
        path = s.path
        kind = s.kind
        history = s.history
        notice = s.notice
        agent = s.agent
        canonical = s.id
      } else {
        const match = (await projects(query, source.id, signal)).filter((p) => p.id === input.project)
        if (match.length !== 1) throw new Error('来源项目已变化，请重新选择。')
        path = match[0].path
        kind = match[0].kind
      }
      job.message = `正在打包「${source.name}」的项目文件…`
      const result = await copy({
        from,
        to,
        path,
        kind,
        origin: identity(source.id, path, canonical),
        history,
        signal,
        onPublish: () => {
          job.message = `正在传输到「${target.name}」并校验文件…`
        }
      })
      job.path = result.path
      job.message = '正在目标 Orca 注册工作区…'
      await store.set(jobKey, { ...job, retry: input }).catch(() => {})
      const workspace = await registerCopy(query, target.id, result.path, result.kind, signal)
      if (agent) {
        job.message = '正在目标工作区接续会话…'
        job.chatId = await continueChat(query, store, target.id, workspace, agent, result.key, signal)
      }
      try {
        await store.set(prefsKey(source.id), { ssh: from ?? '', target: target.id })
        await store.set(prefsKey(target.id), { ssh: to ?? '', target: target.target })
      } catch {
        notice += '本机未能记住 SSH 与目标设置，下次请重新选择。'
      }
      job.state = 'done'
      job.message = `${agent ? '接续 Chat 已就绪' : '项目已同步'} · ${target.name}。${result.reused ? '已复用上次的副本，保留目标上的后续修改。' : ''}${notice}`
      if (notice) job.warning = true
    } catch (e) {
      job.state = 'failed'
      job.retry = input
      job.message = (job.path ? '目标已保留副本。' : '') + (e instanceof Error ? e.message : String(e))
    }
    try {
      await store.set(jobKey, job)
    } catch {
      job.warning = true
      job.message += ' 本机无法保存本次结果。'
    }
    activeRequest = undefined
  }
  orca.panels.handle('sync.options', (_, { signal }) => hosts(query, store, signal))
  orca.panels.handle('sync.projects', async ({ source, search = '', offset = 0 }, { signal }) => {
    if (typeof search !== 'string' || !Number.isSafeInteger(offset) || offset < 0) throw new Error('项目列表页无效。')
    if (!(await hosts(query, store, signal)).some((h) => h.id === source)) throw new Error('来源服务器已解除配对。')
    const list = (await projects(query, source, signal)).filter((p) =>
      (p.name + ' ' + p.path).toLowerCase().includes(search.toLowerCase())
    )
    return { rows: list.slice(offset, offset + 50), total: list.length }
  })
  orca.panels.handle('sync.status', status)
  orca.panels.handle('sync.start', (input) => {
    if (!validRequest(input)) throw new Error('请选择一个来源项目或会话和目标机器。')
    const request = identity(
      input.source,
      input.target,
      'session' in input ? input.session : null,
      'project' in input ? input.project : null,
      input.sourceSsh,
      input.targetSsh
    )
    if (activeRequest && active) {
      if (activeRequest === request) return { ...active }
      throw new Error('已有同步正在进行，请等待完成。')
    }
    const job: SyncStatus = { id: crypto.randomUUID(), state: 'running', message: '正在核实来源与目标…' }
    active = job
    activeRequest = request
    void run(input, job)
    return { ...job }
  })
}
