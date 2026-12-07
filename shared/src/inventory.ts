/**
 * 塔科夫式背包 / 仓库：数据形状 + 纯函数操作。
 *
 * 这里只做**规则**，不碰 socket、不碰 DOM、不碰持久化：
 * - 服务器用它裁决每一次拖拽（移动、旋转、堆叠、拆分、丢弃）；
 * - 客户端用它做拖拽预览（放下之前先问"这一格能不能放"）；
 * - 仓库整理走同一套函数，所以大厅里拖得动的姿势，局内一定拖得动。
 *
 * 与 `items.ts` 的分工：那边是"一个网格容器"的底层原语（占格、找位、
 * 增删），这边是"玩家身上/仓库里有哪些容器"以及跨容器的搬运语义。
 *
 * 为什么武器不放进网格：现有三槽武器系统（切枪、弹匣、换弹、后坐力）是
 * 一整套独立状态机，把它塞进 4×4 网格只会把两套规则缠在一起。这里把武器
 * 当**装备槽**只读展示，背包/仓库只管物品 —— 与塔科夫"装备栏与背包分离"
 * 的心智模型一致，也避免了"把枪拖进背包导致切枪状态错乱"的一整类 bug。
 */

import {
  addItem,
  canPlace,
  createGrid,
  findSlot,
  itemDef,
  removeItem,
  splitStack,
  totalValue,
  totalWeight,
  ItemError,
  type GridContainer,
  type ItemInstance,
  type PlacedItem,
} from './items.ts'

/** 玩家身上能放东西的两个容器。装备槽不参与拖拽，见文件头。 */
export type InvSlot = 'backpack' | 'pockets'

/** 口袋：塔科夫式的 4 个 1×1，用来放绷带/钥匙这类随身小件。 */
export const POCKET_COLS = 4
export const POCKET_ROWS = 1

/**
 * 帆布背包的内格。
 *
 * 4×4 是有意的：刚好放不下温菲尔德（4×2 横放占 8 格），逼迫玩家为"带长枪
 * 出战"付出取舍；也刚好能塞下两把 2×2 的医疗包。
 */
export const BACKPACK_COLS = 4
export const BACKPACK_ROWS = 4

/** 仓库网格：10×20 = 200 格，够放一整晚的战利品。 */
export const STASH_COLS = 10
export const STASH_ROWS = 20

/**
 * 出击准备栏：进局前从仓库挑东西放在这里，进局后**原样**变成背包内容。
 *
 * 尺寸必须等于背包（4×4）：大于背包就会出现"准备栏塞满、进局装不下"的
 * 静默丢失；小于背包又白白浪费容量。
 */
export const PREP_COLS = 4
export const PREP_ROWS = 4

/** 身上的背包状态。服务端权威，客户端拿到的是它的快照。 */
export interface RaidInventory {
  pockets: GridContainer
  backpack: GridContainer
}

/** 仓库状态：大网格 + 出击准备栏。只在大厅操作，持久化在档案里。 */
export interface StashState {
  grid: GridContainer
  prep: GridContainer
}

export function createRaidInventory(): RaidInventory {
  return {
    pockets: createGrid(POCKET_COLS, POCKET_ROWS),
    backpack: createGrid(BACKPACK_COLS, BACKPACK_ROWS),
  }
}

export function createStash(): StashState {
  return {
    grid: createGrid(STASH_COLS, STASH_ROWS),
    prep: createGrid(PREP_COLS, PREP_ROWS),
  }
}

export function containerOf(inv: RaidInventory, slot: InvSlot): GridContainer {
  return slot === 'pockets' ? inv.pockets : inv.backpack
}

/* ==========================================================================
 * 查询
 * ========================================================================== */

/** 找出某件东西在哪个容器里；找不到返回 null。 */
export function locate(
  inv: RaidInventory,
  uid: number,
): { slot: InvSlot; placed: PlacedItem } | null {
  for (const slot of ['backpack', 'pockets'] as const) {
    const placed = containerOf(inv, slot).items.find((entry) => entry.item.uid === uid)
    if (placed) return { slot, placed }
  }
  return null
}

/** 递归查找（子容器里的东西也算"在身上"）：医疗包可以装在背包里的箱子里。 */
export function findItemDeep(container: GridContainer, uid: number): ItemInstance | null {
  for (const placed of container.items) {
    if (placed.item.uid === uid) return placed.item
    if (placed.item.inside) {
      const found = findItemDeep(placed.item.inside, uid)
      if (found) return found
    }
  }
  return null
}

export function weightOf(inv: RaidInventory): number {
  return round2(totalWeight(inv.backpack) + totalWeight(inv.pockets))
}

export function valueOf(inv: RaidInventory): number {
  return totalValue(inv.backpack) + totalValue(inv.pockets)
}

/** 占格数 / 总格数，给 UI 画"背包快满了"。 */
export function capacityOf(inv: RaidInventory): { used: number; total: number } {
  return {
    used: usedCells(inv.backpack) + usedCells(inv.pockets),
    total: BACKPACK_COLS * BACKPACK_ROWS + POCKET_COLS * POCKET_ROWS,
  }
}

export function usedCells(container: GridContainer): number {
  let used = 0
  for (const placed of container.items) {
    const def = itemDef(placed.item.def)
    if (!def) continue
    const w = placed.rotated ? def.h : def.w
    const h = placed.rotated ? def.w : def.h
    used += w * h
  }
  return used
}

/* ==========================================================================
 * 移动 / 堆叠
 * ========================================================================== */

/** 容器级搬运的结果（同容器时 `from`/`to` 是同一个引用）。 */
export interface ContainerMoveResult {
  ok: boolean
  error?: string
  from: GridContainer
  to: GridContainer
  merged: number
  moved: boolean
}

/**
 * 在两个**任意**容器之间搬一件（背包↔口袋、仓库↔准备栏都用它）。
 *
 * `from` 与 `to` 可以是同一个对象（同容器重排 / 同容器堆叠）：此时返回的
 * `from`/`to` 是同一个新对象，调用方写回一处即可。
 */
export function moveWithin(
  from: GridContainer,
  to: GridContainer,
  uid: number,
  x: number,
  y: number,
  rotated: boolean,
): ContainerMoveResult {
  const placed = from.items.find((entry) => entry.item.uid === uid)
  if (!placed) return { ok: false, error: '物品不在这个容器里', from, to, merged: 0, moved: false }
  const def = itemDef(placed.item.def)
  if (!def) return { ok: false, error: '未知物品', from, to, merged: 0, moved: false }

  const same = from === to

  // ---- 1) 堆叠合并 ----
  if (def.stack > 1) {
    const stackTarget = stackAt(to, x, y, uid)
    if (stackTarget && stackTarget.item.def === placed.item.def) {
      const room = def.stack - stackTarget.item.count
      if (room > 0) {
        const merged = Math.min(room, placed.item.count)
        const targetUid = stackTarget.item.uid
        const left = placed.item.count - merged

        if (same) {
          // 同容器：一次 map 同时改"收进堆里的目标"和"被拆走的源"，
          // 分两次写会把后一次的结果覆盖掉（源道具会原地复活）。
          const items = to.items.flatMap((entry) => {
            if (entry.item.uid === targetUid) {
              return [{ ...entry, item: { ...entry.item, count: entry.item.count + merged } }]
            }
            if (entry.item.uid === uid) {
              return left > 0 ? [{ ...entry, item: { ...entry.item, count: left } }] : []
            }
            return [entry]
          })
          const next: GridContainer = { ...to, items }
          return { ok: true, from: next, to: next, merged, moved: left === 0 }
        }

        const nextTo: GridContainer = {
          ...to,
          items: to.items.map((entry) =>
            entry.item.uid === targetUid
              ? { ...entry, item: { ...entry.item, count: entry.item.count + merged } }
              : entry,
          ),
        }
        const nextFrom: GridContainer =
          left > 0
            ? { ...from, items: from.items.map((entry) => (entry.item.uid === uid ? { ...entry, item: { ...entry.item, count: left } } : entry)) }
            : { ...from, items: from.items.filter((entry) => entry.item.uid !== uid) }
        return { ok: true, from: nextFrom, to: nextTo, merged, moved: left === 0 }
      }
    }
  }

  // ---- 2) 普通搬运 ----
  if (!canPlace(to, placed.item, x, y, rotated, uid)) {
    return { ok: false, error: '这一格放不下', from, to, merged: 0, moved: false }
  }
  if (same) {
    const next: GridContainer = {
      ...from,
      items: from.items.map((entry) => (entry.item.uid === uid ? { ...entry, x, y, rotated } : entry)),
    }
    return { ok: true, from: next, to: next, merged: 0, moved: true }
  }
  const nextFrom: GridContainer = { ...from, items: from.items.filter((entry) => entry.item.uid !== uid) }
  const nextTo: GridContainer = { ...to, items: [...to.items, { item: placed.item, x, y, rotated }] }
  return { ok: true, from: nextFrom, to: nextTo, merged: 0, moved: true }
}

/**
 * 在单个容器内拆堆（仓库/准备栏也用它）。
 *
 * 拆出来的新堆必须自己找到空位：找不到就整体失败，不改动原容器。
 */
export function splitWithin(
  container: GridContainer,
  uid: number,
  count: number,
  nextUid: () => number,
): { ok: true; container: GridContainer; item: ItemInstance } | { ok: false; error: string } {
  const placed = container.items.find((entry) => entry.item.uid === uid)
  if (!placed) return { ok: false, error: '物品不在这个容器里' }
  const def = itemDef(placed.item.def)
  if (!def || def.stack <= 1) return { ok: false, error: '这件不能拆' }
  try {
    const { container: next, item } = splitStack(container, uid, count)
    const placedItem: ItemInstance = { ...item, uid: nextUid() }
    const slot = findSlot(next, placedItem)
    if (!slot) return { ok: false, error: '没有空位放拆出来的那一份' }
    return {
      ok: true,
      container: { ...next, items: [...next.items, { item: placedItem, x: slot.x, y: slot.y, rotated: slot.rotated }] },
      item: placedItem,
    }
  } catch (error) {
    return { ok: false, error: error instanceof ItemError ? error.message : '拆分失败' }
  }
}

export interface MoveRequest {
  uid: number
  /** 目标容器。 */
  to: InvSlot
  x: number
  y: number
  rotated: boolean
}

export type InventoryMoveResult =
  | { ok: true; inventory: RaidInventory; merged: number; moved: boolean }
  | { ok: false; inventory: RaidInventory; error: string }

/**
 * 把一件东西搬到目标容器的 `(x, y)`。
 *
 * 三种结果：
 * 1. **落到空格**：校验占位后搬运（同容器 = 改坐标，跨容器 = 先移除再放入）；
 * 2. **落到同类可堆叠物品上**：按 `stack` 上限合并，合并不完的留在原处。
 *    这条是塔科夫最常用的操作（捡到一盒 30 发子弹，往身上那盒拖）；
 * 3. **放不下**：原样返回并给出原因，服务端把它回给客户端做提示。
 *
 * 失败时返回的是**入参原对象**，调用方可以直接拿它当"没有变化"。
 */
export function moveItem(inv: RaidInventory, req: MoveRequest): InventoryMoveResult {
  const found = locate(inv, req.uid)
  if (!found) return { ok: false, inventory: inv, error: '物品不在身上' }
  const from = containerOf(inv, found.slot)
  const to = containerOf(inv, req.to)
  const result = moveWithin(from, to, req.uid, req.x, req.y, req.rotated)
  if (!result.ok) return { ok: false, inventory: inv, error: result.error ?? '无法移动' }
  return {
    ok: true,
    inventory: put(inv, found.slot, req.to, result.from, result.to),
    merged: result.merged,
    moved: result.moved,
  }
}

/** 把两个容器的新状态写回同一个背包（同容器移动时 from/to 是同一个引用，不能写两次）。 */
function put(
  inv: RaidInventory,
  fromSlot: InvSlot,
  toSlot: InvSlot,
  from: GridContainer,
  to: GridContainer,
): RaidInventory {
  if (fromSlot === toSlot) {
    return { ...inv, [fromSlot]: to }
  }
  return { ...inv, [fromSlot]: from, [toSlot]: to }
}

/** 命中 `(x,y)` 的可堆叠物品（跳过自己）。 */
function stackAt(container: GridContainer, x: number, y: number, skipUid: number): PlacedItem | null {
  for (const placed of container.items) {
    if (placed.item.uid === skipUid) continue
    const def = itemDef(placed.item.def)
    if (!def) continue
    const w = placed.rotated ? def.h : def.w
    const h = placed.rotated ? def.w : def.h
    if (x >= placed.x && x < placed.x + w && y >= placed.y && y < placed.y + h) return placed
  }
  return null
}

/* ==========================================================================
 * 拆分 / 丢弃 / 放入
 * ========================================================================== */

export type SplitResult = { ok: true; inventory: RaidInventory; item: ItemInstance } | { ok: false; inventory: RaidInventory; error: string }

/**
 * 拆出一半（或指定数量）到同容器的空位。
 *
 * 拆出来的那一小堆必须自己找到位置 —— 弹药盒 2×2 只在原地拆是拆不动的，
 * 所以找不到空位就明确失败，而不是"拆了但没地方放"。
 *
 * `nextUid` 由调用方给（服务端发号、客户端预览用一个临时号）：拆出来的
 * 是新物品实例，必须有自己的 uid，否则两堆会共用一个 id、后续拖拽直接错乱。
 */
export function splitItem(
  inv: RaidInventory,
  uid: number,
  count: number,
  nextUid: () => number,
): SplitResult {
  const found = locate(inv, uid)
  if (!found) return { ok: false, inventory: inv, error: '物品不在身上' }
  const source = containerOf(inv, found.slot)
  const result = splitWithin(source, uid, count, nextUid)
  if (!result.ok) return { ok: false, inventory: inv, error: result.error }
  return { ok: true, inventory: { ...inv, [found.slot]: result.container }, item: result.item }
}

/** 丢弃：从身上移走（服务端只回提示，不生成地面实体 —— 见文档的取舍说明）。 */
export function dropItem(inv: RaidInventory, uid: number): { ok: boolean; inventory: RaidInventory; item: ItemInstance | null } {
  const found = locate(inv, uid)
  if (!found) return { ok: false, inventory: inv, item: null }
  const next = containerOf(inv, found.slot)
  return {
    ok: true,
    inventory: { ...inv, [found.slot]: { ...next, items: next.items.filter((entry) => entry.item.uid !== uid) } },
    item: found.placed.item,
  }
}

/** 往单个容器里塞一件（不抛异常，装不下返回 null）。 */
export function tryAddToContainer(container: GridContainer, item: ItemInstance): GridContainer | null {
  try {
    return addItem(container, item)
  } catch {
    return null
  }
}

/** 往身上塞一件（搜刮/购买/出生补给都走它）；装不下返回 null。 */
export function tryAddItem(inv: RaidInventory, item: ItemInstance): RaidInventory | null {
  // 先背包后口袋：战利品优先进大容器，口袋留给随身小件。
  for (const slot of ['backpack', 'pockets'] as const) {
    const next = tryAddToContainer(containerOf(inv, slot), item)
    if (next) return { ...inv, [slot]: next }
  }
  return null
}

/** 把容器里的东西全部取出（撤离时搬进仓库用）。 */
export function drain(container: GridContainer): { container: GridContainer; items: ItemInstance[] } {
  return {
    container: { ...container, items: [] },
    items: container.items.map((placed) => placed.item),
  }
}

/**
 * 一键整理：合并同类堆叠 → 大件优先 → 左上角首次适配。
 *
 * 为什么需要它：4×4 的背包被玩家塞过十几轮之后，会出现"明明还有 6 格空位，
 * 但 2×2 的急救包放不进去"的状态。手动拖到能放下为止是纯粹的体力活，
 * 塔科夫/暗区都用"整理"按钮解决 —— 规则必须和服务端同一份，否则两端排出来的
 * 位次会不一致，下一次拖拽就会被判定成"撞格"。
 *
 * 三条不变量：
 * 1. **不增不减**：整理的输入与输出必须是同一批物品（uid 与数量都守恒），
 *    任何一步失败就原样返回，宁可不整理也不能把东西弄丢。
 * 2. **只压紧不旋转到放不下**：`findSlot` 先试横放再试竖放，和手动拖拽一致。
 * 3. **稳定**：同面积物品按 uid 排，避免每次点"整理"都换一个样子。
 */
export function packContainer(container: GridContainer): GridContainer {
  const merged: ItemInstance[] = []
  // 1) 合并同类堆叠。先复制一份再改数量：直接改传入对象会让调用方手里的
  //    状态在"还没保存"的时候就被篡改，失败回滚时对不上账。
  for (const placed of container.items) {
    const def = itemDef(placed.item.def)
    if (!def) continue
    let left = placed.item.count
    if (def.stack > 1) {
      for (const target of merged) {
        if (target.def !== placed.item.def) continue
        const room = def.stack - target.count
        if (room <= 0) continue
        const take = Math.min(room, left)
        target.count += take
        left -= take
        if (left <= 0) break
      }
    }
    if (left > 0) merged.push({ ...placed.item, count: left })
  }

  // 2) 大件优先。面积相同按宽度降序（宽件更难塞进缝隙），再按 uid 保证稳定。
  const sorted = merged
    .map((item) => ({ item, def: itemDef(item.def)! }))
    .filter((entry) => entry.def !== undefined)
    .sort((a, b) => {
      const areaA = a.def.w * a.def.h
      const areaB = b.def.w * b.def.h
      if (areaA !== areaB) return areaB - areaA
      if (a.def.w !== b.def.w) return b.def.w - a.def.w
      return a.item.uid - b.item.uid
    })

  // 3) 逐个找位。任何一件放不下就整体放弃 —— 那说明这个容器本来就装不下
  //    这批东西（比如整理前就重叠着），此时"什么都不做"是唯一安全的结果。
  const packed = createGrid(container.cols, container.rows)
  for (const entry of sorted) {
    const slot = findSlot(packed, entry.item)
    if (!slot) return container
    packed.items.push({ item: entry.item, x: slot.x, y: slot.y, rotated: slot.rotated })
  }
  return packed
}

/* ==========================================================================
 * 序列化 / 读档校验
 * ========================================================================== */

/**
 * 读档清洗：档案文件可能来自旧版本、被手改过、或写一半被杀掉。
 *
 * 三件事必须做，否则一次坏档会让玩家进不去游戏：
 * 1. 丢掉指向不存在物品的条目；
 * 2. 丢掉越界/互相重叠的条目（重叠会让 `canPlace` 永远返回 false，背包
 *    看起来"满了但什么都没放"）；
 * 3. 合并同一个 uid 的重复条目（复制漏洞的典型残留）。
 */
export function sanitizeContainer(raw: unknown, cols: number, rows: number): GridContainer {
  const container = createGrid(cols, rows)
  if (!raw || typeof raw !== 'object') return container
  const source = raw as Partial<GridContainer>
  if (!Array.isArray(source.items)) return container

  const seen = new Set<number>()
  const items: PlacedItem[] = []
  for (const entry of source.items as PlacedItem[]) {
    if (!entry || typeof entry !== 'object') continue
    const item = entry.item
    if (!item || typeof item !== 'object') continue
    const uid = Number(item.uid)
    const def = itemDef(Number(item.def))
    if (!Number.isFinite(uid) || uid <= 0 || seen.has(uid) || !def) continue
    const x = Math.max(0, Math.floor(Number(entry.x) || 0))
    const y = Math.max(0, Math.floor(Number(entry.y) || 0))
    const rotated = entry.rotated === true
    const count = Math.max(1, Math.min(def.stack, Math.floor(Number(item.count) || 1)))
    const width = rotated ? def.h : def.w
    const height = rotated ? def.w : def.h
    if (x + width > cols || y + height > rows) continue
    // 与已接受的条目重叠 → 丢弃后到的这一件。
    const candidate: ItemInstance = { uid, def: def.id, count }
    if (item.inside) candidate.inside = sanitizeContainer(item.inside, item.inside.cols ?? 1, item.inside.rows ?? 1)
    if (!canPlace({ ...container, items }, candidate, x, y, rotated)) continue
    seen.add(uid)
    items.push({ item: candidate, x, y, rotated })
  }
  container.items = items
  return container
}

export function sanitizeRaidInventory(raw: unknown): RaidInventory {
  const source = (raw ?? {}) as Partial<RaidInventory>
  return {
    pockets: sanitizeContainer(source.pockets, POCKET_COLS, POCKET_ROWS),
    backpack: sanitizeContainer(source.backpack, BACKPACK_COLS, BACKPACK_ROWS),
  }
}

export function sanitizeStash(raw: unknown): StashState {
  const source = (raw ?? {}) as Partial<StashState>
  return {
    grid: sanitizeContainer(source.grid, STASH_COLS, STASH_ROWS),
    prep: sanitizeContainer(source.prep, PREP_COLS, PREP_ROWS),
  }
}

function round2(v: number): number {
  return Math.round(v * 100) / 100
}
