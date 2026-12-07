#!/usr/bin/env node
/**
 * 资产烘焙驱动：无头 Chrome 打开 `/bake.html`，把每件物品的小模型渲染成 PNG。
 *
 *   node tools/bake-assets.mjs
 *   node tools/bake-assets.mjs --only ammo_45lc,medkit_small   # 只重烘几件
 *   node tools/bake-assets.mjs --check                        # 只比对，不写文件
 *
 * 产物：
 *   client/public/baked/items/<key>.png
 *   client/public/baked/manifest.json
 *
 * 为什么要进版本库：图标是**美术资源**。它可以被手绘图替换、可以在 review 里
 * 被看见、也可以在 CI 里比对哈希 —— 运行时现画这三件事都做不到。
 *
 * 依赖开发服务器（烘焙台 import 的是 src 下的 TS 模块，不是构建产物）。
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gpuLaunchArgs, installChromeCleanup, killChromeTree } from './chrome-flags.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const OUT_DIR = join(ROOT, 'client', 'public', 'baked')
const ITEM_DIR = join(OUT_DIR, 'items')
const MANIFEST = join(OUT_DIR, 'manifest.json')

const CHROME = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const base = readFlag('--url') ?? 'http://localhost:5173/bake.html'
const only = readFlag('--only')?.split(',').map((s) => s.trim()).filter(Boolean) ?? null
const checkOnly = process.argv.includes('--check')

const port = 9500 + Math.floor(Math.random() * 200)
const profile = mkdtempSync(join(tmpdir(), 'dkbake-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function readFlag(name) {
  const index = process.argv.indexOf(name)
  return index === -1 ? null : (process.argv[index + 1] ?? null)
}

let chrome = null
let ws = null
function cleanup() {
  try {
    ws?.close()
  } catch {}
  killChromeTree(chrome, profile)
  ws = null
}
installChromeCleanup(() => chrome, profile)

async function preflight() {
  try {
    const res = await fetch(base, { signal: AbortSignal.timeout(15000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
  } catch (error) {
    console.error(`bake-assets: 无法访问 ${base}（先 pnpm dev）：${error.message}`)
    process.exit(2)
  }
}

async function connect() {
  let target = null
  for (let i = 0; i < 300 && target === null; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      target = list.find((entry) => entry.type === 'page' && entry.url.includes('bake.html')) ?? null
    } catch {}
    if (target === null) await sleep(200)
  }
  if (target === null) throw new Error('没有连上 Chrome 调试端口')
  ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((res, rej) => {
    ws.onopen = res
    ws.onerror = rej
  })
}

const sha = (buffer) => createHash('sha1').update(buffer).digest('hex').slice(0, 12)

async function main() {
  await preflight()
  console.log(`bake-assets: ${base}`)

  chrome = spawn(
    CHROME,
    [
      '--headless=new',
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      '--no-first-run',
      '--no-sandbox',
      '--window-size=800,600',
      ...gpuLaunchArgs(),
      '--hide-scrollbars',
      base,
    ],
    { stdio: 'ignore' },
  )

  await connect()

  let id = 0
  const pending = new Map()
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data)
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message)
      pending.delete(message.id)
    }
  }
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const next = ++id
      pending.set(next, resolve)
      ws.send(JSON.stringify({ id: next, method, params }))
    })
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.result?.exceptionDetails) {
      throw new Error(result.result.exceptionDetails.exception?.description ?? result.result.exceptionDetails.text)
    }
    return result.result?.result?.value
  }

  // 等烘焙台就绪（three 初始化 + 首件预热渲染）
  let ready = false
  for (let i = 0; i < 200; i++) {
    ready = (await evaluate('window.__bakeReady === true')) === true
    if (ready) break
    await sleep(150)
  }
  if (!ready) throw new Error('烘焙台 30s 内没有就绪')

  const keys = await evaluate('JSON.stringify(window.__bake.keys)')
  const allKeys = JSON.parse(keys)
  const targets = only ? allKeys.filter((k) => only.includes(k)) : allKeys
  if (targets.length === 0) throw new Error(`--only 没有匹配到任何物品：${only?.join(',')}`)

  if (!checkOnly) {
    mkdirSync(ITEM_DIR, { recursive: true })
  }

  const previous = existsSync(MANIFEST)
    ? JSON.parse(readFileSync(MANIFEST, 'utf8'))
    : { items: {} }
  const manifest = { generatedAt: new Date().toISOString(), size: await evaluate('window.__bake.size'), items: { ...previous.items } }

  let changed = 0
  let unchanged = 0

  for (const itemKey of targets) {
    const dataUrl = await evaluate(`window.__bake.render(${JSON.stringify(itemKey)})`)
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,')) {
      throw new Error(`${itemKey}: 没有拿到 PNG（${String(dataUrl).slice(0, 80)}）`)
    }
    const buffer = Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64')
    const hash = sha(buffer)
    const file = `items/${itemKey}.png`
    const target = join(OUT_DIR, file)
    const same = existsSync(target) && sha(readFileSync(target)) === hash
    if (same) {
      unchanged++
    } else {
      changed++
      if (!checkOnly) writeFileSync(target, buffer)
    }
    manifest.items[itemKey] = { file, bytes: buffer.byteLength, sha1: hash }
    console.log(
      `bake-assets: ${itemKey.padEnd(18)} ${(buffer.byteLength / 1024).toFixed(1)}KB ${same ? '未变' : checkOnly ? '有差异' : '已写入'}`,
    )
  }

  if (!checkOnly) {
    writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n')
    console.log(`bake-assets: manifest ${MANIFEST}`)
  }

  console.log(
    checkOnly
      ? `bake-assets: 比对完成 · ${changed} 张有差异 / ${unchanged} 张一致`
      : `bake-assets: 完成 · ${changed} 张更新 / ${unchanged} 张未变`,
  )
  if (checkOnly && changed > 0) process.exitCode = 1
}

main()
  .catch((error) => {
    console.error(`bake-assets: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
  .finally(cleanup)
