/**
 * 烘焙好的物品图标：`client/public/baked/items/<key>.png`。
 *
 * 图标是离线烘的（`tools/bake-assets.mjs` → 无头 Chrome 渲染 `bake.html`），
 * 运行时只做一件事：读一遍 manifest，把 `key → url` 放进 Map。
 *
 * 三条约定：
 * 1. **加载失败不能影响可玩性**。manifest 404 / JSON 坏了 / 图裂了，都只是
 *    "没有图标"，卡片退回纯文字 —— 仓库和背包的核心是数据，不是图。
 * 2. **只请求一次**。manifest 是静态文件，走浏览器缓存；这里再用一个模块级
 *    Promise 防止多次调用（背包、仓库、拖拽 ghost 都会问同一个问题）。
 * 3. **URL 必须是相对基址**。产物挂在 `/dead-kill/` 这样的子路径下，
 *    写死 `/baked/...` 会在部署后 404。`import.meta.env.BASE_URL` 在 dev 是
 *    `/`、在 build 是 `./`，两种情况都对。
 */

const BASE = import.meta.env.BASE_URL

interface ManifestEntry {
  file: string
  bytes: number
  sha1: string
}

const icons = new Map<string, string>()
const listeners = new Set<() => void>()
let started: Promise<void> | null = null
let ready = false

/** 是否已经拿到 manifest（用来决定要不要给卡片加 `has-icon`）。 */
export function iconsReady(): boolean {
  return ready
}

/** 某个物品的图标 URL；没有就返回 null。 */
export function itemIcon(key: string): string | null {
  return icons.get(key) ?? null
}

/** 图标就绪时回调一次（已就绪则立刻回调）。 */
export function onIconsReady(listener: () => void): void {
  if (ready) {
    listener()
    return
  }
  listeners.add(listener)
}

/**
 * 开始加载（幂等）。`main.ts` 在启动时调用一次即可；
 * 其它模块直接问 `itemIcon()`，不需要等。
 */
export function loadItemIcons(): Promise<void> {
  if (started) return started
  started = (async () => {
    try {
      const res = await fetch(`${BASE}baked/manifest.json`, { cache: 'no-cache' })
      if (!res.ok) return
      const payload = (await res.json()) as { items?: Record<string, ManifestEntry> }
      for (const [key, entry] of Object.entries(payload.items ?? {})) {
        if (!entry || typeof entry.file !== 'string') continue
        // manifest 里的 file 相对于 baked/ 目录（"items/x.png"），
        // 这里补上前缀 —— 烘焙脚本不关心部署路径，运行时才需要拼。
        icons.set(key, `${BASE}baked/${entry.file}`)
      }
      ready = icons.size > 0
    } catch {
      // 没有图标也是能玩的：这里刻意不抛、不 log，避免控制台噪音。
    } finally {
      for (const listener of listeners) listener()
      listeners.clear()
    }
  })()
  return started
}
