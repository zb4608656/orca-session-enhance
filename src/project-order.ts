import type { OrcaWorkerApi } from 'orca/worker'
import type { ProjectMove, ProjectOption, Session } from './model'

const storageKey = 'projects.order.v1'

export function projectOrdering(orca: OrcaWorkerApi, rows: (refresh: boolean) => Promise<Session[]>) {
  let writing: Promise<unknown> = Promise.resolve()

  async function read(): Promise<string[]> {
    const value = await orca.storage.get(storageKey)
    if (value === null) return []
    if (!Array.isArray(value) || !value.every((key): key is string => typeof key === 'string')) {
      throw new Error('无法读取已保存的项目顺序。')
    }
    return [...new Set(value)]
  }

  async function catalog(refresh: boolean): Promise<ProjectOption[]> {
    const latest = new Map<string, Session>()
    for (const row of await rows(refresh)) {
      const previous = latest.get(row.projectId)
      if (!previous || previous.updatedAt < row.updatedAt) latest.set(row.projectId, row)
    }
    return [...latest.values()].sort((a, b) => b.updatedAt - a.updatedAt || a.projectName.localeCompare(b.projectName) ||
        a.projectId.localeCompare(b.projectId))
      .map((row) => ({ key: row.projectId, name: row.projectName }))
  }

  function change(move: ProjectMove | null) {
    const job = writing.then(async () => {
      const [byActivity, saved] = await Promise.all([catalog(false), read()])
      let order: string[] = []
      if (move !== null) {
        const { key, target, side } = move
        const visible = new Set(byActivity.map((project) => project.key))
        if (!visible.has(key) || !visible.has(target) || (side !== 'before' && side !== 'after')) {
          throw new Error('项目列表已变化，请刷新后重试。')
        }
        if (key === target) return { byActivity, order: saved }
        const current = [...new Set([...saved, ...visible])]
        const shown = current.filter((id) => visible.has(id))
        const from = shown.indexOf(key)
        shown.splice(from, 1)
        const to = shown.indexOf(target) + Number(side === 'after')
        if (from === to) return { byActivity, order: saved }
        shown.splice(to, 0, key)
        // Move only visible projects through their slots. Offline projects retain their ranks.
        let next = 0
        order = current.map((id) => visible.has(id) ? shown[next++] : id)
      }
      if (order.length || saved.length) {
        if (order.length) await orca.storage.set(storageKey, order)
        else await orca.storage.delete(storageKey)
        orca.panels.post('projects.ordered', { order })
      }
      return { byActivity, order }
    })
    writing = job.catch(() => {})
    return job
  }

  const currentOrder = () => writing.then(read)
  orca.panels.handle('projects.list', async () => {
    const [byActivity, order] = await Promise.all([catalog(true), currentOrder()])
    return { byActivity, order }
  })
  orca.panels.handle('projects.move', (move) => {
    if (!move) throw new Error('请选择要移动的项目。')
    return change(move)
  })
  orca.panels.handle('projects.reset', () => change(null))
  return currentOrder
}
