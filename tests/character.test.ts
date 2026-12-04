import test from 'node:test'
import assert from 'node:assert/strict'

import { initPhysics, buildLevelWorld } from '../shared/src/worldbuild.ts'
import { Character, stateFlagsOf } from '../shared/src/character.ts'
import { computeMoveVelocity } from '../shared/src/sim.ts'
import { Buttons, StateFlags } from '../shared/src/constants.ts'
import type { LevelDef } from '../shared/src/level.ts'

/**
 * 角色输入边沿的回归测试。
 *
 * 2026-11-08 的线上问题："长按空格人物一直抖"。根因是预测回滚：
 * 回滚把角色拨回服务端位置时顺手清掉了 jumpLatch / prevJumpHeld，
 * 重放的第一帧就把"仍然按住的空格"当成一次新的按下 —— 每次网络修正都
 * 多跳一次，预测误差又把下一次修正引出来，形成自激振荡。
 */

const FLAT: LevelDef = {
  id: 'flat-test',
  name: '平坦测试场',
  biome: 'forest',
  groundY: 0,
  boundsHalf: 20,
  groundMaterial: 'mud',
  fogColor: 0x000000,
  fogDensity: 0.01,
  boxes: [],
  spawns: [{ x: 0, y: 0, z: 0 }],
  zones: [{ name: '空地', x: 0, z: 0, radius: 20 }],
  clues: [],
  nests: [],
  extracts: [],
}

/** 前方 0.9m 高的台面：翻越与空中攀沿都用它。 */
const LEDGE: LevelDef = {
  ...FLAT,
  id: 'ledge-test',
  name: '台面测试场',
  boxes: [{ x: 0, y: 0.45, z: -2.2, hx: 2, hy: 0.45, hz: 0.7, material: 'stone' }],
}

const DT = 1 / 60
const HELD_JUMP = { forward: 0, right: 0, yaw: 0, pitch: 0, buttons: Buttons.Jump }
const RUN_FORWARD = { forward: 1, right: 0, yaw: 0, pitch: 0, buttons: 0 }

await initPhysics()

function makeCharacter(world: ReturnType<typeof buildLevelWorld>): Character {
  return new Character(world, { x: 0, y: 0, z: 0 })
}

test('长按空格只起跳一次', () => {
  const world = buildLevelWorld(FLAT)
  const c = makeCharacter(world)
  let jumps = 0
  let wasAirborne = false
  for (let i = 0; i < 120; i++) {
    c.step(world, HELD_JUMP, DT)
    world.step()
    const airborne = !c.grounded
    if (airborne && !wasAirborne && c.vy > 1) jumps++
    wasAirborne = airborne
  }
  world.free()
  assert.equal(jumps, 1, '按住空格不应该反复起跳')
})

test('预测回滚重放不会把按住空格当成新的按下', () => {
  const world = buildLevelWorld(FLAT)
  const c = makeCharacter(world)
  // 先完整跳一次并落回地面（此时空格仍按住，jumpLatch = true）
  for (let i = 0; i < 60; i++) {
    c.step(world, HELD_JUMP, DT)
    world.step()
  }
  assert.ok(c.grounded, '应该已经落地')

  const before = c.feet.y
  // 模拟一次网络修正：拨回权威位置（保留输入边沿状态）并重放按住空格的输入
  c.teleport({ x: c.feet.x, y: c.feet.y, z: c.feet.z }, true)
  c.step(world, HELD_JUMP, DT)
  world.step()

  const after = c.feet.y
  world.free()
  assert.ok(Math.abs(after - before) < 0.01, `重放不应该再次起跳（${before} → ${after}）`)
})

test('松开 Shift 后冲刺速度平滑回落到步行', () => {
  const world = buildLevelWorld(FLAT)
  const c = makeCharacter(world)
  const sprint = { forward: 1, right: 0, yaw: 0, pitch: 0, buttons: Buttons.Sprint }
  for (let i = 0; i < 40; i++) {
    c.step(world, sprint, DT)
    world.step()
  }
  const before = Math.hypot(c.vx, c.vz)
  assert.ok(before > 6.5, `冲刺速度应该到 7 左右（${before.toFixed(2)}）`)

  // 松开 Shift 的第一帧：不能原地掉成步行
  c.step(world, RUN_FORWARD, DT)
  world.step()
  const after1 = Math.hypot(c.vx, c.vz)
  assert.ok(after1 > 6.0, `松手第一帧不应该骤降到步行（${after1.toFixed(2)}）`)

  // 渐变结束：回到步行速度附近
  for (let i = 0; i < 30; i++) {
    c.step(world, RUN_FORWARD, DT)
    world.step()
  }
  const after2 = Math.hypot(c.vx, c.vz)
  const sprinting = c.sprinting
  world.free()
  assert.ok(after2 > 4.0 && after2 < 5.2, `最终应回落到步行速度（${after2.toFixed(2)}）`)
  assert.equal(sprinting, false, '渐变结束后冲刺状态应关闭')
})

test('硬着陆后 0.16s 内不能起跑，之后恢复', () => {
  const world = buildLevelWorld(FLAT)
  const c = makeCharacter(world)
  c.teleport({ x: 0, y: 5, z: 0 })
  const sprint = { forward: 1, right: 0, yaw: 0, pitch: 0, buttons: Buttons.Sprint }
  // 自由下落直到落地
  for (let i = 0; i < 120 && !c.grounded; i++) {
    c.step(world, { ...sprint, buttons: 0 }, DT)
    world.step()
  }
  assert.ok(c.grounded, '应该已经落地')
  // 落地第一帧按住冲刺：不允许起跑
  c.step(world, sprint, DT)
  world.step()
  const early = c.sprinting
  // 缓冲结束后可以起跑（0.05s 起步延迟之外）
  for (let i = 0; i < 24; i++) {
    c.step(world, sprint, DT)
    world.step()
  }
  const late = c.sprinting
  world.free()
  assert.equal(early, false, '硬着陆后立刻起跑应被缓冲挡住')
  assert.equal(late, true, '缓冲结束后应恢复起跑')
})

test('空中贴墙按跳 = 蹬墙跳：弹开、向上、切向动量保留', () => {
  const wallLevel: LevelDef = {
    ...FLAT,
    id: 'wall-test',
    name: '墙面测试场',
    boxes: [{ x: 0, y: 3, z: -1.6, hx: 2, hy: 3, hz: 0.3, material: 'stone' }],
  }
  const world = buildLevelWorld(wallLevel)
  const c = makeCharacter(world)
  // 空中朝墙飞（墙在 -Z 方向，表面 z=-1.3）
  c.teleport({ x: 0, y: 1.1, z: -0.6 })
  c.vz = -2.4
  const push = { forward: 1, right: 0, yaw: 0, pitch: 0, buttons: 0 }
  for (let i = 0; i < 10; i++) {
    c.step(world, push, DT)
    world.step()
  }
  const yBefore = c.feet.y
  const wallJump = { ...push, buttons: Buttons.Jump }
  c.step(world, wallJump, DT)
  world.step()
  const vy = c.vy
  const vz = c.vz
  for (let i = 0; i < 6; i++) {
    c.step(world, push, DT)
    world.step()
  }
  const yAfter = c.feet.y
  world.free()
  assert.ok(vy > 3.5, `蹬墙跳应向上弹（vy=${vy.toFixed(2)}）`)
  assert.ok(vz > 3, `应该被推离墙面（vz=${vz.toFixed(2)}）`)
  assert.ok(yAfter > yBefore, '蹬墙跳之后高度不应该往下掉')
})

test('两面墙之间可以连跳（切向动量 + 空中转向）', () => {
  // 左右各一堵墙，间距 2.6m：左墙表面 x=-1.05，右墙表面 x=+1.05。
  const corridor: LevelDef = {
    ...FLAT,
    id: 'corridor-test',
    name: '蹬墙连跳测试场',
    boxes: [
      { x: -1.4, y: 3, z: 0, hx: 0.35, hy: 3, hz: 8, material: 'stone' },
      { x: 1.4, y: 3, z: 0, hx: 0.35, hy: 3, hz: 8, material: 'stone' },
    ],
  }
  const world = buildLevelWorld(corridor)
  const c = makeCharacter(world)
  c.teleport({ x: -0.5, y: 1.4, z: 0 })
  c.vx = -2.6
  const base = { forward: 0, right: 1, yaw: 0, pitch: 0 }
  let bounces = 0
  let lastVy = 0
  let signFlips = 0
  let lastVx = c.vx
  for (let i = 0; i < 240; i++) {
    // 每两帧点一次跳（latch 需要松开一帧），同时一直朝右推：
    // 玩家在实战里就是"按住方向 + 贴着墙点跳"连跳的。
    const buttons = i % 2 === 0 ? Buttons.Jump : 0
    c.step(world, { ...base, buttons }, DT)
    world.step()
    if (c.vy > 4 && lastVy < 3) {
      bounces++
      if (Math.sign(c.vx) !== Math.sign(lastVx)) signFlips++
    }
    lastVy = c.vy
    if (Math.abs(c.vx) > 0.5) lastVx = c.vx
    if (bounces >= 2 && signFlips >= 1) break
  }
  world.free()
  assert.ok(bounces >= 2, `应该能在两面墙之间连跳（只弹了 ${bounces} 次）`)
  assert.ok(signFlips >= 1, '两次蹬墙的水平方向应该相反（一左一右）')
})

test('滑铲跳保留动量，落地按住蹲续滑（slide-hop 链）', () => {
  const world = buildLevelWorld(FLAT)
  const c = makeCharacter(world)
  const sprint = { forward: 1, right: 0, yaw: 0, pitch: 0, buttons: Buttons.Sprint }
  for (let i = 0; i < 60; i++) {
    c.step(world, sprint, DT)
    world.step()
  }
  // 滑铲
  const slide = { forward: 1, right: 0, yaw: 0, pitch: 0, buttons: Buttons.Sprint | Buttons.Crouch }
  for (let i = 0; i < 18; i++) {
    c.step(world, slide, DT)
    world.step()
  }
  const beforeJump = Math.hypot(c.vx, c.vz)
  // 滑铲跳
  const slideJump = { ...slide, buttons: Buttons.Sprint | Buttons.Crouch | Buttons.Jump }
  c.step(world, slideJump, DT)
  world.step()
  const afterJump = Math.hypot(c.vx, c.vz)
  // grounded 是控制器在移动之后才给的结果：再推一帧才能读到"已离地"。
  c.step(world, slide, DT)
  world.step()
  const airborne = !c.grounded
  // 空中一直按住蹲：落地应当自动续滑
  let resumed = false
  let resumeSpeed = 0
  for (let i = 0; i < 120; i++) {
    c.step(world, slide, DT)
    world.step()
    if (c.sliding && !resumed) {
      resumed = true
      resumeSpeed = Math.hypot(c.vx, c.vz)
    }
  }
  world.free()
  assert.ok(beforeJump > 7.5, `滑铲中应该有速度（${beforeJump.toFixed(2)}）`)
  assert.ok(airborne, '滑铲跳应该离地')
  assert.ok(
    afterJump > 7.5 && afterJump > beforeJump - 0.5,
    `滑铲跳不该吃掉动量（跳前 ${beforeJump.toFixed(2)} → 跳后 ${afterJump.toFixed(2)}）`,
  )
  assert.ok(resumed, '落地按住蹲应该自动续滑')
  assert.ok(resumeSpeed > 5.5, `续滑第一帧的速度不该掉回步行（${resumeSpeed.toFixed(2)}）`)
})

/**
 * 预测回滚不许打断"动作状态机"。
 *
 * 2026-11-24 的线上手感问题："滑铲像被拽住、人走起来一卡一卡"。
 * 20Hz 快照每 50ms 触发一次 reconcile → teleport(keepInputState=true)，
 * 修复前它会顺手把 sliding / sprinting 清掉：一次 1.15s 的滑铲只活 3 帧，
 * 之后速度在 1.74 与 2.44 之间来回跳；冲刺也永远攒不满 0.05s 起步延迟。
 */
test('预测回滚不会打断滑铲', () => {
  const world = buildLevelWorld(FLAT)
  const c = makeCharacter(world)
  const sprint = { forward: 1, right: 0, yaw: 0, pitch: 0, buttons: Buttons.Sprint }
  const slide = { forward: 1, right: 0, yaw: 0, pitch: 0, buttons: Buttons.Sprint | Buttons.Crouch }
  for (let i = 0; i < 60; i++) {
    c.step(world, sprint, DT)
    world.step()
  }
  const from = c.feet

  let slideFrames = 0
  let minWhileSliding = Infinity
  for (let i = 0; i < 150; i++) {
    // 每 3 帧一次修正 = 20Hz 快照。修正只拨位置（服务端速度原样写回）。
    if (i % 3 === 0 && i > 0) {
      const vx = c.vx
      const vz = c.vz
      c.teleport({ x: c.feet.x, y: c.feet.y, z: c.feet.z }, true)
      c.vx = vx
      c.vz = vz
      world.step()
    }
    c.step(world, slide, DT)
    world.step()
    if (c.sliding) {
      slideFrames++
      minWhileSliding = Math.min(minWhileSliding, Math.hypot(c.vx, c.vz))
    }
  }
  const travelled = Math.hypot(c.feet.x - from.x, c.feet.z - from.z)
  world.free()

  // 1.15s 的滑铲在 60Hz 下是 ~68 帧；给网络修正留 10 帧余量。
  assert.ok(slideFrames > 58, `滑铲应该完整活过一次滑行（只活了 ${slideFrames} 帧）`)
  assert.ok(travelled > 8.5, `滑行距离不应被修正吃掉（只走了 ${travelled.toFixed(2)}m）`)
  // 滑铲中速度必须单调衰减，不能出现"刹住又弹起"的锯齿。
  assert.ok(minWhileSliding > 2.3, `滑铲速度不应掉到蹲行以下（最低 ${minWhileSliding.toFixed(2)}）`)
})

test('预测回滚不会重置冲刺的起步延迟', () => {
  const world = buildLevelWorld(FLAT)
  const c = makeCharacter(world)
  const sprint = { forward: 1, right: 0, yaw: 0, pitch: 0, buttons: Buttons.Sprint }
  for (let i = 0; i < 40; i++) {
    c.step(world, sprint, DT)
    world.step()
  }
  assert.equal(c.sprinting, true, '先要进入冲刺')
  for (let i = 0; i < 30; i++) {
    // 每 3 帧一次修正：sprintHold 若被清零，sprinting 会在 false/true 之间抖。
    if (i % 3 === 0) {
      const vx = c.vx
      const vz = c.vz
      c.teleport({ x: c.feet.x, y: c.feet.y, z: c.feet.z }, true)
      c.vx = vx
      c.vz = vz
      world.step()
    }
    c.step(world, sprint, DT)
    world.step()
    assert.equal(c.sprinting, true, `第 ${i} 帧冲刺被网络修正打断了`)
  }
  world.free()
})

test('出生/复活用的 teleport 仍然清空全部动作状态', () => {
  const world = buildLevelWorld(FLAT)
  const c = makeCharacter(world)
  const sprint = { forward: 1, right: 0, yaw: 0, pitch: 0, buttons: Buttons.Sprint }
  for (let i = 0; i < 40; i++) {
    c.step(world, sprint, DT)
    world.step()
  }
  c.teleport({ x: 0, y: 0, z: 0 })
  world.free()
  assert.equal(c.sprinting, false, '复活不该继承上一具身体的冲刺')
  assert.equal(c.sliding, false, '复活不该继承上一具身体的滑铲')
})

// ---------------------------------------------------------------- 跳跃/蹬墙/翻越手感
// 2026-11-24 玩家反馈："跳跃判定卡卡的，蹬墙或爬墙过度不自然"。根因有三个：
// ①空中速度超过补充上限（3.4）后输入完全不改变方向，蹬墙跳的 5.4 m/s 是一条
//   直线；②抓墙判定先于翻沿、且允许上升段（vy<3.5）抓，跳向矮台先被"粘"住
//   急停；③翻越落点只探一个固定 0.28m 深度，探测点常落在墙皮外侧，翻越
//   失败掉进抓墙分支，变成沿墙皮"过度攀爬"。

const THICK_LEDGE: LevelDef = {
  ...FLAT,
  id: 'thick-ledge-test',
  name: '厚台面测试场',
  // 1.0m 高、0.8m 厚的石台：旧的单深度落点探测在它面前经常失败。
  boxes: [{ x: 0, y: 0.5, z: -2.4, hx: 1.5, hy: 0.5, hz: 0.4, material: 'stone' }],
}

test('空中超速动量可以被转向（蹬墙跳不再是一条直线）', () => {
  // 蹬墙跳出去：5.4 m/s 沿 +Z。玩家把视角转向 +X（yaw = -π/2 → forward=(1,0,0)）。
  let vx = 0
  let vz = 5.4
  const steer = { forward: 1, right: 0, yaw: -Math.PI / 2, pitch: 0, buttons: 0 }
  const state = { vx, vz, grounded: false }
  for (let i = 0; i < 30; i++) {
    const move = computeMoveVelocity(steer, state, DT, false)
    state.vx = move.vx
    state.vz = move.vz
  }
  const speed = Math.hypot(state.vx, state.vz)
  // 方向明显偏向 +X；速度不超过旧模型的上限（动量 + 空中补充的矢量合）。
  assert.ok(state.vx > 1.5, `往 +X 看了半秒，速度还几乎没转过来（vx=${state.vx}）`)
  assert.ok(state.vz < 5.39, 'Z 分量应该被转走一部分')
  assert.ok(speed < 7.5, `转向不该把速度吹到矢量合之外（${speed}）`)
})

test('跳向矮台是翻越，不是被粘在墙皮上', () => {
  const world = buildLevelWorld(LEDGE)
  const c = makeCharacter(world)
  const run = { forward: 1, right: 0, yaw: 0, pitch: 0, buttons: Buttons.Jump }
  let everClimbed = false
  let onTop = false
  for (let i = 0; i < 90; i++) {
    c.step(world, run, DT)
    world.step()
    if (c.climbing) everClimbed = true
    if (c.feet.y > 0.85) {
      onTop = true
      break
    }
  }
  world.free()
  assert.equal(everClimbed, false, '0.9m 的台面不该触发抓墙攀爬')
  assert.ok(onTop, '跑跳向矮台应该被翻上去（y>0.85）')
})

test('0.8m 厚的石台也能翻上去（多深度落点探测）', () => {
  const world = buildLevelWorld(THICK_LEDGE)
  const c = makeCharacter(world)
  const run = { forward: 1, right: 0, yaw: 0, pitch: 0, buttons: Buttons.Jump }
  let everClimbed = false
  let onTop = false
  for (let i = 0; i < 120; i++) {
    c.step(world, run, DT)
    world.step()
    if (c.climbing) everClimbed = true
    if (c.feet.y > 0.95) {
      onTop = true
      break
    }
  }
  world.free()
  assert.equal(everClimbed, false, '1.0m 的厚台面不该退化成抓墙攀爬')
  assert.ok(onTop, '厚台面应该被多深度探测翻上去（y>0.95）')
})

test('翻越保留入场动量（空中带速接翻越不再减速）', () => {
  const world = buildLevelWorld(THICK_LEDGE)
  const c = makeCharacter(world)
  // 直接构造"空中带速接翻越"：距厚台面 1.4m、贴着下落沿带 7m/s 水平速度。
  // 现实里这就是冲刺跳的抛物线末端；从地面起跑反而到不了这里 ——
  // 1m 的台面会先把人挡停，再跳就成了原地起跳，没有动量可保留。
  c.teleport({ x: 0, y: 0.2, z: -0.9 })
  c.vx = 0
  c.vz = -7
  c.vy = 1.0
  // 朝向与初速一致（-Z）：新空气模型会按视角把速度转过去，凑错方向等于
  // 先让角色急转 90°，到墙边就没动量可保留了。
  const hold = { forward: 1, right: 0, yaw: 0, pitch: 0, buttons: 0 }
  let maxSpeed = 0
  let vaulted = false
  for (let i = 0; i < 60; i++) {
    c.step(world, hold, DT)
    world.step()
    if (c.vaulting) {
      vaulted = true
      maxSpeed = Math.max(maxSpeed, Math.hypot(c.vx, c.vz))
    }
  }
  world.free()
  assert.ok(vaulted, '应该触发一次翻越')
  assert.ok(maxSpeed > 4.5, `带 7m/s 接翻越，脚本速度不该压回 4.2（实测 ${maxSpeed}）`)
})

// ---------------------------------------------------------------- Apex 式跑酷（2026-12-04 重做）

test('空中可以快速转向：7m/s 半秒内转 90°，且不放大动量', () => {
  // 沿 +Z 飞 7m/s，视角转向 +X（yaw=-π/2），按住前进。
  const steer = { forward: 1, right: 0, yaw: -Math.PI / 2, pitch: 0, buttons: 0 }
  // airCap = 离地速率 7：转向时目标速率不掉（否则弦长损失会变成掉速）。
  const state = { vx: 0, vz: 7, grounded: false, airCap: 7 }
  let maxSpeed = 0
  for (let i = 0; i < 30; i++) {
    const move = computeMoveVelocity(steer, state, DT, false)
    state.vx = move.vx
    state.vz = move.vz
    maxSpeed = Math.max(maxSpeed, Math.hypot(state.vx, state.vz))
  }
  const speed = Math.hypot(state.vx, state.vz)
  assert.ok(state.vx > 6, `半秒内应该基本转到 +X（vx=${state.vx.toFixed(2)}）`)
  assert.ok(Math.abs(state.vz) < 1, `原来的 +Z 分量应该转过来了（vz=${state.vz.toFixed(2)}）`)
  assert.ok(maxSpeed <= 7.01 + 1e-6, `空中输入不该放大动量（峰值 ${maxSpeed.toFixed(2)}）`)
  assert.ok(speed <= 7.01 + 1e-6, `转向后速度不该超过入场速度（${speed.toFixed(2)}）`)
})

test('可变跳跃高度：提前松开跳跃键跳得更低', () => {
  const full = (() => {
    const world = buildLevelWorld(FLAT)
    const c = makeCharacter(world)
    let apex = 0
    for (let i = 0; i < 90; i++) {
      c.step(world, HELD_JUMP, DT)
      world.step()
      apex = Math.max(apex, c.feet.y)
    }
    world.free()
    return apex
  })()
  const world = buildLevelWorld(FLAT)
  const c = makeCharacter(world)
  c.step(world, HELD_JUMP, DT)
  world.step()
  let cutApex = 0
  for (let i = 0; i < 90; i++) {
    c.step(world, RUN_FORWARD, DT)
    world.step()
    cutApex = Math.max(cutApex, c.feet.y)
  }
  world.free()
  assert.ok(full > 0.5, `按住跳应该跳到 0.6m（${full.toFixed(2)}）`)
  assert.ok(cutApex < full - 0.2, `松手早应该明显更低（${cutApex.toFixed(2)} vs ${full.toFixed(2)}）`)
})

test('站在地面上按跳不会误触蹬墙跳', () => {
  const wallLevel: LevelDef = {
    ...FLAT,
    id: 'wall-ground-test',
    name: '贴墙地面测试场',
    boxes: [{ x: 0, y: 3, z: -1.05, hx: 2, hy: 3, hz: 0.3, material: 'stone' }],
  }
  const world = buildLevelWorld(wallLevel)
  const c = makeCharacter(world)
  // 贴着墙站好，按跳：应该是普通起跳（4.97），不是蹬墙跳（5.0 + 法向推力）。
  const jump = { forward: 1, right: 0, yaw: 0, pitch: 0, buttons: Buttons.Jump }
  c.step(world, jump, DT)
  world.step()
  const vx = c.vx
  const vy = c.vy
  world.free()
  assert.ok(vy < 4.5 || Math.abs(vx) < 1.5, '地面起跳不该带出蹬墙跳的水平推力')
})
