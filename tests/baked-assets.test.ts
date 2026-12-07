/**
 * 烘焙产物的完整性：manifest ↔ 文件 ↔ 物品表 三者要对得上。
 *
 * 这条测试防的不是"代码写错"，而是**流程漏了一步**：
 * - 加了新物品但忘了跑 `tools/bake-assets.mjs` → 卡片退化成纯文字（能玩，但丑）；
 * - 删了物品但图标还留着 → 仓库里多出一张没人用的图；
 * - manifest 指到一个不存在的文件 → 浏览器里是一堆碎图。
 *
 * 图标缺失本身不算错误（运行时有两套渲染），所以这里只断言"已登记的都存在、
 * 且没有指向未知物品的条目"，不要求每件物品都必须有图。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { ITEM_DEFS } from '../shared/src/items.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BAKED = join(ROOT, 'client', 'public', 'baked')
const MANIFEST = join(BAKED, 'manifest.json')

interface Manifest {
  size?: number
  items?: Record<string, { file: string; bytes: number; sha1: string }>
}

function readManifest(): Manifest {
  return JSON.parse(readFileSync(MANIFEST, 'utf8')) as Manifest
}

test('烘焙清单：manifest 存在且格式正确', () => {
  assert.ok(existsSync(MANIFEST), '缺少 client/public/baked/manifest.json（先跑 node tools/bake-assets.mjs）')
  const manifest = readManifest()
  assert.equal(manifest.size, 256, '图标画幅应为 256')
  assert.ok(manifest.items && Object.keys(manifest.items).length > 0, 'manifest 里没有物品')
})

test('烘焙清单：每张图都真的存在，且体积合理', () => {
  const manifest = readManifest()
  for (const [key, entry] of Object.entries(manifest.items ?? {})) {
    const path = join(BAKED, entry.file)
    assert.ok(existsSync(path), `${key}: 清单指向的文件不存在（${entry.file}）`)
    const bytes = readFileSync(path).byteLength
    assert.ok(bytes > 1024, `${key}: 图标只有 ${bytes}B，像是空图`)
    assert.equal(bytes, entry.bytes, `${key}: 体积与清单不一致（是不是没重跑烘焙？）`)
  }
})

test('烘焙清单：不指向不存在的物品', () => {
  const keys = new Set(ITEM_DEFS.map((def) => def.key))
  const manifest = readManifest()
  for (const key of Object.keys(manifest.items ?? {})) {
    assert.ok(keys.has(key), `${key}: 物品表里没有这件东西，图标是孤儿`)
  }
})

test('烘焙清单：物品表里的东西都能找到图标（新增物品要补烘）', () => {
  const manifest = readManifest()
  const missing = ITEM_DEFS.map((def) => def.key).filter((key) => !manifest.items?.[key])
  assert.deepEqual(missing, [], `以下物品还没有图标：${missing.join(', ')}`)
})
