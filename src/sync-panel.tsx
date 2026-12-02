import { atom, Box, Button, Callout, Input, plugin, read, Row, Select, set, Stack, Text } from 'orca'
import type { Session, SyncHost, SyncProject, SyncRequest, SyncStatus } from './model'

type Form = {
  session?: string
  title: string
  source: string
  target: string
  project: string
  aliases: Record<string, string>
}
const machines = atom<SyncHost[]>([])
const form = atom<Form | null>(null)
const available = atom<SyncProject[]>([])
const search = atom(''),
  offset = atom(0),
  total = atom(0)
const status = atom<SyncStatus | null>(null),
  error = atom(''),
  loading = atom(false),
  submitting = atom(false)
const dismissed = atom('dismissedSync', '', { persist: 'plugin' })
let panel: AbortSignal,
  generation = 0,
  pollRevision = 0,
  timer: ReturnType<typeof setTimeout> | undefined
let refreshSessions: () => void
let projectRead: AbortController | undefined

function report(e: unknown) {
  set(error, e instanceof Error ? e.message : String(e))
}
function updateStatus(value: SyncStatus | null, signal: AbortSignal) {
  if (signal.aborted || panel !== signal) return
  clearTimeout(timer)
  const previous = read(status)
  set(status, value)
  if (value?.state === 'done' && previous?.state === 'running') {
    void options(signal).catch(() => {})
    refreshSessions()
  }
  if (value?.state === 'running') timer = setTimeout(() => void poll(signal), 900)
}
async function poll(signal: AbortSignal) {
  const revision = ++pollRevision
  try {
    const value = await plugin.request('sync.status', undefined, { signal })
    if (revision === pollRevision) updateStatus(value, signal)
  } catch (e) {
    if (!signal.aborted && read(status)?.state === 'running') {
      report(e)
      timer = setTimeout(() => void poll(signal), 2200)
    }
  }
}
async function options(signal: AbortSignal) {
  const hosts = await plugin.request('sync.options', undefined, { signal })
  if (!signal.aborted) set(machines, hosts)
  return hosts
}
export function setupSync(signal: AbortSignal, refresh: () => void) {
  panel = signal
  refreshSessions = refresh
  void options(signal).catch(() => {})
  void poll(signal)
  return () => {
    clearTimeout(timer)
    projectRead?.abort()
    generation++
  }
}
function patch(fields: Partial<Form>) {
  const previous = read(form)
  if (previous) set(form, { ...previous, ...fields })
}
async function fetchProjects(source: string, term = '', start = 0) {
  projectRead?.abort()
  projectRead = new AbortController()
  const signal = AbortSignal.any([panel, projectRead.signal]),
    seq = ++generation
  set(search, term)
  set(offset, start)
  set(total, 0)
  set(available, [])
  patch({ project: '' })
  set(loading, true)
  set(error, '')
  try {
    const result = await plugin.request('sync.projects', { source, offset: start, search: term }, { signal })
    if (!signal.aborted && generation === seq) {
      set(available, result.rows)
      set(total, result.total)
    }
  } catch (e) {
    if (!signal.aborted && generation === seq) report(e)
  } finally {
    if (!signal.aborted && generation === seq) set(loading, false)
  }
}
function sourceOf(row: Session) {
  return row.remoteChat ? row.hostId.slice('runtime:'.length) : row.hostId
}
async function openForm(row?: Session) {
  const signal = panel,
    seq = ++generation
  set(loading, true)
  set(error, '')
  try {
    const hosts = await options(signal)
    if (signal.aborted || seq !== generation) return
    const source = row ? sourceOf(row) : 'local'
    const own = hosts.find((h) => h.id === source)
    if (!own) throw new Error('原服务器已解除配对。')
    const target = hosts.some((h) => h.id !== source && h.id === own.target)
      ? own.target
      : (hosts.find((h) => h.id !== source)?.id ?? '')
    const last = read(status)
    if (last && last.state !== 'running') set(dismissed, last.id)
    set(form, {
      session: row?.key,
      title: row ? row.alias || row.title : '同步项目',
      source,
      target,
      project: '',
      aliases: Object.fromEntries(hosts.map((h) => [h.id, h.ssh]))
    })
    set(loading, false)
    if (!row) await fetchProjects(source)
  } catch (e) {
    if (!signal.aborted && generation === seq) {
      set(loading, false)
      report(e)
    }
  }
}
function closeForm() {
  generation++
  projectRead?.abort()
  set(form, null)
  set(loading, false)
  set(error, '')
}
export function syncFormOpen() {
  return !!read(form)
}
async function submit(input: SyncRequest) {
  const signal = panel
  if (read(submitting) || read(status)?.state === 'running') return
  set(submitting, true)
  set(error, '')
  try {
    const job = await plugin.request('sync.start', input, { signal })
    if (signal.aborted) return
    pollRevision++
    closeForm()
    updateStatus(job, signal)
  } catch (e) {
    if (!signal.aborted) report(e)
  } finally {
    if (!signal.aborted) set(submitting, false)
  }
}
export function SessionSync({ row, disabled }: { row: Session; disabled: boolean }) {
  if (
    !row.canOrganize ||
    (row.remoteChat ? row.remoteChat.sourceHostId !== 'local' : row.hostId !== 'local' || !row.canOpenWorkspace)
  )
    return null
  const hosts = read(machines),
    own = hosts.find((h) => h.id === sourceOf(row)),
    target = hosts.find((h) => h.id === own?.target && h.id !== own?.id)
  const locked = disabled || read(submitting) || read(loading) || read(status)?.state === 'running'
  return (
    <Row gap="xs" wrap>
      {own && target ? (
        <Button
          size="sm"
          variant="outline"
          disabled={locked}
          onPress={() =>
            submit({ source: own.id, target: target.id, sourceSsh: own.ssh, targetSsh: target.ssh, session: row.key })
          }
        >{`在${target.id === 'local' ? '本机' : '「' + target.name + '」'}继续`}</Button>
      ) : null}
      <Button size="sm" variant="ghost" disabled={locked} onPress={() => openForm(row)}>
        {target ? '更换目标…' : '在服务器上继续…'}
      </Button>
    </Row>
  )
}
export function ProjectSyncButton() {
  return (
    <Button
      size="sm"
      variant="ghost"
      disabled={read(submitting) || read(loading) || read(status)?.state === 'running'}
      onPress={() => openForm()}
    >
      同步项目…
    </Button>
  )
}
export function SyncControls() {
  const f = read(form),
    hosts = read(machines),
    last = read(status),
    list = read(available)
  const s = last?.id === read(dismissed) ? null : last
  if (!f && !s && !read(loading) && !read(error)) return null
  const hostOptions = (items: SyncHost[]) => items.map((h) => ({ value: h.id, label: h.name }))
  const alias = (id: string, label: string) =>
    id && id !== 'local' && f ? (
      <Input
        label={label}
        value={f.aliases[id] ?? ''}
        maxLength={200}
        onChange={(value) => patch({ aliases: { ...f.aliases, [id]: value } })}
      />
    ) : null
  return (
    <Stack gap="xs">
      {!f && read(loading) ? (
        <Text size="xs" muted>
          正在读取同步目标…
        </Text>
      ) : null}
      {read(error) ? (
        <Callout tone="warning">
          <Text size="sm">{read(error)}</Text>
        </Callout>
      ) : null}
      {s ? (
        <Callout tone={s.state === 'failed' || s.warning ? 'warning' : s.state === 'done' ? 'success' : 'neutral'}>
          <Text size="sm">{s.message}</Text>
          {s.path ? <Text size="xs">{s.path}</Text> : null}
          {s.chatId ? <Text size="xs">{`Orca 会话 ID：${s.chatId}`}</Text> : null}
          {s.state === 'failed' && s.retry ? (
            <Button size="sm" disabled={read(submitting)} onPress={() => submit(s.retry!)}>
              重试同步
            </Button>
          ) : null}
          {s.state !== 'running' ? (
            <Button size="sm" variant="ghost" onPress={() => set(dismissed, s.id)}>
              收起同步结果
            </Button>
          ) : null}
        </Callout>
      ) : null}
      {f ? (
        <Box background="muted" padding="sm" radius="md" gap="xs">
          <Text weight="semibold" size="sm">
            {f.session ? `接续「${f.title}」` : f.title}
          </Text>
          {f.session ? (
            <Text size="xs">{`来源：${hosts.find((h) => h.id === f.source)?.name}`}</Text>
          ) : (
            <Stack gap="xs">
              <Select
                label="来源机器"
                value={f.source}
                options={hostOptions(hosts)}
                onChange={(id) => {
                  const saved = hosts.find((h) => h.id === id)?.target
                  patch({
                    source: id,
                    target: hosts.find((h) => h.id !== id && h.id === saved)?.id ?? hosts.find((h) => h.id !== id)?.id ?? ''
                  })
                  void fetchProjects(id)
                }}
              />
              <Input
                type="search"
                label="查找来源项目"
                value={read(search)}
                onChange={(term) => void fetchProjects(f.source, term)}
              />
              <Select
                label="来源项目"
                value={f.project || '@choose'}
                options={[
                  {
                    value: '@choose',
                    disabled: true,
                    label: read(loading) ? '正在读取项目…' : list.length ? '选择项目' : '没有匹配的项目'
                  },
                  ...list.map((p) => ({ value: p.id, label: `${p.name} · ${p.path}`.slice(0, 480) }))
                ]}
                onChange={(id) => patch({ project: id })}
              />
              {read(total) > 50 ? (
                <Row gap="xs">
                  <Button
                    size="sm"
                    disabled={read(offset) === 0}
                    onPress={() => fetchProjects(f.source, read(search), read(offset) - 50)}
                  >
                    上一批项目
                  </Button>
                  <Button
                    size="sm"
                    disabled={read(offset) + 50 >= read(total)}
                    onPress={() => fetchProjects(f.source, read(search), read(offset) + 50)}
                  >
                    下一批项目
                  </Button>
                </Row>
              ) : null}
            </Stack>
          )}
          {alias(f.source, '来源 SSH 别名')}
          {hosts.length > 1 ? (
            <Select
              label="目标机器"
              value={f.target}
              options={hostOptions(hosts.filter((h) => h.id !== f.source))}
              onChange={(target) => patch({ target })}
            />
          ) : (
            <Text size="sm">请先在 Orca 中配对目标服务器。</Text>
          )}
          {alias(f.target, '目标 SSH 别名')}
          <Text size="xs" muted>
            {f.session
              ? '项目和可读的对话记录将传到目标机器，并在那里创建新的 Chat。'
              : '目标将收到独立副本，包含未提交改动和 Git 未忽略的未跟踪文件。'}
          </Text>
          <Row gap="xs" wrap>
            <Button
              size="sm"
              disabled={
                read(loading) ||
                read(submitting) ||
                !f.target ||
                (!f.project && !f.session) ||
                [f.source, f.target].some((id) => id !== 'local' && !f.aliases[id]?.trim())
              }
              onPress={() =>
                submit({
                  source: f.source,
                  target: f.target,
                  sourceSsh: f.aliases[f.source] ?? '',
                  targetSsh: f.aliases[f.target] ?? '',
                  ...(f.session ? { session: f.session } : { project: f.project })
                })
              }
            >
              {f.session ? '同步并接续' : '开始同步'}
            </Button>
            <Button size="sm" variant="ghost" disabled={read(submitting)} onPress={closeForm}>
              取消同步
            </Button>
          </Row>
        </Box>
      ) : null}
    </Stack>
  )
}
