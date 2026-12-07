/**
 * 局内背包面板（Tab）：装备槽视图 + 口袋 + 背包网格。
 *
 * 数据来源只有服务端的 `InventoryPacket`：拖拽只发意图，落地以后由服务端
 * 回一份全量再重画。这样"客户端显示的东西"与"服务端认定的东西"永远同步，
 * 不会出现"我看着在背包里、其实已经丢了"。
 *
 * 打开面板会主动释放指针锁：网格拖拽要一个能自由移动的光标。关闭时由
 * 调用方把锁要回来（见 game.ts 的 toggleInventory）。
 */

import {
  itemDef,
  type GridContainer,
  type InventoryAction,
  type InventoryPacket,
  type ItemInstance,
} from '@dk/shared'
import { createGridView, type GridHandlers } from './grid-view.ts'
import './inventory.css'

export interface InventoryUi {
  el: HTMLElement
  readonly visible: boolean
  show(): void
  hide(): void
  toggle(): void
  update(packet: InventoryPacket): void
  dispose(): void
}

export function createInventoryUi(options: {
  onAction: (action: InventoryAction) => void
  /** 打开/关闭时通知：调用方负责释放/取回指针锁。 */
  onOpenChange?: (open: boolean) => void
}): InventoryUi {
  const host = document.createElement('div')
  host.className = 'dk-inv'
  host.setAttribute('aria-hidden', 'true')

  const card = document.createElement('div')
  card.className = 'dk-inv__card'
  host.append(card)

  const main = document.createElement('div')
  main.className = 'dk-inv__main'
  const side = document.createElement('div')
  side.className = 'dk-inv__side'
  card.append(main, side)

  const head = document.createElement('div')
  head.className = 'dk-inv__head'
  const title = document.createElement('h2')
  title.className = 'dk-inv__title'
  title.textContent = '背 包'
  const meta = document.createElement('div')
  meta.className = 'dk-inv__meta'
  const weightEl = document.createElement('span')
  const valueEl = document.createElement('span')
  /** 一键整理：服务端跑 packContainer，回包重画。 */
  const sortBtn = document.createElement('button')
  sortBtn.type = 'button'
  sortBtn.className = 'dk-inv__sort'
  sortBtn.textContent = '整 理'
  sortBtn.addEventListener('click', () => options.onAction({ op: 'pack' }))
  const slotEl = document.createElement('span')
  meta.append(weightEl, valueEl, slotEl)
  head.append(title, meta, sortBtn)
  main.append(head)

  // ---- 装备槽（只读） ----
  const equipSection = document.createElement('div')
  equipSection.className = 'dk-inv__section'
  const equipLabel = document.createElement('div')
  equipLabel.className = 'dk-inv__label'
  equipLabel.textContent = '装备'
  const slots = document.createElement('div')
  slots.className = 'dk-inv__slots'
  equipSection.append(equipLabel, slots)
  main.append(equipSection)

  // ---- 网格 ----
  const grids = document.createElement('div')
  grids.className = 'dk-inv__grids'
  main.append(grids)

  const pocketSection = document.createElement('div')
  pocketSection.className = 'dk-inv__section'
  const pocketLabel = document.createElement('div')
  pocketLabel.className = 'dk-inv__label'
  pocketLabel.textContent = '口袋'
  pocketSection.append(pocketLabel)

  const bagSection = document.createElement('div')
  bagSection.className = 'dk-inv__section'
  const bagLabel = document.createElement('div')
  bagLabel.className = 'dk-inv__label'
  bagLabel.textContent = '背包'
  bagSection.append(bagLabel)

  grids.append(pocketSection, bagSection)

  // ---- 侧栏：详情 + 操作提示 ----
  const detail = document.createElement('div')
  detail.className = 'dk-inv__detail'
  const detailName = document.createElement('div')
  detailName.className = 'dk-inv__detail-name'
  detailName.textContent = '未选中'
  const detailRows = document.createElement('div')
  detail.append(detailName, detailRows)

  const hint = document.createElement('div')
  hint.className = 'dk-inv__hint'
  hint.innerHTML =
    '拖动整理 · 拖动时按 <kbd>R</kbd> 旋转<br />右键：拆分 / 丢弃<br />双击：快速放进另一个容器<br /><kbd>Tab</kbd> 关闭'

  const close = document.createElement('button')
  close.type = 'button'
  close.className = 'dk-inv__close'
  close.textContent = '关 闭'
  close.addEventListener('click', () => hide())

  side.append(detail, hint, close)

  // ---- 状态 ----
  let packet: InventoryPacket | null = null
  let selected: number | null = null
  let visible = false

  const findItem = (uid: number): { item: ItemInstance; where: 'pockets' | 'backpack' } | null => {
    if (!packet) return null
    for (const where of ['backpack', 'pockets'] as const) {
      const found = packet[where].items.find((entry) => entry.item.uid === uid)
      if (found) return { item: found.item, where }
    }
    return null
  }

  const makeHandlers = (to: 'backpack' | 'pockets'): GridHandlers => ({
    onMove: (uid, x, y, rotated) => {
      options.onAction({ op: 'move', uid, to, x, y, rotated })
      return true
    },
    onContext: (uid, event) => {
      selected = uid
      renderDetail()
      openMenu(event.clientX, event.clientY, uid)
    },
    onActivate: (uid) => {
      // 双击：在两格容器之间快速搬运（找不到位就交给服务端拒绝）。
      const found = findItem(uid)
      if (!found) return
      const target: 'backpack' | 'pockets' = to === 'backpack' ? 'pockets' : 'backpack'
      const container = packet?.[target]
      if (!container) return
      const slot = firstFreeSlot(container, found.item)
      options.onAction({ op: 'move', uid, to: target, x: slot.x, y: slot.y, rotated: slot.rotated })
    },
    onDropOutside: () => {
      // 拖出网格不丢弃：战斗中一个手滑就会把值钱的东西摔没。丢弃走右键确认。
      host.classList.remove('is-drop-ok')
    },
  })

  const pocketGrid = createGridView({ handlers: makeHandlers('pockets') })
  const bagGrid = createGridView({ handlers: makeHandlers('backpack') })
  pocketSection.append(pocketGrid.el)
  bagSection.append(bagGrid.el)

  // ---- 右键菜单 ----
  let menu: HTMLElement | null = null
  const closeMenu = (): void => {
    menu?.remove()
    menu = null
  }
  const openMenu = (clientX: number, clientY: number, uid: number): void => {
    closeMenu()
    const found = findItem(uid)
    if (!found) return
    const def = itemDef(found.item.def)
    if (!def) return
    menu = document.createElement('div')
    menu.className = 'dk-inv__menu'
    const add = (label: string, run: () => void): void => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'dk-inv__menu-item'
      btn.textContent = label
      btn.addEventListener('click', () => {
        closeMenu()
        run()
      })
      menu!.append(btn)
    }
    if (def.stack > 1 && found.item.count > 1) {
      add(`拆分一半（${Math.floor(found.item.count / 2)}）`, () => {
        options.onAction({ op: 'split', uid, count: Math.max(1, Math.floor(found.item.count / 2)) })
      })
    }
    add('丢弃', () => options.onAction({ op: 'drop', uid }))
    if (def.use) add('使用', () => options.onAction({ op: 'use', uid }))
    menu.style.left = `${clientX}px`
    menu.style.top = `${clientY}px`
    document.body.append(menu)
  }
  const onDocumentDown = (event: MouseEvent): void => {
    if (menu && !(event.target instanceof Node && menu.contains(event.target))) closeMenu()
  }
  document.addEventListener('pointerdown', onDocumentDown)

  // ---- 渲染 ----
  function renderDetail(): void {
    detailRows.replaceChildren()
    const found = selected === null ? null : findItem(selected)
    detail.classList.toggle('is-empty', found === null)
    if (!found) {
      detail.classList.add('is-empty')
      detailName.textContent = '未选中'
      return
    }
    const def = itemDef(found.item.def)
    if (!def) return
    detail.classList.remove('is-empty')
    detailName.textContent = def.name
    const rows: [string, string][] = [
      ['数量', String(found.item.count)],
      ['占格', `${def.w}×${def.h}`],
      ['单重', `${def.weight} kg`],
      ['总重', `${(def.weight * found.item.count).toFixed(2)} kg`],
      ['基准价', `$${def.value}`],
      ['位置', found.where === 'backpack' ? '背包' : '口袋'],
    ]
    if (def.grid) rows.push(['内部', `${def.grid.cols}×${def.grid.rows}`])
    for (const [key, value] of rows) {
      const row = document.createElement('div')
      row.className = 'dk-inv__detail-row'
      const k = document.createElement('span')
      k.textContent = key
      const v = document.createElement('b')
      v.textContent = value
      row.append(k, v)
      detailRows.append(row)
    }
  }

  function render(packetNow: InventoryPacket): void {
    packet = packetNow
    pocketGrid.update(packetNow.pockets)
    bagGrid.update(packetNow.backpack)

    const cells = usedCells(packetNow.backpack) + usedCells(packetNow.pockets)
    const total = packetNow.backpack.cols * packetNow.backpack.rows + packetNow.pockets.cols * packetNow.pockets.rows
    weightEl.innerHTML = `负重 <b>${packetNow.weight.toFixed(1)}</b> kg`
    valueEl.innerHTML = `身价 <b>$${packetNow.value}</b>`
    slotEl.innerHTML = `容量 <b>${cells}/${total}</b>`

    slots.replaceChildren()
    const equip = packetNow.equipment
    const slotData: [string, string, string][] = [
      ['主武器', equip.primary, `${equip.primaryAmmo} / ${equip.primaryReserve}`],
      ['副武器', equip.secondary, ''],
      ['近战', equip.melee, ''],
    ]
    for (const [key, name, ammo] of slotData) {
      const cell = document.createElement('div')
      cell.className = 'dk-slot'
      const k = document.createElement('span')
      k.className = 'dk-slot__key'
      k.textContent = key
      const n = document.createElement('span')
      n.className = 'dk-slot__name'
      n.textContent = name || '—'
      cell.append(k, n)
      if (ammo) {
        const a = document.createElement('span')
        a.className = 'dk-slot__ammo'
        a.textContent = ammo
        cell.append(a)
      }
      slots.append(cell)
    }

    if (selected !== null && !findItem(selected)) selected = null
    renderDetail()
  }

  function show(): void {
    if (visible) return
    visible = true
    host.classList.add('is-on')
    host.setAttribute('aria-hidden', 'false')
    closeMenu()
    options.onOpenChange?.(true)
  }

  function hide(): void {
    if (!visible) return
    visible = false
    host.classList.remove('is-on')
    host.setAttribute('aria-hidden', 'true')
    closeMenu()
    options.onOpenChange?.(false)
  }

  function toggle(): void {
    if (visible) hide()
    else show()
  }

  document.body.append(host)

  return {
    el: host,
    get visible() {
      return visible
    },
    show,
    hide,
    toggle,
    update: render,
    dispose: () => {
      document.removeEventListener('pointerdown', onDocumentDown)
      pocketGrid.dispose()
      bagGrid.dispose()
      host.remove()
    },
  }
}

/** 容器里第一块能放下这件东西的空位（给双击快速搬运用）。 */
function firstFreeSlot(container: GridContainer, item: ItemInstance): { x: number; y: number; rotated: boolean } {
  const def = itemDef(item.def)
  if (!def) return { x: 0, y: 0, rotated: false }
  const occupied = (x: number, y: number, w: number, h: number): boolean =>
    container.items.some((entry) => {
      const d = itemDef(entry.item.def)
      if (!d) return false
      const ew = entry.rotated ? d.h : d.w
      const eh = entry.rotated ? d.w : d.h
      return x < entry.x + ew && x + w > entry.x && y < entry.y + eh && y + h > entry.y
    })
  for (const rotated of [false, true]) {
    const w = rotated ? def.h : def.w
    const h = rotated ? def.w : def.h
    if (w > container.cols || h > container.rows) continue
    for (let y = 0; y + h <= container.rows; y++) {
      for (let x = 0; x + w <= container.cols; x++) {
        if (!occupied(x, y, w, h)) return { x, y, rotated }
      }
    }
  }
  return { x: 0, y: 0, rotated: false }
}

function usedCells(container: GridContainer): number {
  let used = 0
  for (const placed of container.items) {
    const def = itemDef(placed.item.def)
    if (!def) continue
    used += (placed.rotated ? def.h : def.w) * (placed.rotated ? def.w : def.h)
  }
  return used
}
