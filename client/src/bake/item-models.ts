/**
 * 物品小模型：**只用于离线烘焙图标**，不进游戏运行时。
 *
 * 为什么另造一套，而不是复用 `weapon-models.ts`：
 * - 那边是"第一人称武器"，零件细到 1mm、按材质合并、原点在虎口，为的是
 *   开镜时照门与准星重合；图标只要 192px，那些细节连一个像素都占不到。
 * - 那边四把枪是硬编码的整枪；这里的十三件物品共享一套"墨/灰/纸"三色语言，
 *   统一用倒角盒 + 圆柱 + 车削件拼，尺寸按真实物品量级（米），烘出来才有
 *   "一套东西"的感觉。
 *
 * 约定：
 * - 每个 builder 只往传进来的 Group 里塞 Mesh，坐标原点随便放，最后由
 *   `normalize()` 统一居中、缩放到画幅内；
 * - 材质只有四种灰度，不贴图、不做金属度 —— 图标是"木刻插图"，不是产品图；
 * - 所有旋转用弧度常量表达（PI/2 之类），别在调用点写 1.57。
 */

import {
  BoxGeometry,
  ConeGeometry,
  CylinderGeometry,
  Group,
  LatheGeometry,
  SphereGeometry,
  Mesh,
  MeshStandardMaterial,
  TorusGeometry,
  Vector2,
} from 'three'
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'

/** 四档墨色：深墨（轮廓）、中墨（主体）、浅灰（受光面）、纸白（高光/标签）。 */
type Ink = 'ink' | 'mid' | 'light' | 'paper'

const LEVELS: Record<Ink, number> = {
  ink: 0x1a1a1a,
  mid: 0x4c4c4c,
  light: 0x8f8f8f,
  paper: 0xe9e7e1,
}

const materials = new Map<Ink, MeshStandardMaterial>()

function mat(level: Ink): MeshStandardMaterial {
  const cached = materials.get(level)
  if (cached) return cached
  const material = new MeshStandardMaterial({
    color: LEVELS[level],
    roughness: level === 'paper' ? 0.72 : 0.58,
    metalness: level === 'paper' ? 0.05 : 0.32,
    flatShading: false,
  })
  materials.set(level, material)
  return material
}

/** 倒角盒：0.8mm 的倒角就能在图标尺寸下接出一条高光，方块立刻"是东西"。 */
function box(group: Group, w: number, h: number, d: number, level: Ink, x = 0, y = 0, z = 0): Mesh {
  const geo = new RoundedBoxGeometry(w, h, d, 2, Math.min(w, h, d) * 0.08)
  const mesh = new Mesh(geo, mat(level))
  mesh.position.set(x, y, z)
  group.add(mesh)
  return mesh
}

function cyl(
  group: Group,
  radius: number,
  height: number,
  level: Ink,
  x = 0,
  y = 0,
  z = 0,
  segments = 20,
): Mesh {
  const mesh = new Mesh(new CylinderGeometry(radius, radius, height, segments), mat(level))
  mesh.position.set(x, y, z)
  group.add(mesh)
  return mesh
}

function torus(group: Group, radius: number, tube: number, level: Ink, x = 0, y = 0, z = 0): Mesh {
  const mesh = new Mesh(new TorusGeometry(radius, tube, 10, 24), mat(level))
  mesh.position.set(x, y, z)
  group.add(mesh)
  return mesh
}

const HALF_PI = Math.PI / 2

/* ==========================================================================
 * 逐件建模
 * ========================================================================== */

/** .45 弹药盒：铁皮盒 + 一圈搭扣 + 前面一张纸质标签，旁边立两发子弹。 */
function ammoBox(group: Group, shellRadius: number, shellCount: number): void {
  box(group, 0.098, 0.05, 0.064, 'mid', 0, 0.025, 0)
  box(group, 0.1, 0.012, 0.066, 'ink', 0, 0.052, 0)
  box(group, 0.062, 0.026, 0.002, 'paper', 0, 0.022, 0.033)
  for (let i = 0; i < shellCount; i++) {
    const x = -0.02 + i * 0.03
    const z = 0.052
    // 弹壳 + 圆头弹丸：圆头是关键，尖头会读成"棋子"。
    cyl(group, shellRadius, 0.024, 'ink', x, 0.012, z, 14)
    const bullet = new Mesh(new SphereGeometry(shellRadius * 0.94, 12, 8), mat('light'))
    bullet.scale.set(1, 1.25, 1)
    bullet.position.set(x, 0.026, z)
    group.add(bullet)
  }
}

/** 医疗包：帆布包 + 翻盖 + 纸白十字。小的扁，大的方且带提手。 */
function medkit(group: Group, large: boolean): void {
  if (large) {
    box(group, 0.16, 0.12, 0.085, 'mid', 0, 0.06, 0)
    box(group, 0.162, 0.03, 0.087, 'ink', 0, 0.112, 0)
    box(group, 0.05, 0.016, 0.004, 'paper', 0, 0.066, 0.045)
    box(group, 0.016, 0.05, 0.004, 'paper', 0, 0.066, 0.045)
    const handle = torus(group, 0.024, 0.004, 'ink', 0, 0.14, 0)
    handle.rotation.x = HALF_PI
    handle.scale.set(1, 0.7, 1)
    return
  }
  box(group, 0.115, 0.078, 0.052, 'mid', 0, 0.039, 0)
  box(group, 0.117, 0.02, 0.054, 'ink', 0, 0.07, 0)
  box(group, 0.034, 0.011, 0.003, 'paper', 0, 0.045, 0.028)
  box(group, 0.011, 0.034, 0.003, 'paper', 0, 0.045, 0.028)
  // 背带：两段薄盒，避免整块包看起来像一块砖
  box(group, 0.012, 0.09, 0.004, 'ink', -0.03, 0.075, -0.026)
  box(group, 0.012, 0.09, 0.004, 'ink', 0.03, 0.075, -0.026)
}

/** 怀表：表壳 + 表盘 + 表冠 + 表弓 + 一截链子。 */
function pocketWatch(group: Group): void {
  const body = cyl(group, 0.032, 0.012, 'mid', 0, 0, 0, 28)
  body.rotation.x = HALF_PI
  const face = cyl(group, 0.025, 0.002, 'paper', 0, 0, 0.0072, 28)
  face.rotation.x = HALF_PI
  const inner = cyl(group, 0.018, 0.001, 'light', 0, 0, 0.0078, 24)
  inner.rotation.x = HALF_PI
  const crown = cyl(group, 0.006, 0.01, 'ink', 0, 0.038, 0, 12)
  const bow = torus(group, 0.009, 0.0022, 'ink', 0, 0.05, 0)
  bow.rotation.x = 0
  for (let i = 0; i < 3; i++) {
    // 链子必须**从表弓长出来**：悬空的三环在第一版里读成了"三个圈"。
    const link = torus(group, 0.0058, 0.0018, 'ink', 0.0095 + i * 0.0088, 0.0495 - i * 0.0042, 0)
    link.rotation.y = i % 2 === 0 ? 0 : HALF_PI
  }
}

/** 圣像：拱顶木牌 + 内凹面板 + 一个抽象人形（不做写实宗教图像）。 */
function iconPlaque(group: Group): void {
  box(group, 0.062, 0.086, 0.012, 'mid', 0, 0.043, 0)
  const arch = cyl(group, 0.031, 0.012, 'mid', 0, 0.086, 0, 24)
  arch.rotation.x = HALF_PI
  box(group, 0.046, 0.062, 0.002, 'ink', 0, 0.045, 0.007)
  // 人形：头 + 肩 + 袍
  const head = cyl(group, 0.0075, 0.004, 'paper', 0, 0.066, 0.009, 14)
  head.rotation.x = HALF_PI
  box(group, 0.026, 0.03, 0.003, 'paper', 0, 0.038, 0.009)
  box(group, 0.034, 0.02, 0.003, 'light', 0, 0.018, 0.009)
}

/** 私酿：车削瓶身 + 瓶颈 + 软木塞 + 纸标签。 */
function liquorBottle(group: Group): void {
  const profile = [
    new Vector2(0.0, 0.0),
    new Vector2(0.026, 0.0),
    new Vector2(0.028, 0.006),
    new Vector2(0.028, 0.06),
    new Vector2(0.022, 0.07),
    new Vector2(0.011, 0.078),
    new Vector2(0.009, 0.11),
    new Vector2(0.0, 0.11),
  ]
  const body = new Mesh(new LatheGeometry(profile, 24), mat('mid'))
  group.add(body)
  cyl(group, 0.0095, 0.014, 'ink', 0, 0.117, 0, 14)
  box(group, 0.04, 0.03, 0.002, 'paper', 0, 0.04, 0.027)
}

/** 钥匙：环 + 长柄 + 两枚齿。 */
function key(group: Group): void {
  const ring = torus(group, 0.014, 0.0035, 'ink', 0, 0.014, 0)
  ring.rotation.x = HALF_PI
  box(group, 0.006, 0.085, 0.004, 'mid', 0, -0.03, 0)
  box(group, 0.016, 0.006, 0.004, 'mid', 0.008, -0.06, 0)
  box(group, 0.012, 0.006, 0.004, 'mid', 0.006, -0.072, 0)
}

/** 黄铜齿轮：轮体 + 八枚齿 + 中心孔（用纸白圆盘压出孔洞的错觉）。 */
function gear(group: Group): void {
  const disk = cyl(group, 0.032, 0.012, 'mid', 0, 0, 0, 28)
  disk.rotation.x = HALF_PI
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2
    const tooth = box(group, 0.012, 0.01, 0.012, 'mid', Math.cos(a) * 0.036, Math.sin(a) * 0.036, 0)
    tooth.rotation.z = a
  }
  const hole = cyl(group, 0.009, 0.013, 'ink', 0, 0, 0, 16)
  hole.rotation.x = HALF_PI
}

/** 4× 镜：镜筒 + 两端箍 + 物镜 + 顶部调节塔。 */
function scope(group: Group): void {
  const tube = cyl(group, 0.016, 0.115, 'ink', 0, 0, 0, 20)
  tube.rotation.x = HALF_PI
  for (const z of [-0.04, 0.04]) {
    const ring = cyl(group, 0.019, 0.014, 'mid', 0, 0, z, 20)
    ring.rotation.x = HALF_PI
  }
  const lens = cyl(group, 0.014, 0.002, 'paper', 0, 0, 0.058, 20)
  lens.rotation.x = HALF_PI
  box(group, 0.018, 0.014, 0.022, 'mid', 0, 0.018, -0.012)
  const knob = cyl(group, 0.008, 0.012, 'ink', 0, 0.026, -0.012, 14)
  knob.rotation.x = 0
}

/** 制退器：短筒 + 三道排气槽（用薄盒叠出"开槽"的暗部）+ 枪口孔。 */
function brake(group: Group): void {
  const body = cyl(group, 0.015, 0.055, 'mid', 0, 0, 0, 18)
  body.rotation.x = HALF_PI
  for (let i = 0; i < 3; i++) {
    const slot = box(group, 0.032, 0.005, 0.012, 'ink', 0, 0.0, -0.016 + i * 0.016)
    slot.rotation.x = 0
  }
  const bore = cyl(group, 0.008, 0.002, 'ink', 0, 0, 0.028, 16)
  bore.rotation.x = HALF_PI
  const collar = cyl(group, 0.017, 0.008, 'ink', 0, 0, -0.028, 18)
  collar.rotation.x = HALF_PI
}

/** 帆布背包：包体 + 翻盖 + 双肩带 + 铜扣。 */
function satchel(group: Group): void {
  box(group, 0.14, 0.115, 0.06, 'mid', 0, 0.058, 0)
  box(group, 0.142, 0.048, 0.062, 'ink', 0, 0.106, 0)
  for (const x of [-0.05, 0.05]) {
    box(group, 0.016, 0.1, 0.006, 'ink', x, 0.075, -0.032)
    box(group, 0.018, 0.014, 0.008, 'light', x, 0.052, 0.031)
  }
  box(group, 0.06, 0.012, 0.064, 'light', 0, 0.128, 0)
}

/** 杠杆步枪：枪管 + 管状弹仓 + 前托 + 机匣 + 收窄的枪托 + 杠杆环。图标要轮廓。 */
function leverRifle(group: Group): void {
  // 枪管：从枪口 z=-0.30 到机匣 z=0.02
  const barrel = cyl(group, 0.0085, 0.32, 'ink', 0, 0, -0.14, 18)
  barrel.rotation.x = HALF_PI
  const mag = cyl(group, 0.0065, 0.24, 'mid', 0, -0.0135, -0.12, 16)
  mag.rotation.x = HALF_PI
  // 前托：包住弹仓的一段木头
  box(group, 0.03, 0.03, 0.16, 'light', 0, -0.012, -0.16)
  // 机匣
  box(group, 0.03, 0.052, 0.105, 'mid', 0, 0.002, 0.07)
  // 枪托：主段 + 托底板，整体上翘 4°
  const stock = box(group, 0.032, 0.075, 0.17, 'light', 0, -0.018, 0.2)
  stock.rotation.x = 0.07
  const butt = box(group, 0.034, 0.09, 0.014, 'ink', 0, -0.028, 0.286)
  butt.rotation.x = 0.07
  // 杠杆环 + 扳机护圈
  const lever = torus(group, 0.024, 0.004, 'ink', 0, -0.05, 0.08)
  lever.rotation.y = HALF_PI
  lever.scale.set(1, 0.72, 1)
  box(group, 0.014, 0.022, 0.03, 'ink', 0, -0.026, 0.075)
  // 准星与击锤
  box(group, 0.006, 0.014, 0.006, 'ink', 0, 0.014, -0.27)
  box(group, 0.012, 0.018, 0.014, 'ink', 0, 0.032, 0.045)
}

/* ==========================================================================
 * 装配
 * ========================================================================== */

type Builder = (group: Group) => void

/**
 * 按**物品 key** 建，而不是按 `def.model`：
 * `valuable` 一个 model 键被怀表/圣像/烈酒三件共用，按 model 建会烘出三张
 * 一模一样的图，仓库里看起来像复制漏洞。
 */
const BUILDERS: Record<string, Builder> = {
  ammo_45lc: (g) => ammoBox(g, 0.0052, 2),
  ammo_12g: (g) => ammoBox(g, 0.0072, 1),
  medkit_small: (g) => medkit(g, false),
  medkit_large: (g) => medkit(g, true),
  valuable_watch: pocketWatch,
  valuable_icon: iconPlaque,
  valuable_liquor: liquorBottle,
  key_sawmill: key,
  material_gear: gear,
  part_scope4: scope,
  part_brake: brake,
  bag_small: satchel,
  weapon_winfield: leverRifle,
}

/** 没有专门模型的物品退回一个"箱"：宁可给一张占位图，也不要空着。 */
function fallback(group: Group): void {
  box(group, 0.1, 0.08, 0.08, 'mid', 0, 0.04, 0)
  box(group, 0.102, 0.02, 0.082, 'ink', 0, 0.086, 0)
}

export function buildItemModel(key: string): Group {
  const group = new Group()
  const builder = BUILDERS[key] ?? fallback
  builder(group)
  return group
}

export function hasItemModel(key: string): boolean {
  return key in BUILDERS
}

export function disposeItemMaterials(): void {
  for (const material of materials.values()) material.dispose()
  materials.clear()
}
