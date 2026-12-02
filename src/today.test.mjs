import { test } from 'node:test'
import { assert, mockHost, mount, mountWorker } from 'orca/testing'
import { history, hostResults, sampleWorkspaces } from './fixtures'
import * as panel from './panel'
import activate from './worker'

// These local dates also exercise 23- and 25-hour days when run in America/New_York.
for (const [month, date] of [[3, 8], [11, 1]]) {
  test(`Today rolls over at local midnight on ${month}/${date} and stops refreshing after close`, async (t) => {
    const midnight = (offset) => new Date(2026, month - 1, date + offset).getTime()
    const start = midnight(0), end = midnight(1)
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start - 1 })
    const entries = [
      ['昨天置顶', start - 1], ['凌晨继续', start], ['当天最后一毫秒', end - 1],
      ['明日会话', end], ['时间未知', 0], ['已经归档', start]
    ].map(([title, updatedAt], i) => ({ ...history(i + 1, title), createdAt: midnight(-2), updatedAt }))
    const worker = await mountWorker({ default: (api) => activate(api, async () => ({ environments: [] }), null) },
      { host: mockHost({ results: hostResults(entries, sampleWorkspaces, {}) }) })
    const { rows } = await worker.request('sessions.load')
    for (const [title, field] of [['昨天置顶', 'pinned'], ['已经归档', 'archived']]) {
      await worker.request('session.edit', { key: rows.find((row) => row.title === title).key, edit: { field, value: true } })
    }
    let syncs = 0
    const view = await mount(panel, { host: mockHost({ requests: {
      'sessions.load': () => worker.request('sessions.load'),
      'sessions.remote': () => { syncs++; return null }
    } }) })
    const visible = () => entries.filter(({ title }) => view.find({ label: `整理「${title}」` })).map((s) => s.title)
    await view.select({ label: '会话范围' }, 'today')
    assert.deepEqual(visible(), ['昨天置顶'])
    t.mock.timers.tick(1)
    await view.settled()
    assert.deepEqual(visible(), ['凌晨继续', '当天最后一毫秒'])
    assert.equal(view.find({ label: '已置顶 · 1' }), null)
    t.mock.timers.tick(end - start)
    await view.settled()
    assert.deepEqual(visible(), ['明日会话'])
    assert.equal(syncs, 3)
    await view.unmount()
    t.mock.timers.tick(midnight(2) - end)
    assert.equal(syncs, 3)
    await worker.deactivate()
  })
}
