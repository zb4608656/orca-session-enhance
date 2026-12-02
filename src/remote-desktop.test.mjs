import { runInNewContext } from 'node:vm'
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { desktopScript } from './remote-desktop.mjs'

const host = 'runtime:two', workspace = 'repo::/srv/main'
const project = 'project:github:owner/project', checkout = `${project}::setup:repo`
const projectKeys = [checkout, 'repo:repo', project]
const option = key => 'worktree-list-option-' + encodeURIComponent(key)
const header = (key, expanded = false) => ({
  AXRole: 'AXButton', AXTitle: '同名项目', AXDOMIdentifier: option(key), AXExpanded: expanded
})
const row = owner => ({ AXDOMIdentifier: option(`${project}:${owner}|${workspace}`), AXTitle: 'main' })

// Run the shipped JXA against a small accessibility tree. Only the macOS calls are simulated.
function sidebar(visible, otherWindows = [{ AXRole: 'AXHelpTag' }]) {
  let elapsed = 0
  const pressed = []
  const collection = items => ({ count: items.length, firstObject: items[0], objectAtIndex: i => items[i] })
  const list = { AXRole: 'AXList', AXTitle: '工作树', get children() { return visible(elapsed) } }
  const app = { AXWindows: collection([...otherWindows, { AXRole: 'AXWindow', children: [list] }]) }
  const $ = Object.assign(v => v, {
    NSRunningApplication: { runningApplicationsWithBundleIdentifier: () => collection([{ processIdentifier: 1 }]) },
    AXIsProcessTrusted: () => true,
    AXUIElementCreateApplication: () => app,
    AXUIElementCopyAttributeValue(el, key, out) {
      const v = key === 'AXChildren' ? collection(el.children || []) : el[key]
      if (v == null) return -1
      out[0] = typeof v === 'object' ? v : { native: v }
      return 0
    },
    AXUIElementPerformAction(el, action) {
      assert.equal(action, 'AXPress')
      pressed.push(el)
      if (el.AXRole === 'AXButton') el.AXExpanded = !el.AXExpanded
      else el.AXARIACurrent = 'page'
      return 0
    }
  })
  const run = runInNewContext(desktopScript + '\nrun', {
    $, ObjC: { import() {}, bindFunction() {}, unwrap: v => v.native }, Ref: () => [],
    Date: { now: () => elapsed }, delay: seconds => { elapsed += seconds * 1000 }
  })
  return { pressed, select: keys => JSON.parse(run([JSON.stringify({ action: 'workspace', host, workspace, projectKeys: keys })])) }
}

test('a folded checkout expands once, waits for its workspace and selects the same ID on the requested server', () => {
  const group = header(checkout), shared = header(project), unrelated = header('project:other')
  const twin = row('runtime:one'), target = row(host)
  twin.AXARIACurrent = 'page'
  const ui = sidebar(ms => [shared, unrelated, group, twin, ...(group.AXExpanded && ms >= 160 ? [target] : [])])
  assert.equal(ui.select(), 'workspace-hidden')
  assert.deepEqual(ui.pressed, [])
  assert.equal(ui.select(projectKeys), true)
  assert.deepEqual(ui.pressed, [group, target])
  assert.equal(ui.select(), true)
  assert.deepEqual(ui.pressed, [group, target])
})

test('a visible workspace opens directly, and project and repo headers both work when folded', () => {
  const target = row(host)
  const ui = sidebar(() => [target])
  assert.equal(ui.select(), true)
  assert.deepEqual(ui.pressed, [target])
  for (const key of [project, 'repo:repo']) {
    const group = header(key), target = row(host)
    const ui = sidebar(() => group.AXExpanded ? [group, target] : [group])
    assert.equal(ui.select(projectKeys), true)
    assert.deepEqual(ui.pressed, [group, target])
  }
})

test('missing, ambiguous and already expanded headers never toggle a namesake or select a different host', () => {
  const other = row('runtime:one')
  for (const groups of [[header('project:other')], [header(project), header(project)], [header(project, null)]]) {
    const ui = sidebar(() => [...groups, other])
    assert.equal(ui.select(projectKeys), false)
    assert.deepEqual(ui.pressed, [])
  }
  for (const expanded of [true, false]) {
    const group = header(project, expanded)
    const ui = sidebar(() => [group, other])
    assert.equal(ui.select(projectKeys), 'project-without-workspace')
    assert.deepEqual(ui.pressed, expanded ? [] : [group])
  }
})

test('a second actual Orca window still prevents desktop navigation', () => {
  const ui = sidebar(() => [row(host)], [{ AXRole: 'AXWindow' }])
  assert.throws(() => ui.select(), /无法唯一确定 Orca 窗口/)
  assert.deepEqual(ui.pressed, [])
})
