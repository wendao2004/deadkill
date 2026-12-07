/**
 * 服务端账号档案：金币、已解锁天赋/配件、已付款随身补给。
 *
 * 为什么必须存在：客户端 localStorage 可以是任意字符串。只要 Loadout 还信
 * 客户端的天赋/配件，改 F12 就能带满级三天赋进 PvP；撤离金币也只在客户端
 * 结算，刷新就丢、作弊客户端可自写。这份档案是唯一账本，客户端只做显示缓存。
 *
 * 存储用同步 JSON 文件而不是数据库：当前部署是单进程、512MB 容器、几十个
 * 玩家；一个 20KB 的文件比引入 SQLite 更稳。写入走临时文件 + rename，避免
 * 进程在写一半时被容器杀掉留下半个 JSON。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import {
  EXTRAS_COST_AMMO,
  EXTRAS_COST_BANDAGE,
  STARTING_COINS,
  TRAITS,
  TRAIT_MAX_LEVEL,
  setTraitLevel,
  traitLevel,
  traitUpgradeCost,
  attachmentBit,
  attachmentById,
  // ---- 仓库 / 背包 ----
  createStash,
  createGrid,
  sanitizeStash,
  tryAddToContainer,
  moveWithin,
  splitWithin,
  packContainer,
  findSlot,
  removeItem as removeFromContainer,
  itemDef,
  itemDefByKey,
  totalValue,
  type StashState,
  type GridContainer,
  type ItemInstance,
} from '@dk/shared'

export interface Profile {
  id: string
  coins: number
  /** 每 2 bit 一条天赋的已拥有等级（与客户端 packSelection 同一编码）。 */
  traitOwned: number
  /** 按 WEAPON_ATTACHMENTS 下标的位图。 */
  attachmentOwned: number
  /** 已付款、尚未在某一局领取的随身补给：bit1 绷带，bit2 备弹。 */
  extrasOwned: number
  /**
   * 仓库：10×20 大网格 + 4×4 出击准备栏。
   *
   * 放在档案里而不是客户端：这是唯一账本。撤离入库、出击扣除都发生在这里，
   * 客户端拿到的只是一份显示用快照。
   */
  stash: StashState
  /**
   * 档案自己的物品发号器，从 1 开始。
   *
   * 与世界的号段（100 万起）刻意错开：带进局的物品保留原 uid 才能保住
   * 玩家摆的位次，两个号段不重叠才不会出现"两件不同东西同一个 uid"。
   */
  nextItemUid: number
  updatedAt: number
}

export interface ProfileView {
  coins: number
  traitOwned: number
  attachmentOwned: number
  extrasOwned: number
}

export type BuyResult =
  | { ok: true; profile: Profile; cost: number }
  | { ok: false; profile: Profile; error: string }

/** 仓库/准备栏里的操作。 */
export type StashAction =
  | { op: 'move'; area: 'grid' | 'prep'; uid: number; to: 'grid' | 'prep'; x: number; y: number; rotated: boolean }
  | { op: 'split'; area: 'grid' | 'prep'; uid: number; count: number }
  /** 出售：直接按物品基准价换金币（塔科夫里是卖给商人，这里省掉商人 UI）。 */
  | { op: 'sell'; area: 'grid' | 'prep'; uid: number }
  /** 一键塞进出击准备栏（自动找位）。 */
  | { op: 'autoPrep'; uid: number }
  /** 一键整理：合并堆叠 + 大件优先 + 左上角压紧。 */
  | { op: 'pack'; area: 'grid' | 'prep' }

/**
 * 解析客户端发来的仓库操作（HTTP body 是任意 JSON）。
 *
 * 白名单式：只认五种 op，uid 必须是正整数，坐标必须是 0..255 的整数。
 * 少了这层，`NaN` 会一路传进占格计算，表现成"仓库偶尔放不下东西"。
 */
export function parseStashAction(raw: unknown): StashAction | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>

  // 整理不需要 uid：它作用于整个容器。放在 uid 校验之前，
  // 否则一个合法的整理请求会因为 uid 缺省被判成非法包。
  if (o.op === 'pack') {
    const area = o.area === 'grid' || o.area === 'prep' ? o.area : null
    if (!area) return null
    return { op: 'pack', area }
  }
  const uid = Number(o.uid)
  if (!Number.isInteger(uid) || uid <= 0 || uid > 0x7fffffff) return null
  const area = (v: unknown): 'grid' | 'prep' | null => (v === 'grid' || v === 'prep' ? v : null)
  const coord = (v: unknown): number | null => {
    const n = Number(v)
    return Number.isInteger(n) && n >= 0 && n <= 255 ? n : null
  }
  if (o.op === 'move') {
    const from = area(o.area)
    const to = area(o.to)
    const x = coord(o.x)
    const y = coord(o.y)
    if (!from || !to || x === null || y === null) return null
    return { op: 'move', area: from, uid, to, x, y, rotated: o.rotated === true }
  }
  if (o.op === 'split') {
    const from = area(o.area)
    const count = Number(o.count)
    if (!from || !Number.isInteger(count) || count <= 0) return null
    return { op: 'split', area: from, uid, count }
  }
  if (o.op === 'sell') {
    const from = area(o.area)
    if (!from) return null
    return { op: 'sell', area: from, uid }
  }
  if (o.op === 'autoPrep') return { op: 'autoPrep', uid }
  return null
}

export interface StashActionResult {
  stash: StashState
  coins: number
  error?: string
  notice?: string
}

const MAX_COINS = 9_999_999
const MAX_PROFILES = 512

function defaultPath(): string {
  return resolve(process.cwd(), '.data', 'profiles.json')
}

/**
 * 档案键：允许字母数字、下划线、点、冒号、@、短横线；其它字符（宿主可能
 * 用 `/`、`|` 拼复合 userId）用 FNV-1a 折成稳定的 `h_xxxx`。
 *
 * 不能简单拒绝非法 id：生产环境的 userId 是宿主给的，可能带 `@` 或 `:`；
 * 拒绝会让所有用户共用一个 `anon` 档案。也不能直接当文件名/URL 用，
 * 这里是内存/JSON 键，折叠只是为了“同一账号永远得到同一个键”。
 */
export function sanitizeProfileId(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const id = raw.trim()
  if (!id) return ''
  if (/^[a-zA-Z0-9_.:@-]{1,128}$/.test(id)) return id
  let hash = 0x811c9dc5
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `h_${(hash >>> 0).toString(36)}`
}

export class ProfileStore {
  private readonly profiles = new Map<string, Profile>()
  private readonly path: string | null
  private dirty = false

  constructor(path: string | null = defaultPath()) {
    this.path = path
    this.load()
  }

  get(id: string): Profile {
    const key = sanitizeProfileId(id) || 'anon'
    const existing = this.profiles.get(key)
    if (existing) return existing

    // 上限保护：恶意客户端可以不停换 profileId；宁可回落到 anon，也不让
    // 一个 512MB 容器被几十万个档案撑爆，更不要让每次请求都落一次盘。
    if (this.profiles.size >= MAX_PROFILES) {
      const fallback = this.profiles.get('anon')
      if (fallback) return fallback
      const anon = this.createProfile('anon')
      this.profiles.set('anon', anon)
      this.dirty = true
      this.save()
      return anon
    }

    const profile = this.createProfile(key)
    this.profiles.set(key, profile)
    this.dirty = true
    this.save()
    return profile
  }

  private createProfile(id: string): Profile {
    const profile: Profile = {
      id,
      coins: STARTING_COINS,
      traitOwned: 0,
      attachmentOwned: 0,
      extrasOwned: 0,
      stash: createStash(),
      nextItemUid: 1,
      updatedAt: Date.now(),
    }
    this.seedStarterStash(profile)
    return profile
  }

  /**
   * 新手仓库：两卷绷带、一盒子弹、一块怀表。
   *
   * 空仓库会让玩家第一次打开仓库时以为功能坏了；给太多又会让"搜刮"失去意义。
   * 老档案（升级前没存过 stash）在 load 时也走这里补一次 —— 不然老玩家打开
   * 仓库看到一片空白，第一反应是"我的东西被吞了"。
   */
  private seedStarterStash(profile: Profile): void {
    for (const [key, count] of [['medkit_small', 2], ['ammo_45lc', 30], ['valuable_watch', 1]] as const) {
      const def = itemDefByKey(key)
      if (!def) continue
      const next = tryAddToContainer(profile.stash.grid, { uid: profile.nextItemUid++, def: def.id, count })
      if (next) profile.stash.grid = next
    }
  }

  view(id: string): ProfileView {
    const p = this.get(id)
    return {
      coins: p.coins,
      traitOwned: p.traitOwned,
      attachmentOwned: p.attachmentOwned,
      extrasOwned: p.extrasOwned,
    }
  }

  buyTrait(id: string, bit: number): BuyResult {
    const p = this.get(id)
    if (!TRAITS.some((spec) => spec.bit === bit)) {
      return { ok: false, profile: p, error: '未知天赋' }
    }
    const level = traitLevel(p.traitOwned, bit)
    if (level >= TRAIT_MAX_LEVEL) return { ok: false, profile: p, error: '已满级' }
    const cost = traitUpgradeCost(level)
    if (cost <= 0) return { ok: false, profile: p, error: '不可升级' }
    if (p.coins < cost) return { ok: false, profile: p, error: `金币不足（需要 $${cost}）` }
    p.coins -= cost
    p.traitOwned = setTraitLevel(p.traitOwned, bit, level + 1)
    p.updatedAt = Date.now()
    this.dirty = true
    this.save()
    return { ok: true, profile: p, cost }
  }

  buyAttachment(id: string, attachmentId: number): BuyResult {
    const p = this.get(id)
    const spec = attachmentById(attachmentId)
    if (!spec) return { ok: false, profile: p, error: '未知配件' }
    const bit = attachmentBit(attachmentId)
    if (bit === 0) return { ok: false, profile: p, error: '未知配件' }
    if (spec.cost <= 0 || (p.attachmentOwned & bit) !== 0) {
      return { ok: true, profile: p, cost: 0 }
    }
    if (p.coins < spec.cost) return { ok: false, profile: p, error: `金币不足（需要 $${spec.cost}）` }
    p.coins -= spec.cost
    p.attachmentOwned = (p.attachmentOwned | bit) >>> 0
    p.updatedAt = Date.now()
    this.dirty = true
    this.save()
    return { ok: true, profile: p, cost: spec.cost }
  }

  buyExtras(id: string, bit: number): BuyResult {
    const p = this.get(id)
    const cost = bit === 1 ? EXTRAS_COST_BANDAGE : bit === 2 ? EXTRAS_COST_AMMO : 0
    if (cost <= 0) return { ok: false, profile: p, error: '未知补给' }
    if ((p.extrasOwned & bit) !== 0) return { ok: true, profile: p, cost: 0 }
    if (p.coins < cost) return { ok: false, profile: p, error: `金币不足（需要 $${cost}）` }
    p.coins -= cost
    p.extrasOwned |= bit
    p.updatedAt = Date.now()
    this.dirty = true
    this.save()
    return { ok: true, profile: p, cost }
  }

  /**
   * 领取已付款的随身补给：只发客户端这次选中的位，发完即清。
   *
   * 不清的话同一份补给会在每次 Loadout/重连时重复发放；全清又会把玩家
   * 买了但这次没选的补给吞掉。按交集清是最小惊讶。
   */
  consumeExtras(id: string, selectedMask: number): number {
    const p = this.get(id)
    const granted = p.extrasOwned & selectedMask & 0b11
    if (granted === 0) return 0
    p.extrasOwned &= ~granted
    p.updatedAt = Date.now()
    this.dirty = true
    this.save()
    return granted
  }

  settle(id: string, earned: number): Profile {
    const p = this.get(id)
    const gain = Math.max(0, Math.min(MAX_COINS, Math.round(earned)))
    p.coins = Math.min(MAX_COINS, p.coins + gain)
    p.updatedAt = Date.now()
    this.dirty = true
    this.save()
    return p
  }

  /** 仓库只读视图（HTTP 直接序列化；客户端只展示，不做本地裁决）。 */
  stashView(id: string): StashState {
    return this.get(id).stash
  }

  /**
   * 取出出击准备栏：返回原容器并清空。
   *
   * 这就是塔科夫的风险面 —— 带出去的东西**在进局那一刻**就从仓库消失了，
   * 死了不会回来。如果等到撤离才扣，玩家可以带满仓库打十局、一局不撤也不亏。
   */
  takePrep(id: string): GridContainer | null {
    const p = this.get(id)
    if (p.stash.prep.items.length === 0) return null
    const prep = p.stash.prep
    p.stash.prep = createGrid(prep.cols, prep.rows)
    p.updatedAt = Date.now()
    this.dirty = true
    this.save()
    return prep
  }

  /**
   * 撤离入库：把背包里的东西全部搬进仓库。
   *
   * 仓库满时按基准价折成金币（而不是让玩家带出来的东西凭空消失）。
   * 所有物品**重新发号**：世界里的 uid 从 100 万起，与档案号段不能混。
   */
  depositItems(id: string, items: ItemInstance[]): { stored: number; overflowValue: number } {
    const p = this.get(id)
    let stored = 0
    let overflowValue = 0
    for (const item of items) {
      const def = itemDef(item.def)
      if (!def) continue
      const fresh: ItemInstance = { ...item, uid: this.takeUid(p) }
      // 子容器原样带着走：背包里的箱子/弹匣不算新物品，但里面的东西也不能丢。
      const next = tryAddToContainer(p.stash.grid, fresh)
      if (next) {
        p.stash.grid = next
        stored += fresh.count
      } else {
        overflowValue += def.value * item.count
      }
    }
    if (overflowValue > 0) p.coins = Math.min(MAX_COINS, p.coins + Math.floor(overflowValue))
    p.updatedAt = Date.now()
    this.dirty = true
    this.save()
    return { stored, overflowValue }
  }

  /** 仓库内操作（移动/拆分/出售/一键放准备栏）。 */
  stashAction(id: string, action: StashAction): StashActionResult {
    const p = this.get(id)
    const fail = (error: string): StashActionResult => ({ stash: p.stash, coins: p.coins, error })
    const commit = (area: 'grid' | 'prep', container: GridContainer): void => {
      if (area === 'grid') p.stash.grid = container
      else p.stash.prep = container
    }
    const areaOf = (area: 'grid' | 'prep'): GridContainer => (area === 'grid' ? p.stash.grid : p.stash.prep)

    if (action.op === 'move') {
      // 源容器按 uid 现找，不信客户端传的 area：跨网格拖拽时"命中的是目标
      // 网格"，客户端根本不知道源是哪边；uid 在档案内唯一，这里一定找得到。
      const fromArea: 'grid' | 'prep' = p.stash.grid.items.some((entry) => entry.item.uid === action.uid)
        ? 'grid'
        : 'prep'
      const from = areaOf(fromArea)
      const to = areaOf(action.to)
      const result = moveWithin(from, to, action.uid, action.x, action.y, action.rotated)
      if (!result.ok) return fail(result.error ?? '无法移动')
      if (fromArea === action.to) {
        commit(action.to, result.to)
      } else {
        commit(fromArea, result.from)
        commit(action.to, result.to)
      }
      this.dirty = true
      this.save()
      return { stash: p.stash, coins: p.coins }
    }

    if (action.op === 'split') {
      const container = areaOf(action.area)
      const result = splitWithin(container, action.uid, action.count, () => this.takeUid(p))
      if (!result.ok) return fail(result.error)
      commit(action.area, result.container)
      this.dirty = true
      this.save()
      return { stash: p.stash, coins: p.coins }
    }

    if (action.op === 'autoPrep') {
      const placed = p.stash.grid.items.find((entry) => entry.item.uid === action.uid)
      if (!placed) return fail('物品不在仓库里')
      const slot = findSlot(p.stash.prep, placed.item)
      if (!slot) return fail('出击准备栏已满')
      const result = moveWithin(p.stash.grid, p.stash.prep, action.uid, slot.x, slot.y, slot.rotated)
      if (!result.ok) return fail(result.error ?? '无法移动')
      p.stash.grid = result.from
      p.stash.prep = result.to
      this.dirty = true
      this.save()
      return { stash: p.stash, coins: p.coins }
    }

    if (action.op === 'pack') {
      const packed = packContainer(areaOf(action.area))
      commit(action.area, packed)
      this.dirty = true
      this.save()
      return { stash: p.stash, coins: p.coins, notice: '已整理' }
    }
    // sell
    const container = areaOf(action.area)
    const placed = container.items.find((entry) => entry.item.uid === action.uid)
    if (!placed) return fail('物品不在仓库里')
    const def = itemDef(placed.item.def)
    if (!def) return fail('未知物品')
    try {
      const removed = removeFromContainer(container, action.uid)
      commit(action.area, removed.container)
      const gain = def.value * removed.item.count
      p.coins = Math.min(MAX_COINS, p.coins + gain)
      p.updatedAt = Date.now()
      this.dirty = true
      this.save()
      return { stash: p.stash, coins: p.coins, notice: `卖出 ${def.name} ×${removed.item.count} · +$${gain}` }
    } catch {
      return fail('物品不在仓库里')
    }
  }

  /**
   * 档案内发号：1..999_999（世界用 100 万起）。
   *
   * 跑到上限时扫描仓库找空号而不是直接回绕到 1 —— 回绕会和已在仓库里的
   * 物品撞号，那会让两件东西共用一个 uid，之后任何拖拽都会定位错乱。
   */
  private takeUid(p: Profile): number {
    if (p.nextItemUid < 999_999) return p.nextItemUid++
    const used = new Set<number>()
    const walk = (container: GridContainer): void => {
      for (const placed of container.items) {
        used.add(placed.item.uid)
        if (placed.item.inside) walk(placed.item.inside)
      }
    }
    walk(p.stash.grid)
    walk(p.stash.prep)
    let uid = 1
    while (used.has(uid)) uid++
    return uid
  }

  /** 测试/诊断：当前档案数。 */
  get size(): number {
    return this.profiles.size
  }

  private load(): void {
    if (!this.path || !existsSync(this.path)) return
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8')) as { profiles?: Profile[] }
      for (const profile of raw.profiles ?? []) {
        const id = sanitizeProfileId(profile.id)
        if (!id) continue
        const legacy = profile.stash === undefined
        const stash = sanitizeStash(profile.stash)
        const restored: Profile = {
          id,
          coins: Math.max(0, Math.min(MAX_COINS, Math.round(profile.coins ?? STARTING_COINS))),
          traitOwned: (profile.traitOwned ?? 0) >>> 0,
          attachmentOwned: (profile.attachmentOwned ?? 0) >>> 0,
          extrasOwned: (profile.extrasOwned ?? 0) & 0b11,
          stash,
          nextItemUid: Math.max(1, Math.floor(Number(profile.nextItemUid) || 1)),
          updatedAt: profile.updatedAt ?? Date.now(),
        }
        // 旧档没有仓库：补一个新手仓库，而不是让老玩家面对一片空白。
        if (legacy) this.seedStarterStash(restored)
        this.profiles.set(id, restored)
      }
    } catch {
      // 损坏的档案文件不阻塞服务启动：从空档案开始，玩家最多丢一次本地进度。
      this.profiles.clear()
    }
  }

  private save(): void {
    if (!this.path || !this.dirty) return
    this.dirty = false
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      const tmp = `${this.path}.tmp`
      const payload = JSON.stringify({ version: 1, profiles: [...this.profiles.values()] })
      writeFileSync(tmp, payload, 'utf8')
      renameSync(tmp, this.path)
    } catch (error) {
      // 落盘失败不该把一局游戏打断；内存账本仍然有效，下一次写入会再试。
      console.warn('[profile] 档案落盘失败', error)
      this.dirty = true
    }
  }
}
