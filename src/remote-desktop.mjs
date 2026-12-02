import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { queryOrca } from './cli.mjs'

const runFile = promisify(execFile)

// Orca's text snapshot omits accessibility identifiers. macOS exposes them on the actual
// workspace option and expanded history row. Pass data to osascript as argv, never as code.
export const desktopScript = String.raw`
ObjC.import('AppKit')
ObjC.import('ApplicationServices')
ObjC.bindFunction('AXUIElementCreateApplication', ['id', ['int']])
ObjC.bindFunction('AXUIElementCopyAttributeValue', ['int', ['id', 'id', 'id*']])
ObjC.bindFunction('AXUIElementPerformAction', ['int', ['id', 'id']])
function attr(el, key) {
  const out = Ref()
  return $.AXUIElementCopyAttributeValue(el, $(key), out) === 0 ? out[0] : null
}
function value(el, key) { const v = attr(el, key); return v ? ObjC.unwrap(v) : null }
function children(el) {
  const list = attr(el, 'AXChildren')
  const result = []
  for (let i = 0; list && i < list.count; i++) result.push(list.objectAtIndex(i))
  return result
}
function find(root, matches, prune, first) {
  const results = [], queue = [root]
  for (let i = 0; i < queue.length; i++) {
    if (queue.length > 6000) throw Error('桌面控件过多。')
    const el = queue[i]
    if (matches(el)) {
      if (first) return [el]
      results.push(el)
    }
    else if (!prune || !prune(el)) queue.push(...children(el))
  }
  return results
}
function only(items) { return items.length === 1 ? items[0] : null }
function press(el) { return $.AXUIElementPerformAction(el, $('AXPress')) === 0 }
function label(el) { return value(el, 'AXTitle') || value(el, 'AXDescription') || '' }
function button(el) { return value(el, 'AXRole') === 'AXButton' }
function skipConversation(el) {
  const role = value(el, 'AXRole')
  return role === 'AXTextArea' || (role === 'AXGroup' && /^(对话|Conversation)$/i.test(label(el)))
}
function run(argv) {
  const p = JSON.parse(argv[0])
  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('com.stablyai.orca')
  if (!$.AXIsProcessTrusted() || Number(apps.count) !== 1) throw Error('请确认 Orca 的辅助功能权限。')
  const app = $.AXUIElementCreateApplication(apps.firstObject.processIdentifier)
  const windows = attr(app, 'AXWindows')
  // macOS includes the button's hover tooltip (AXHelpTag) in AXWindows.
  const win = only(Array.from({ length: windows ? Number(windows.count) : 0 }, (_, i) => windows.objectAtIndex(i))
    .filter(el => value(el, 'AXRole') === 'AXWindow'))
  if (!win) throw Error('无法唯一确定 Orca 窗口。')
  const option = 'worktree-list-option-'
  let list
  function workspace() {
    if (!list || value(list, 'AXRole') !== 'AXList') {
      list = find(win, el => value(el, 'AXRole') === 'AXList' && /^(工作树|Worktrees)$/i.test(label(el)), skipConversation, true)[0]
    }
    const options = find(list || win, el => {
      const id = value(el, 'AXDOMIdentifier') || ''
      if (!id.startsWith(option)) return false
      const key = decodeURIComponent(id.slice(option.length)), split = key.indexOf('|')
      if (split < 0 || key.slice(split + 1) !== p.workspace) return false
      const prefix = key.slice(0, split)
      return prefix === p.host || prefix.endsWith(':' + p.host)
    }, skipConversation)
    return options.find(el => value(el, 'AXARIACurrent') === 'page') || options[0]
  }
  let ws = workspace()
  const current = () => ws && value(ws, 'AXARIACurrent') === 'page'
  if (p.action === 'current') return JSON.stringify(!!current())
  if (p.action === 'workspace') {
    if (!ws && list) {
      if (!p.projectKeys) return JSON.stringify('workspace-hidden')
      const ids = p.projectKeys.map(key => option + encodeURIComponent(key))
      const headers = find(list, el => ids.includes(value(el, 'AXDOMIdentifier')) && button(el), skipConversation)
      // A checkout can have its own header alongside the shared project header.
      const id = ids.find(id => headers.some(el => value(el, 'AXDOMIdentifier') === id))
      const header = only(headers.filter(el => value(el, 'AXDOMIdentifier') === id))
      if (!header) return 'false'
      const expanded = value(header, 'AXExpanded')
      if (expanded !== true && !(expanded === false && press(header))) return 'false'
      const until = Date.now() + 1600
      do {
        delay(0.08)
        ws = workspace()
      } while (!ws && Date.now() < until)
      if (!ws) return JSON.stringify('project-without-workspace')
    }
    if (!current() && ws && press(ws)) {
      const until = Date.now() + 1600
      while (!current() && Date.now() < until) {
        delay(0.08)
        if (!current()) ws = workspace()
      }
    }
    return JSON.stringify(!!current())
  }
  if (!current()) return 'null'
  if (p.action === 'tab') {
    const labels = [p.title + ' 关闭选项卡 ' + p.title, p.title + ' Close tab ' + p.title]
    const tab = only(find(win, el => button(el) && value(el, 'AXRoleDescription') === 'sortable' && labels.includes(label(el)), skipConversation))
    if (!tab) return 'false'
    const active = () => ObjC.deepUnwrap(attr(tab, 'AXDOMClassList') || $([])).includes('bg-tab-active')
    if (!active() && press(tab)) {
      for (let i = 0; i < 12 && !active(); i++) delay(0.08)
    }
    return JSON.stringify(!!current() && active())
  }
  // Locate rows inside the native history panel, excluding the conversation and plugin panels.
  const selector = only(find(win, el => /^(会话历史主机|Session History host)[:：]/i.test(label(el)), skipConversation))
  if (!selector) return 'null'
  const history = attr(selector, 'AXParent')
  const titleBoxes = find(history, el => /^(拖动以在新标签页中恢复|Drag to resume in a new tab)$/i.test(label(el)))
  const prefix = 'ai-vault-session-details-' + (p.host + ':' + p.agent + ':').replace(/[^A-Za-z0-9_-]/g, '-')
  const providerIds = new Set(), actions = []
  for (const box of titleBoxes) {
    if (!children(box).some(el => p.titles.includes(value(el, 'AXValue')))) continue
    const row = attr(box, 'AXParent')
    const toggle = only(children(row).filter(el => button(el) && /会话详情$|session details$/i.test(label(el))))
    if (!toggle) continue
    function detail() {
      return only(children(row).filter(el => (value(el, 'AXDOMIdentifier') || '').startsWith('ai-vault-session-details-')))
    }
    let details = detail()
    const wasOpen = !!details
    if (!details && press(toggle)) {
      for (let i = 0; i < 8 && !(details = detail()); i++) delay(0.05)
    }
    try {
      const id = details && value(details, 'AXDOMIdentifier')
      if (!id || !id.startsWith(prefix)) continue
      // Orca escapes host:agent:providerId:absolutePath for its accessibility identifier.
      const match = /^([\w-]{1,256}?)-(?:-|[A-Za-z]--)/.exec(id.slice(prefix.length))
      if (!match) continue
      providerIds.add(match[1])
      if (p.action !== 'open' || !p.providers.includes(match[1])) continue
      const controls = children(row).filter(el => value(el, 'AXRole') === 'AXGroup' && !value(el, 'AXDOMIdentifier'))
        .flatMap(el => children(el)).filter(el => button(el) && value(el, 'AXEnabled') !== false)
      const jump = only(controls.filter(el => /^(跳转到原始窗格|Jump to Original Pane)$/i.test(label(el))))
      const resume = only(controls.filter(el => /^(在(?:工作树|工作区|文件夹|新标签页)中恢复|Resume in (?:Worktree|Workspace|Folder|New Tab))$/i.test(label(el))))
      // Only a native Chat offers the fork-to-terminal control. Its own resume reopens the Chat.
      const native = find(details, el => button(el) && /^(在新终端中恢复|Resume in New Terminal)$/i.test(label(el))).length > 0
      if (jump || (native && resume)) actions.push(jump || resume)
    } finally {
      if (!wasOpen && details) press(toggle)
    }
  }
  if (p.action === 'providers') return JSON.stringify([...providerIds])
  const action = only(actions)
  return JSON.stringify(!!action && !!current() && press(action))
}
`

export const hasRemoteDesktop = process.platform === 'darwin'

/** @param {object} request @param {AbortSignal} signal @returns {Promise<unknown>} */
export async function remoteDesktop(request, signal) {
  // Orca checks the desktop lock and its computer-use setting before native AX navigation.
  const inventory = await queryOrca(['computer', 'list-windows', '--app', 'Orca'], signal).catch((error) => {
    if (error.code === 'screen_locked') throw new Error('Mac 屏幕已锁定或休眠，解锁后可重试。')
    throw new Error('Orca 无法控制此桌面窗口，请检查桌面控制和辅助功能权限。')
  })
  if (!Array.isArray(inventory?.windows) || inventory.windows.length !== 1) throw new Error('无法唯一确定 Orca 窗口。')
  const { stdout } = await runFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', desktopScript, '--', JSON.stringify(request)],
    { signal, timeout: 8000, maxBuffer: 64 * 1024 }).catch(() => {
    throw new Error('未能读取 Orca 窗口，请检查辅助功能权限和已打开的窗口。')
  })
  return JSON.parse(stdout)
}
