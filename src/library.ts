import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { sessionKey } from './identity.mjs'
import { ALIAS_LIMIT, DEFAULT_LABELS, type Edit, type Labels, type Saved, type Summary } from './model'

const PREFIX = 'library.v1.'
type Store = OrcaWorkerApi['storage']

function isShard(value: JsonValue): value is Record<string, JsonValue> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isSaved(value: unknown): value is Saved {
  if (typeof value !== 'object' || !value) return false
  const { summary, labels } = value as Partial<Saved>
  if (!summary || !labels) return false
  const nullable = (v: unknown) => v === null || typeof v === 'string'
  const remote = summary.remoteChat
  return typeof summary.sessionId === 'string' && !!summary.sessionId && typeof summary.hostId === 'string' &&
    (remote === undefined ? typeof summary.agent === 'string' && !!summary.agent :
      remote && summary.hostId.startsWith('runtime:') && typeof remote.serverName === 'string' &&
      typeof remote.workspaceName === 'string' && (remote.sourceHostId === undefined || typeof remote.sourceHostId === 'string') &&
      nullable(summary.agent)) &&
    typeof summary.title === 'string' && typeof summary.projectId === 'string' &&
    typeof summary.projectName === 'string' && Number.isFinite(summary.updatedAt) &&
    nullable(summary.workspaceId) && nullable(summary.branch) &&
    (labels.originalTitle === undefined || typeof labels.originalTitle === 'string') &&
    (labels.clearedTitle === undefined || typeof labels.clearedTitle === 'string') &&
    typeof labels.alias === 'string' && typeof labels.pinned === 'boolean' && typeof labels.archived === 'boolean'
}

function labelsOf(saved?: Saved): Labels {
  const labels = saved?.labels ?? DEFAULT_LABELS
  // Before native renaming, the stored summary beside an alias held its original title.
  return saved && labels.alias && !labels.originalTitle ? { ...labels, originalTitle: saved.summary.title } : { ...labels }
}

async function readLibrary(store: Store) {
  const records = new Map<string, Saved>()
  let complete = true
  let keys: string[]
  try { keys = await store.keys() }
  catch { return { records, complete: false } }
  const results = await Promise.allSettled(keys.filter((key) => key.startsWith(PREFIX)).map(async (shard) => {
    const entries = await store.get(shard)
    if (!isShard(entries)) { complete = false; return }
    for (const [key, value] of Object.entries(entries)) {
      if (!isSaved(value) || shard !== PREFIX + key[0] || sessionKey(value.summary) !== key) {
        complete = false
        continue
      }
      records.set(key, { summary: value.summary, labels: labelsOf(value) })
    }
  }))
  return { records, complete: complete && results.every((result) => result.status === 'fulfilled') }
}

export function library(store: Store) {
  let reading: ReturnType<typeof readLibrary> | undefined
  let writing: Promise<unknown> = Promise.resolve()
  function read() {
    if (!reading) {
      const pending = readLibrary(store)
      reading = pending
      void pending.then((result) => {
        if (!result.complete && reading === pending) reading = undefined
      })
    }
    return reading
  }

  function edit(key: string, summary: Summary, change?: Edit): Promise<Labels> {
    const work = writing.then(async () => {
      const shard = PREFIX + key[0]
      const raw = await store.get(shard)
      const entries = raw ?? {}
      // Null can also be an existing, damaged value. Never reconstruct a shard from filtered rows.
      if (!isShard(entries) || (raw === null && (await store.keys()).includes(shard))) {
        throw new Error('这组整理记录暂时无法读取，请刷新后重试。')
      }
      const previous = entries[key]
      if (previous !== undefined && (!isSaved(previous) || sessionKey(previous.summary) !== key)) {
        throw new Error('这条整理记录格式异常，已保留原数据。')
      }
      const labels = labelsOf(previous)
      if (!change) {
        // Remember a restored Chat without racing a rename or overwriting its saved summary.
        if (previous !== undefined) return labels
      } else if (change.field === 'alias' && typeof change.value === 'string') {
        const name = change.value.replace(/\s+/g, ' ').trim()
        if (name.length > ALIAS_LIMIT) throw new Error(`别名最多 ${ALIAS_LIMIT} 个字符。`)
        labels.originalTitle ??= summary.title
        const previousAlias = labels.alias
        labels.alias = name === labels.originalTitle ? '' : name
        if (labels.alias) delete labels.clearedTitle
        else if (summary.title !== labels.originalTitle) labels.clearedTitle = summary.title
        else if (previousAlias) labels.clearedTitle = previousAlias
      } else if ((change.field === 'archived' || change.field === 'pinned') && typeof change.value === 'boolean') {
        labels[change.field] = change.value
      } else {
        throw new Error('无法识别这个整理操作。')
      }
      await store.set(shard, { ...entries, [key]: { summary, labels } })
      reading = undefined
      return labels
    })
    // A failed disk write leaves both the previous record and subsequent edits usable.
    writing = work.catch(() => {})
    return work
  }
  return { read, edit }
}
