/**
 * 背包协议的往返与**恶意输入**。
 *
 * JSON 负载是客户端完全可控的：服务端后面会拿 uid 去查容器、拿坐标去算占格。
 * 解码器必须在入口就把 NaN / 负数 / 超大坐标 / 未知 op 挡掉，否则错误会被
 * 带到物理与背包逻辑里，表现成"随机丢东西"或者"背包看起来满了"。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  Msg,
  decodeInventory,
  decodeInventoryAction,
  encodeInventory,
  encodeInventoryAction,
  encodeJsonPacket,
} from '../shared/src/protocol.ts'
import { createGrid, itemDefByKey } from '../shared/src/items.ts'

const AMMO = itemDefByKey('ammo_45lc')!
const MED = itemDefByKey('medkit_small')!

function inventoryPacket() {
  const backpack = createGrid(4, 4)
  backpack.items.push({ item: { uid: 7, def: AMMO.id, count: 30 }, x: 0, y: 0, rotated: false })
  backpack.items.push({ item: { uid: 8, def: MED.id, count: 1 }, x: 2, y: 0, rotated: true })
  const pockets = createGrid(4, 1)
  pockets.items.push({ item: { uid: 9, def: MED.id, count: 1 }, x: 0, y: 0, rotated: false })
  return {
    backpack,
    pockets,
    weight: 1.4,
    value: 135,
    equipment: { primary: '温菲尔德', primaryAmmo: 6, primaryReserve: 24, secondary: '柯尔特', melee: '猎刀' },
  }
}

test('背包包：往返保持容器、堆叠与旋转', () => {
  const packet = inventoryPacket()
  const decoded = decodeInventory(encodeInventory(packet))
  assert.equal(decoded.weight, 1.4)
  assert.equal(decoded.value, 135)
  assert.equal(decoded.equipment.primary, '温菲尔德')
  assert.equal(decoded.backpack.items.length, 2)
  const med = decoded.backpack.items.find((entry) => entry.item.uid === 8)!
  assert.equal(med.rotated, true)
  assert.equal(med.item.def, MED.id)
  assert.equal(decoded.pockets.items[0]!.item.count, 1)
})

test('背包包：首字节是 Msg.Inventory，长度前缀与实际长度一致', () => {
  const buffer = encodeInventory(inventoryPacket())
  const view = new DataView(buffer)
  assert.equal(view.getUint8(0), Msg.Inventory)
  assert.equal(view.getUint16(1, true), buffer.byteLength - 3)
})

test('背包操作：五种操作往返', () => {
  const actions = [
    { op: 'move' as const, uid: 7, to: 'pockets' as const, x: 3, y: 0, rotated: true },
    { op: 'split' as const, uid: 7, count: 10 },
    { op: 'drop' as const, uid: 8 },
    { op: 'use' as const, uid: 9 },
    { op: 'pack' as const },
  ]
  for (const action of actions) {
    assert.deepEqual(decodeInventoryAction(encodeInventoryAction(action)), action)
  }
})

test('背包操作：拒绝非法 uid 与坐标', () => {
  const bad = [
    { op: 'move', uid: 0, to: 'backpack', x: 0, y: 0, rotated: false },
    { op: 'move', uid: -1, to: 'backpack', x: 0, y: 0, rotated: false },
    { op: 'move', uid: 1.5, to: 'backpack', x: 0, y: 0, rotated: false },
    { op: 'move', uid: 1, to: 'stash', x: 0, y: 0, rotated: false },
    { op: 'move', uid: 1, to: 'backpack', x: 0.5, y: 0, rotated: false },
    { op: 'move', uid: 1, to: 'backpack', x: 300, y: 0, rotated: false },
    { op: 'move', uid: 1, to: 'backpack', x: -3, y: 0, rotated: false },
    { op: 'split', uid: 1, count: 0 },
    { op: 'split', uid: 1, count: 2.5 },
    { op: 'sell', uid: 1 },
    { op: 'drop' },
  ]
  for (const action of bad) {
    assert.throws(() => decodeInventoryAction(encodeJsonPacket(Msg.InventoryAction, action)), `应该拒绝 ${JSON.stringify(action)}`)
  }
})

test('背包包：类型不符 / 长度被截断都要抛错', () => {
  const buffer = encodeInventory(inventoryPacket())
  assert.throws(() => decodeInventory(encodeJsonPacket(Msg.Text, { a: 1 })), '类型不符')
  const truncated = buffer.slice(0, buffer.byteLength - 5)
  assert.throws(() => decodeInventory(truncated), '长度不符')
})

test('通用 JSON 包：空负载解成 null，超长被拒', () => {
  const empty = encodeJsonPacket(Msg.Inventory, null)
  assert.equal(new DataView(empty).getUint16(1, true), 4) // "null"
  assert.throws(() => encodeJsonPacket(Msg.Inventory, { pad: 'x'.repeat(70000) }))
})
