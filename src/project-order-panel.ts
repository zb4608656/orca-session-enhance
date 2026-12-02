import { orderedProjects, type ProjectList, type ProjectMove } from './model'

const list = document.querySelector<HTMLOListElement>('#projects')!
const preview = document.querySelector<HTMLElement>('#preview')!
const status = document.querySelector<HTMLElement>('#status')!
const hint = document.querySelector<HTMLElement>('#hint')!
const retry = document.querySelector<HTMLButtonElement>('#retry')!
const reset = document.querySelector<HTMLButtonElement>('#reset')!
const back = document.querySelector<HTMLButtonElement>('#back')!
const bridge = window.orca.plugin
let catalog: ProjectList = { byActivity: [], order: [] }
let revision = 0
let busy = false
let drag: { row: HTMLLIElement; id: number; startX: number; startY: number; x: number; y: number; active: boolean } | null = null
let marked: HTMLLIElement | null = null
let scrollFrame = 0

function rowOf(target: EventTarget | null) {
  return target instanceof Element ? target.closest<HTMLLIElement>('li[data-key]') : null
}

function draw(focusKey = rowOf(document.activeElement)?.dataset.key) {
  const projects = orderedProjects(catalog.byActivity, catalog.order)
  const nodes = projects.map(({ key, name }, index) => {
    const row = document.createElement('li')
    row.dataset.key = key
    row.tabIndex = 0
    row.setAttribute('aria-keyshortcuts', 'ArrowUp ArrowDown')
    const grip = document.createElement('span')
    grip.className = 'grip'
    grip.setAttribute('aria-hidden', 'true')
    const label = document.createElement('span')
    label.className = 'name'
    label.textContent = name
    row.append(grip, label)
    for (const direction of ['up', 'down'] as const) {
      const up = direction === 'up'
      const button = document.createElement('button')
      button.className = 'step'
      button.type = 'button'
      button.title = `${up ? '上移' : '下移'}「${name}」`
      button.setAttribute('aria-label', button.title)
      button.textContent = up ? '↑' : '↓'
      button.disabled = up ? index === 0 : index + 1 === projects.length
      button.onclick = () => step(row, up)
      row.append(button)
    }
    return row
  })
  list.replaceChildren(...nodes)
  nodes.find((row) => row.dataset.key === focusKey)?.focus()
  hint.hidden = nodes.length < 2
  reset.disabled = busy || !catalog.order.length
}

function report(text: string, failed = false) {
  status.textContent = text
  status.classList.toggle('error', failed)
  retry.hidden = !failed
}

async function update(action: 'load' | 'reset' | ProjectMove) {
  if (busy) return
  busy = true
  list.setAttribute('aria-busy', 'true')
  reset.disabled = true
  const start = revision
  const loading = action === 'load'
  report(loading ? '正在读取项目…' : '正在保存…')
  try {
    const options = { timeoutMs: 90_000 }
    const next = action === 'load' ? await bridge.request('projects.list', undefined, options) :
      action === 'reset' ? await bridge.request('projects.reset', undefined, options) :
        await bridge.request('projects.move', action, options)
    catalog = { byActivity: next.byActivity, order: start === revision ? next.order : catalog.order }
    report(!next.byActivity.length ? '还没有可排序的项目。' :
      loading ? '' : action === 'reset' ? '已按最近活动排序。' : '项目顺序已保存。')
  } catch (error) {
    report(`${loading ? '未能读取项目' : '未能保存项目顺序'}。${error instanceof Error ? error.message : String(error)}`, true)
  } finally {
    busy = false
    list.removeAttribute('aria-busy')
    draw(typeof action === 'object' ? action.key : undefined)
  }
}

function step(row: HTMLLIElement, up: boolean) {
  const target = up ? row.previousElementSibling : row.nextElementSibling
  if (target instanceof HTMLLIElement) {
    void update({ key: row.dataset.key!, target: target.dataset.key!, side: up ? 'before' : 'after' })
  }
}

function trackDrop() {
  cancelAnimationFrame(scrollFrame)
  if (marked) delete marked.dataset.side
  marked = null
  if (!drag?.active) return
  const { x, y } = drag
  preview.style.left = `${Math.max(0, Math.min(x + 12, innerWidth - preview.offsetWidth - 4))}px`
  preview.style.top = `${Math.max(0, Math.min(y + 12, innerHeight - preview.offsetHeight - 4))}px`
  const bounds = list.getBoundingClientRect()
  if (x < bounds.left || x >= bounds.right || y < bounds.top || y >= bounds.bottom) return

  // Keep scrolling while the pointer rests at an edge, even without another move event.
  const edge = Math.min(36, bounds.height / 4)
  const delta = y < bounds.top + edge ? y - bounds.top - edge : Math.max(0, y - bounds.bottom + edge)
  if (delta) {
    const before = list.scrollTop
    list.scrollTop += Math.sign(delta) * Math.ceil(Math.abs(delta) / 3)
    if (list.scrollTop !== before) scrollFrame = requestAnimationFrame(trackDrop)
  }
  const hit = document.elementFromPoint(x, y)
  const row = hit === list ? list.lastElementChild : rowOf(hit)
  if (!(row instanceof HTMLLIElement) || row === drag.row) return
  const rect = row.getBoundingClientRect()
  marked = row
  marked.dataset.side = y < rect.top + rect.height / 2 ? 'before' : 'after'
}

function finishDrag() {
  const previous = drag
  drag = null
  if (!previous) return
  if (list.hasPointerCapture(previous.id)) list.releasePointerCapture(previous.id)
  previous.row.classList.remove('dragging')
  list.classList.remove('moving')
  preview.hidden = true
  trackDrop()
}

list.addEventListener('pointerdown', (event) => {
  if (busy || drag || !event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return
  const row = rowOf(event.target)
  if (!row || event.target.closest('button') || (event.pointerType === 'touch' && !event.target.closest('.grip'))) return
  row.focus({ preventScroll: true })
  const { clientX: x, clientY: y, pointerId: id } = event
  drag = { row, id, startX: x, startY: y, x, y, active: false }
  list.setPointerCapture(id)
})
list.addEventListener('pointermove', (event) => {
  if (!drag || drag.id !== event.pointerId) return
  drag.x = event.clientX
  drag.y = event.clientY
  if (!drag.active) {
    if (Math.hypot(drag.x - drag.startX, drag.y - drag.startY) < 5) return
    drag.active = true
    drag.row.classList.add('dragging')
    list.classList.add('moving')
    preview.textContent = drag.row.querySelector('.name')!.textContent
    preview.hidden = false
  }
  trackDrop()
})
list.addEventListener('pointerup', (event) => {
  if (!drag || drag.id !== event.pointerId) return
  drag.x = event.clientX
  drag.y = event.clientY
  trackDrop()
  const row = drag.row
  const key = row.dataset.key!
  const target = marked
  const side = marked?.dataset.side
  finishDrag()
  if (target && (side === 'before' || side === 'after') &&
      (side === 'before' ? target.previousElementSibling : target.nextElementSibling) !== row) {
    void update({ key, target: target.dataset.key!, side })
  } else draw(key)
})
function cancelDrag() {
  if (drag) { finishDrag(); draw() }
}
list.addEventListener('lostpointercapture', (event) => { if (drag?.id === event.pointerId) cancelDrag() })
list.addEventListener('pointercancel', (event) => { if (drag?.id === event.pointerId) cancelDrag() })
list.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') { cancelDrag(); return }
  if (drag) return
  const row = rowOf(event.target)
  if (!row || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
  event.preventDefault()
  step(row, event.key === 'ArrowUp')
})

bridge.on('projects.ordered', ({ order }) => {
  revision++
  catalog.order = order
  if (!busy && !drag) draw()
})
reset.onclick = () => void update('reset')
retry.onclick = () => void update('load')
back.onclick = async () => {
  back.disabled = true
  try { await bridge.request('organizer.panel', { id: 'sessions' }) }
  catch (error) { report(error instanceof Error ? error.message : String(error), true) }
  finally { back.disabled = false }
}
void update('load')
