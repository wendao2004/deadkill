/**
 * 大厅仓库页：10×20 仓库 + 4×4 出击准备栏。
 *
 * 与局内背包共用 `grid-view.ts` 的网格与拖拽；差别只有两点：
 * 1. 数据走 HTTP（大厅本来就没连世界 WS）；
 * 2. 操作完成后用服务端回包重画，而不是本地猜测 —— 仓库是跨会话的账本，
 *    猜错一次就是"我以为卖掉的东西其实还在"。
 *
 * 核心的风险说明必须写在界面上：准备栏里的东西**进局那一刻**就从仓库消失了，
 * 没撤出来就是真丢了。藏起来只会让玩家在第一次死亡时觉得是 bug。
 */

import {
  PREP_COLS,
  PREP_ROWS,
  STASH_COLS,
  STASH_ROWS,
  itemDef,
  type GridContainer,
  type ItemInstance,
} from '@dk/shared'
import { createGridView } from './grid-view.ts'
import { fetchStash, postStashAction, type StashView } from './profile.ts'
import './inventory.css'

export interface StashPanel {
  el: HTMLElement
  /** 每次切到这一页时调用：重新拉一次（可能刚撤离入库）。 */
  refresh(): void
  dispose(): void
}

export function createStashPanel(): StashPanel {
  const host = document.createElement('div')
  host.className = 'dk-stash'

  const left = document.createElement('div')
  left.className = 'dk-stash__side'
  const right = document.createElement('div')
  right.className = 'dk-stash__side'
  host.append(left, right)

  const stashLabel = document.createElement('div')
  stashLabel.className = 'dk-inv__label'
  stashLabel.textContent = `仓库 · ${STASH_COLS}×${STASH_ROWS}`
  const stashBar = document.createElement('div')
  stashBar.className = 'dk-stash__bar'
  const sortBtn = document.createElement('button')
  sortBtn.type = 'button'
  sortBtn.className = 'dk-inv__sort'
  sortBtn.textContent = '整 理'
  sortBtn.title = '合并同类堆叠，大件优先，左上角压紧'
  sortBtn.addEventListener('click', () => void send({ op: 'pack', area: 'grid' }))
  stashBar.append(stashLabel, sortBtn)
  const scroll = document.createElement('div')
  scroll.className = 'dk-stash__scroll'
  const notice = document.createElement('div')
  notice.className = 'dk-stash__notice'
  const stashHint = document.createElement('div')
  stashHint.className = 'dk-stash__hint'
  stashHint.innerHTML =
    '拖动整理 · 拖动中按 <b>R</b> 旋转<br />右键：<b>卖出</b> / <b>放进准备栏</b><br />双击物品：直接放进准备栏'
  left.append(stashBar, scroll, notice, stashHint)

  const prepLabel = document.createElement('div')
  prepLabel.className = 'dk-inv__label'
  prepLabel.textContent = `出击准备栏 · ${PREP_COLS}×${PREP_ROWS}`
  const coinsEl = document.createElement('div')
  coinsEl.className = 'dk-inv__meta'
  const prepHint = document.createElement('div')
  prepHint.className = 'dk-stash__hint'
  prepHint.innerHTML =
    '这里的东西<strong>出击时原样变成你的背包</strong>。<br />撤离成功才带得回来；死了就留在局里了 —— 这就是塔科夫式的风险。'

  // 选中详情：仓库有 200 格，光看名字很难判断"这堆值钱还是占地方"。
  // 面板只读，不承担任何操作 —— 操作仍在右键菜单里。
  const detail = document.createElement('div')
  detail.className = 'dk-inv__detail'
  const detailName = document.createElement('div')
  detailName.className = 'dk-inv__detail-name'
  detailName.textContent = '未选中'
  const detailRows = document.createElement('div')
  detail.append(detailName, detailRows)

  right.append(prepLabel, coinsEl, detail, prepHint)

  let stash: StashView | null = null
  let selected: number | null = null
  let busy = false

  const stashGrid = createGridView({
    handlers: {
      onMove: (uid, x, y, rotated) => {
        void send({ op: 'move', area: 'grid', uid, to: 'grid', x, y, rotated })
        return true
      },
      onContext: (uid, event) => openMenu(event.clientX, event.clientY, uid, 'grid'),
      onActivate: (uid) => void send({ op: 'autoPrep', uid }),
      onSelect: (uid) => select(uid),
    },
  })
  const prepGrid = createGridView({
    handlers: {
      onMove: (uid, x, y, rotated) => {
        void send({ op: 'move', area: 'prep', uid, to: 'prep', x, y, rotated })
        return true
      },
      onContext: (uid, event) => openMenu(event.clientX, event.clientY, uid, 'prep'),
      onSelect: (uid) => select(uid),
    },
  })
  scroll.append(stashGrid.el)
  right.insertBefore(prepGrid.el, detail)

  /** 选中详情：只读。找不到（卖掉了/搬走了）就退回未选中。 */
  function select(uid: number): void {
    selected = uid
    renderDetail();
  }

  function renderDetail(): void {
    detailRows.replaceChildren()
    const found = selected === null ? null : locateItem(selected)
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
      ['基准价', `${def.value * found.item.count}`],
      ['位置', found.area === 'grid' ? '仓库' : '准备栏'],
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

  function locateItem(uid: number): { item: ItemInstance; area: 'grid' | 'prep' } | null {
    for (const area of ['grid', 'prep'] as const) {
      const container = area === 'grid' ? stash?.grid : stash?.prep
      const placed = container?.items.find((entry) => entry.item.uid === uid)
      if (placed) return { item: placed.item, area }
    }
    return null
  }
  function render(next: StashView, coins: number): void {
    stash = next
    stashGrid.update(next.grid)
    prepGrid.update(next.prep)
    coinsEl.innerHTML = `金币 <b>$${coins}</b>`
    // 每次回包都重算详情：东西可能刚被卖掉或搬进准备栏，
    // 留着旧数字会让玩家以为"还在仓库里"。
    renderDetail()
  }

  async function refresh(): Promise<void> {
    const payload = await fetchStash()
    if (!payload) {
      notice.textContent = '仓库读取失败 · 稍后再试'
      notice.classList.add('dk-stash__error')
      return
    }
    notice.classList.remove('dk-stash__error')
    render(payload.stash, payload.coins)
  }

  async function send(action: Record<string, unknown>): Promise<void> {
    if (busy) return
    busy = true
    const result = await postStashAction(action)
    busy = false
    if (result.stash && typeof result.coins === 'number') {
      render(result.stash, result.coins)
    }
    if (result.error) {
      notice.textContent = result.error
      notice.classList.add('dk-stash__error')
    } else {
      notice.classList.remove('dk-stash__error')
      notice.textContent = result.notice ?? ''
    }
  }

  // ---- 右键菜单 ----
  let menu: HTMLElement | null = null
  const closeMenu = (): void => {
    menu?.remove()
    menu = null
  }
  function openMenu(clientX: number, clientY: number, uid: number, area: 'grid' | 'prep'): void {
    closeMenu()
    const container = area === 'grid' ? stash?.grid : stash?.prep
    const placed = container?.items.find((entry) => entry.item.uid === uid)
    if (!placed) return
    const def = itemDef(placed.item.def)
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
    if (area === 'grid') add('放进准备栏', () => void send({ op: 'autoPrep', uid }))
    add(`卖出（$${def.value * placed.item.count}）`, () => void send({ op: 'sell', area, uid }))
    if (def.stack > 1 && placed.item.count > 1) {
      add(`拆分一半（${Math.floor(placed.item.count / 2)}）`, () =>
        void send({ op: 'split', area, uid, count: Math.max(1, Math.floor(placed.item.count / 2)) }),
      )
    }
    menu.style.left = `${clientX}px`
    menu.style.top = `${clientY}px`
    document.body.append(menu)
  }
  const onDocDown = (event: MouseEvent): void => {
    if (menu && !(event.target instanceof Node && menu.contains(event.target))) closeMenu()
  }
  document.addEventListener('pointerdown', onDocDown)

  void refresh()

  return {
    el: host,
    refresh: () => void refresh(),
    dispose: () => {
      document.removeEventListener('pointerdown', onDocDown)
      closeMenu()
      stashGrid.dispose()
      prepGrid.dispose()
      host.remove()
    },
  }
}
