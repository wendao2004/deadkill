/**
 * 塔科夫式网格：画格、放物品、拖拽、旋转。
 *
 * 局内背包与大厅仓库共用这一个组件 —— 两边各写一套的话，"局内拖得动、
 * 仓库拖不动"这种 bug 会以两倍的成本出现。
 *
 * ## 为什么不用 HTML5 drag & drop
 * 原生 DnD 的 dataTransfer 在跨容器时要么只能带字符串、要么要自己造 MIME；
 * 更麻烦的是拖动中的**旋转**（按 R 换宽高）与"落点高亮"在 dragstart 之后
 * 几乎无法参与布局。这里用 pointer 事件 + 一个挂到 body 的 ghost 元素：
 * 位置完全可控，被容器的 overflow 裁切也不影响。
 *
 * ## 坐标权威在服务端
 * 组件只负责"我打算把 uid 放到 (x,y,rotated)"，`onMove` 返回 false 就回弹。
 * 真正的占位校验在 `shared/inventory.ts`，服务端跑同一份 —— 客户端能做的是
 * "别让玩家拖到一个明显放不下的地方"，而不是替服务端裁决。
 */

import { itemDef, type GridContainer, type ItemDef, type ItemInstance } from '@dk/shared'
import { itemIcon, onIconsReady } from './item-icons.ts'
import './inventory.css'

export const GRID_CELL = 56

export interface GridHandlers {
  /** 松手落下：返回 false = 拒绝并回弹。 */
  onMove?: (uid: number, x: number, y: number, rotated: boolean) => boolean
  /** 右键。 */
  onContext?: (uid: number, event: MouseEvent) => void
  /** 双击（仓库里用来"一键放进准备栏"）。 */
  onActivate?: (uid: number) => void
  /** 单击选中（不移动）。仓库用它把右侧详情面板填上。 */
  onSelect?: (uid: number) => void
  /** 拖到所有网格之外松手。 */
  onDropOutside?: (uid: number) => void
}

interface DragState {
  source: GridView
  uid: number
  def: ItemDef
  ghost: HTMLElement
  rotated: boolean
  /** 指针相对物品左上角的偏移（像素），避免"抓哪儿都跳到左上角"。 */
  grabX: number
  grabY: number
  startClientX: number
  startClientY: number
  moved: boolean
}

let drag: DragState | null = null
const registry = new Set<GridView>()

class GridView {
  readonly el: HTMLElement
  private readonly itemsLayer: HTMLElement
  private readonly handlers: GridHandlers
  private readonly cell: number
  private container: GridContainer = { cols: 1, rows: 1, items: [] }

  constructor(cell: number, handlers: GridHandlers) {
    this.cell = cell
    this.handlers = handlers
    this.el = document.createElement('div')
    this.el.className = 'dk-grid'
    this.el.style.setProperty('--cell', `${cell}px`)
    this.itemsLayer = document.createElement('div')
    this.itemsLayer.className = 'dk-grid__items'
    this.el.append(this.itemsLayer)
    this.el.addEventListener('contextmenu', (event) => event.preventDefault())
  }

  get isDragging(): boolean {
    return drag?.source === this
  }

  /**
   * 用最后一次 `update` 的数据重画一遍。
   *
   * 图标是异步到的（manifest 走网络），而网格可能已经先画好了 —— 那时卡片
   * 是纯文字。图标一到就重画，玩家看到的是"打开背包就有图"，而不是
   * "这次没图、下次才有"。
   */
  rerender(): void {
    this.update(this.container)
  }

  update(container: GridContainer): void {
    this.container = container
    this.el.style.setProperty('--cols', String(container.cols))
    this.el.style.setProperty('--rows', String(container.rows))
    this.el.style.width = `${container.cols * this.cell}px`
    this.el.style.height = `${container.rows * this.cell}px`
    this.itemsLayer.replaceChildren()
    for (const placed of container.items) {
      const def = itemDef(placed.item.def)
      if (!def) continue
      this.itemsLayer.append(this.renderItem(placed.item, placed.x, placed.y, placed.rotated, def))
    }
  }

  /** 把客户端坐标换算成格子坐标；不在网格内返回 null。 */
  cellAt(clientX: number, clientY: number, w: number, h: number): { x: number; y: number } | null {
    const rect = this.el.getBoundingClientRect()
    const rx = clientX - rect.left
    const ry = clientY - rect.top
    if (rx < 0 || ry < 0 || rx > rect.width || ry > rect.height) return null
    // 用物品左上角落点：指针在物品中心时，左上角要往回退半格。
    const x = Math.round((rx - (w * this.cell) / 2) / this.cell)
    const y = Math.round((ry - (h * this.cell) / 2) / this.cell)
    return { x: clampInt(x, 0, this.container.cols - w), y: clampInt(y, 0, this.container.rows - h) }
  }

  private renderItem(item: ItemInstance, x: number, y: number, rotated: boolean, def: ItemDef): HTMLElement {
    const node = document.createElement('button')
    node.type = 'button'
    node.className = `dk-item dk-item--${def.kind}`
    node.dataset.uid = String(item.uid)
    const w = rotated ? def.h : def.w
    const h = rotated ? def.w : def.h
    node.style.left = `${x * this.cell}px`
    node.style.top = `${y * this.cell}px`
    node.style.width = `${w * this.cell - 4}px`
    node.style.height = `${h * this.cell - 4}px`
    node.title = `${def.name}${item.count > 1 ? ` ×${item.count}` : ''} · ${def.weight * item.count}kg`

    // 竖放的一列宽物品（1×2/1×3）没有横向空间写名字：给它一个竖排类，
    // 否则只能显示成"小…"，玩家根本认不出是什么。
    if (w === 1 && h >= 2) node.classList.add('dk-item--narrow')
    if (w === 1 && h === 1) node.classList.add('dk-item--tiny')

    const label = document.createElement('span')
    label.className = 'dk-item__name'
    label.textContent = shortName(def.name, w * h)
    node.append(label)

    // 烘焙图标：离线渲染好的 PNG（见 tools/bake-assets.mjs）。
    // 有图标时名字降级成"图注"，没有图标就还是纯文字卡片 —— 两条路都能用。
    const icon = itemIcon(def.key)
    if (icon !== null) {
      node.classList.add('has-icon')
      const img = document.createElement('img')
      img.className = 'dk-item__icon'
      img.src = icon
      img.alt = ''
      img.draggable = false
      node.append(img)
    }

    if (item.count > 1) {
      const count = document.createElement('span')
      count.className = 'dk-item__count'
      count.textContent = String(item.count)
      node.append(count)
    }

    node.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return
      event.preventDefault()
      this.beginDrag(event, item, def, x, y, rotated)
    })
    node.addEventListener('contextmenu', (event) => {
      event.preventDefault()
      this.handlers.onContext?.(item.uid, event)
    })
    node.addEventListener('dblclick', (event) => {
      event.preventDefault()
      this.handlers.onActivate?.(item.uid)
    })
    return node
  }

  private beginDrag(event: PointerEvent, item: ItemInstance, def: ItemDef, x: number, y: number, rotated: boolean): void {
    if (drag) return
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    const ghost = document.createElement('div')
    ghost.className = `dk-item dk-item--${def.kind} dk-item--ghost`
    ghost.innerHTML = `<span class="dk-item__name">${escapeHtml(shortName(def.name, (rotated ? def.h : def.w) * (rotated ? def.w : def.h)))}</span>`
    const ghostIcon = itemIcon(def.key)
    if (ghostIcon !== null) {
      ghost.classList.add('has-icon')
      const img = document.createElement('img')
      img.className = 'dk-item__icon'
      img.src = ghostIcon
      img.alt = ''
      img.draggable = false
      ghost.append(img)
    }
    if (item.count > 1) {
      const count = document.createElement('span')
      count.className = 'dk-item__count'
      count.textContent = String(item.count)
      ghost.append(count)
    }
    drag = {
      source: this,
      uid: item.uid,
      def,
      ghost,
      rotated,
      grabX: event.clientX - rect.left,
      grabY: event.clientY - rect.top,
      startClientX: event.clientX,
      startClientY: event.clientY,
      moved: false,
    }
    this.sizeGhost()
    document.body.append(ghost)
    this.moveGhost(event.clientX, event.clientY)
    window.addEventListener('pointermove', this.onPointerMove)
    window.addEventListener('pointerup', this.onPointerUp)
    window.addEventListener('keydown', this.onDragKeyDown)
    // 源物品先藏起来：拖着的时候原地留一个"影子"会让人以为自己拖了两件。
    const origin = this.itemsLayer.querySelector<HTMLElement>(`[data-uid="${item.uid}"]`)
    origin?.classList.add('is-dragging')
  }

  private sizeGhost(): void {
    if (!drag) return
    const { ghost, def, rotated } = drag
    const w = rotated ? def.h : def.w
    const h = rotated ? def.w : def.h
    ghost.style.width = `${w * this.cell - 4}px`
    ghost.style.height = `${h * this.cell - 4}px`
  }

  private moveGhost(clientX: number, clientY: number): void {
    if (!drag) return
    drag.ghost.style.left = `${clientX - drag.grabX}px`
    drag.ghost.style.top = `${clientY - drag.grabY}px`
  }

  private onPointerMove = (event: PointerEvent): void => {
    if (!drag) return
    if (Math.abs(event.clientX - drag.startClientX) > 3 || Math.abs(event.clientY - drag.startClientY) > 3) {
      drag.moved = true
    }
    this.moveGhost(event.clientX, event.clientY)
  }

  private onDragKeyDown = (event: KeyboardEvent): void => {
    if (!drag) return
    if (event.code === 'KeyR' && (drag.def.w !== drag.def.h)) {
      event.preventDefault()
      drag.rotated = !drag.rotated
      this.sizeGhost()
    } else if (event.code === 'Escape') {
      event.preventDefault()
      this.endDrag(false)
    }
  }

  /** 结束拖拽。`revert` 只影响是否清理"可落下"高亮，位置由服务端回包重画。 */
  private endDrag(revert: boolean): void {
    if (!drag || drag.source !== this) return
    const { ghost, uid } = drag
    ghost.remove()
    const origin = this.itemsLayer.querySelector<HTMLElement>(`[data-uid="${uid}"]`)
    origin?.classList.remove('is-dragging')
    window.removeEventListener('pointermove', this.onPointerMove)
    window.removeEventListener('pointerup', this.onPointerUp)
    window.removeEventListener('keydown', this.onDragKeyDown)
    drag = null
    if (revert) this.el.classList.remove('is-drop-ok')
  }

  private onPointerUp = (event: PointerEvent): void => {
    if (!drag) return
    // 没移动 = 点击，不是拖拽：不触发移动（右键/双击各有自己的入口）。
    if (!drag.moved) {
      const uid = drag.uid
      this.endDrag(false)
      this.handlers.onSelect?.(uid)
      return
    }
    const w = drag.rotated ? drag.def.h : drag.def.w
    const h = drag.rotated ? drag.def.w : drag.def.h
    // 从最后的指针位置找落点：遍历所有已挂载的网格，取第一个命中的。
    for (const grid of registry) {
      const cell = grid.cellAt(event.clientX, event.clientY, w, h)
      if (!cell) continue
      const accepted = grid.handlers.onMove?.(drag.uid, cell.x, cell.y, drag.rotated) ?? false
      if (accepted) {
        this.endDrag(false)
        return
      }
      // 落在网格内但被拒绝：直接回弹，不再尝试别的网格（它们通常重叠不到）。
      this.endDrag(true)
      return
    }
    // 谁都没命中：交给源网格决定（背包面板里是"丢弃确认"）。
    const source = drag.source
    const uid = drag.uid
    this.endDrag(true)
    source.handlers.onDropOutside?.(uid)
  }
}

export function createGridView(options: { cell?: number; handlers: GridHandlers }): {
  el: HTMLElement
  update(container: GridContainer): void
  dispose(): void
} {
  const view = new GridView(options.cell ?? GRID_CELL, options.handlers)
  registry.add(view)
  return {
    el: view.el,
    update: (container) => view.update(container),
    dispose: () => {
      registry.delete(view)
      view.el.remove()
    },
  }
}

// 图标就绪 → 所有活着的网格重画一次。挂在模块级只注册一次；网格本身不关心
// 图从哪来、什么时候来。
onIconsReady(() => {
  for (const view of registry) view.rerender()
})

/** 拖拽中按下的键要不要吞掉（R 换宽高、Esc 取消）。 */
export function isDraggingItem(): boolean {
  return drag !== null
}

function clampInt(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v))
}

/** 物品名太长会溢出格子：按面积估计能放几个字，超出就用省略号。 */
function shortName(name: string, cells: number): string {
  // 1×1 的格子连两个字都放不下：只留首字，数量才是玩家真正要看的信息。
  if (cells <= 1) return name.slice(0, 1)
  const max = Math.max(2, cells * 3)
  return name.length > max ? `${name.slice(0, max)}…` : name
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!)
}
