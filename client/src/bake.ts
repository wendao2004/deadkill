/**
 * 离线烘焙台：把每件物品的 3D 小模型渲染成一张透明底 PNG。
 *
 * 只在开发服务器下可用（`bake.html` 没进 vite 的生产多页入口），
 * 由 `tools/bake-assets.mjs` 用无头 Chrome 驱动：
 *   open → 等 `__bakeReady` → 逐件 `__bake.render(key)` → 写进
 *   `client/public/baked/items/<key>.png`。
 *
 * 为什么"烘焙"而不是运行时画：
 * - 背包一打开就要出图，运行时给 13 件物品各起一次离屏渲染会卡一帧；
 * - 图标是**美术资源**，应该能进版本库、能被审、能替换成手绘图；
 * - 烘出来的 PNG 只有 3~6KB，比任何运行时方案都便宜。
 *
 * 光照是一套固定的"木刻"三点光：左上主光、右侧补光、背后轮廓光。
 * 四档灰度（见 item-models.ts）保证十三张图看起来是同一本书里的插图。
 */

import {
  ACESFilmicToneMapping,
  Box3,
  Color,
  DirectionalLight,
  Group,
  HemisphereLight,
  PerspectiveCamera,
  SRGBColorSpace,
  Scene,
  Vector3,
  WebGLRenderer,
} from 'three'
import { ITEM_DEFS } from '@dk/shared'
import { buildItemModel, disposeItemMaterials } from './bake/item-models.ts'

/** 画幅：256px 见方。背包里最大显示到 56px，4× 余量给高 DPI。 */
const SIZE = 256

const scene = new Scene()
const camera = new PerspectiveCamera(26, 1, 0.01, 20)

const renderer = new WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true })
renderer.setPixelRatio(1)
renderer.setSize(SIZE, SIZE)
renderer.setClearColor(new Color(0x000000), 0)
renderer.outputColorSpace = SRGBColorSpace
renderer.toneMapping = ACESFilmicToneMapping
renderer.toneMappingExposure = 1.06
document.getElementById('stage')!.appendChild(renderer.domElement)

// ---- 灯：三点光，不随物品变化 ----
scene.add(new HemisphereLight(0xffffff, 0x303030, 1.5))

const key = new DirectionalLight(0xffffff, 3.1)
key.position.set(1.4, 2.2, 1.7)
scene.add(key)

const fill = new DirectionalLight(0xd8d8d8, 1.05)
fill.position.set(-2.2, 0.9, 1.2)
scene.add(fill)

const rim = new DirectionalLight(0xffffff, 2.3)
rim.position.set(-0.7, 1.4, -2.1)
scene.add(rim)

/** 当前这批模型的容器：每次渲染前换掉，材质全局复用。 */
const stage = new Group()
scene.add(stage)

let renders = 0

/**
 * 渲染单件物品，返回 `data:image/png;base64,...`。
 *
 * 相机方向固定在"左上 3/4 俯视"：这是产品图/插图里最不容易看错体积的角度；
 * 每件物品都换角度会让图标看着像随手拍的。
 *
 * 取景按**投影后的包围盒**算，而不是按 3D 外接球：一把步枪沿 Z 轴很长，
 * 用球半径会把相机推得很远，图标缩成一条线；投影取景能让每件东西都占到
 * 画幅的八成左右，十三张图摆在一起才有统一的"件"感。
 */
function renderKey(itemKey: string): string {
  stage.clear()
  const model = buildItemModel(itemKey)
  stage.add(model)

  const bounds = new Box3().setFromObject(model)
  const center = bounds.getCenter(new Vector3())
  const size = bounds.getSize(new Vector3())
  model.position.sub(center)

  const dir = new Vector3(0.55, 0.46, 1).normalize()
  const fov = (camera.fov * Math.PI) / 180
  let distance = (Math.max(size.x, size.y, size.z) * 0.5) / Math.sin(fov / 2) * 1.1

  // 两轮迭代就够收敛：第一轮把物体塞进画面，第二轮按投影余量补正。
  for (let pass = 0; pass < 2; pass++) {
    camera.position.copy(dir.clone().multiplyScalar(distance))
    camera.lookAt(0, 0, 0)
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld()

    let maxX = 0
    let maxY = 0
    for (const point of cornersOf(bounds, center)) {
      const ndc = point.clone().project(camera)
      maxX = Math.max(maxX, Math.abs(ndc.x))
      maxY = Math.max(maxY, Math.abs(ndc.y))
    }
    const extent = Math.max(maxX, maxY)
    if (extent <= 0.0001) break
    distance *= extent / 0.82
  }

  camera.position.copy(dir.multiplyScalar(distance))
  camera.lookAt(0, 0, 0)
  camera.updateProjectionMatrix()

  renderer.render(scene, camera)
  renders++
  return renderer.domElement.toDataURL('image/png')
}

/** 包围盒的 8 个角（已经平移到以原点为中心）。 */
function cornersOf(bounds: Box3, center: Vector3): Vector3[] {
  const min = bounds.min.clone().sub(center)
  const max = bounds.max.clone().sub(center)
  const list: Vector3[] = []
  for (const x of [min.x, max.x]) {
    for (const y of [min.y, max.y]) {
      for (const z of [min.z, max.z]) list.push(new Vector3(x, y, z))
    }
  }
  return list
}

const keys = ITEM_DEFS.map((def) => def.key)

// 给驱动脚本用的小 API。挂在 window 上而不是导出模块：无头脚本只能 evaluate。
Object.defineProperty(globalThis, '__bake', {
  configurable: true,
  value: {
    size: SIZE,
    keys,
    render: renderKey,
    /** 一次全烘，返回 [{key, png}] —— 脚本一次 evaluate 拿完，省往返。 */
    renderAll: () => keys.map((itemKey) => ({ key: itemKey, png: renderKey(itemKey) })),
    stats: () => ({ renders, keys: keys.length, size: SIZE }),
  },
})
Object.defineProperty(globalThis, '__bakeReady', { configurable: true, value: true })

// 预烘一件，让调用方拿到首帧时着色器已经编译过一遍：
// 不预热的话第一张图会包含建程序的开销，虽然只是慢一点，但会让
// "为什么第一张和后面几张肤色不一样"这种问题查半天。
renderKey(keys[0] ?? 'ammo_45lc')

window.addEventListener('beforeunload', () => {
  disposeItemMaterials()
  renderer.dispose()
})
