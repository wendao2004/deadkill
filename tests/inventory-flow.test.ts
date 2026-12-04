/**
 * 背包生命周期：进局带货、背包操作、死亡掉包、撤离入库。
 *
 * 这些是"塔科夫式"的核心风险链，任何一环断了都会变成刷物资的漏洞：
 * - 进局不带扣仓库 → 无限白嫖装备；
 * - 死亡不掉包 → 没有风险；
 * - 撤离不入库 → 白打一晚。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createGrid,
  itemDefByKey,
  type GridContainer,
  type ItemInstance,
} from '../shared/src/items.ts'
import { createRaidInventory, locate } from '../shared/src/inventory.ts'
import { initPhysics } from '../shared/src/worldbuild.ts'
import { World } from '../server/src/world.ts'
import type { WebSocket } from 'ws'

let physicsReady: Promise<void> | null = null

interface FakeSocket {
  readyState: number
  sent: ArrayBuffer[]
  send: (buffer: ArrayBuffer) => void
  close: () => void
}

interface Internals {
  players: Map<number, PlayerLike>
  bodyCaches: { id: number; items: ItemInstance[] }[]
  completePersonalExtract(player: PlayerLike): void
  kill(victim: PlayerLike, killerId: number, headshot: boolean): void
}

interface PlayerLike {
  id: number
  inventory: ReturnType<typeof createRaidInventory>
  alive: boolean
  carriedValue: number
  profileId: string
  character: { feet: { x: number; y: number; z: number } }
}

async function boot(options: {
  onRaidStart?: (userId: string) => GridContainer | null
  onExtract?: (userId: string, items: ItemInstance[]) => void
}): Promise<{ world: World; internals: Internals; join: (name: string) => PlayerLike }> {
  physicsReady ??= initPhysics()
  await physicsReady
  const world = new World({ id: `inv-${Math.random().toString(36).slice(2)}`, ...options })
  const internals = world as unknown as Internals
  const socket: FakeSocket = { readyState: 1, sent: [], send: () => {}, close: () => {} }
  return {
    world,
    internals,
    join: (name) => {
      const joined = world.addPlayer(socket as unknown as WebSocket, name, 'user-' + name)!
      return internals.players.get(joined.id)!
    },
  }
}

test('进局带货：出击准备栏原样变成背包', async () => {
  const prep = createGrid(4, 4)
  const watch = itemDefByKey('valuable_watch')!
  const ammo = itemDefByKey('ammo_45lc')!
  prep.items.push({ item: { uid: 11, def: watch.id, count: 1 }, x: 2, y: 3, rotated: false })
  prep.items.push({ item: { uid: 12, def: ammo.id, count: 30 }, x: 0, y: 0, rotated: false })

  let taken = 0
  const h = await boot({
    onRaidStart: () => {
      taken += 1
      return prep
    },
  })
  const player = h.join('带货')
  assert.equal(taken, 1, 'addPlayer 时必须取一次准备栏')
  assert.equal(player.inventory.backpack.items.length, 2)
  const placed = locate(player.inventory, 11)
  assert.ok(placed, '带进来的怀表必须在背包里')
  assert.equal(placed!.placed.x, 2, '玩家自己摆的位次要保留')
  assert.equal(placed!.placed.y, 3)
})

test('背包操作：移动生效，非法 uid 不改状态', async () => {
  const h = await boot({})
  const player = h.join('整理')
  const before = JSON.stringify(player.inventory)
  // 绷带是 1×2，塞不进 1 行高的口袋；拿一件 1×1 的怀表来测跨容器搬运。
  const watch = itemDefByKey('valuable_watch')!
  player.inventory.backpack.items.push({
    item: { uid: 1_700_001, def: watch.id, count: 1 },
    x: 3,
    y: 3,
    rotated: false,
  })
  h.world.applyInventoryAction(player.id, {
    op: 'move',
    uid: 1_700_001,
    to: 'pockets',
    x: 3,
    y: 0,
    rotated: false,
  })
  const moved = locate(player.inventory, 1_700_001)
  assert.equal(moved?.slot, 'pockets', '应该搬进口袋')
  // 非法 uid：状态必须原样
  const afterMove = JSON.stringify(player.inventory)
  h.world.applyInventoryAction(player.id, { op: 'move', uid: 999999, to: 'backpack', x: 0, y: 0, rotated: false })
  h.world.applyInventoryAction(player.id, { op: 'drop', uid: 999999 })
  assert.equal(JSON.stringify(player.inventory), afterMove)
  assert.notEqual(afterMove, before)
})

test('死亡掉包：背包物品进尸体缓存，背包清空', async () => {
  const h = await boot({})
  const victim = h.join('死者')
  const killer = h.join('凶手')
  const watch = itemDefByKey('valuable_watch')!
  victim.inventory = {
    pockets: createRaidInventory().pockets,
    backpack: (() => {
      const grid = createGrid(4, 4)
      grid.items.push({ item: { uid: 1_500_001, def: watch.id, count: 1 }, x: 0, y: 0, rotated: false })
      return grid
    })(),
  }
  h.internals.kill(victim, killer.id, false)
  assert.equal(h.internals.bodyCaches.length, 1, '应该留下一具可搜的尸体')
  const cache = h.internals.bodyCaches[0]!
  assert.equal(cache.items.length, 1)
  assert.equal(cache.items[0]!.uid, 1_500_001, '尸体缓存要保留原 uid')
  assert.equal(victim.inventory.backpack.items.length, 0, '死亡必须清空背包')
})

test('撤离入库：背包物品交给档案，背包清空', async () => {
  const received: ItemInstance[][] = []
  const h = await boot({
    onExtract: (_userId, items) => received.push(items),
  })
  const player = h.join('撤离者')
  const liq = itemDefByKey('valuable_liquor')!
  player.inventory.backpack.items.push({
    item: { uid: 1_600_001, def: liq.id, count: 1 },
    x: 1,
    y: 1,
    rotated: false,
  })
  player.alive = true
  h.internals.completePersonalExtract(player)
  assert.equal(received.length, 1, '撤离必须回调一次入库')
  assert.equal(received[0]!.length, 2, '出生绷带 + 烈酒都要带出去')
  assert.ok(received[0]!.some((item) => item.def === liq.id))
  assert.equal(player.inventory.backpack.items.length, 0, '撤离后背包清空')
})
