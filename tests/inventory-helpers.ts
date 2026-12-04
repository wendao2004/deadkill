/**
 * 测试用：旧 `LootItem[]` 视图 ↔ 塔科夫网格背包。
 *
 * 背包改成网格之后，测试里"给某人 2 条绷带""他现在有哪几类东西"这两件事
 * 仍然按旧枚举写最省事 —— 这层桥只服务测试，不进游戏代码。
 */
import { LOOT_ITEM_KEY } from '../shared/src/loot.ts'
import { createRaidInventory, tryAddItem, type RaidInventory } from '../shared/src/inventory.ts'
import { itemDef, itemDefByKey } from '../shared/src/items.ts'
import type { LootItem } from '../shared/src/protocol.ts'

const ID_BY_KEY = new Map<string, number>(
  Object.entries(LOOT_ITEM_KEY).map(([id, key]) => [key, Number(id)]),
)

let nextUid = 500_000

/** 覆盖式构造一个背包：按旧枚举往里塞（出生绷带也会被覆盖，与旧语义一致）。 */
export function fillLoot(items: LootItem[]): RaidInventory {
  let inv = createRaidInventory()
  for (const entry of items) {
    const key = LOOT_ITEM_KEY[entry.id]
    const def = key ? itemDefByKey(key) : null
    if (!def) continue
    let left = entry.count
    while (left > 0) {
      const chunk = Math.min(left, def.stack)
      const next = tryAddItem(inv, { uid: nextUid++, def: def.id, count: chunk })
      if (!next) break
      inv = next
      left -= chunk
    }
  }
  return inv
}

/** 汇总成旧枚举视图（按 id 升序，和 HUD 的显示顺序一致）。 */
export function lootOf(inv: RaidInventory): LootItem[] {
  const totals = new Map<number, number>()
  for (const container of [inv.backpack, inv.pockets]) {
    for (const placed of container.items) {
      const key = itemDef(placed.item.def)?.key
      if (!key) continue
      const id = ID_BY_KEY.get(key)
      if (id === undefined) continue
      totals.set(id, (totals.get(id) ?? 0) + placed.item.count)
    }
  }
  return [...totals.entries()]
    .map(([id, count]) => ({ id, count }))
    .sort((a, b) => a.id - b.id)
}

/** 背包里某件物品的总数。 */
export function countOf(inv: RaidInventory, id: number): number {
  return lootOf(inv).find((entry) => entry.id === id)?.count ?? 0
}
