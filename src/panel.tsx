import {
  atom, Badge, Box, Button, Callout, Collapsible, EmptyState, env, IconButton, Image, Input, List, ListItem,
  on, plugin, read, RelativeTime, Row, Select, set, Skeleton, Stack, Tab, Tabs, Text, update, type PanelContext
} from 'orca'
import {
  agentIcon, agentLabel, ALIAS_LIMIT, groupSessions, localDay, openLabel, sessionName, stateLabel, type Edit, type Group, type HostOption, type Labels,
  type OpenAction, type OpenResult, type Page, type Section, type Session
} from './model'
import { ProjectSyncButton, SessionSync, setupSync, SyncControls, syncFormOpen } from './sync-panel'

const rows = atom<Session[] | null>(null)
const projectOrder = atom<string[]>([])
let orderRevision = 0
const servers = atom<HostOption[]>([])
const notices = atom<string[]>([])
const error = atom('')
const feedback = atom<(OpenResult & { key?: string }) | null>(null)
const query = atom('')
const allHosts = { value: 'all', label: '全部服务器' }
const hostFilter = atom(allHosts)
const section = atom<Section>('recent')
const today = atom(localDay())
const collapsed = atom<Record<string, boolean>>('closedGroups', {}, { persist: 'plugin' })
const pages = atom<Record<string, number>>({})
const details = atom<string | null>(null)
const draft = atom<string | null>(null)
const busy = atom(false)
const syncingRemote = atom(false)
let panelSignal: AbortSignal
let queuedRefresh: boolean | null = null
let timer: ReturnType<typeof setTimeout> | undefined
let midnight: ReturnType<typeof setTimeout> | undefined
let changesDuringLoad: Map<string, Labels> | undefined

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e)
}

function applyLabels(key: string, labels: Labels) {
  changesDuringLoad?.set(key, labels)
  update(rows, (list) => list?.map((row) => row.key === key ? { ...row, ...labels } : row) ?? null)
}

async function applyPage(first: Page, signal: AbortSignal, revision: number) {
  const all = [...first.rows]
  let page = first
  while (page.next !== null) {
    if (signal.aborted) return
    page = await plugin.request('sessions.page', { offset: page.next, snapshot: page.snapshot }, { signal })
    all.push(...page.rows)
  }
  if (signal.aborted) return
  if (first.projectOrder && revision === orderRevision) set(projectOrder, first.projectOrder)
  set(rows, all.map((row) => ({ ...row, ...changesDuringLoad?.get(row.key) })))
  set(notices, first.notices)
  set(servers, first.servers ?? [])
  if (first.restoreFeedback) {
    const { view, ...result } = first.restoreFeedback
    if (view) {
      set(query, view.search)
      set(hostFilter, view.host)
      set(section, view.section)
      set(pages, view.pages)
    }
    set(feedback, result)
  }
}

async function load(withRemote = false) {
  const signal = panelSignal
  if (signal.aborted) return
  const now = Date.now()
  const day = localDay(now)
  if (read(today).start !== day.start || read(today).end !== day.end) set(today, day)
  clearTimeout(midnight)
  midnight = setTimeout(() => void load(true), day.end - now)
  if (changesDuringLoad) { queuedRefresh = withRemote || queuedRefresh === true; return }
  changesDuringLoad = new Map()
  const revision = orderRevision
  try {
    const first = await plugin.request('sessions.load', undefined, { signal, timeoutMs: 90_000 })
    await applyPage(first, signal, revision)
    if (signal.aborted) return
    set(error, '')
    if (withRemote || first.needsRemoteSync) {
      set(syncingRemote, true)
      const result = await plugin.request('sessions.remote', undefined, { signal, timeoutMs: 30_000 })
      if (result) await applyPage(result, signal, revision)
    }
  } catch (e) {
    if (!signal.aborted) set(error, `${read(syncingRemote) ? '无法同步远程会话' : '无法刷新会话'}。${message(e)}`)
  } finally {
    if (!signal.aborted) {
      set(syncingRemote, false)
      changesDuringLoad = undefined
      const queued = queuedRefresh
      queuedRefresh = null
      if (queued !== null) void load(queued)
    }
  }
}

function schedule() {
  if (!timer) timer = setTimeout(() => { timer = undefined; void load() }, 1000)
}

export function setup(ctx: PanelContext) {
  panelSignal = ctx.signal
  const stopSync = setupSync(ctx.signal, () => void load(true))
  ctx.subscriptions.push(
    plugin.on('projects.ordered', ({ order }) => { orderRevision++; set(projectOrder, order) }),
    plugin.on('library.changed', ({ key, labels }) => {
      if (!read(rows)?.some((row) => row.key === key)) schedule()
      applyLabels(key, labels)
    }),
    on('workspace.created', schedule), on('workspace.removed', schedule),
    on('workspace.changed', schedule), on('agent.status.changed', schedule)
  )
  void load(true)
  return () => {
    stopSync()
    clearTimeout(midnight)
    clearTimeout(timer)
    timer = undefined
    changesDuringLoad = undefined
    queuedRefresh = null
  }
}

function closeDetails() {
  set(details, null)
  set(draft, null)
}

function navigate() {
  closeDetails()
  set(pages, {})
  set(feedback, null)
}

async function perform(job: (signal: AbortSignal) => Promise<void>, onError?: (e: unknown) => void) {
  const signal = panelSignal
  if (signal.aborted || read(busy)) return
  set(busy, true)
  set(feedback, null)
  try { await job(signal) }
  catch (e) {
    if (signal.aborted) return
    if (onError) onError(e)
    else set(feedback, { message: `操作未完成。${message(e)}` })
  }
  finally { if (!signal.aborted) set(busy, false) }
}

function edit(row: Session, change: Edit) {
  return perform(async (signal) => {
    const { sync, ...labels } = await plugin.request('session.edit', { key: row.key, edit: change }, { signal, timeoutMs: 90_000 })
    if (signal.aborted) return
    applyLabels(row.key, labels)
    closeDetails()
    if (sync) {
      set(feedback, sync)
      if (!sync.warning) void load(!!row.remoteChat)
    }
    if (change.field === 'archived') set(feedback, { message: change.value ? '已移入「已归档」。' : '已移回「近期」。' })
  }, (e) => set(feedback, { warning: true, message: `未能保存。${message(e)}` }))
}

function open(row: Session, action: OpenAction) {
  function report(result: OpenResult) {
    set(feedback, { ...result, key: row.key })
    if (result.warning) {
      set(draft, null)
      set(details, row.key)
    }
  }
  return perform(async (signal) => {
    const view = action === 'resume' ? { search: read(query), host: read(hostFilter), section: read(section), pages: read(pages) } : undefined
    const result = await plugin.request('session.open', { key: row.key, action, ...(view ? { view } : {}) }, { signal, timeoutMs: 90_000 })
    if (signal.aborted) return
    report(result)
    schedule()
  }, (e) => {
    const reason = action === 'workspace' ? '未能打开所属工作区' : '未能恢复会话'
    report({ warning: true, message: `${reason}。${message(e)}` })
  })
}

function showDetails(row: Session) {
  const opened = read(details) === row.key
  closeDetails()
  if (!opened) set(details, row.key)
}

function Actions({ row }: { row: Session }) {
  const name = read(draft)
  const disabled = read(busy)
  return (
    <Box background="muted" radius="md" padding="sm" gap="xs">
      {row.alias ? <Text size="xs" muted>{`原标题：${row.originalTitle || row.title}`}</Text> : null}
      {row.remoteChat ? <Text size="sm">{remoteLocation(row)}</Text> : null}
      {row.chatId ? <Text size="xs" muted>{`Orca 会话 ID：${row.chatId}`}</Text> : null}
      {name !== null ? (
        <Stack gap="xs">
          <Input label="会话别名" placeholder="留空使用原标题" maxLength={ALIAS_LIMIT} value={name}
            disabled={disabled} onChange={(value) => set(draft, value)}
            onSubmit={(value) => void edit(row, { field: 'alias', value })} />
          <Row gap="xs" wrap>
            <Button size="sm" disabled={disabled} onPress={() => edit(row, { field: 'alias', value: name })}>保存</Button>
            <Button size="sm" variant="ghost" disabled={disabled} onPress={() => set(draft, null)}>取消</Button>
          </Row>
        </Stack>
      ) : (
        <Stack gap="xs">
          {row.canOrganize ? (
            <Row gap="xs" wrap>
              <Button size="sm" variant="outline" disabled={disabled} onPress={() => set(draft, row.alias)}>改名</Button>
              <Button size="sm" variant="outline" disabled={disabled}
                onPress={() => edit(row, { field: 'pinned', value: !row.pinned })}>{row.pinned ? '取消置顶' : '置顶'}</Button>
              <Button size="sm" variant="outline" disabled={disabled}
                onPress={() => edit(row, { field: 'archived', value: !row.archived })}>{row.archived ? '移回近期' : '归档'}</Button>
            </Row>
          ) : <Text size="xs" muted>终端报告会话 ID 后即可整理。</Text>}
          <Row gap="xs" wrap>
            {row.action ? (
              <Button size="sm" variant="outline" disabled={disabled} onPress={() => open(row, 'resume')}>{openLabel.resume}</Button>
            ) : null}
            {row.canOpenWorkspace ? (
              <Button size="sm" variant="ghost" icon="folder" disabled={disabled} onPress={() => open(row, 'workspace')}>{openLabel.workspace}</Button>
            ) : row.remoteChat ? null : <Text size="xs" muted>Orca 当前没有关联的工作区。</Text>}
          </Row>
          <SessionSync row={row} disabled={disabled} />
        </Stack>
      )}
    </Box>
  )
}

function remoteLocation(row: Session) {
  const remote = row.remoteChat!
  const host = remote.sourceHostId && remote.sourceHostId !== 'local' ? ` → 主机「${remote.sourceHostId}」` : ''
  const workspace = remote.workspaceName ? ` → 工作区「${remote.workspaceName}」` : ''
  const prefix = row.state === 'history' || row.state === 'unknown' ? '上次位置' : '对话位置'
  return `${prefix}：服务器「${remote.serverName}」${host}${workspace} → 对话「${row.title}」。`
}

function SessionLine({ row, pinnedGroup }: { row: Session; pinnedGroup: boolean }) {
  const title = sessionName(row)
  const status = read(feedback)
  const location = row.surface === 'chat' ? '对话' : row.surface === 'terminal' ? '终端' : null
  const subtitle = [
    row.state === 'history' ? (row.remoteChat ? '历史' : null) : stateLabel[row.state], location,
    pinnedGroup ? row.projectName : null, row.remoteChat?.workspaceName || row.branch
  ].filter(Boolean).join(' · ')
  return (
    <Stack gap="xs">
      <Box direction="row" align="center" gap="none">
        <Box grow minWidth={0}>
          <List>
            <ListItem disabled={read(busy)}
              onPress={() => row.action ? open(row, row.action) : showDetails(row)}>
              <Row gap="xs">
                <Box width={14} height={14} shrink={false}>
                  <Image src={agentIcon(row.agent, env.theme.colorScheme)} alt={agentLabel(row.agent).slice(0, 1024)} />
                </Box>
                <Text size="sm" truncate>{title}</Text>
              </Row>
              <Row gap="xs" wrap>
                {row.archived && read(query).trim() ? <Badge>已归档</Badge> : null}
                {subtitle ? <Text size="xs" muted truncate>{subtitle}</Text> : null}
                {row.updatedAt > 0 ? <Text size="xs" muted><RelativeTime at={row.updatedAt} format="short" /></Text> : null}
              </Row>
            </ListItem>
          </List>
        </Box>
        <IconButton icon="more" variant="ghost" size="sm" label={`整理「${title}」`}
          disabled={read(busy)} onPress={() => showDetails(row)} />
      </Box>
      {status?.key === row.key ? (
        <Callout tone={status.warning ? 'warning' : 'success'}>
          <Text size="sm">{status.message}</Text>
        </Callout>
      ) : null}
      {read(details) === row.key ? <Actions row={row} /> : null}
    </Stack>
  )
}

function pageOf(key: string, total: number, size: number) {
  const count = Math.ceil(total / size)
  const index = Math.max(0, Math.min(read(pages)[key] ?? 0, count - 1))
  function go(next: number) {
    closeDetails()
    update(pages, (previous) => ({ ...previous, [key]: next }))
  }
  return {
    start: index * size, end: (index + 1) * size,
    controls: count > 1 ? (
      <Row gap="xs" justify="center">
        <Button variant="ghost" size="sm" disabled={index === 0} onPress={() => go(index - 1)}>上一页</Button>
        <Text size="xs" muted>{`${index + 1} / ${count}`}</Text>
        <Button variant="ghost" size="sm" disabled={index + 1 >= count} onPress={() => go(index + 1)}>下一页</Button>
      </Row>
    ) : null
  }
}

function Project({ group, searching }: { group: Group; searching: boolean }) {
  const title = `${group.name} · ${group.rows.length}`
  const expanded = searching || !read(collapsed)[group.key]
  const page = pageOf(group.key, group.rows.length, 6)
  const list = expanded ? (
    <Stack gap="none">
      {group.rows.slice(page.start, page.end).map((row) => <SessionLine key={row.key} row={row} pinnedGroup={group.key === 'pinned'} />)}
      {page.controls}
    </Stack>
  ) : null
  if (searching) return <Stack gap="xs"><Text size="sm" weight="semibold">{title}</Text>{list}</Stack>
  return (
    <Collapsible title={title} open={expanded} onChange={(value) => update(collapsed, (old) => ({ ...old, [group.key]: !value }))}>
      {list}
    </Collapsible>
  )
}

function Results({ list }: { list: Session[] }) {
  const search = read(query)
  const searching = !!search.trim()
  const groups = groupSessions(list, read(section), search, read(projectOrder), read(today))
  if (!groups.length) {
    if (searching) return <EmptyState icon="search" title="没有找到会话" description="试试会话名、Agent、项目或服务器。" />
    if (read(section) === 'archive') return <EmptyState icon="folder" title="还没有已归档的会话" description="在会话旁的“…”中选择「归档」。" />
    if (read(section) === 'today') return <EmptyState icon="agent" title={read(hostFilter).value === allHosts.value ? '今天还没有会话活动' : '这台机器今天还没有会话活动'} />
    if (read(hostFilter).value !== allHosts.value) return <EmptyState icon="agent" title="这台机器没有近期会话" />
    return <EmptyState icon="agent" title="近期没有会话" description="启动一个 Agent，或在 Orca 设置中开启 Agent Session History。" />
  }
  const page = pageOf('groups', groups.length, 10)
  return (
    <Stack gap="sm">
      {groups.slice(page.start, page.end).map((group) => <Project key={group.key} group={group} searching={searching} />)}
      {page.controls}
    </Stack>
  )
}

export default function Panel() {
  if (syncFormOpen()) return <SyncControls />
  const list = read(rows)
  const search = read(query)
  const tab = read(section)
  const status = read(feedback)
  const selected = read(hostFilter)
  const hosts = new Map<string, string>([['local', '本机']])
  for (const row of list ?? []) {
    if (row.remoteChat || !hosts.has(row.hostId)) hosts.set(row.hostId, row.remoteChat?.serverName ?? row.hostId)
  }
  for (const { value, label } of read(servers)) hosts.set(value, label)
  if (selected.value !== allHosts.value && !hosts.has(selected.value)) hosts.set(selected.value, selected.label)
  const options = [allHosts, ...Array.from(hosts, ([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label))]
  const result = list ? <Results list={selected.value === allHosts.value ? list : list.filter((row) => row.hostId === selected.value)} /> : null
  return (
    <Stack gap="sm">
      <Box direction="row" align="center" gap="xs">
        <Box grow minWidth={0}><Input type="search" label="搜索所有会话" labelHidden placeholder="搜索会话或 Agent"
          value={search} onChange={(value) => { navigate(); set(query, value) }} /></Box>
        <ProjectSyncButton />
        <Button size="sm" variant="ghost" disabled={read(busy)} onPress={() => perform(async (signal) => {
          await plugin.request('organizer.panel', { id: 'project-order' }, { signal })
        })}>排序</Button>
        <IconButton icon="refresh" label="刷新会话" size="sm" variant="ghost" onPress={() => load(true)} />
      </Box>
      <SyncControls />
      {hosts.size > 1 || selected.value !== allHosts.value ? (
        <Select label="按服务器筛选" labelHidden value={selected.value} options={options} onChange={(value) => {
          navigate()
          set(hostFilter, options.find((option) => option.value === value) ?? allHosts)
        }} />
      ) : null}
      {read(syncingRemote) ? <Text size="xs" muted>正在同步远程会话…</Text> : null}
      {read(error) ? <Callout tone="danger"><Text size="sm">{read(error)}</Text></Callout> : null}
      {status && !status.key ? <Callout tone={status.warning ? 'warning' : 'success'}><Text size="sm">{status.message}</Text></Callout> : null}
      {!list ? (read(error) ? null : <Skeleton lines={4} label="正在读取会话" />) :
        search.trim() ? (
          <Stack gap="sm">
            <Text size="xs" muted>搜索范围包括近期和已归档会话</Text>
            {result}
          </Stack>
        ) : (
          <Tabs label="会话范围" value={tab} onChange={(value) => {
            if (value === 'recent' || value === 'today' || value === 'archive') { navigate(); set(section, value) }
          }}>
            <Tab value="recent" label="近期">{tab === 'recent' ? result : null}</Tab>
            <Tab value="today" label="当日">{tab === 'today' ? result : null}</Tab>
            <Tab value="archive" label="已归档">{tab === 'archive' ? result : null}</Tab>
          </Tabs>
        )}
      {read(notices).map((note) => <Text key={note} size="xs" muted>{note}</Text>)}
    </Stack>
  )
}
