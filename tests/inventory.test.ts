/**
 * 背包/仓库的搬运规则。
 *
 * 这些函数是服务端裁决与客户端拖拽预览的**同一份**代码，一条断言松动就会
 * 变成"客户端能放、服务端拒绝"或者更糟的复制漏洞，所以边界要钉死。
 *
 * 注意 `tryAddItem` 走的是 `items.addItem` 的"优先合并同类堆"，所以想构造
 * "两堆同类弹药"必须手动布置容器 —— 否则一放进去就被合掉了。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  BACKPACK_COLS,
  BACKPACK_ROWS,
  POCKET_COLS,
  POCKET_ROWS,
  PREP_COLS,
  PREP_ROWS,
  STASH_COLS,
  STASH_ROWS,
  capacityOf,
  createRaidInventory,
  createStash,
  dropItem,
  findItemDeep,
  locate,
  moveItem,
  packContainer,
  sanitizeContainer,
  sanitizeRaidInventory,
  splitItem,
  tryAddItem,
  weightOf,
} from '../shared/src/inventory.ts'
import { createGrid, itemDef, itemDefByKey, type ItemInstance } from '../shared/src/items.ts'

const AMMO = itemDefByKey('ammo_45lc')!
const MED = itemDefByKey('medkit_small')!
const RIFLE = itemDefByKey('weapon_winfield')!

let nextUid = 1
function inst(key: string, count = 1): ItemInstance {
  const def = itemDefByKey(key)!
  return { uid: nextUid++, def: def.id, count }
}

/** 手动摆一件（绕过 addItem 的自动合并，测试"两堆同类"时必须这么造）。 */
function put(container: ReturnType<typeof createGrid>, key: string, count: number, x: number, y: number) {
  const item = inst(key, count)
  container.items.push({ item, x, y, rotated: false })
  return item
}

test('背包与仓库的默认尺寸', () => {
  const inv = createRaidInventory()
  assert.equal(inv.pockets.cols, POCKET_COLS)
  assert.equal(inv.pockets.rows, POCKET_ROWS)
  assert.equal(inv.backpack.cols, BACKPACK_COLS)
  assert.equal(inv.backpack.rows, BACKPACK_ROWS)
  const stash = createStash()
  assert.equal(stash.grid.cols, STASH_COLS)
  assert.equal(stash.grid.rows, STASH_ROWS)
  assert.equal(stash.prep.cols, PREP_COLS)
  assert.equal(stash.prep.rows, PREP_ROWS)
})

test('捡东西优先进背包，装不下返回 null', () => {
  let inv = createRaidInventory()
  // 4×2 的枪：4×4 背包正好放两把
  inv = tryAddItem(inv, inst('weapon_winfield'))!
  assert.ok(inv, '4×2 应该放得进 4×4')
  inv = tryAddItem(inv, inst('weapon_winfield'))!
  assert.equal(inv.backpack.items.length, 2)
  // 第三把：背包满、口袋只有 1 行，必须失败
  const third = tryAddItem(inv, inst('weapon_winfield'))
  assert.equal(third, null, '背包满了应该返回 null，而不是抛异常')
})

test('捡东西会自动合并同类堆叠（不是新增一条）', () => {
  let inv = createRaidInventory()
  inv = tryAddItem(inv, inst('ammo_45lc', 20))!
  inv = tryAddItem(inv, inst('ammo_45lc', 20))!
  // 30 上限：第一条装满 30，余下 10 另起一条
  const counts = inv.backpack.items.map((entry) => entry.item.count).sort((a, b) => b - a)
  assert.deepEqual(counts, [30, 10])
})

test('同容器重排：越界被拒绝，旋转后放得下', () => {
  let inv = createRaidInventory()
  const med = inst('medkit_small') // 1×2
  inv = tryAddItem(inv, med)!
  const out = moveItem(inv, { uid: med.uid, to: 'backpack', x: 4, y: 0, rotated: false })
  assert.equal(out.ok, false, 'x=4 越过右边界')
  // 旋转成 2×1：x=2 正好
  const ok = moveItem(inv, { uid: med.uid, to: 'backpack', x: 2, y: 0, rotated: true })
  assert.equal(ok.ok, true)
  if (ok.ok) {
    const found = locate(ok.inventory, med.uid)
    assert.equal(found?.placed.rotated, true)
    assert.equal(found?.placed.x, 2)
  }
})

test('跨容器搬运：1×1 进得了口袋，1×2 进不了', () => {
  let inv = createRaidInventory()
  const ammo = inst('ammo_45lc', 5)
  inv = tryAddItem(inv, ammo)!
  const moved = moveItem(inv, { uid: ammo.uid, to: 'pockets', x: 2, y: 0, rotated: false })
  assert.equal(moved.ok, true)
  if (moved.ok) {
    assert.equal(moved.inventory.backpack.items.length, 0)
    assert.equal(moved.inventory.pockets.items.length, 1)
  }
  // 医疗包 1×2 竖放高 2 > 口袋的 1 行
  let inv2 = createRaidInventory()
  const med = inst('medkit_small')
  inv2 = tryAddItem(inv2, med)!
  const bad = moveItem(inv2, { uid: med.uid, to: 'pockets', x: 0, y: 0, rotated: false })
  assert.equal(bad.ok, false, '口袋只有 1 行，1×2 放不下')
})

test('堆叠合并：目标满堆时不再合并，也不会挤掉别的物品', () => {
  const inv = createRaidInventory()
  const full = put(inv.backpack, 'ammo_45lc', 30, 0, 0)
  const loose = put(inv.backpack, 'ammo_45lc', 10, 1, 0)
  const res = moveItem(inv, { uid: loose.uid, to: 'backpack', x: 0, y: 0, rotated: false })
  assert.equal(res.ok, false, '满堆没空间，目标格又被占着，只能失败')
  assert.equal(locate(inv, full.uid)!.placed.item.count, 30)
})

test('堆叠合并：部分合并后余量留在原处', () => {
  const inv = createRaidInventory()
  const loose = put(inv.backpack, 'ammo_45lc', 10, 0, 0)
  const full = put(inv.backpack, 'ammo_45lc', 30, 1, 0)
  // 把满堆拖到 10 发那堆：30 → 10（并 20），满堆剩 10
  const merged = moveItem(inv, { uid: full.uid, to: 'backpack', x: 0, y: 0, rotated: false })
  assert.equal(merged.ok, true)
  if (merged.ok) {
    assert.equal(merged.merged, 20)
    assert.equal(merged.moved, false, '还有剩余，不应算整个移动')
    assert.equal(locate(merged.inventory, loose.uid)!.placed.item.count, 30)
    assert.equal(locate(merged.inventory, full.uid)!.placed.item.count, 10)
    // 余量留在原地（x=1,y=0）
    assert.equal(locate(merged.inventory, full.uid)!.placed.x, 1)
  }
})

test('堆叠合并：合完则源道具消失', () => {
  const inv = createRaidInventory()
  const base = put(inv.backpack, 'ammo_45lc', 20, 0, 0)
  const extra = put(inv.backpack, 'ammo_45lc', 10, 1, 0)
  const merged = moveItem(inv, { uid: extra.uid, to: 'backpack', x: 0, y: 0, rotated: false })
  assert.equal(merged.ok, true)
  if (merged.ok) {
    assert.equal(merged.merged, 10)
    assert.equal(merged.moved, true)
    assert.equal(locate(merged.inventory, extra.uid), null)
    assert.equal(locate(merged.inventory, base.uid)!.placed.item.count, 30)
  }
})

test('非法 uid：返回失败但不动数据', () => {
  const inv = createRaidInventory()
  const res = moveItem(inv, { uid: 9999, to: 'backpack', x: 0, y: 0, rotated: false })
  assert.equal(res.ok, false)
  assert.equal(res.inventory, inv)
})

test('拆分：拆出的一半要自己找到空位，且拿到新 uid', () => {
  let inv = createRaidInventory()
  const ammo = inst('ammo_45lc', 30)
  inv = tryAddItem(inv, ammo)!
  const split = splitItem(inv, ammo.uid, 10, () => 9001)
  assert.equal(split.ok, true)
  if (split.ok) {
    assert.equal(split.inventory.backpack.items.length, 2)
    assert.equal(locate(split.inventory, ammo.uid)!.placed.item.count, 20)
    assert.equal(locate(split.inventory, 9001)!.placed.item.count, 10)
    assert.equal(split.item.uid, 9001)
  }
  // 不可堆叠的东西不能拆
  let inv2 = createRaidInventory()
  const med = inst('medkit_small')
  inv2 = tryAddItem(inv2, med)!
  assert.equal(splitItem(inv2, med.uid, 1, () => 9002).ok, false)
})

test('拆分：两个容器都满时明确失败', () => {
  const inv = createRaidInventory()
  // 背包 4×4 用 1×2 医疗包填满
  for (let i = 0; i < 8; i++) put(inv.backpack, 'medkit_small', 1, i % 4, Math.floor(i / 4) * 2)
  // 口袋 4×1 用四个 1×1 填满，其中一个是弹药
  const ammo = put(inv.pockets, 'ammo_45lc', 30, 0, 0)
  put(inv.pockets, 'valuable_watch', 1, 1, 0)
  put(inv.pockets, 'material_gear', 1, 2, 0)
  put(inv.pockets, 'key_sawmill', 1, 3, 0)
  const res = splitItem(inv, ammo.uid, 10, () => 9003)
  assert.equal(res.ok, false, '没有空位时必须失败')
  assert.equal(res.inventory, inv, '失败不应改动背包')
})

test('丢弃：从对应容器移走，找不到返回失败', () => {
  let inv = createRaidInventory()
  const liq = inst('valuable_liquor')
  inv = tryAddItem(inv, liq)!
  const dropped = dropItem(inv, liq.uid)
  assert.equal(dropped.ok, true)
  assert.equal(dropped.inventory.backpack.items.length, 0)
  assert.equal(dropped.item?.uid, liq.uid)
  assert.equal(dropItem(dropped.inventory, liq.uid).ok, false)
})

test('重量与容量汇总', () => {
  let inv = createRaidInventory()
  inv = tryAddItem(inv, inst('ammo_45lc', 30))!
  // 30 发 × 0.02 = 0.6kg
  assert.equal(weightOf(inv), 0.6)
  const cap = capacityOf(inv)
  assert.equal(cap.used, 1)
  assert.equal(cap.total, BACKPACK_COLS * BACKPACK_ROWS + POCKET_COLS * POCKET_ROWS)
})

test('findItemDeep 能穿透子容器', () => {
  const inner = createGrid(2, 2)
  const deep = inst('valuable_watch')
  inner.items.push({ item: deep, x: 0, y: 0, rotated: false })
  const bag = createGrid(4, 4)
  const bagItem = inst('bag_small')
  bagItem.inside = inner
  bag.items.push({ item: bagItem, x: 0, y: 0, rotated: false })
  assert.equal(findItemDeep(bag, deep.uid)?.uid, deep.uid)
  assert.equal(findItemDeep(bag, 424242), null)
})

test('读档清洗：丢掉越界、重叠、重复 uid 与未知物品', () => {
  const raw = {
    cols: 4,
    rows: 4,
    items: [
      // 合法
      { item: { uid: 1, def: MED.id, count: 1 }, x: 0, y: 0, rotated: false },
      // 与上一件重叠（1×2 在 x=0,y=1 与 x=0,y=0 冲突）
      { item: { uid: 2, def: MED.id, count: 1 }, x: 0, y: 1, rotated: false },
      // 越界
      { item: { uid: 3, def: MED.id, count: 1 }, x: 4, y: 0, rotated: false },
      // 重复 uid
      { item: { uid: 1, def: MED.id, count: 1 }, x: 2, y: 0, rotated: false },
      // 未知物品
      { item: { uid: 4, def: 9999, count: 1 }, x: 3, y: 3, rotated: false },
      // 数量越界要收敛到堆叠上限
      { item: { uid: 5, def: AMMO.id, count: 500 }, x: 2, y: 2, rotated: false },
    ],
  }
  const clean = sanitizeContainer(raw, 4, 4)
  assert.deepEqual(
    clean.items.map((entry) => entry.item.uid).sort((a, b) => a - b),
    [1, 5],
  )
  assert.equal(clean.items.find((entry) => entry.item.uid === 5)!.item.count, AMMO.stack)
})

test('读档清洗：完全非法输入退化为空容器', () => {
  assert.deepEqual(sanitizeContainer(null, 4, 4).items, [])
  assert.deepEqual(sanitizeContainer('nonsense', 4, 4).items, [])
  assert.deepEqual(sanitizeContainer({ items: 'nope' }, 4, 4).items, [])
  const inv = sanitizeRaidInventory(undefined)
  assert.equal(inv.backpack.cols, BACKPACK_COLS)
  assert.equal(inv.pockets.rows, POCKET_ROWS)
})

test('旋转占位：步枪竖放是 2×4，背包放得下', () => {
  let inv = createRaidInventory()
  const rifle = inst('weapon_winfield')
  inv = tryAddItem(inv, rifle)!
  const rotated = moveItem(inv, { uid: rifle.uid, to: 'backpack', x: 2, y: 0, rotated: true })
  assert.equal(rotated.ok, true)
  if (rotated.ok) {
    const after = locate(rotated.inventory, rifle.uid)!.placed
    assert.equal(after.rotated, true)
    assert.equal(after.x, 2)
  }
  assert.equal(RIFLE.w, 4)
})

/* ==========================================================================
 * 一键整理
 * ========================================================================== */

test('整理：合并同类堆叠，数量守恒', () => {
  const grid = createGrid(4, 4)
  put(grid, 'ammo_45lc', 10, 0, 0)
  put(grid, 'ammo_45lc', 12, 3, 3)
  put(grid, 'ammo_45lc', 5, 1, 2)
  const packed = packContainer(grid)
  const ammo = packed.items.filter((entry) => itemDef(entry.item.def)?.key === 'ammo_45lc')
  assert.equal(ammo.length, 1)
  assert.equal(ammo[0]!.item.count, 27)
})

test('整理：超过单堆上限时拆成两堆，总量不变', () => {
  const grid = createGrid(4, 4)
  put(grid, 'ammo_45lc', 30, 0, 0)
  put(grid, 'ammo_45lc', 30, 2, 2)
  const packed = packContainer(grid)
  const ammo = packed.items.filter((entry) => itemDef(entry.item.def)?.key === 'ammo_45lc')
  assert.equal(ammo.length, 2)
  assert.equal(
    ammo.reduce((sum, entry) => sum + entry.item.count, 0),
    60,
  )
  for (const entry of ammo) assert.ok(entry.item.count <= AMMO.stack)
})

test('整理：大件先落位，碎件填缝，一件都不能少', () => {
  const grid = createGrid(4, 4)
  // 碎件先散在左上角、大件甩到最下面一行：整理后枪必须回到 (0,0)，
  // 而碎件要全部保留（面积从小到大依次填缝）。
  put(grid, 'valuable_watch', 1, 0, 0)
  put(grid, 'material_gear', 1, 1, 0)
  put(grid, 'medkit_small', 1, 2, 1)
  put(grid, 'weapon_winfield', 1, 0, 3)
  const before = new Set(grid.items.map((entry) => entry.item.uid))
  const packed = packContainer(grid)
  assert.deepEqual(
    new Set(packed.items.map((entry) => entry.item.uid)),
    before,
  )
  const rifle = packed.items.find((entry) => itemDef(entry.item.def)?.key === 'weapon_winfield')!
  assert.equal(rifle.x, 0)
  assert.equal(rifle.y, 0)
})

test('整理：装不下的容器原样返回（宁可不动，也不能丢）', () => {
  // 2×2 里塞一把 4×2 的枪：本来就非法，整理必须放弃而不是把它删掉
  const grid = createGrid(2, 2)
  put(grid, 'weapon_winfield', 1, 0, 0)
  const packed = packContainer(grid)
  assert.equal(packed, grid)
  assert.equal(packed.items.length, 1)
})

test('整理：竖着放的 1×2 物品仍然能放下', () => {
  const grid = createGrid(2, 2)
  const item = inst('medkit_small')
  grid.items.push({ item, x: 0, y: 0, rotated: true })
  const packed = packContainer(grid)
  assert.equal(packed.items.length, 1)
  assert.equal(packed.items[0]!.item.uid, item.uid)
})
