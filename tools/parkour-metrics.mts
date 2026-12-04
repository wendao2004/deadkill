// Apex 式跑酷手感度量（离线仿真，入库为回归基线）
// 输出：地面加速、滑铲距离、滑铲跳/续滑链、蹬墙连跳、空中转向、可变跳跃。
import { initPhysics, buildLevelWorld } from '../shared/src/worldbuild.ts'
import { Character } from '../shared/src/character.ts'
import { Buttons, SPEED_SPRINT } from '../shared/src/constants.ts'
import type { LevelDef } from '../shared/src/level.ts'

const DT = 1 / 60
const FLAT: LevelDef = {
  id: 'metrics', name: 'metrics', biome: 'forest', groundY: 0, boundsHalf: 30,
  groundMaterial: 'mud', fogColor: 0, fogDensity: 0.01, boxes: [],
  spawns: [{ x: 0, y: 0, z: 0 }], zones: [], clues: [], nests: [], extracts: [],
} as never
const CORRIDOR: LevelDef = {
  ...FLAT,
  boxes: [
    { x: -1.4, y: 3, z: 0, hx: 0.35, hy: 3, hz: 10, material: 'stone' },
    { x: 1.4, y: 3, z: 0, hx: 0.35, hy: 3, hz: 10, material: 'stone' },
  ],
} as never

await initPhysics()

const WORLD_OF = new WeakMap<Character, ReturnType<typeof buildLevelWorld>>()

function spawn(level: LevelDef = FLAT): Character {
  const world = buildLevelWorld(level)
  const c = new Character(world, { x: 0, y: 0, z: 0 })
  WORLD_OF.set(c, world)
  return c
}

// ---- 1. 地面加速
{
  const c = spawn()
  let frames = 0
  for (; frames < 120; frames++) {
    c.step(WORLD_OF.get(c)!, { forward: 1, right: 0, yaw: 0, pitch: 0, buttons: Buttons.Sprint }, DT)
    WORLD_OF.get(c)!.step()
    if (Math.hypot(c.vx, c.vz) >= SPEED_SPRINT - 0.02) break
  }
  console.log(`地面加速：0 → ${SPEED_SPRINT} 用 ${(frames + 1) * DT * 1000}ms`)
  WORLD_OF.get(c)!.free()
}

// ---- 2. 滑铲距离
{
  const c = spawn()
  const world = WORLD_OF.get(c)!
  for (let i = 0; i < 60; i++) { c.step(world, { forward: 1, right: 0, yaw: 0, pitch: 0, buttons: Buttons.Sprint }, DT); world.step() }
  const from = c.feet
  let frames = 0
  while (frames < 200) {
    c.step(world, { forward: 1, right: 0, yaw: 0, pitch: 0, buttons: Buttons.Sprint | Buttons.Crouch }, DT)
    world.step()
    frames++
    if (!c.sliding) break
  }
  const dist = Math.hypot(c.feet.x - from.x, c.feet.z - from.z)
  console.log(`滑铲：${(frames * DT).toFixed(2)}s，滑行 ${dist.toFixed(2)}m`)
  world.free()
}

// ---- 3. 滑铲跳 + 续滑链（3 次）
{
  const c = spawn()
  const world = WORLD_OF.get(c)!
  const sprint = { forward: 1, right: 0, yaw: 0, pitch: 0, buttons: Buttons.Sprint }
  const slide = { forward: 1, right: 0, yaw: 0, pitch: 0, buttons: Buttons.Sprint | Buttons.Crouch }
  const jump = { ...slide, buttons: Buttons.Sprint | Buttons.Crouch | Buttons.Jump }
  for (let i = 0; i < 60; i++) { c.step(world, sprint, DT); world.step() }
  const speeds: string[] = []
  for (let hop = 0; hop < 3; hop++) {
    // 进入滑铲
    for (let i = 0; i < 16 && !c.sliding; i++) { c.step(world, slide, DT); world.step() }
    for (let i = 0; i < 14; i++) { c.step(world, slide, DT); world.step() }
    const beforeJump = Math.hypot(c.vx, c.vz)
    c.step(world, jump, DT); world.step()
    const afterJump = Math.hypot(c.vx, c.vz)
    speeds.push(`跳前 ${beforeJump.toFixed(2)} → 跳后 ${afterJump.toFixed(2)}`)
    // 滞空 + 落地（一直按住蹲：落地自动续滑）
    let air = 0
    while (!c.grounded && air < 90) { c.step(world, slide, DT); world.step(); air++ }
    for (let i = 0; i < 4; i++) { c.step(world, slide, DT); world.step() }
  }
  console.log('滑铲跳链：' + speeds.join('  |  '))
  world.free()
}

// ---- 4. 蹬墙连跳
{
  const c = spawn(CORRIDOR)
  const world = WORLD_OF.get(c)!
  c.teleport({ x: -0.5, y: 1.4, z: 0 })
  c.vx = -2.6
  let bounces = 0
  let lastVy = 0
  let maxSpeed = 0
  for (let i = 0; i < 240; i++) {
    c.step(world, { forward: 0, right: 1, yaw: 0, pitch: 0, buttons: i % 2 === 0 ? Buttons.Jump : 0 }, DT)
    world.step()
    if (c.vy > 4 && lastVy < 3) bounces++
    lastVy = c.vy
    maxSpeed = Math.max(maxSpeed, Math.hypot(c.vx, c.vz))
  }
  console.log(`蹬墙连跳：4 秒内弹了 ${bounces} 次，最高速度 ${maxSpeed.toFixed(2)}m/s`)
  world.free()
}

// ---- 5. 空中转向（90° 用时）
{
  const c = spawn()
  const world = WORLD_OF.get(c)!
  c.teleport({ x: 0, y: 3, z: 0 })
  c.vx = 0
  c.vz = 7
  c.vy = 0
  ;(c as unknown as { airCap: number }).airCap = 7
  let frames = 0
  for (; frames < 120; frames++) {
    c.step(world, { forward: 1, right: 0, yaw: -Math.PI / 2, pitch: 0, buttons: 0 }, DT)
    world.step()
    if (c.vx > 6.5) break
    if (c.grounded) break
  }
  console.log(`空中转向：7m/s 转 90° 用 ${(frames * DT * 1000).toFixed(0)}ms（落地前）`)
  world.free()
}

// ---- 6. 可变跳跃高度
{
  const apex = (hold: boolean): number => {
    const c = spawn()
    const world = WORLD_OF.get(c)!
    let top = 0
    c.step(world, { forward: 0, right: 0, yaw: 0, pitch: 0, buttons: Buttons.Jump }, DT)
    world.step()
    for (let i = 0; i < 80; i++) {
      c.step(world, { forward: 0, right: 0, yaw: 0, pitch: 0, buttons: hold ? Buttons.Jump : 0 }, DT)
      world.step()
      top = Math.max(top, c.feet.y)
    }
    world.free()
    return top
  }
  console.log(`可变跳跃：按住 ${apex(true).toFixed(2)}m / 点按 ${apex(false).toFixed(2)}m`)
}
