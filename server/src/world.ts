/**
 * 一个 World = 一局对战：一份 Rapier 物理世界 + 一个固定步长的 tick 循环。
 *
 * 四条设计约束，全部为了让"我明明打中了却不算"这类问题不出现：
 *
 * 1. **服务端权威**。客户端发上来的是意图（前后左右、视角、按键），位置在这里算、
 *    伤害在这里判。客户端自己算的那份只用于预测显示。
 * 2. **固定步长**。每 tick 用 `TICK_DT` 推进，不采信客户端声称的 `dtMs`，
 *    否则改一下 dtMs 就能让人物加速。
 * 3. **每 tick 只调一次 `world.step()`**。见 `Character.step` 的注释：
 *    每个角色各 step 一次会把物理时间乘上玩家数。
 * 4. **延迟补偿**。开火时按其他玩家"射击者屏幕上那一刻"的位姿判射线。
 *    不做这件事，200ms 延迟的玩家打横向跑动的目标必然全部空枪；
 *    而"把刚体挪回去"在 Rapier 0.21 里不可行（broad-phase 的 AABB 只在 step() 里
 *    刷新，剪枝会让回滚后的位置打不到），所以玩家胶囊走解析求交，见 tryFire。
 *
 * 时间基准用 `tick * TICK_MS`（单调、可复现），不用 `Date.now()`：
 * 后者会被系统对时、NTP 校正拉一下，导致换弹/复活计时偶尔跳变。
 */

import type { WebSocket } from 'ws'
import {
  Buttons,
  Character,
  DEFAULT_LEVEL,
  DEFAULT_WEAPON_ID,
  EventKind,
  FixedClock,
  BODY_CACHE_TTL_MS,
  BOUNTY_VALUE,
  DISCONNECT_GRACE_MS,
  EXTRACT_MS,
  EXTRACT_RADIUS,
  KILL_REWARD,
  MONSTER_KILL_REWARD,
  RESULT_REASON_EXTRACT,
  RESULT_REASON_TIME,
  SPOT_ID_MIN,
  SPOT_ID_NONE,
  STARTING_BANDAGES,
  LOOT_ITEM,
  LOOT_ITEM_NAME,
  MAX_CATCHUP_TICKS,
  MONSTER_ID_BASE,
  MonsterKindCode,
  MonsterStateCode,
  quantizePosition,
  damageMonster,
  MONSTER_SPECS,
  monsterHurtbox,
  spawnMonster,
  setDoorOpen,
  stepMonster,
  isBossKind,
  bossNameOf,
  HEAD_MIN_HEIGHT,
  INTEREST_AUDIO_QUANTUM,
  INTEREST_EVENT_AUDIO_RANGE,
  INTEREST_FULL_RANGE,
  interestPairKey,
  interestTier,
  MAX_HEALTH,
  MAX_INPUTS_PER_TICK,
  MAX_PLAYERS,
  MAX_REWIND_MS,
  HEAL_AMOUNT,
  HEAL_MS,
  SEARCH_MS,
  SEARCH_RADIUS,
  PLAYER_CROUCH_HALF_HEIGHT,
  PLAYER_HALF_HEIGHT,
  PLAYER_RADIUS,
  RESPAWN_DELAY_MS,
  DOWNED_BLEED_MS,
  REVIVE_MS,
  REVIVE_RADIUS,
  DOWNED_CRAWL_SCALE,
  REVIVE_HEALTH_FRACTION,
  CONTRACT_HUNT,
  CONTRACT_SEARCH,
  CONTRACT_EXTRACT,
  CONTRACT_BOSS,
  CONTRACT_KNIFE,
  CONTRACT_NONE,
  contractOf,
  clampContract,
  clampAttachment,
  EVENT_BLOODMOON,
  EVENT_SUPPLY,
  SNAPSHOT_HISTORY,
  SNAPSHOT_RATE,
  StateFlags,
  SystemRegistry,
  TICK_DT,
  TICK_MS,
  TICK_RATE,
  aimDirection,
  boxFootprintDistance,
  brushAt,
  boxSpan,
  penetrationFor,
  canFire,
  canReload,
  addReserve,
  consumeAmmo,
  createLoadout,
  damageAt,
  heldAmmo,
  slotWeaponId,
  WEAPONS,
  heldWeapon,
  isKnife,
  KNIFE_HEAVY_ARC,
  KNIFE_HEAVY_DAMAGE_SCALE,
  KNIFE_HEAVY_INTERVAL_MS,
  KNIFE_HEAVY_RANGE,
  isPrimaryChoice,
  isSwitching,
  actionScale,
  clampTraitLevels,
  damageTakenScale,
  fireIntervalScale,
  lootCashScale,
  meleeDamageScale,
  spreadScale,
  switchScale,
  carrionHeal,
  executeScale,
  EXECUTE_BELOW,
  forkFor,
  getModifier,
  maxHealthBonus,
  MODIFIERS,
  type MatchTimeBand,
  monsterDamageScale,
  Rng,
  attachAck,
  clearAck,
  projectPlayer,
  rewindTargets as computeRewindTargets,
  rewindTickFor as computeRewindTick,
  rollModifier,
  rollLoot,
  meleeStrike,
  rayCapsule,
  refillSlot,
  requestSwitch,
  resetLoadout,
  encodeEvents,
  encodeLoot,
  encodeNames,
  encodeObjective,
  encodeResult,
  encodeSnapshot,
  encodeText,
  mulberry32,
  stateFlagsOf,
  traceShot,
  vecAdd,
  vecCross,
  vecNormalize,
  vecScale,
  waterDistance,
  type LevelDef,
  type LoadoutState,
  type LootItem,
  type SearchKind,
  type SearchSpot,
  type MeleeCandidate,
  type PlayerInput,
  type GameEvent,
  type FrameTime,
  type HistoryEntry,
  type HistoryFrame,
  type RewindActor,
  type RewindTarget,
  type PlayerSnapshot,
  type MonsterSnapshot,
  type Monster,
  type MonsterKind,
  type MonsterState,
  type MonsterSenses,
  type Vec3,
  type WeaponBuild,
  type WeaponSpec,
  sanitizeBuild,
  // ---- 背包 / 仓库（塔科夫式网格） ----
  createRaidInventory,
  tryAddItem,
  moveItem,
  splitItem,
  packContainer,
  dropItem,
  findItemDeep,
  itemDef,
  itemDefByKey,
  totalValue,
  totalWeight,
  encodeInventory,
  decodeInventoryAction,
  LOOT_ITEM_KEY,
  type RaidInventory,
  type ItemInstance,
  type GridContainer,
  type InventoryAction,
  type InventoryPacket,
} from '@dk/shared'
import type { Collider, RigidBody, World as PhysicsWorld } from '@dimforge/rapier3d-compat'
import { Capsule, ColliderDesc, Ray, RigidBodyDesc } from '@dimforge/rapier3d-compat'

import { MatchDriver } from './match.ts'
import { createLevelWorld } from './physics.ts'

/**
 * 服务端内核上下文。
 *
 * 与客户端同形：时间 + 世界入口。服务端没有 update/lateUpdate/render 相位，
 * 所以不套 `Kernel` 的帧外壳，只用它的 `SystemRegistry` + `FixedClock` ——
 * 共享的是"固定步怎么换算、阶段按什么顺序跑"，不是"服务端也要画一帧"。
 */
interface WorldContext {
  readonly time: FrameTime
  readonly world: World
}


/**
 * 怪物实体：AI 数据 + 一个只为"被子弹打到"而存在的固定碰撞体。
 *
 * 位置不由物理引擎推，而是本文件按 AI 给的速度搬（然后 propagate）：
 * 怪物要撞墙就停、要能上 0.4m 台阶但不能被一级台阶永久卡死，这类规则
 * 用 Rapier 的动力学去表达反而绕（要么爬不上去，要么浮空抖），
 * 而四级台阶的高度差是我们自己在关卡里定的，逐轴判矩形更直接。
 */
interface MonsterEntity {
  /** AI 数据。shared/src/ai.ts 的纯函数完全围绕它做决策。 */
  data: Monster
  /** 线上种类码（MonsterKindCode）。快照每 tick 都要发，算一次就存着。 */
  kindCode: number
  body: RigidBody
  collider: Collider
  /** 与 collider 同尺寸的胶囊，撞墙检测直接拿它当移动探针。 */
  shape: Capsule
  radius: number
  halfHeight: number
  /** 朝向。由实际移动方向反推；停下来时保留上一次的值，否则尸体会突然转向。 */
  yaw: number
  /** 死亡后到这一 tick 复活；0 表示活着。 */
  respawnTick: number
  /**
   * Boss 的绕障状态。
   *
   * 大型 Boss 半径接近 1m，门洞/箱角经常把它的"直线追人"卡死。没有寻路时
   * 最低成本的补救是：连续撞墙半秒就沿墙横向滑一段时间，再换另一侧。
   * 这项只对 Boss 生效，杂兵保持原来的直线行为（它们体积小，能钻过去）。
   */
  stuckTicks: number
  detourUntilTick: number
  detourSign: number
}

/** 状态字符串 → 线上 1 字节码。放在模块级：每个世界都建一份表纯属浪费。 */
const STATE_CODES: Record<MonsterState, number> = {
  idle: MonsterStateCode.Idle,
  investigate: MonsterStateCode.Investigate,
  chase: MonsterStateCode.Chase,
  attack: MonsterStateCode.Attack,
  search: MonsterStateCode.Search,
  special: MonsterStateCode.Special,
  dead: MonsterStateCode.Dead,
}

/** 同时允许出手的怪物数。手册建议 2–3：超过 3 只集火，玩家没有操作空间。 */
const MAX_ATTACKERS = 3
/** 攻击令牌租期（毫秒）：一次出手后，这段时间内它仍占用一个名额。 */
const ATTACK_TOKEN_MS = 1250
/** 同伴警报半径（米）：一只怪锁敌后，附近的同伴去同一个方向看看。 */
const RALLY_RADIUS = 18

const KIND_CODES: Record<MonsterKind, number> = {
  grunt: MonsterKindCode.Grunt,
  hound: MonsterKindCode.Hound,
  gunner: MonsterKindCode.Gunner,
  boss: MonsterKindCode.Boss,
  bellkeeper: MonsterKindCode.Bellkeeper,
  golem: MonsterKindCode.Golem,
  conductor: MonsterKindCode.Conductor,
}

/**
 * 枪手的眼睛高度 = 身高 × 这个系数。
 *
 * 视线与枪口都用它：0.84 大约是真人眼高占身高的比例（1.85m 的怪 → 1.55m），
 * 这样枪口火焰从"肩膀以上、头顶以下"冒出来，而不是从胸口或头顶射出来。
 */
const MONSTER_EYE_RATIO = 0.84

/** 开火命中目标：玩家和怪物走同一套射线，结算时才分开。 */
type ShotTarget =
  | { kind: 'player'; player: Player }
  | { kind: 'monster'; monster: MonsterEntity }

const IDENTITY_ROTATION = { x: 0, y: 0, z: 0, w: 1 }

/**
 * 房间 id → 随机种子（FNV-1a）。
 *
 * 只是为了"同一个房间、同样的怪物、同样的游荡轨迹"，出了问题能原样复现；
 * 不需要密码学强度。
 */
function hashSeed(id: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

// ------------------------------------------------------------ 搜刮

/**
 * 掷骰实现已搬到 `@dk/shared`：客户端也要用同一份规则（见 shared/src/loot.ts）。
 * 这里保留旧的导出路径，单测与 world.ts 内部都还在用 `rollLoot` 这个名字。
 */
export { rollLoot, type LootRoll } from '@dk/shared'

/**
 * 走开多远算"边搜边跑"。比 SEARCH_RADIUS 小得多：站着不动的手抖不该清零。
 *
 * 也不能太小：按住 E 的同时松开 W，角色还有一段减速滑行（冲刺进去时能有
 * 0.6~0.9m），第一次实测就因此把 57% 的进度清零过一次 —— 玩家看到的是
 * "搜索条突然归零"，会以为按键没生效。1.1m 仍然远小于 SEARCH_RADIUS 2.2，
 * 绕圈跑动一定会被抓住。
 */
const SEARCH_MOVE_TOLERANCE = 1.1

/** 战利品包的下发频率（Hz）。见 publishLoot 里为什么不是 20Hz。 */
const LOOT_RATE = 10

/**
 * Boss 的 id 偏移。
 *
 * 与普通怪的 0..15 拉开一段：Boss 一局只有一个，但普通怪的数量随 modifier
 * 变化，写死 "+ n" 迟早撞号；而撞号的后果是客户端把屠夫画成一只行尸。
 */
const BOSS_ID_OFFSET = 0x0800

/** 下行积压上限：超过就断开慢消费者，避免 512MB 容器被快照堆满。 */
const MAX_BUFFERED_BYTES = 256 * 1024

/**
 * 每秒最多接受多少条输入。
 *
 * 正常 60Hz 客户端约 60 条；留 10% 抖动。没有这个预算时，一个恶意客户端
 * 每包塞 8 条、每秒 120 包，就能让每个 tick 的 `Character.step` 跑 8 次，
 * 把跳跃/冲刺/滑铲冷却推进 8 倍。
 */
const MAX_INPUTS_PER_SECOND = 66

/**
 * 连接层的身份与收发状态。
 *
 * 与玩法状态分开：断线重连只该动 session（保留 grace 计时、保留队列），
 * 死亡/重生只该动 state。两者拧在一个 45 字段的结构里时，"重连要不要清血量"
 * 这种问题只能靠在每个分支里记口诀。
 */
interface PlayerSession {
  id: number
  nickname: string
  socket: WebSocket
  /** 稳定账号标识（宿主 userId 或匿名 IP）；断线重连按它找回角色。 */
  userId: string
  /** 0 = 在线；>0 = 断线保留开始的 Date.now()。 */
  detachedAt: number
  /** 已应用到的最新输入序号，快照回给客户端做预测校正。 */
  ackSeq: number
  /** 客户端最近一次收到的快照 tick，延迟补偿据此回滚。 */
  ackedTick: number
  /** 服务端最近一次真的发给这个玩家的快照 tick；伪造的 ackedTick 不能超过它。 */
  lastSnapshotTick: number
  /** 最近一次快照发出的时间（performance.now），作为 RTT 的兜底。 */
  lastSnapshotSentAt: number
  /** 最近 4 秒每个快照 tick 的发出时间，客户端 ack 该 tick 时用它算 RTT。 */
  snapshotSentAt: Map<number, number>
  /** 服务端估算的往返时延；0 = 还没测到。 */
  rttMs: number
  /** 待消费输入队列（客户端会小批量补发）。 */
  queue: PlayerInput[]
  /** 本秒剩余的输入预算：防止 8 条/包刷冷却计时器。 */
  inputBudget: number
  inputBudgetTick: number
}

/**
 * 玩法状态：角色、血量、装备、交互进度。
 *
 * 这里的一切都会进快照或参与判定；session 里的东西一律不上线
 * （`socket` 更不行）。
 */
interface PlayerState {
  character: Character
  /** 服务端档案键（金币/解锁）；与 userId 分开：userId 用于同标签页重连。 */
  profileId: string
  /** 最近一次输入里的视角，快照与射击都用它。 */
  yaw: number
  pitch: number
  /** 最近一次输入，没有新输入时复用它推进物理，避免视角被重置成 0。 */
  lastInput: PlayerInput
  health: number
  alive: boolean
  respawnTick: number
  ads: boolean
  reloading: boolean
  reloadDoneTick: number
  /** 刀上右键的边沿状态：按住只触发一次重刀，不会每 tick 都砍。 */
  heavyHeld: boolean
  /** 重刀后的锁定帧：这段时间连轻刀也不能出，避免"重刀接轻刀"白嫖。 */
  heavyUntilTick: number
  /**
   * 槽位 / 按槽弹药 / 切枪计时，规则在 shared/src/loadout.ts。
   *
   * 弹药按槽存而不是按枪存：切走再切回不能白送子弹，所以数的是"这个槽里
   * 还剩多少"，而不是"手上这把枪还剩多少"。
   */
  loadout: LoadoutState
  /** 本 tick 内累计的发弹计数，保证同一 tick 内多发弹的散布不重复。 */
  shotCounter: number
  /**
   * 身上带着的赏金（美元）。
   *
   * 只统计搜刮到的现金：撤离后这块就是本局的收益，死了直接归零 —— 这就是
   * "搜打撤"的风险面，收益一直挂在身上，没撤出去就等于没搜过。
   */
  carriedValue: number
  /**
   * 背包：塔科夫式网格（口袋 4×1 + 背包 4×4）。
   *
   * 之前这里是 `LootItem[]`（四种枚举、同 id 合并计数），只能回答"我有几条
   * 绷带"；改成网格之后才谈得上"这件 4×2 的枪塞不塞得下"。搜刮、丢弃、
   * 撤离结算、死亡掉包全部以它为准，`loot` 那套枚举只作为 HUD 的只读视图
   * 由 `lootView()` 现算，不再有第二份账。
   */
  inventory: RaidInventory
  /** 上次发给本人的背包包字节（内容没变就不重发）。 */
  lastInventory: Uint8Array | null
  /** 正在搜的点下标（按着交互且进度 > 0），-1 = 没在搜。 */
  searchSpotId: number
  /** 当前这轮搜索已累积的毫秒数。松手 / 走开立刻清零，不能"存着"。 */
  searchMs: number
  /** 这轮搜索的起始锚点：位移超过 SEARCH_MOVE_TOLERANCE 就把进度作废。 */
  searchAnchor: { x: number; z: number } | null
  /**
   * 身边最近的可搜点，-1 = 附近没有。
   *
   * 与"是否按着交互键"无关，每 tick 都算：客户端要靠它画"按住 F 搜刮"的提示，
   * 按了才提示等于让人猜。
   */
  nearSpotId: number
  /** 交互键是否按着。按住语义，取最近一次输入里的那一位。 */
  interact: boolean
  /** 上一 tick 的交互键状态（门是边沿触发：按住只开一次）。 */
  prevInteract: boolean
  /** 身边最近的门下标，-1 = 没有。 */
  nearDoorId: number
  /**
   * 天赋等级包（见 shared/src/traits.ts）：每 2 bit 一条，0 = 没装备。
   *
   * 存打包值而不是数组：判定时只做位移与查表，一局里最多 10 条，
   * 数组要额外处理"重复天赋""顺序不同"这些与玩法无关的麻烦。
   */
  traits: number
  /**
   * 生命上限。默认 MAX_HEALTH，带"强健"时更高。
   *
   * 每个玩家一份而不是全局常量：天赋是按人选的，两个人同局可以有不同上限；
   * 血条/结算都读这里，否则"上限 200 却回不到 200"会当场露馅。
   */
  maxHealth: number
  /** 包扎键是否按着。语义同 interact，松开即中断。 */
  heal: boolean
  /** 这一轮包扎已累积的毫秒数。松手 / 走动 / 开枪立刻清零。 */
  healMs: number
  /** 这一轮包扎的起始锚点：位移超过 SEARCH_MOVE_TOLERANCE 就作废。 */
  healAnchor: { x: number; z: number } | null
  /** 上次发出去的战利品包字节，用来"只在内容变化时发"（见 publishLoot）。 */
  lastLoot: Uint8Array | null
  /** 队伍 id：同队不友伤；单人模式等于 1000+id。 */
  team: number
  /** 是否选择了双人组队。 */
  squad: number
  /** 本命是否已经用 Loadout 定过队伍；防止反复切 squad/partyId 传送。 */
  teamLocked: boolean
  /** 大厅队伍 id：同 partyId 强制同队并共享出生点。 */
  partyId: string
  /** 队内槽位（0/1），决定共享出生点上的左右偏移。 */
  teamSlot: number
  /** 入场时抽到的出生点下标；队伍锚点用它，而不是玩家可能已经跑远的当前位置。 */
  spawnIndex: number
  /** 倒地等待救援。 */
  downed: boolean
  /** 倒地流血结束的 tick；0 = 没在流血。 */
  bleedDoneTick: number
  /** 正在救援的队友 id，0 = 没在救。 */
  reviveTargetId: number
  /** 本轮救援已累积的毫秒数。 */
  reviveMs: number
  /** 本局随身补给是否已经发放（配装包可能重发）。 */
  extrasApplied: boolean
  /** 本局合同 id（CONTRACT_*）。 */
  contract: number
  /** 合同进度（击杀数/搜刮数/撤离次数）。 */
  contractProgress: number
  contractDone: boolean
  /** 已个人撤离：不再接受输入、不再进快照；短暂保留后从世界移除。 */
  extracted: boolean
  /** 个人撤离发生的 tick，用于延迟移除。 */
  extractedAtTick: number
  /** 个人撤离进度 0..1（携带者仍由 MatchDriver 统一推进）。 */
  extractIndex: number
  extractProgress: number
  /** 本局结算是否已发给本人，防止撤离后又吃一次终局结算。 */
  settled: boolean
  /** 本局是否已经给过击杀奖励：同一个人被反复杀不能反复刷 $50。 */
  killRewarded: boolean
}

/**
 * 场上的一个玩家 = 连接身份 + 玩法状态。
 *
 * 扁平合并而不是嵌套 `{ session, state }`：这个结构有 45 个字段、两百多处
 * 读写，嵌套只是为了"看起来分了层"，却要给每一处都加一层前缀。分成两个
 * 接口是给**函数签名**用的 —— `send(session)`、`respawn(state)` 一眼能看出
 * 这个方法碰不碰网络。
 */
interface Player extends PlayerSession, PlayerState {}

export interface WorldOptions {
  id: string
  level?: LevelDef
  /**
   * 大厅选的时段。null/缺省 = 没指定，天气在全池里抽（旧行为）。
   *
   * 时段只约束"抽哪半个池子"，具体天气（死寂/浓雾/骤雨/虫潮）仍然随机：
   * 玩家选的是"几点进场"，不是"玩哪一场"。
   */
  timeBand?: MatchTimeBand | null
  /** 最后一名玩家离开时通知注册表，用来决定何时销毁本世界。 */
  onEmpty?: (id: string) => void
  /**
   * 服务端档案结算：把本局带出的价值换成金币，返回结算后的总金币。
   *
   * World 不直接 import ProfileStore：单测可以注入一个假账本；没有注入时
   * 只计算本局收入、不持久化。
   */
  onSettle?: (userId: string, earned: number) => number
  /**
   * 进局时取出"出击准备栏"里的东西（原样作为背包内容）。
   *
   * 返回的容器必须**已经从这个人的仓库里扣掉**（档案侧负责）：塔科夫的核心
   * 风险就是"带出去的东西真的离手了"，如果撤离才扣，玩家可以带满仓库打
   * 十局、一局都不撤也不亏。
   *
   * 之所以返回整个容器而不是物品数组：准备栏就是 4×4、背包也是 4×4，
   * 原样搬过来能保住玩家自己摆的位次（谁把医疗包放左下角是有肌肉记忆的）；
   * 拆成数组用 `addItem` 回填会在"排布刚好卡满"时偶发装不下。
   */
  onRaidStart?: (userId: string) => GridContainer | null
  /** 撤离成功：把背包里的物品交给档案入库（仓库满时由档案侧决定折算金币）。 */
  onExtract?: (userId: string, items: ItemInstance[]) => void
}

/**
 * 玩家死亡后留在原地的可搜缓存。
 *
 * 只存位置、现金、物品和"是否带着赏金"：渲染用的是客户端已有的死亡特效/
 * 尸体位置，服务端不需要知道外观。`id` 用负数（-2..-64），与静态搜刮点
 * 0..N 共用 LootPacket 的 int16 字段，客户端据此显示"搜刮尸体"。
 */
export interface BodyCache {
  id: number
  x: number
  z: number
  value: number
  /** 死者身上掉出来的真实物品实例（保留原 uid：同一世界内唯一）。 */
  items: ItemInstance[]
  bounty: boolean
  expiresTick: number
  /** 死者自己的 playerId：携带赏金的人不能复活后捡回同一份赏金。 */
  ownerId: number
}

export class World {
  readonly id: string
  readonly level: LevelDef

  private readonly physics: PhysicsWorld
  private readonly players = new Map<number, Player>()
  /** team -> 出生点下标。同队共享这个锚点；首个队员入场时确定。 */
  private readonly teamSpawnIndex = new Map<number, number>()
  /** 碰撞体 handle → 玩家，射线打中之后要知道打的是谁。 */
  private readonly byCollider = new Map<number, Player>()
  private readonly monsters: MonsterEntity[] = []
  private readonly monstersByCollider = new Map<number, MonsterEntity>()
  /** 怪物决策用的"能看到谁"列表，每 tick 复用同一个数组避免 GC。 */
  private readonly senses: MonsterSenses[] = []
  /**
   * 传给 stepMonster 的入参对象，同样每 tick 复用。
   *
   * visible 回调只对枪手生效（近战怪不关心视线），它读 sightX/Y/Z 这三个
   * 每只怪开跑前刷新的字段 —— 用一个闭包而不是每只怪造一个对象，
   * 是为了让最热的怪物循环保持零分配。
   */
  private readonly aiInput: {
    players: MonsterSenses[]
    tick: number
    dtMs: number
    visible?: (player: MonsterSenses) => boolean
    canAttack: boolean
    senseScale: number
  } = {
    players: this.senses,
    tick: 0,
    dtMs: TICK_MS,
    visible: (player: MonsterSenses) => this.gunnerSees(player),
    canAttack: true,
    senseScale: 1,
  }
  /**
   * 攻击令牌：怪物 id → 到期 tick。
   *
   * 只统计"真的出手了"的怪（AI 返回 hit/shot），不按状态计数 —— 一只在
   * 冷却里站着的怪不应该占名额。令牌到期后自动释放，下一次出手重新申请。
   */
  private readonly attackTokens = new Map<number, number>()
  /** 当前正在决策的枪手的眼睛位置（由 stepMonsters 填，见 aiInput）。 */
  private sightX = 0
  private sightY = 0
  private sightZ = 0
  /**
   * 玩法主流：天气/战利品位、刷怪位置与种类、怪物游荡、弹道扩散、Boss 召唤。
   *
   * 用内核的 `Rng`（xoshiro128**）而不是 mulberry32：客户端表现层用的是同一套，
   * 两端共用一种 PRNG 才谈得上"同种子同轨迹"。状态可以导出（`state()`），
   * 这是以后做录像回放与观战的前提。
   *
   * `rng` 这个函数式门面保留下来，是因为两百多处调用都写成了 `this.rng()`。
   */
  private readonly stream: Rng
  private readonly rng: () => number
  /**
   * 出生点选择专用的独立流。
   *
   * 单独一条：选点会消耗随机数，如果和玩法主流共用，加一个出生点判断就会
   * 让本局的怪物刷新顺序整体错位 —— 同一个种子再也复现不出同一局。
   */
  private readonly spawnRng: Rng
  /**
   * 线索 / 放逐 / 撤离的状态机。
   *
   * 单独一个类而不是散在 World 的字段里：这段逻辑两端都要用（客户端拿同一份
   * 常量画 HUD），写在一处才好对照。World 只负责"把玩家位置喂进去、把包发出去"。
   */
  private readonly match: MatchDriver
  /**
   * 本局的环境修饰 id（见 shared/src/modifiers.ts）。每局开始重抽一次。
   *
   * 抽签用的是世界自己的 rng，而不是 Math.random：同一房间连续两局可以从
   * 同一个种子复现；跨局重开时再抽一次，避免第二局是上一局的复刻。
   */
  modifier: number
  /** 大厅指定的时段；开局固化，整局不变（含 reset 后的下一局）。 */
  private readonly timeBand: MatchTimeBand | null
  /** 本局战利品骰子的偏移。测试要复现同一个点掉什么，就得拿着它去算。 */
  lootSeed: number
  /** 本局搜索点：关卡自带的 + 补给空投动态追加的。 */
  private spots: SearchSpot[] = []
  /** 每扇门的开关状态（下标与 level.doors 对齐）。 */
  private doorOpen: boolean[] = []
  /** 每个捕兽夹是否已经弹开（下标与 level.traps 对齐）。 */
  private trapSprung: boolean[] = []
  /** 油灯：灯头碰撞体、碰撞体→下标映射、是否还亮着。 */
  private lampColliders: Collider[] = []
  private readonly lampByCollider = new Map<number, number>()
  private lampLit: boolean[] = []
  /** 巢穴：骨堆碰撞体、映射、是否被打掉。 */
  private nestColliders: Collider[] = []
  private readonly nestByCollider = new Map<number, number>()
  private nestDestroyed: boolean[] = []
  private supplySpawned = false
  private bloodMoonSpawned = false
  private escapeCredited = false
  /** 血巢的 Boss 是否已经刷过。一局只刷一次，死了就不再刷。 */
  private bossSpawned = false
  /** Boss 是否已经被打死 —— 放逐进度的门禁（见 server/src/match.ts 的 stepBanish）。 */
  private bossDefeated = false
  /** 场上的 Boss 实体，用来在重开一局时清场。 */
  private bossEntity: MonsterEntity | null = null
  /** 本局血巢 Boss 的种类（由地图决定，见 LevelDef.bossKind）。 */
  private readonly bossKind: MonsterKind
  /** 召唤怪的 id 游标，从 Boss id 之后顺延，避免和普通怪撞号。 */
  private nextSummonId = BOSS_ID_OFFSET + 1
  /** 上次广播出去的目标包字节，用来判断要不要重发（见 publishObjective）。 */
  private lastObjective: Uint8Array | null = null
  private readonly history: HistoryFrame[] = []
  /**
   * 已经被搜过的点（下标）。**全场共享**：一个箱子只能被开一次，谁先搜到谁拿，
   * 别人再去就是空的 —— 这是让 16 个点值得抢的原因。
   */
  private readonly searchedSpots = new Set<number>()
  /** 动态尸体缓存：静态搜刮点之外，玩家死亡留下的可搜物。 */
  private bodyCaches: BodyCache[] = []
  /** 下一个尸体缓存 id；-1 是"没有"，所以从 -2 开始。 */
  private nextBodyId = -2
  /**
   * 背包物品发号：世界内唯一，跨局不重置。
   *
   * 从 100 万起而不是 1：档案（仓库/出击准备栏）用自己的发号器从 1 开始，
   * 带进来的物品保留原 uid 才能保住玩家摆的位次；两个号段不重叠，背包里
   * 就不会出现"两件不同东西同一个 uid"这种会把定位逻辑搞崩的情况。
   */
  private nextItemUid = 1_000_000
  /** 上一 tick 的比赛阶段，用来识别 over → hunt 的重开并清掉上一局的尸体。 */
  private lastMatchPhase = 'hunt'
  private pendingEvents: GameEvent[] = []
  private readonly onEmpty?: (id: string) => void
  private readonly onSettle?: (userId: string, earned: number) => number
  /** 进局时取出出击准备栏（档案侧已扣）。 */
  private readonly onRaidStart?: (userId: string) => GridContainer | null
  /** 撤离时把背包物品交给档案入库。 */
  private readonly onExtract?: (userId: string, items: ItemInstance[]) => void
  /** 本局终局结算只跑一次。 */
  private matchSettled = false
  /** 已经报过错的阶段：同一处每 tick 刷屏会把日志和性能一起拖死。 */
  private readonly phaseErrors = new Set<string>()
  /** 兴趣管理：4Hz 刷新的视线缓存（接收者:目标）。 */
  private readonly visiblePlayers = new Set<string>()
  private readonly visibleMonsters = new Set<string>()

  private nextPlayerId = 1
  private tick = 0
  private timer: NodeJS.Timeout | null = null
  private lastPumpAt = 0
  /**
   * 服务端卡顿自检：最近 240 个样本（约 4 秒）的 tick 耗时 / 泵空转间隔 /
   * 各阶段耗时。玩家报"多台设备同时卡"时，这三列数字能把责任落到
   * 事件循环（pumpGap）、某个阶段（phases）或网络（只有它没有对应读数）。
   */
  private readonly stepTimes: number[] = []
  private readonly pumpGaps: number[] = []
  private readonly phaseTimes = new Map<string, number[]>()
  /**
   * 固定步长换算。与客户端共用 `shared/kernel` 的同一个类，只是各用各的策略：
   * 服务端一次最多补 `MAX_CATCHUP_TICKS` 步（追不上就丢积压），客户端上限是
   * 一包输入能装下的步数。共享的只有算术，策略仍然是两端各自的。
   */
  private readonly clock = new FixedClock({
    hz: TICK_RATE,
    maxSubsteps: MAX_CATCHUP_TICKS,
    maxFrameDt: 0.1,
  })
  /**
   * 一个 tick 内的阶段顺序。
   *
   * 以前这九段是 `step()` 里从上到下的一串调用，顺序只写在注释里：
   * 谁都不能看出"怪必须在玩家输入之前动"，只有改错一次、看见命中差一 tick 才知道。
   * 现在顺序是数据（deps 决定），`with('fixedUpdate')` 缓存后每 tick 只做一次数组遍历。
   */
  private readonly phases = new SystemRegistry<WorldContext>()
  private readonly ctx: WorldContext
  private emptySince = 0
  private stopped = false

  constructor(options: WorldOptions) {
    this.id = options.id
    this.level = options.level ?? DEFAULT_LEVEL
    this.bossKind = this.level.bossKind ?? 'boss'
    this.spots = [...(this.level.searchSpots ?? [])]
    this.doorOpen = (this.level.doors ?? []).map(() => false)
    this.trapSprung = (this.level.traps ?? []).map(() => false)
    this.onEmpty = options.onEmpty
    this.onSettle = options.onSettle
    this.onRaidStart = options.onRaidStart
    this.onExtract = options.onExtract
    this.timeBand = options.timeBand ?? null
    this.physics = createLevelWorld(this.level)
    // 油灯灯头：2.35m 高的实心小球。它高于角色胶囊，不会挡路，但会挡子弹。
    for (const [i, lamp] of (this.level.lamps ?? []).entries()) {
      const baseY = lamp.y ?? this.level.groundY
      const collider = this.physics.createCollider(
        ColliderDesc.ball(0.22).setTranslation(lamp.x, baseY + 2.35, lamp.z).setSensor(true),
      )
      this.lampColliders.push(collider)
      this.lampByCollider.set(collider.handle, i)
    }
    this.lampLit = (this.level.lamps ?? []).map(() => true)
    // 巢穴骨堆：地面以上 0.6m 的传感器球，子弹能打掉，角色不会撞到。
    for (const [i, nest] of (this.level.nests ?? []).entries()) {
      if (i >= 8) break // 位图只有 8 位
      const collider = this.physics.createCollider(
        ColliderDesc.ball(0.7).setTranslation(nest.x, this.level.groundY + 0.6, nest.z).setSensor(true),
      )
      this.nestColliders.push(collider)
      this.nestByCollider.set(collider.handle, i)
    }
    this.nestDestroyed = (this.level.nests ?? []).slice(0, 8).map(() => false)

    const seed = hashSeed(this.id)
    this.stream = new Rng(seed)
    this.rng = () => this.stream.float()
    this.spawnRng = forkFor(seed, 'spawn')
    // 先抽天气、再刷怪：刷怪数量与种类都要吃 modifier（虫潮 1.6 倍怪量），
    // 反过来先刷怪就得把整批怪重算一遍。
    this.modifier = rollModifier(this.rng, this.timeBand)
    this.lootSeed = Math.floor(this.rng() * 0x7fffffff)
    // 目标状态机读玩家位置时**必须过滤掉死人**：尸体停在撤离点里不该继续推进度。
    this.match = new MatchDriver(this.level, {
      players: () => this.aliveActors(),
      bossDown: () => this.bossDefeated,
      bountyOnGround: () => this.bodyCaches.some((cache) => cache.bounty),
    })
    // modifier 由 World 抽、由目标包下发；MatchDriver 只持有它，一局不变。
    this.match.state.modifier = this.modifier
    this.match.state.lightsMask =
      this.lampLit.length >= 8 ? 0xff : (1 << this.lampLit.length) - 1
    this.spawnMonsters()

    this.ctx = { time: this.clock.time, world: this }
    // 顺序即玩法。九段全部显式命名，依赖关系写在 deps 里：
    // 想插一段"在物理之前"，只要声明 deps，不必猜自己该插在哪一行。
    this.phases
      .add('lifecycle', { fixedUpdate: () => this.beginTick() })
      .add('monsters', { fixedUpdate: () => this.stepMonsters() }, ['lifecycle'])
      .add('inputs', { fixedUpdate: () => this.stepInputs() }, ['monsters'])
      // physics.step 是唯一屏障：所有角色都提交完 next kinematic translation 才能推进。
      .add('physics', { fixedUpdate: () => this.physics.step() }, ['inputs'])
      .add('interactions', { fixedUpdate: () => this.stepInteractions() }, ['physics'])
      // 个人撤离在交互之后：位置已经由物理落定；携带者仍由 MatchDriver 统一推进。
      .add('extract', { fixedUpdate: () => this.stepPersonalExtract() }, ['interactions'])
      .add('history', { fixedUpdate: () => this.pushHistory() }, ['interactions'])
      .add('match', { fixedUpdate: () => this.stepMatch() }, ['history'])
      .add('objective', { fixedUpdate: () => this.stepObjective() }, ['match'])
      .add('broadcast', { fixedUpdate: () => this.stepBroadcast() }, ['objective'])
  }

  // ------------------------------------------------------------ 生命周期

  start(): void {
    if (this.timer) return
    // 空世界会被 stop()，重新有人进来时允许再启动；不重置 tick/目标状态，
    // 这样“离开 10 秒再回来”不会被当成新一局。
    this.stopped = false
    this.lastPumpAt = performance.now()
    this.clock.reset()
    // 用 1ms 的轮询器 + 累加器，而不是 setInterval(TICK_MS)：
    // setInterval 在 Node 上会漂移，跑几十分钟后 tick 号与实际时间脱节，
    // 而延迟补偿是按 tick 换算回滚窗口的，算错就是"打中了不算"。
    this.timer = setInterval(() => this.pump(), 1)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /**
   * 彻底销毁：停 tick + 释放 Rapier WASM 内存。
   *
   * stop() 只停定时器，Rapier 的 WASM World/碰撞体仍占着内存；房间回收时
   * 必须调 dispose()，否则 512MB 容器会在房间 churn 后慢慢涨到 OOM。
   */
  dispose(): void {
    this.stop()
    try {
      this.physics.free()
    } catch {
      // 已经释放过/物理初始化失败：不阻塞注册表清理。
    }
    this.players.clear()
    this.monsters.length = 0
    this.monstersByCollider.clear()
    this.byCollider.clear()
    this.bodyCaches.length = 0
    this.pendingEvents.length = 0
  }

  /** 空置了多久（毫秒）；非空返回 0。注册表用它回收没人玩的房间。 */  idleFor(nowMs: number): number {
    if (this.players.size > 0) return 0
    return nowMs - this.emptySince
  }

  get playerCount(): number {
    return this.players.size
  }

  get tickCount(): number {
    return this.tick
  }

  private pump(): void {
    const now = performance.now()
    // 泵的空转间隔：正常是 1ms 的定时器节拍。出现 30ms 以上的空档意味着
    // **整个事件循环**被别的东西占住了（GC、同步写盘、别人的房间），
    // 这一刻所有玩家都会看到世界停住 —— 这是"多台设备同时卡"的直接证据。
    if (this.lastPumpAt > 0) pushSample(this.pumpGaps, now - this.lastPumpAt)
    const steps = this.clock.advance((now - this.lastPumpAt) / 1000)
    this.lastPumpAt = now

    // 追不上就扔掉积压（FixedClock 在超过 maxSubsteps 时已经清零）：
    // 否则一次 GC 停顿后会连补几百 tick，玩家看到的是瞬移，比慢一点更糟。
    for (let i = 0; i < steps; i++) this.step()
  }

  // ------------------------------------------------------------ 怪物

  /**
   * 刷怪：巢穴从"每处固定一只"改成**候选点池**。
   *
   * 以前是 for 一遍 nests，一个巢穴一只、种类照关卡写死 —— 打过两把的人一进门
   * 就知道东边走廊里蹲着枪手。现在每个点都从池里抽，位置带 ±9m 抖动、种类按权重
   * 抽（grunt 52% / hound 26% / gunner 22%），总数按本局 modifier 缩放，并且**不刷
   * 在出生点 22m 内**：随机不等于把怪丢在人脸上。
   *
   * id 从 `MONSTER_ID_BASE` 起算，和玩家 id 共用 u16 空间但两段互不重叠：
   * `DeathEvent.killerId` 只有一个字段，各占一套编号就得为"被怪咬死"多造一种事件。
   */
  /** 清空本局所有怪（含 Boss/召唤物），跨局重建时用。 */
  private clearMonsters(): void {
    for (const entity of this.monsters) {
      this.monstersByCollider.delete(entity.collider.handle)
      try {
        this.physics.removeRigidBody(entity.body)
      } catch {
        // 已经被 despawn 过的实体：忽略即可。
      }
    }
    this.monsters.length = 0
    this.attackTokens.clear()
    this.bossEntity = null
    this.bossSpawned = false
    this.bossDefeated = false
    this.nextSummonId = BOSS_ID_OFFSET + 1
  }

  private spawnMonsters(): void {
    const nests = this.level.nests ?? []
    if (nests.length === 0) return
    const modifier = getModifier(this.modifier)
    const total = Math.max(3, Math.min(16, Math.round(nests.length * 3 * modifier.monsterScale)))
    for (let i = 0; i < total; i++) {
      const spot = this.rollNestSpot(nests)
      const home = { x: spot.x, y: this.level.groundY, z: spot.z }
      const data = spawnMonster(this.rollNestKind(), MONSTER_ID_BASE + i, home, this.rng)
      this.monsters.push(this.createMonsterEntity(data))
    }
    // 新碰撞体要进 broad phase，否则第一 tick 的射线打不到它们。
    this.physics.propagateModifiedBodyPositionsToColliders()
  }

  /** 抽一个巢穴点并加抖动，最多试 6 次避开出生点。 */
  private rollNestSpot(nests: { kind: string; x: number; z: number }[]): { x: number; z: number } {
    const spawns = this.level.spawns
    const half = this.level.boundsHalf - 4
    let best = { x: nests[0]!.x, z: nests[0]!.z }
    for (let attempt = 0; attempt < 6; attempt++) {
      const nest = nests[Math.floor(this.rng() * nests.length)] ?? nests[0]!
      const x = Math.max(-half, Math.min(half, nest.x + (this.rng() - 0.5) * 18))
      const z = Math.max(-half, Math.min(half, nest.z + (this.rng() - 0.5) * 18))
      best = { x, z }
      let tooClose = false
      for (const spawn of spawns) {
        if (Math.hypot(spawn.x - x, spawn.z - z) < 22) {
          tooClose = true
          break
        }
      }
      if (tooClose) continue
      // 抖动可能把怪物塞进实心盒/水里；18m 的随机半径在树带附近尤其容易。
      // 只检查会挡住怪物躯干的盒子（头顶横梁不算）。
      const bandLow = this.level.groundY + 0.05
      const bandHigh = this.level.groundY + PLAYER_HALF_HEIGHT * 2 + PLAYER_RADIUS * 2
      let blocked = false
      for (const box of this.level.boxes) {
        if (box.noCollide) continue
        if (box.y + box.hy <= bandLow || box.y - box.hy >= bandHigh) continue
        if (boxFootprintDistance(box, x, z) < 1.2) {
          blocked = true
          break
        }
      }
      if (blocked) continue
      for (const water of this.level.water ?? []) {
        if (waterDistance(water, x, z) < 0.4) {
          blocked = true
          break
        }
      }
      if (!blocked) return best
    }
    return best
  }

  /** 种类权重：行尸是基本盘，猎犬逼人换位，枪手负责"不能无视"。 */
  private rollNestKind(): 'grunt' | 'hound' | 'gunner' {
    const roll = this.rng()
    if (roll < 0.52) return 'grunt'
    if (roll < 0.78) return 'hound'
    return 'gunner'
  }

  private createMonsterEntity(data: Monster): MonsterEntity {
    const hurt = monsterHurtbox(data)
    const body = this.physics.createRigidBody(
      RigidBodyDesc.fixed().setTranslation(hurt.x, hurt.y, hurt.z),
    )
    const collider = this.physics.createCollider(
      ColliderDesc.capsule(hurt.halfHeight, hurt.radius),
      body,
    )
    const entity: MonsterEntity = {
      data,
      kindCode: KIND_CODES[data.kind],
      body,
      collider,
      // 胶囊实例复用：每 tick 都拿它做一次 shape cast，新建对象会一直喂 GC。
      shape: new Capsule(hurt.halfHeight, hurt.radius),
      radius: hurt.radius,
      halfHeight: hurt.halfHeight,
      yaw: 0,
      respawnTick: 0,
      stuckTicks: 0,
      detourUntilTick: 0,
      detourSign: 1,
    }
    this.monstersByCollider.set(collider.handle, entity)
    return entity
  }

  private stepMonsters(): void {
    // 感知列表每 tick 复用同一个数组：16 个人 × 60 tick × 房间数，
    // 每 tick 新建数组是纯浪费，而这里是全服务端最热的循环之一。
    this.senses.length = 0
    for (const player of this.players.values()) {
      if (!player.alive) continue
      const feet = player.character.feet
      this.senses.push({ id: player.id, x: feet.x, z: feet.z, alive: true })
    }
    // 浓雾/骤雨缩短怪物视距：天气不能只坑玩家，也不能只换滤镜。
    const fogScale = getModifier(this.modifier).fogScale
    this.aiInput.senseScale = Math.max(0.55, Math.min(1.15, 1.15 - (fogScale - 1) * 0.35))
    this.aiInput.tick = this.tick
    // 先释放到期令牌：不清理的话，一场里死过几只怪之后名额会被永久占满。
    for (const [id, expiry] of this.attackTokens) {
      if (expiry <= this.tick) this.attackTokens.delete(id)
    }

    let moved = false
    for (const entity of this.monsters) {
      const data = entity.data
      // 本局怪物不重生：死亡是永久的。玩家需要能真正清空一个巢穴，
      // 否则"打怪"永远打不完，搜刮/推进线索也会被无限刷新的怪拖死。
      if (data.state === 'dead') continue

      // 枪手的视线起点：每只怪开跑前刷新这三个复用字段（见 aiInput 的注释）。
      // 近战怪用不到，改成一行也没有意义 —— 一次减法比一次分支便宜。
      const spec = MONSTER_SPECS[data.kind]
      this.sightX = data.x
      this.sightY = data.y + spec.height * MONSTER_EYE_RATIO
      this.sightZ = data.z

      // 攻击令牌：已经占着名额的怪继续打；否则只有前 3 只可以出手。
      // 被拒绝的怪保持 attack 状态、不消耗冷却，下一 tick 再申请。
      this.aiInput.canAttack =
        this.attackTokens.has(data.id) || this.attackTokens.size < MAX_ATTACKERS

      const result = stepMonster(data, this.aiInput, this.rng)

      // 真的打出伤害/子弹才占名额。到期自动释放，固定 1.25s 的出手窗口。
      if (result.hit !== null || result.shot !== null) {
        this.attackTokens.set(data.id, this.tick + Math.ceil(ATTACK_TOKEN_MS / TICK_MS))
      }

      // 首只锁敌的怪把附近同伴引向同一个位置：不是全图报警，只有 18m 内、
      // 且还没锁定目标的怪会转成 investigate。
      if (result.aggroed && data.targetId !== 0) {
        const rallyTarget = this.players.get(data.targetId)
        if (rallyTarget && rallyTarget.alive) {
          const feet = rallyTarget.character.feet
          this.alertMonsters(feet.x, feet.z, RALLY_RADIUS)
        }
      }

      // 大型 Boss 的绕障：把 AI 的"直线奔目标"临时旋转 90°，贴着墙滑出去。
      // 只在上一轮连续撞墙后才启动，正常追击时完全不干预。
      if (isBossKind(data.kind) && data.state !== 'special') this.applyBossSteering(entity)

      // AI 只写速度，位移在这里做（见 MonsterEntity 的注释）。
      const dx = data.vx * TICK_DT
      const dz = data.vz * TICK_DT
      let blocked = { x: false, z: false }
      if (dx !== 0 || dz !== 0) {
        blocked = this.slideMonster(entity, dx, dz)
        if (blocked.x) data.vx = 0
        if (blocked.z) data.vz = 0
        // 朝向跟实际位移走（不是意图速度）：贴着墙蹭的时候身体该顺着墙滑，
        // 而不是一直对着墙里顶。完全没动时保留上一次朝向。
        const realX = blocked.x ? 0 : dx
        const realZ = blocked.z ? 0 : dz
        if (realX !== 0 || realZ !== 0) entity.yaw = Math.atan2(-realX, -realZ)
        moved = true
      }
      if (isBossKind(data.kind)) this.trackBossStuck(entity, blocked, dx, dz)
      // 地面跟随：怪物以前只在出生点取一次 y，走上台阶/月台后碰撞体留在原地，
      // 视觉上就是"脚陷进地里 / 飘在半空"。每 tick 向下探一次地面，只允许
      // 0.45m 的抬升（不可能因此爬墙），下降则直接贴地。
      if (this.snapMonsterGround(entity)) moved = true
      this.syncMonsterBody(entity)

      // 站定开枪的枪手不会位移，朝向得单独跟目标走：否则它一直朝着
      // "上一步走来的方向"开枪，看着像在对空气放枪。
      if (data.state === 'attack' && data.targetId !== 0) {
        const aim = this.players.get(data.targetId)
        if (aim && aim.alive) {
          const fx = aim.character.feet
          entity.yaw = Math.atan2(-(fx.x - data.x), -(fx.z - data.z))
        }
      }

      if (result.hit) {
        const victim = this.players.get(result.hit.playerId)
        if (victim) {
          const feet = victim.character.feet
          this.damagePlayerByMonster(
            entity,
            result.hit.playerId,
            result.hit.damage,
            { x: feet.x, y: feet.y + 1, z: feet.z },
          )
        }
      }
      if (result.shot) this.monsterShot(entity, result.shot.playerId)
      if (result.pulse) this.bossPulse(entity, result.pulse)
      if (result.summon) this.summonMonsters(entity, result.summon.kind, result.summon.count)
    }

    if (moved) this.physics.propagateModifiedBodyPositionsToColliders()
  }

  /**
   * 把 (x,z) 处的动静告诉附近还没锁定目标的怪。
   *
   * 不覆盖已锁定目标的怪：正在追人的怪不该被一声枪响叫走。也不叫醒尸体。
   * 噪声只写位置与 tick，由共享 AI 决定转 investigate 还是继续巡逻。
   */
  private alertMonsters(x: number, z: number, radius: number): void {
    if (radius <= 0) return
    const r2 = radius * radius
    for (const entity of this.monsters) {
      const data = entity.data
      if (data.state === 'dead' || data.targetId !== 0) continue
      const dx = data.x - x
      const dz = data.z - z
      if (dx * dx + dz * dz > r2) continue
      data.noiseX = x
      data.noiseZ = z
      data.noiseTick = this.tick
    }
  }

  /** 枪手的眼睛/枪口位置。见 MONSTER_EYE_RATIO。 */
  private monsterEye(entity: MonsterEntity): Vec3 {
    const spec = MONSTER_SPECS[entity.data.kind]
    return {
      x: entity.data.x,
      y: entity.data.y + spec.height * MONSTER_EYE_RATIO,
      z: entity.data.z,
    }
  }

  /**
   * 枪手此刻能不能看见这个玩家。
   *
   * 只判**静态几何**遮挡：玩家与怪物自己的碰撞体一律不算遮挡物 —— 队友站在
   * 中间不该替人挡枪，怪物之间互相遮挡更会变成一堵看不见的墙。这和 tryFire
   * 里那条 filter 是同一套约定，两边不能各写一套。
   */
  private gunnerSees(player: MonsterSenses): boolean {
    const target = this.players.get(player.id)
    if (!target || !target.alive) return false
    const eye = target.character.eye
    const dx = eye.x - this.sightX
    const dy = eye.y - this.sightY
    const dz = eye.z - this.sightZ
    const dist = Math.hypot(dx, dy, dz)
    if (dist < 1e-3) return true
    // 末端留 12cm：射线的终点正落在对方眼睛上，别让它扫到自己那一层皮。
    const blocked = traceShot(this.physics, {
      origin: { x: this.sightX, y: this.sightY, z: this.sightZ },
      dir: { x: dx / dist, y: dy / dist, z: dz / dist },
      maxDistance: dist - 0.12,
      classify: () => null,
      filter: (collider: Collider) => this.targetOf(collider) === null,
    })
    return !blocked.hit
  }

  /**
   * 枪手开一枪：散布 → 打墙 → 打胶囊 → 事件 → 扣血。
   *
   * 判定顺序与玩家开火一致（先拿遮挡距离，再比胶囊），但**不做延迟补偿**：
   * 怪物的每一枪都是"现在"打出的，且它瞄的是玩家此刻的位置 —— 给 AI 加
   * 延迟补偿只会让 200ms 延迟的玩家被一段看不见的历史位置打中。
   */
  private monsterShot(entity: MonsterEntity, playerId: number): void {
    const ranged = MONSTER_SPECS[entity.data.kind].ranged
    if (ranged === undefined) return
    const eye = this.monsterEye(entity)
    const victim = this.players.get(playerId)
    const aim = victim && victim.alive ? victim.character.eye : null

    // 基准方向：有人就打人；这一 tick 刚好死了/退了就朝自己面朝的方向放一枪空枪
    // —— 空枪也要有曳光和枪声，那才是"这里有人在交火"的情报。
    let dir: Vec3
    if (aim) {
      dir = vecNormalize({ x: aim.x - eye.x, y: aim.y - eye.y, z: aim.z - eye.z })
    } else {
      dir = { x: -Math.sin(entity.yaw), y: 0, z: -Math.cos(entity.yaw) }
    }

    // 散布：均匀圆盘里取一点，再合并进方向。sqrt 让落点铺满圆面而不是挤在圆心。
    const angle = this.rng() * Math.PI * 2
    const spread = Math.sqrt(this.rng()) * Math.tan(ranged.spreadRad)
    const up = Math.abs(dir.y) > 0.95 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 }
    const right = vecNormalize(vecCross(dir, up))
    const realUp = vecCross(right, dir)
    dir = vecNormalize(
      vecAdd(
        dir,
        vecAdd(
          vecScale(right, Math.cos(angle) * spread),
          vecScale(realUp, Math.sin(angle) * spread),
        ),
      ),
    )

    const maxDistance = ranged.falloffFar + 8
    const wall = traceShot(this.physics, {
      origin: eye,
      dir,
      maxDistance,
      classify: () => null,
      filter: (collider: Collider) => this.targetOf(collider) === null,
    })

    let distance = wall.hit ? wall.distance : maxDistance
    let hitDistance: number | null = null
    if (victim && victim.alive) {
      const feet = victim.character.feet
      const lower = { x: feet.x, y: feet.y + PLAYER_RADIUS, z: feet.z }
      const upper = {
        x: feet.x,
        y: feet.y + PLAYER_RADIUS + PLAYER_HALF_HEIGHT * 2,
        z: feet.z,
      }
      const d = rayCapsule(eye, dir, lower, upper, PLAYER_RADIUS)
      if (d !== null && d < distance) {
        hitDistance = d
        distance = d
      }
    }

    this.pendingEvents.push({
      kind: EventKind.MonsterShot,
      monsterId: entity.data.id,
      origin: eye,
      dir,
      distance,
      hit: hitDistance !== null,
    })

    if (hitDistance === null || !victim) return
    // 距离衰减：falloffNear 内满伤害，falloffFar 处只剩 falloffMin。
    const over = Math.max(0, hitDistance - ranged.falloffNear)
    const span = Math.max(1e-3, ranged.falloffFar - ranged.falloffNear)
    const falloff = Math.max(ranged.falloffMin, 1 - (over / span) * (1 - ranged.falloffMin))
    this.damagePlayerByMonster(entity, victim.id, ranged.damage * falloff, {
      x: eye.x + dir.x * hitDistance,
      y: eye.y + dir.y * hitDistance,
      z: eye.z + dir.z * hitDistance,
    })
  }

  /**
   * Boss 的范围脉冲：钟声/砸地。
   *
   * 先广播事件（客户端画冲击环），再逐人判距离与遮挡。遮挡用怪物中心到
   * 玩家胸口的一条射线：隔着墙被震掉半管血是玩家无法从画面里读出来的伤害。
   */
  private bossPulse(
    entity: MonsterEntity,
    pulse: { x: number; y: number; z: number; radius: number; damage: number },
  ): void {
    this.pendingEvents.push({
      kind: EventKind.BossPulse,
      monsterId: entity.data.id,
      x: pulse.x,
      y: pulse.y,
      z: pulse.z,
      radius: pulse.radius,
    })
    const origin = { x: pulse.x, y: pulse.y + 1.4, z: pulse.z }
    for (const victim of this.players.values()) {
      if (!victim.alive) continue
      const feet = victim.character.feet
      const dx = feet.x - pulse.x
      const dz = feet.z - pulse.z
      const distance = Math.hypot(dx, dz)
      if (distance > pulse.radius) continue
      const chest = { x: feet.x, y: feet.y + 1, z: feet.z }
      const wall = traceShot(this.physics, {
        origin,
        dir: vecNormalize({ x: chest.x - origin.x, y: chest.y - origin.y, z: chest.z - origin.z }),
        maxDistance: Math.max(0.1, distance),
        classify: () => null,
        filter: (collider: Collider) => this.targetOf(collider) === null,
      })
      if (wall.hit) continue
      // 圆心满伤，边缘 45%：站在圈边的人有活路，但继续站着不动没有。
      const falloff = Math.max(0.45, 1 - 0.55 * (distance / Math.max(1e-3, pulse.radius)))
      this.damagePlayerByMonster(entity, victim.id, pulse.damage * falloff, {
        x: feet.x,
        y: feet.y + 0.8,
        z: feet.z,
      })
    }
  }

  /** Boss 召唤：在它周围 2.4m 的圆上站起来，落点仍然要过一遍地形检查。 */
  private summonMonsters(entity: MonsterEntity, kind: MonsterKind, count: number): void {
    if (count <= 0) return
    const baseAngle = this.rng() * Math.PI * 2
    for (let i = 0; i < count; i++) {
      const angle = baseAngle + (i / count) * Math.PI * 2
      const x = entity.data.x + Math.cos(angle) * 2.4
      const z = entity.data.z + Math.sin(angle) * 2.4
      const data = spawnMonster(
        kind,
        MONSTER_ID_BASE + this.nextSummonId++,
        { x, y: entity.data.y, z },
        this.rng,
      )
      this.monsters.push(this.createMonsterEntity(data))
    }
    this.physics.propagateModifiedBodyPositionsToColliders()
    this.broadcastText(`${bossNameOf(entity.data.kind)}吹响了哨子 · 猎犬应声而来`)
  }

  private broadcastText(text: string): void {
    for (const player of this.players.values()) this.sendText(player, text)
  }

  /**
   * 怪物扣玩家血：近战与子弹共用这一个入口。
   *
   * 以前近战咬人只减血、不发事件，被打的人既没有受伤方向也没有命中点血花 ——
   * 客户端根本不知道是谁从背后咬的。现在两种伤害都发一条 Hit：attackerId 填
   * 怪物的 id（它和玩家共用一套 id 空间，客户端只拿它做归属判断，不查名字）。
   */
  private damagePlayerByMonster(
    entity: MonsterEntity,
    playerId: number,
    damage: number,
    point: Vec3,
  ): void {
    const victim = this.players.get(playerId)
    if (!victim || !victim.alive) return
    // 两道减伤相乘：硬皮（所有伤害）与铁石心肠（只减怪物伤害）。
    const dmg = Math.round(damage * damageTakenScale(victim.traits) * monsterDamageScale(victim.traits))
    if (dmg <= 0) return
    victim.health -= dmg
    this.pendingEvents.push({
      kind: EventKind.Hit,
      attackerId: entity.data.id,
      victimId: victim.id,
      damage: dmg,
      headshot: false,
      point,
    })
    if (victim.health <= 0) {
      victim.health = 0
      this.kill(victim, entity.data.id, false)
    }
  }

  /**
   * 怪物踩到的地面高度。每 tick 从脚上方 1m 向下打一条射线。
   *
   * 只允许 0.45m 的抬升：这是"能上台阶、不能爬墙"的分界。下降不设限
   * （从月台/栈桥走下来应当直接落地），但也不会追随到地面以下的虚空：
   * 射线没打中就不改 y，其余交给关卡边界。
   */
  private snapMonsterGround(entity: MonsterEntity): boolean {
    const data = entity.data
    const fromY = data.y + 1
    const ray = new Ray({ x: data.x, y: fromY, z: data.z }, { x: 0, y: -1, z: 0 })
    const surface = this.physics.castRay(
      ray,
      4,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      (collider) => !this.byCollider.has(collider.handle) && !this.monstersByCollider.has(collider.handle),
    )
    if (!surface) return false
    const floor = fromY - surface.timeOfImpact + 0.01
    if (floor > data.y + 0.45) return false
    if (Math.abs(floor - data.y) < 1e-3) return false
    data.y = floor
    return true
  }

  /**
   * Boss 绕障：连续撞墙 20 tick（约 0.33s）后，把下一次追击方向旋转 90°，
   * 贴着墙滑出去；40 tick 后恢复直线。左右方向交替，卡在凹角里也能自己出来。
   *
   * 这是"没有寻路"的最低成本补救，不是真正的导航：它只解决门口/箱角这类
   * 单块凸起，解决不了整栋建筑的内外门。那需要导航网格，超出这次改动的范围。
   */
  private applyBossSteering(entity: MonsterEntity): void {
    if (this.tick >= entity.detourUntilTick) return
    const vx = entity.data.vx
    const vz = entity.data.vz
    if (vx === 0 && vz === 0) return
    entity.data.vx = -vz * entity.detourSign
    entity.data.vz = vx * entity.detourSign
  }

  private trackBossStuck(
    entity: MonsterEntity,
    blocked: { x: boolean; z: boolean },
    dx: number,
    dz: number,
  ): void {
    // 只把"本来想走、但两个轴都撞上"算作卡住。站定攻击时速度是 0，不算。
    const wanted = (dx !== 0 || dz !== 0) && blocked.x && blocked.z
    if (!wanted) {
      entity.stuckTicks = 0
      return
    }
    entity.stuckTicks++
    if (entity.stuckTicks < 20 || this.tick < entity.detourUntilTick) return
    entity.stuckTicks = 0
    entity.detourSign = -entity.detourSign
    entity.detourUntilTick = this.tick + 40
  }

  /**
   * 逐轴移动，撞上就归零那一维（和 `Character.step` 撞墙的处理一致）。
   *
   * 用 `castShape` 而不是 `intersectionWithShape`：需要知道"这一小步会不会撞上"，
   * 而在目标位置做重叠检测的话，贴着墙站着会被判成撞、于是永远走不了。
   * `stopAtPenetration` 传 false —— 胶囊底正好贴着地面，传 true 会让起步瞬间
   * 就因为与地面的初始接触被判定成撞墙，怪物原地不动。
   *
   * 水平的低台阶（<=0.45m）先抬高探针再试一次：Boss 的胶囊半径 0.9~1.15m，
   * 不这么做连月台边都上不去，只会贴着台阶原地推。
   */
  private slideMonster(entity: MonsterEntity, dx: number, dz: number): { x: boolean; z: boolean } {
    return {
      x: dx !== 0 ? !this.moveMonsterAxis(entity, dx, 0) : false,
      z: dz !== 0 ? !this.moveMonsterAxis(entity, 0, dz) : false,
    }
  }

  /** 尝试移动一轴；返回 true = 真的移动了。 */
  private moveMonsterAxis(entity: MonsterEntity, dx: number, dz: number): boolean {
    const data = entity.data
    const centerY = data.y + entity.halfHeight + entity.radius
    const move = { x: dx, y: 0, z: dz }
    const hit = this.physics.castShape(
      { x: data.x, y: centerY, z: data.z },
      IDENTITY_ROTATION,
      move,
      entity.shape,
      0,
      1,
      false,
      undefined,
      undefined,
      entity.collider,
    )
    if (!hit) {
      data.x += dx
      data.z += dz
      return true
    }
    // 抬 0.45m 再试：能过就是一段台阶，过不了才是墙。
    const stepUp = 0.45
    const stepHit = this.physics.castShape(
      { x: data.x, y: centerY + stepUp, z: data.z },
      IDENTITY_ROTATION,
      move,
      entity.shape,
      0,
      1,
      false,
      undefined,
      undefined,
      entity.collider,
    )
    if (stepHit) return false
    data.y += stepUp
    data.x += dx
    data.z += dz
    return true
  }

  /** 把 AI 给的坐标写到碰撞体上。y 是脚底，胶囊中心要加半高 + 半径。 */
  private syncMonsterBody(entity: MonsterEntity): void {
    const data = entity.data
    entity.body.setTranslation(
      { x: data.x, y: data.y + entity.halfHeight + entity.radius, z: data.z },
      false,
    )
  }

  private killMonster(entity: MonsterEntity, killerId: number): void {
    // 尸体不再占攻击名额；不删的话名额要等 1.25s 才释放。
    this.attackTokens.delete(entity.data.id)
    const isBoss = isBossKind(entity.data.kind)
    // 所有怪都不复活（包括 Boss）：本局的巢穴必须能被清空。respawnTick 恒为 0，
    // stepMonsters 会一直跳过尸体；尸体本身仍保留在场景里给玩家搜刮/辨认。
    entity.respawnTick = 0
    // 和玩家尸体同理：死掉的怪不该继续吃子弹。
    entity.collider.setEnabled(false)
    this.pendingEvents.push({
      kind: EventKind.MonsterDeath,
      monsterId: entity.data.id,
      killerId,
      monsterKind: entity.kindCode,
    })
    const killer = this.players.get(killerId)
    if (isBoss && killer) {
      this.advanceContract(killer, 1, CONTRACT_BOSS)
    }
    if (isBoss) {
      this.bossDefeated = true
      for (const player of this.players.values()) {
        this.sendText(player, `${bossNameOf(entity.data.kind)}倒下 · 血巢可以放逐`)
      }
      return
    }
    // 食腐者：亲手打死怪才回血。用 killerId 查而不是查"最近的玩家"——
    // 队友补的最后一枪不该给别人回血。
    if (killer) {
      this.advanceContract(killer, 1, CONTRACT_HUNT)
      // 普通怪也给一点现金：不接合同时也值得为资源开一枪。
      killer.carriedValue = Math.min(0xffff, killer.carriedValue + MONSTER_KILL_REWARD)
      this.sendText(killer, `清剿 +$${MONSTER_KILL_REWARD}`)
    }
    const heal = killer === undefined ? 0 : carrionHeal(killer.traits)
    if (killer !== undefined && killer.alive && heal > 0) {
      killer.health = Math.min(killer.maxHealth, killer.health + heal)
      this.sendText(killer, `食腐 +${heal}`)
    }
  }

  /**
   * 血巢的 Boss：线索集齐后刷在**血巢质心**。
   *
   * 放在质心而不是另设一个 bossSpawn 点：玩家已经被三条线索引导着算出了这个
   * 位置（光柱也在那），Boss 从"你刚算出来的地方"站起来，比从地图另一头冲过来
   * 更有"你把它挖出来了"的因果感。
   */
  private spawnBoss(): void {
    if (this.bossSpawned) return
    this.bossSpawned = true
    const lair = this.match.lairPosition
    // 血巢是三条线索的质心，可能正好落在月台/台阶/墙里。先在质心周围找一块
    // 足够 Boss 站下的空地，再从上方打射线取那块地的实际高度。
    const home = this.findBossSpawn(lair, MONSTER_SPECS[this.bossKind].radius)
    const data = spawnMonster(this.bossKind, MONSTER_ID_BASE + BOSS_ID_OFFSET, home, this.rng)
    const entity = this.createMonsterEntity(data)
    this.monsters.push(entity)
    this.bossEntity = entity
    // 新碰撞体要进 broad phase，否则玩家第一枪会穿过去。
    this.physics.propagateModifiedBodyPositionsToColliders()
    const name = bossNameOf(this.bossKind)
    for (const player of this.players.values()) this.sendText(player, `血巢苏醒 · ${name}出笼`)
    // Boss 的体型/出生点可能落在一堆箱子之间：先把它能站的地面找对，
    // 再让它开始 tick。否则大块头会半截埋在月台/石阶里。
    this.snapMonsterGround(entity)
    this.syncMonsterBody(entity)
  }

  /**
   * 给 Boss 找一块能站的地面。
   *
   * 从质心开始按 2m 一圈向外找：射线取地面高度，再查"站在这个高度上会不会
   * 撞到墙"。只拒绝与 Boss 躯干相交的盒子（台面本身不算障碍），因此月台、
   * 石阶顶面仍然可以站。找不到就退回质心 —— 至少不会因为搜索失败而不刷 Boss。
   */
  private findBossSpawn(
    lair: { x: number; z: number },
    radius: number,
  ): { x: number; y: number; z: number } {
    const spec = MONSTER_SPECS[this.bossKind]
    const candidates: { x: number; z: number }[] = [lair]
    for (let ring = 1; ring <= 4; ring++) {
      const d = ring * 2
      for (let i = 0; i < 12; i++) {
        const a = (i / 12) * Math.PI * 2
        candidates.push({ x: lair.x + Math.cos(a) * d, z: lair.z + Math.sin(a) * d })
      }
    }
    for (const c of candidates) {
      if (Math.abs(c.x) > this.level.boundsHalf - radius || Math.abs(c.z) > this.level.boundsHalf - radius) {
        continue
      }
      const floor = this.floorAt(c.x, c.z)
      const low = floor + 0.15
      const high = floor + spec.height * 0.82
      let blocked = false
      for (const box of this.level.boxes) {
        if (box.noCollide) continue
        const top = box.y + box.hy
        const bottom = box.y - box.hy
        if (top <= low || bottom >= high) continue
        if (boxFootprintDistance(box, c.x, c.z) < radius + 0.25) {
          blocked = true
          break
        }
      }
      if (!blocked) return { x: c.x, y: floor, z: c.z }
    }
    return { x: lair.x, y: this.level.groundY, z: lair.z }
  }

  /** 从上方打一条垂直射线取地面；没有实体地面就用关卡的地面高度。 */
  private floorAt(x: number, z: number): number {
    const fromY = this.level.groundY + 4
    const ray = new Ray({ x, y: fromY, z }, { x: 0, y: -1, z: 0 })
    const surface = this.physics.castRay(
      ray,
      14,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      (collider) => !this.byCollider.has(collider.handle) && !this.monstersByCollider.has(collider.handle),
    )
    return surface ? fromY - surface.timeOfImpact + 0.02 : this.level.groundY
  }

  /** 一局结束、匹配重置时把 Boss 清场：下一局是新一轮的线索。 */
  private despawnBoss(): void {
    const entity = this.bossEntity
    this.bossEntity = null
    this.bossSpawned = false
    this.bossDefeated = false
    this.nextSummonId = BOSS_ID_OFFSET + 1
    if (entity === null) return
    const index = this.monsters.indexOf(entity)
    if (index >= 0) this.monsters.splice(index, 1)
    this.monstersByCollider.delete(entity.collider.handle)
    this.physics.removeRigidBody(entity.body)
  }

  /** 射线打中的碰撞体属于谁。死掉的不算目标 —— 尸体不挡子弹这条对怪也一样。 */
  private targetOf(collider: Collider): ShotTarget | null {
    const player = this.byCollider.get(collider.handle)
    if (player) return player.alive ? { kind: 'player', player } : null
    const monster = this.monstersByCollider.get(collider.handle)
    if (monster && monster.data.state !== 'dead') return { kind: 'monster', monster }
    return null
  }

  // ------------------------------------------------------------ 玩家进出

  /**
   * 把一条新连接接到已有角色上（断线重连 / 半开连接接管）。
   *
   * 两种情况都会走到这里：
   *  - 断线保留期内同一账号回来（`detachedAt > 0`）；
   *  - 旧 socket 还没被网络层关掉，新连接已经带着同一账号进来。旧实现只在
   *    第一种情况接管，第二种会新建一个角色，旧角色则留在世界里继续接收
   *    快照 —— 玩家看到的就是"本体在原地、控制者灵魂出窍"的幽灵人。
   *
   * 无论是哪一种，**会话级的输入状态都必须从零开始**：新客户端的 seq 从 1
   * 计数，而旧会话可能已经几千。ackSeq 不清零的话，新会话的每一个输入都会
   * 被 receiveInput 当成"重发的旧包"丢掉 —— 客户端预测仍然能走（灵魂出窍），
   * 但服务端的身体不动、打不中、别人也看不到你在哪。
   */
  private resumePlayer(existing: Player, socket: WebSocket, nickname: string, partyId = ''): void {
    const stale = existing.socket
    existing.socket = socket
    existing.detachedAt = 0
    existing.nickname = nickname
    existing.partyId = partyId.slice(0, 24)
    // 旧队列里压着旧 seq 的包，必须先清空；否则它们会先被消费、把 ackSeq
    // 推高，新会话的 1..N 又会被丢掉。
    existing.queue.length = 0
    existing.ackSeq = 0
    existing.ackedTick = 0
    existing.lastSnapshotTick = 0
    existing.lastSnapshotSentAt = 0
    existing.snapshotSentAt.clear()
    existing.rttMs = 0
    existing.inputBudget = MAX_INPUTS_PER_SECOND
    existing.inputBudgetTick = this.tick
    existing.lastInput = { ...existing.lastInput, forward: 0, right: 0, buttons: 0 }
    existing.interact = false
    existing.prevInteract = false
    existing.heal = false
    existing.ads = false
    existing.heavyHeld = false
    // 正在进行的救援/搜刮是"按住"语义的进度：连接都断了，进度不该保留。
    existing.reviveTargetId = 0
    existing.reviveMs = 0
    existing.searchMs = 0
    existing.searchSpotId = -1
    existing.searchAnchor = null
    existing.healMs = 0
    existing.healAnchor = null
    // 断线期间被怪/别人打死：直接按复活处理，否则新客户端能动、服务端是死的。
    if (!existing.alive) this.respawn(existing)
    // 战利品/目标状态都是"只在变化时下发"的。新连接必须强制收到一份完整
    // 状态，否则重连后背包是空的、计时/线索还停在重连前的旧值。
    existing.lastLoot = null
    this.lastObjective = null
    this.emptySince = 0
    // 旧连接若还开着（半开连接、或者同一账号的另一个标签页），主动掐掉。
    // 它的 close 回调会带着旧 socket 走到 detach/remove，那里的 socket 守卫
    // 会把它识别成过期连接，不会误删刚接管的角色。
    if (stale !== socket && stale.readyState === 1) {
      try {
        stale.close(4002, '该角色已在新的连接中继续游戏')
      } catch {
        // 关一个已经半死的 socket 失败，不影响接管本身。
      }
    }
    // 重连可能换了昵称：名单必须重发，否则击杀播报还挂着旧代号。
    this.broadcastNames()
  }

  /**
   * 全量昵称名单：加入 / 离开 / 改名时广播。
   *
   * 只在 roster 变化时发，不跟 20Hz 快照。客户端拿它替换「猎人 #id」，
   * 击杀播报、队友列表、房间列表都读同一份名字。
   */
  private broadcastNames(): void {
    if (this.players.size === 0) return
    const entries: { id: number; name: string }[] = []
    for (const player of this.players.values()) entries.push({ id: player.id, name: player.nickname })
    const buffer = encodeNames(entries)
    for (const player of this.players.values()) this.send(player, buffer)
  }

  /**
   * 这条连接是否仍是该角色的当前会话。
   *
   * 重连接管后，旧连接可能还有几个包在路上。它们绝不能进入同一个输入队列：
   * 旧 seq 会把 ackSeq 推高，新会话的输入随后全部被当成重复包丢掉。
   */
  ownsPlayer(playerId: number, socket: WebSocket): boolean {
    return this.players.get(playerId)?.socket === socket
  }

  addPlayer(
    socket: WebSocket,
    nickname: string,
    userId = '',
    partyId = '',
    profileId = userId,
  ): { id: number; spawn: Vec3; resumed: boolean } | null {
    // 同一账号回来就接管原角色：位置、血量、弹药、战利品、赏金全部还在。
    // 这是 15 分钟一局里"掉线不等于这趟白打"的最低保障。
    //
    // 注意这里**不再要求 detachedAt > 0**：半开连接（客户端已经重连，但服务端
    // 还没收到旧 socket 的 FIN）也必须按接管处理，否则会多出一个永远不消失的
    // 旧角色。`resumePlayer` 会负责把旧 socket 踢掉。
    if (userId !== '') {
      for (const existing of this.players.values()) {
        if (existing.userId !== userId) continue
        this.resumePlayer(existing, socket, nickname, partyId)
        return { id: existing.id, spawn: existing.character.feet, resumed: true }
      }
    }
    if (this.players.size >= MAX_PLAYERS) return null
    const spawnEntry = this.pickSpawnEntry()
    const spawn = spawnEntry.spawn
    const player: Player = {
      id: this.nextPlayerId++,
      nickname,
      socket,
      userId,
      profileId,
      detachedAt: 0,
      character: new Character(this.physics, spawn),
      yaw: 0,
      pitch: 0,
      lastInput: {
        seq: 0,
        dtMs: TICK_MS,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: 0,
        buttons: 0,
      },
      health: MAX_HEALTH,
      alive: true,
      respawnTick: 0,
      ads: false,
      reloading: false,
      reloadDoneTick: 0,
      heavyHeld: false,
      heavyUntilTick: 0,
      loadout: createLoadout(DEFAULT_WEAPON_ID),
      ackSeq: 0,
      ackedTick: 0,
      lastSnapshotTick: 0,
      lastSnapshotSentAt: 0,
      snapshotSentAt: new Map(),
      rttMs: 0,
      queue: [],
      inputBudget: MAX_INPUTS_PER_SECOND,
      inputBudgetTick: 0,
      shotCounter: 0,
      carriedValue: 0,
      // 出生背包 = 空背包 + 出生绷带（重生/换局也走 newInventory）。
      inventory: this.newInventory(),
      lastInventory: null,
      searchSpotId: -1,
      searchMs: 0,
      searchAnchor: null,
      nearSpotId: -1,
      interact: false,
      prevInteract: false,
      nearDoorId: -1,
      traits: 0,
      maxHealth: MAX_HEALTH,
      heal: false,
      healMs: 0,
      healAnchor: null,
      lastLoot: null,
      team: 0,
      squad: 0,
      teamLocked: false,
      partyId: partyId.slice(0, 24),
      teamSlot: 0,
      spawnIndex: spawnEntry.index,
      downed: false,
      bleedDoneTick: 0,
      reviveTargetId: 0,
      reviveMs: 0,
      extrasApplied: false,
      contract: CONTRACT_NONE,
      contractProgress: 0,
      contractDone: false,
      extracted: false,
      extractedAtTick: 0,
      extractIndex: -1,
      extractProgress: 0,
      settled: false,
      killRewarded: false,
    }
    // 进局带货：出击准备栏里的东西已经在档案侧扣掉，这里原样搬进背包。
    // 搬进来的是 4×4 的完整容器（不是物品数组），玩家自己摆的位次得以保留。
    const prep = this.onRaidStart?.(player.profileId) ?? null
    if (prep) {
      player.inventory = {
        pockets: player.inventory.pockets,
        backpack: { ...prep, cols: player.inventory.backpack.cols, rows: player.inventory.backpack.rows },
      }
    }
    this.players.set(player.id, player)
    this.byCollider.set(player.character.collider.handle, player)
    // 先让新角色的碰撞体进入物理世界，否则它第一 tick 会被射线/角色控制器忽略。
    this.physics.step()
    this.emptySince = 0
    // partyId 在 Hello 里就到了：先编队再回 Welcome，第二名队员的 spawn
    // 直接就是共享出生点，不会先落随机点再被快照纠正。
    if (partyId) this.assignTeam(player)
    this.broadcastNames()
    // 客户端要在 HUD/背包面板第一次打开前就拿到内容，不能等它自己请求。
    this.publishInventory(player)
    // assignTeam 可能已经把角色 teleport 到队伍锚点；Welcome 必须发最终位置。
    return { id: player.id, spawn: { ...player.character.feet }, resumed: false }
  }

  removePlayer(playerId: number, socket?: WebSocket): void {
    const player = this.players.get(playerId)
    if (!player) return
    // 同上：只有当前这条连接才有权删角色。
    if (socket !== undefined && player.socket !== socket) return
    this.byCollider.delete(player.character.collider.handle)
    this.physics.removeCharacterController(player.character.controller)
    this.physics.removeRigidBody(player.character.body)
    this.players.delete(playerId)
    if (this.players.size === 0) {
      this.emptySince = Date.now()
      // 空世界不再烧 60Hz 物理/AI；下一个人进来时 WorldRegistry.get 会 start()。
      this.stop()
      this.onEmpty?.(this.id)
    }
    this.broadcastNames()
  }

  /**
   * 异常断开：不立刻删角色，保留 DISCONNECT_GRACE_MS 等待同一账号回来。
   *
   * 保留期间清空输入队列并松开所有按键，否则掉线那一刻按住的 W/左键会让角色
   * 继续跑、继续开枪。角色仍留在物理世界里，可能被怪/别人打死 —— 这是合理的，
   * 掉线不是无敌。
   */
  detachPlayer(playerId: number, socket?: WebSocket): void {
    const player = this.players.get(playerId)
    if (!player) return
    // 旧连接迟到的 close 不能把已经重连成功的新会话标记成掉线。
    if (socket !== undefined && player.socket !== socket) return
    player.detachedAt = Date.now()
    player.queue.length = 0
    player.lastInput = { ...player.lastInput, forward: 0, right: 0, buttons: 0 }
    player.interact = false
    player.heal = false
    player.ads = false
  }

  /**
   * 收到切槽请求。
   *
   * 换弹中允许切枪，并且**直接打断换弹**：玩家按 2/3/1 就是"我现在不想
   * 换了"。旧实现静默拒绝，客户端却已经本地切了，快照再把人拉回去 ——
   * 表现就是"换弹时切不动枪"。打断即放弃这次装填，不补弹。
   */
  receiveSwitchSlot(playerId: number, slot: number): void {
    const player = this.players.get(playerId)
    if (!player || !player.alive) return
    // currentSlot 立刻生效，只有"举好"要等到 switchDoneTick。
    // 天赋"左右开工"把切枪用时打 6 折：倍率必须传进来，否则客户端动画会和服务端的
    // "能不能开火"错开半秒，表现为按了左键没反应。
    const accepted = requestSwitch(player.loadout, slot, this.tick, switchScale(player.traits))
    if (!accepted) return
    // 只有真的切到别的槽才取消换弹；同一个槽的重复请求不该把换弹吞掉。
    if (player.reloading) {
      player.reloading = false
      player.reloadDoneTick = 0
    }
    this.abortHeal(player)
  }

  /**
   * 这次 Loadout 是否真的会发放随身补给。
   *
   * 服务端在扣款/消耗档案里的 extras 之前先问这一句：开过枪或已经发过补给
   * 的玩家不会再发一次，不能让他重发配装包白嫖。
   */
  canLoadExtras(playerId: number): boolean {
    const player = this.players.get(playerId)
    return !!player && player.loadout.lastFireTick <= 0 && !player.extrasApplied
  }

  /**
   * 收到玩家的主武器选择。
   *
   * 只在"还没开过枪"时接受：打到一半换成狙击枪，等于白送一次满弹配装 ——
   * `lastFireTick` 恰好就是这个事实（createLoadout 把它设成 -1e9，第一次
   * 真正开火之后才变成当前 tick）。重生时 resetLoadout 会把它还原，所以
   * 死了之后仍然可以在菜单外重新挑，只是那一局已经打出去的枪作数。
   */
  receiveLoadout(
    playerId: number,
    weaponId: number,
    traits = 0,
    contract = 0,
    extras = 0,
    attachment = 0,
    squad = 0,
    partyId = '',
    build?: WeaponBuild,
  ): void {
    const player = this.players.get(playerId)
    if (!player) return
    if (player.loadout.lastFireTick > 0) {
      // 断线重连后客户端会原样重发配装包。和当前配装一致时静默接受，
      // 不要每次重连都弹一句"已经开过枪 · 配装锁定"。
      const unchanged =
        weaponId === player.loadout.primaryId &&
        clampAttachment(attachment) === player.loadout.attachment
      if (!unchanged) this.sendText(player, '已经开过枪 · 配装锁定')
      return
    }
    // 天赋先落：即使武器没变（大厅里只改天赋），这一句也必须生效。
    // clampTraitLevels 顺手挡掉改过的 localStorage、越界等级与超过三条的选择。
    player.traits = clampTraitLevels(traits)
    // 强健：生命上限跟着天赋走。回血上限、出生血量、血条都得读同一个数。
    // 进局时如果是满血，补到新的上限 —— 否则带强健 III 的第一条命是
    // 150/200，玩家会以为天赋没生效。
    const wasFull = player.health >= player.maxHealth
    player.maxHealth = MAX_HEALTH + maxHealthBonus(player.traits)
    player.health = wasFull ? player.maxHealth : Math.min(player.health, player.maxHealth)
    // 随身补给：一次进场只发一次。金币在大厅侧扣，服务端只负责把东西给到。
    if (!player.extrasApplied) {
      player.extrasApplied = true
      if ((extras & 1) !== 0) {
        this.giveItem(player, 'medkit_small', 2)
        this.sendText(player, '随身补给：绷带 +2')
      }
      if ((extras & 2) !== 0) {
        const spec = heldWeapon(player.loadout)
        player.loadout.reserveBySlot[0] =
          (player.loadout.reserveBySlot[0] ?? 0) + (spec.kind === 'knife' ? 0 : spec.magazine)
        this.sendText(player, '随身补给：备弹 +1 匣')
      }
    }
    // 合同只在开局配装时生效；开过枪之后配装锁定，合同也跟着锁定。
    const nextContract = clampContract(contract)
    if (nextContract !== player.contract) {
      player.contract = nextContract
      player.contractProgress = 0
      player.contractDone = false
      const spec = contractOf(nextContract)
      if (spec.target > 0) this.sendText(player, `合同「${spec.name}」· ${spec.desc}（奖励 ${spec.reward}）`)
    }
    // 组队偏好只在一命的第一份 Loadout 生效：之后反复切 squad/partyId
    // 不能把玩家重新传送回队伍出生点（那是一个客户端可控的脱险传送）。
    if (!player.teamLocked) {
      player.squad = squad > 0 ? 1 : 0
      player.partyId = partyId.slice(0, 24)
      this.assignTeam(player)
      player.teamLocked = true
    }
    const primary = isPrimaryChoice(weaponId) ? weaponId : DEFAULT_WEAPON_ID
    const attach = clampAttachment(attachment)
    const nextBuild = sanitizeBuild(primary, build?.slots)
    const sameBuild =
      nextBuild.weaponId === player.loadout.build.weaponId &&
      ['sight', 'muzzle', 'magazine', 'stock'].every(
        (slot) =>
          (nextBuild.slots[slot as 'sight' | 'muzzle' | 'magazine' | 'stock'] ?? 0) ===
          (player.loadout.build.slots[slot as 'sight' | 'muzzle' | 'magazine' | 'stock'] ?? 0),
      )
    if (primary === player.loadout.primaryId && attach === player.loadout.attachment && sameBuild) return
    player.loadout = createLoadout(primary, attach, nextBuild)
    player.reloading = false
  }

  /** 收到一个输入包。只入队，真正的模拟在 tick 里做。 */
  receiveInput(playerId: number, inputs: PlayerInput[], ackedTick: number): void {
    const player = this.players.get(playerId)
    if (!player) return
    // 只接受“服务端确实发过”的快照 tick。伪造一个未来 tick 或比最后一帧
    // 更早的 tick 都不会扩大回滚窗口；真正的 RTT 测量留给后续。
    const maxSent = player.lastSnapshotTick > 0 ? player.lastSnapshotTick : this.tick
    player.ackedTick = Math.max(0, Math.min(ackedTick, maxSent))
    // 服务端自己估 RTT：客户端 ack 的快照 tick 是它真正收到的最后一帧，
    // 用该帧的发出时间到现在的间隔做样本。比“距上一次快照发送”可靠得多
    // ——后者在 60fps 客户端上只有 16ms，会把高延迟玩家的窗口恒定压到 120ms。
    // 样本包含客户端一帧的处理/发包相位，最多 ~33ms，属可接受误差。
    const sentAt = player.snapshotSentAt.get(player.ackedTick) ?? player.lastSnapshotSentAt
    if (sentAt > 0) {
      const sample = Math.max(0, Math.min(500, performance.now() - sentAt))
      player.rttMs = player.rttMs === 0 ? sample : player.rttMs * 0.8 + sample * 0.2
    }
    if (this.tick - player.inputBudgetTick >= TICK_RATE) {
      player.inputBudgetTick = this.tick
      player.inputBudget = MAX_INPUTS_PER_SECOND
    }
    for (const input of inputs) {
      // 重发/乱序的旧包直接丢，否则会把人往旧位置拽。
      if (input.seq <= player.ackSeq) continue
      // 超预算的输入直接丢：每个 Character.step 都会推进一次冷却，
      // 不能让它靠“一包 8 条”把冷却刷成 8 倍速。
      if (player.inputBudget <= 0) break
      player.inputBudget--
      player.queue.push(input)
    }
    // 队列太长说明客户端发得比我们消费得快（或它在补发一堆旧输入）。
    // 只留最新的一批：旧输入早就没意义了，留着只会放大操作延迟。
    if (player.queue.length > MAX_INPUTS_PER_TICK * 2) {
      player.queue.splice(0, player.queue.length - MAX_INPUTS_PER_TICK)
    }
  }

  // ------------------------------------------------------------ tick

  /**
   * 前进恰好一个 tick：按注册顺序跑完九个固定步阶段。
   *
   * 这里不读时钟 —— 一个 tick 就是一个 tick，"真实时间够不够"是 pump 的事。
   * 测试直接调它推进，所以它可以被跑得比墙钟快得多。
   */
  private recordStepCost(ms: number): void {
    pushSample(this.stepTimes, ms)
  }

  private recordPhaseCost(id: string, ms: number): void {
    let list = this.phaseTimes.get(id)
    if (!list) {
      list = []
      this.phaseTimes.set(id, list)
    }
    pushSample(list, ms)
  }

  /**
   * 服务端自检读数（`/api/game/diag`）。
   *
   * 采样窗口是最近 240 个 tick（4 秒），足够覆盖一次 GC 停顿或一次同步写盘，
   * 又不会把一小时前的异常永远留在 p99 里。
   */
  diagnostics(): Record<string, unknown> {
    const phases: Record<string, unknown> = {}
    for (const [id, list] of this.phaseTimes) phases[id] = sampleStats(list)
    return {
      id: this.id,
      tick: this.tick,
      players: this.players.size,
      monsters: this.monsters.length,
      step: sampleStats(this.stepTimes),
      pumpGap: sampleStats(this.pumpGaps),
      phases,
      phaseErrors: [...this.phaseErrors],
    }
  }

  private step(): void {
    const phases = this.phases.with('fixedUpdate')
    const stepStartedAt = performance.now()
    for (let i = 0; i < phases.length; i++) {
      const phase = phases[i]!
      // 逐阶段计时：一帧慢了要能立刻说出"慢在 AI 还是慢在物理"，
      // 否则只能靠读代码猜，而这类问题往往只在别人的机器/网络下复现。
      const startedAt = performance.now()
      try {
        phase.system.fixedUpdate?.(TICK_DT, this.ctx)
      } catch (error) {
        // 单阶段异常不能带走整个进程：记录一次，让同一帧其余阶段继续跑。
        // 持续异常不会每 tick 刷屏；修好/换房后由 reset 清空。
        if (!this.phaseErrors.has(phase.id)) {
          this.phaseErrors.add(phase.id)
          console.error(`[world ${this.id}] phase ${phase.id} failed`, error)
        }
      }
      this.recordPhaseCost(phase.id, performance.now() - startedAt)
    }
    this.recordStepCost(performance.now() - stepStartedAt)
  }

  /** 阶段 1：tick 计数、尸体过期、断线超时。 */
  private beginTick(): void {
    this.tick++
    // 20Hz 刷新视线缓存：精确位姿只发给“通视且 280m 内”或同队的人；
    // 墙后 45m 内只发量化音频层。20Hz 让探头/缩回的 tier 切换最多延迟
    // 50ms，而不是旧 4Hz 的 250ms（那会让目标“隐形先手”或透墙残影）。
    if (this.tick % 3 === 0) this.refreshInterest()
    // 尸体缓存到期就消失；如果它带着赏金，下一次 match.step 会看到
    // bountyOnGround()=false，把阶段退回 banish（赏金回到血巢）。
    if (this.bodyCaches.length > 0) {
      this.bodyCaches = this.bodyCaches.filter((cache) => cache.expiresTick > this.tick)
    }
    // 断线保留超时：每 30 tick（0.5s）查一次，避免每 tick 对每个玩家调 Date.now。
    if (this.tick % 30 === 0) {
      const now = Date.now()
      for (const player of this.players.values()) {
        if (player.detachedAt > 0 && now - player.detachedAt >= DISCONNECT_GRACE_MS) {
          this.removePlayer(player.id)
        }
      }
    }
    // 个人撤离后给客户端 5 秒收结果/播结算，再从世界移除，避免幽灵角色占位。
    if (this.tick % 30 === 0) {
      const gone: number[] = []
      for (const player of this.players.values()) {
        if (player.extracted && this.tick - player.extractedAtTick > 300) gone.push(player.id)
      }
      for (const id of gone) this.removePlayer(id)
    }
  }

  /**
   * 阶段 3：消费玩家输入与复活。
   *
   * 排在怪物之后：这样同一 tick 里玩家的射线看到的是本 tick 的怪，反过来会
   * 永远差一 tick，表现为"明明擦着边打过去却判定命中"。
   */
  private stepInputs(): void {
    for (const player of this.players.values()) {
      // 撤离后不再推进/复活：角色正在等 5 秒移除，输入/计时器都该停。
      if (player.extracted) continue
      if (!player.alive) {
        if (this.tick >= player.respawnTick) this.respawn(player)
        continue
      }
      // 正常情况每 tick 只消费**一条**最旧输入并只 ack 它：一条输入对应
      // 一次 Character.step，客户端按 ack 重放时与服务端步数一致，不会
      // “走一步退半步”。只有积压到一整个包（>=8）时才走追帧路径。
      const burst = player.queue.length >= MAX_INPUTS_PER_TICK
      if (burst) {
        let consumed = 0
        let latest: PlayerInput | null = null
        // 这一 tick 内任意一条输入按过的“离散/边沿”键。追帧路径只保留
        // 最新移动意图，但开火/换弹/跳跃/交互/开镜/蹲不能丢。
        let pressed = 0
        while (player.queue.length > 0 && consumed < MAX_INPUTS_PER_TICK) {
          const input = player.queue.shift()!
          consumed++
          pressed |=
            input.buttons &
            (Buttons.Fire |
              Buttons.Reload |
              Buttons.Jump |
              Buttons.Interact |
              Buttons.Heal |
              Buttons.Ads |
              Buttons.Crouch)
          player.ackSeq = input.seq
          latest = input
        }
        if (latest !== null) {
          // 追帧包：每 tick 只跑一次 Character.step，冷却不会按输入条数加速。
          this.applyInput(player, { ...latest, buttons: latest.buttons | pressed })
        } else {
          this.characterStep(player, player.lastInput)
        }
      } else if (player.queue.length > 0) {
        const input = player.queue.shift()!
        player.ackSeq = input.seq
        this.applyInput(player, input)
      } else {
        // 没有新输入也要推进物理，否则玩家会悬在空中。
        // 复用上一次的输入（速度继续、重力继续），而不是清零。
        this.characterStep(player, player.lastInput)
      }
      this.tickTimers(player)
    }
  }

  /** 打掉一个巢穴：碰撞体失效、位图更新、射手拿赏金。 */
  private destroyNest(index: number, shooter: Player): void {
    this.nestDestroyed[index] = true
    this.nestColliders[index]?.setEnabled(false)
    let mask = 0
    for (let i = 0; i < this.nestDestroyed.length; i++) if (this.nestDestroyed[i]) mask |= 1 << i
    this.match.state.nestsMask = mask & 0xff
    shooter.carriedValue = Math.min(0xffff, shooter.carriedValue + 50)
    this.sendText(shooter, '巢穴被摧毁 +$50 · 血月会少刷一只')
  }

  /** 打灭一盏油灯：灯头碰撞体失效，位图更新，射手得到一句反馈。 */
  private breakLamp(index: number, shooter: Player): void {
    this.lampLit[index] = false
    this.lampColliders[index]?.setEnabled(false)
    let mask = 0
    for (let i = 0; i < this.lampLit.length; i++) if (this.lampLit[i]) mask |= 1 << i
    this.match.state.lightsMask = mask & 0xff
    const name = this.level.lamps?.[index]?.name ?? '油灯'
    this.sendText(shooter, `${name}被打灭了`)
  }

  /**
   * 编队：partyId 优先，其次双人 squad 的相邻配对，单人各自一队。
   *
   * 同 partyId 的两人无视入场顺序与中间夹进来的路人，强制同队；队伍
   * 出生点锚定首个队员抽到的 spawn 下标，第二个队员入场时直接落到同一
   * 出生区（左右各偏 0.9m）。重生也读同一个锚点。
   */
  private assignTeam(player: Player): void {
    if (player.partyId) {
      // 已经在队伍里：重发 Loadout 不能把 team 重新分配成"下一个空闲 id"，
      // 否则第一次 Loadout 会把刚从 Hello 编好的 1 队改成 2 队。
      if (player.team > 0 && player.team < 1000) {
        this.joinTeam(player, player.team)
        return
      }
      let team = 0
      for (const other of this.players.values()) {
        if (other.id === player.id || other.partyId !== player.partyId) continue
        if (other.team > 0 && other.team < 1000) {
          team = other.team
          break
        }
      }
      if (!team) {
        const used = new Set<number>()
        for (const other of this.players.values()) {
          if (other.team > 0 && other.team < 1000) used.add(other.team)
        }
        team = 1
        while (used.has(team) && team < 200) team++
      }
      // 队伍上限 2：partyId 可被邀请/前队员持有，不能凭它把第 3、4 人
      // 塞进同一队拿同队精确位姿与免友伤。
      const members = [...this.players.values()].filter(
        (other) => other.id !== player.id && other.team === team,
      )
      if (members.length >= 2) {
        player.team = 1000 + player.id
        return
      }
      this.joinTeam(player, team)
      return
    }

    if (player.squad === 0) {
      player.team = 1000 + player.id
      return
    }

    const counts = new Map<number, number>()
    for (const other of this.players.values()) {
      if (other.id === player.id || other.squad === 0 || other.partyId) continue
      if (other.team <= 0 || other.team >= 1000) continue
      counts.set(other.team, (counts.get(other.team) ?? 0) + 1)
    }
    for (const [team, n] of counts) {
      if (n < 2) {
        this.joinTeam(player, team)
        return
      }
    }
    // 不能只看非队伍的 counts：party 已经占了 1..n 里的某个 id，散人双人
    // 若也从 1 开始就会和 party 撞队，变成"陌生人免友伤"。
    const used = new Set<number>()
    for (const other of this.players.values()) {
      if (other.team > 0 && other.team < 1000) used.add(other.team)
    }
    let next = 1
    for (const team of counts.keys()) next = Math.max(next, team + 1)
    while (used.has(next) && next < 200) next++
    this.joinTeam(player, next)
  }

  /** 把玩家放进 team，并保证同队共享出生点。重复调用保持原槽位。 */
  private joinTeam(player: Player, team: number): void {
    const sameTeam = player.team === team
    player.team = team
    if (!sameTeam) {
      let slot = 0
      for (const other of this.players.values()) {
        if (other.id === player.id || other.team !== team) continue
        slot++
      }
      player.teamSlot = Math.min(1, slot)
    }
    // 只有真正换队才传送。重发相同 Loadout / 已在原队时不能再瞬移回
    // 出生点，否则未开火玩家可以靠重复配装包无限脱险。
    if (!sameTeam) {
      if (!this.teamSpawnIndex.has(team)) {
        this.teamSpawnIndex.set(team, player.spawnIndex)
      }
      const spawn = this.teamSpawn(team, player.teamSlot)
      if (spawn) player.character.teleport(spawn)
    }
  }

  private hasLivingTeammate(victim: Player): boolean {
    if (victim.team <= 0 || victim.team >= 1000) return false
    for (const other of this.players.values()) {
      if (other.id === victim.id || !other.alive || other.downed) continue
      if (other.team === victim.team) return true
    }
    return false
  }

  /** 致命伤但还有队友：倒地 30 秒，等救援。 */
  private enterDowned(victim: Player): void {
    victim.downed = true
    victim.health = 1
    victim.bleedDoneTick = this.tick + Math.ceil(DOWNED_BLEED_MS / TICK_MS)
    victim.reloading = false
    victim.ads = false
    victim.heavyHeld = false
    this.sendText(victim, '你倒下了 · 等待队友救援（30 秒）')
    for (const other of this.players.values()) {
      if (other.team === victim.team && other.id !== victim.id && other.alive) {
        this.sendText(other, '队友倒下了 · 靠近按住 E 救援')
      }
    }
  }

  /** 按住 E 救起附近的倒地队友。 */
  private stepRevive(player: Player): void {
    if (!player.alive || player.downed || !player.interact) {
      player.reviveTargetId = 0
      player.reviveMs = 0
      return
    }
    const feet = player.character.feet
    let best: Player | null = null
    let bestDist = REVIVE_RADIUS
    for (const other of this.players.values()) {
      if (other.id === player.id || !other.alive || !other.downed) continue
      if (player.team <= 0 || player.team !== other.team) continue
      const otherFeet = other.character.feet
      const d = Math.hypot(otherFeet.x - feet.x, otherFeet.z - feet.z)
      if (d < bestDist) {
        bestDist = d
        best = other
      }
    }
    if (!best) {
      player.reviveTargetId = 0
      player.reviveMs = 0
      return
    }
    if (player.reviveTargetId !== best.id) {
      player.reviveTargetId = best.id
      player.reviveMs = 0
    }
    player.reviveMs += TICK_MS
    if (player.reviveMs >= REVIVE_MS) {
      best.downed = false
      best.bleedDoneTick = 0
      best.health = Math.max(40, Math.round(best.maxHealth * REVIVE_HEALTH_FRACTION))
      player.reviveTargetId = 0
      player.reviveMs = 0
      this.sendText(player, '救援完成')
      this.sendText(best, '你被队友救起')
    }
  }

  /**
   * 捕兽夹：踩中一次扣血并弹开。
   *
   * 触发半径 0.75m（夹子半径约 0.5m + 玩家半径），只检查活人；弹开状态
   * 随目标包下发，客户端据此把夹齿从"立着"切到"摊开"。
   */
  private stepTraps(player: Player): void {
    if (!player.alive) return
    const traps = this.level.traps ?? []
    if (traps.length === 0) return
    const feet = player.character.feet
    for (let i = 0; i < traps.length; i++) {
      if (this.trapSprung[i]) continue
      const trap = traps[i]!
      if (Math.hypot(trap.x - feet.x, trap.z - feet.z) > 0.75) continue

      this.trapSprung[i] = true
      let mask = 0
      for (let k = 0; k < this.trapSprung.length; k++) if (this.trapSprung[k]) mask |= 1 << k
      this.match.state.trapsMask = mask & 0xff

      const taken = Math.max(1, Math.round(35 * damageTakenScale(player.traits)))
      player.health -= taken
      this.pendingEvents.push({
        kind: EventKind.Hit,
        // 0：陷阱不属于任何玩家，客户端只放受伤反馈，不会给击杀奖励。
        attackerId: 0,
        victimId: player.id,
        damage: taken,
        headshot: false,
        point: { x: trap.x, y: feet.y + 0.4, z: trap.z },
      })
      this.sendText(player, '踩中了捕兽夹')
      if (player.health <= 0) this.kill(player, 0, false)
      break
    }
  }

  /**
   * 门的开关。交互键是**边沿触发**：按住 E 只开一次，不会在门口来回抽。
   * 开门 = 禁用门的碰撞体；客户端预测用同一张世界的同一批碰撞体（见
   * shared/src/worldbuild.ts 的 setDoorOpen），预测不会跑偏。
   */
  private stepDoors(player: Player): void {
    if (player.downed) return
    const doors = this.level.doors ?? []
    let best = -1
    let bestDist = 2.6
    const feet = player.character.feet
    for (let i = 0; i < doors.length; i++) {
      const door = doors[i]!
      const dist = Math.hypot(door.x - feet.x, door.z - feet.z)
      if (dist < bestDist) {
        bestDist = dist
        best = i
      }
    }
    player.nearDoorId = best

    const pressed = player.interact && !player.prevInteract
    player.prevInteract = player.interact
    if (!pressed || best < 0 || !player.alive) return

    this.doorOpen[best] = !this.doorOpen[best]
    setDoorOpen(this.physics, best, this.doorOpen[best])
    let mask = 0
    for (let i = 0; i < this.doorOpen.length; i++) if (this.doorOpen[i]) mask |= 1 << i
    this.match.state.doorsMask = mask & 0xff
    const name = doors[best]!.name ?? '门'
    this.sendText(player, this.doorOpen[best] ? `${name}打开了` : `${name}关上了`)
    // 这一 tick 已经用于开门，别再顺带把旁边的箱子搜起来。
    player.interact = false
  }

  /** 阶段 5：搜刮与包扎进度。都用物理推进后的落点算，理由见各自动机。 */
  private stepInteractions(): void {
    // 搜索进度用**物理推进后**的落点算：放前面会拿到上一 tick 的脚底位置，
    // 在人贴着木板边缘时表现为"明明没动却判成走开了"。
    for (const player of this.players.values()) {
      this.stepRevive(player)
      // 救援中的玩家不再同时开门/搜箱：按住 E 只应该做一件事。
      if (player.reviveTargetId === 0) {
        this.stepDoors(player)
        this.stepSearch(player)
      }
      this.stepTraps(player)
    }
    // 包扎进度也放在物理推进之后：脚底位置是"这一 tick 真的走到了哪"，
    // 放前面会把上一 tick 的位移当成"走开了"，边退边打药会被判成原地不动。
    for (const player of this.players.values()) if (player.heal) this.stepHeal(player)
  }

  /** 阶段 7：目标状态机推进 + 上一局收尾清理。 */
  private stepMatch(): void {
    // 目标状态放在快照之前推进：本 tick 的线索/放逐进度要跟着这一帧的位置走，
    // 放到快照之后会让 HUD 永远比画面慢一帧。
    this.match.step()
    if (!this.escapeCredited && this.match.state.outcome === 'escaped') {
      this.escapeCredited = true
      const carrier = this.players.get(this.match.state.bountyCarrier)
      if (carrier) this.advanceContract(carrier, 1, CONTRACT_EXTRACT)
    }
    // 上一局结束、match.reset() 回到 hunt 的那一 tick：上一局的尸体缓存不能
    // 跟着进新一局（赏金/现金已经结算过，再留在地上就是白送第二次）。
    const matchPhase = this.match.state.phase
    if (this.lastMatchPhase === 'over' && matchPhase === 'hunt') {
      // 上一局已经结算完：尸体、箱子、玩家身上的现金/物品都必须清掉，
      // 否则下一局可以再结算一次，或者一进场就是一地空箱子。
      this.matchSettled = false
      this.phaseErrors.clear()
      this.bodyCaches.length = 0
      this.pendingEvents.length = 0
      this.lastObjective = null
      // 新一局换天气/换战利品种子：同一房间连续第二局不能是上一局的复刻。
      this.modifier = rollModifier(this.rng, this.timeBand)
      this.lootSeed = Math.floor(this.rng() * 0x7fffffff)
      this.match.state.modifier = this.modifier
      // 怪也要重建：上一局打空的巢穴/残血 Boss 不能直接留给下一局。
      this.clearMonsters()
      this.spawnMonsters()
      // 计数器必须跟着清：否则累计 63 次死亡后池子只剩 1 个可复用 id，
      // 下一次死亡会把带赏金/战利品的尸体顶掉。
      this.nextBodyId = -2
      this.searchedSpots.clear()
      this.spots = [...(this.level.searchSpots ?? [])]
      this.doorOpen = (this.level.doors ?? []).map(() => false)
      for (let i = 0; i < this.doorOpen.length; i++) setDoorOpen(this.physics, i, false)
      this.match.state.doorsMask = 0
      this.trapSprung = (this.level.traps ?? []).map(() => false)
      this.match.state.trapsMask = 0
      this.lampLit = (this.level.lamps ?? []).map(() => true)
      for (const collider of this.lampColliders) collider.setEnabled(true)
      this.nestDestroyed = (this.level.nests ?? []).slice(0, 8).map(() => false)
      for (const collider of this.nestColliders) collider.setEnabled(true)
      this.match.state.nestsMask = 0
      this.match.state.lightsMask = this.lampLit.length >= 8 ? 0xff : (1 << this.lampLit.length) - 1
      this.supplySpawned = false
      this.bloodMoonSpawned = false
      this.escapeCredited = false
      for (const player of this.players.values()) {
        player.carriedValue = 0
        // 新一局 = 新的一条命：背包清空，只补出生绷带（旧背包已经在上一次
        // 死亡时掉在尸体里了，不能跨局继承）。
        player.inventory = this.newInventory()
        player.lastLoot = null
        player.lastInventory = null
        this.abortSearch(player)
        this.abortHeal(player)
        // 新一局必须是干净的开局：满血、满弹、拿回出生绷带、活人/死人都回到出生点。
        player.health = player.maxHealth
        player.downed = false
        player.bleedDoneTick = 0
        player.reviveTargetId = 0
        player.reviveMs = 0
        player.reloading = false
        player.ads = false
        resetLoadout(player.loadout)
        player.teamLocked = false
        player.respawnTick = 0
        player.extracted = false
        player.extractedAtTick = 0
        player.extractIndex = -1
        player.extractProgress = 0
        player.settled = false
        player.killRewarded = false
        player.extrasApplied = false
        player.loadout.lastFireTick = -1e9
        player.contract = CONTRACT_NONE
        player.contractProgress = 0
        player.contractDone = false
        if (!player.alive) {
          this.respawn(player)
        } else {
          player.character.teleport(this.spawnForPlayer(player))
        }
      }
    }
    this.lastMatchPhase = matchPhase
  }

  /**
   * 个人撤离：任何活着、未倒地的非携带者站在撤离点里读满 20 秒，就能带着
   * 自己的战利品离场；携带者的撤离由 MatchDriver 统一推进并结束整局。
   *
   * 为什么放在 World 而不是 MatchDriver：MatchDriver 的状态是**全场共享**的
   * 一份（线索/放逐/赏金），而“我走了、队友还在打”是每人一份的状态。把它
   * 塞进全局状态会让 HUD 不知道进度条该画谁的。
   */
  private stepPersonalExtract(): void {
    if (this.match.state.phase === 'over') return
    const extracts = this.level.extracts ?? []
    if (extracts.length === 0) return
    for (const player of this.players.values()) {
      if (player.extracted || !player.alive) continue
      if (player.downed || player.id === this.match.state.bountyCarrier) {
        player.extractIndex = -1
        player.extractProgress = 0
        continue
      }
      let bestIndex = -1
      let bestDistance = EXTRACT_RADIUS * EXTRACT_RADIUS
      for (let i = 0; i < extracts.length; i++) {
        const extract = extracts[i]!
        const dx = player.character.feet.x - extract.x
        const dz = player.character.feet.z - extract.z
        const distance = dx * dx + dz * dz
        if (distance < bestDistance) {
          bestDistance = distance
          bestIndex = i
        }
      }
      if (bestIndex < 0) {
        player.extractIndex = -1
        player.extractProgress = Math.max(0, player.extractProgress - (TICK_MS / EXTRACT_MS) * 0.5)
        continue
      }
      player.extractIndex = bestIndex
      player.extractProgress += TICK_MS / EXTRACT_MS
      if (player.extractProgress >= 1) this.completePersonalExtract(player)
    }
  }

  private completePersonalExtract(player: Player): void {
    player.extractProgress = 1
    player.extracted = true
    player.extractedAtTick = this.tick
    const loot = player.carriedValue
    this.sendResult(player, {
      escaped: true,
      bounty: false,
      lootValue: loot,
      bountyValue: 0,
      reason: RESULT_REASON_EXTRACT,
    })
    this.sendText(player, `撤离成功 · 带出 $${loot}`)
    // 离场：不再接受输入/参与判定，5 秒后从世界移除。留这 5 秒是给客户端
    // 收 Result 与播结算动画的时间，不是让他继续打。
    player.alive = false
    player.downed = false
    player.respawnTick = Number.MAX_SAFE_INTEGER
    // 撤离 = 把背包里的东西真正交给档案（塔科夫式：带出去才归你）。
    this.depositInventory(player)
    player.carriedValue = 0
    player.queue.length = 0
    player.extractIndex = -1
    // 离场的人不该继续挡子弹/挡路；5 秒后 removePlayer 会连控制器一起删。
    player.character.setColliderEnabled(false)
    this.broadcastNames()
  }

  /** 个人结算：只发给本人；档案收入由 onSettle 持久化。 */
  private sendResult(
    player: Player,
    opts: { escaped: boolean; bounty: boolean; lootValue: number; bountyValue: number; reason: number },
  ): void {
    if (player.settled) return
    player.settled = true
    const lootValue = Math.max(0, Math.round(opts.lootValue))
    const bountyValue = Math.max(0, Math.round(opts.bountyValue))
    const earned = opts.escaped ? Math.floor((lootValue + bountyValue) / 5) : 0
    const coinsTotal = this.onSettle?.(player.profileId, earned) ?? earned
    try {
      this.send(
        player,
        encodeResult({
          escaped: opts.escaped,
          bounty: opts.bounty,
          lootValue,
          bountyValue,
          coinsEarned: earned,
          coinsTotal,
          reason: opts.reason,
        }),
      )
    } catch {
      // 断线中的玩家收不到结果；档案已经结算，重连后大厅能读到。
    }
  }

  /** 一局结束：给还在场的每个玩家发个人结算。携带者拿走赏金，其余没走出去的判负。 */
  private settleMatch(reason: number, escapedMatch: boolean): void {
    for (const player of this.players.values()) {
      if (player.settled || player.extracted) continue
      const isCarrier = this.match.state.bountyCarrier === player.id
      const escaped = escapedMatch && isCarrier
      const hadBounty = isCarrier
      this.sendResult(player, {
        escaped,
        bounty: hadBounty,
        lootValue: player.carriedValue,
        bountyValue: hadBounty ? BOUNTY_VALUE : 0,
        reason,
      })
      player.carriedValue = 0
      player.inventory = createRaidInventory()
      player.lastInventory = null
    }
  }

  /** 阶段 8：Boss 生命周期与目标广播。 */
  private stepObjective(): void {
    // Boss 跟着线索走：集齐就刷、一局结束就清场。放在 match.step 之后是因为
    // 刷 Boss 的时机就是"lairRevealed 变 true 的那一 tick"。
    if (this.match.state.phase === 'hunt' && this.bossSpawned) this.despawnBoss()
    else if (this.match.state.lairRevealed && !this.bossSpawned) this.spawnBoss()
    this.applyWorldEvent()
    if (this.match.state.phase === 'over' && !this.matchSettled) {
      this.matchSettled = true
      this.settleMatch(
        this.match.state.outcome === 'escaped' ? RESULT_REASON_EXTRACT : RESULT_REASON_TIME,
        this.match.state.outcome === 'escaped',
      )
    }
    this.publishObjective()
  }

  /** 把 MatchDriver 排好的世界事件落成实际效果。只在这一刻触发一次。 */
  private applyWorldEvent(): void {
    const state = this.match.state
    if (state.event === EVENT_SUPPLY && !this.supplySpawned) {
      this.supplySpawned = true
      this.spots.push({ x: state.eventX, z: state.eventZ, kind: 'crate' })
      for (const player of this.players.values()) {
        this.sendText(player, '补给空投已投放 · 图心附近出现高价值木箱')
      }
    }
    if (state.event === EVENT_BLOODMOON && !this.bloodMoonSpawned) {
      this.bloodMoonSpawned = true
      this.spawnBloodMoonPack()
      for (const player of this.players.values()) {
        this.sendText(player, '血月升起 · 怪物增多，现金 +25%')
      }
    }
  }

  private spawnBloodMoonPack(): void {
    // 只从还活着的巢穴里刷：拆掉巢穴是血月之前最有效的准备。
    const alive = (this.level.nests ?? []).filter((_, i) => i >= 8 || !this.nestDestroyed[i])
    if (alive.length === 0) return
    const count = Math.min(4, alive.length)
    for (let i = 0; i < count; i++) {
      const nest = alive[Math.floor(this.rng() * alive.length)] ?? alive[0]!
      const data = spawnMonster(
        this.rollNestKind(),
        MONSTER_ID_BASE + 0x0c00 + i,
        { x: nest.x, y: this.level.groundY, z: nest.z },
        this.rng,
      )
      this.monsters.push(this.createMonsterEntity(data))
    }
  }

  /** 推进玩家合同；完成时把奖励直接加进身上的现金。 */
  private advanceContract(player: Player, amount: number, kind: number): void {
    if (player.contract !== kind || player.contractDone) return
    const spec = contractOf(kind)
    player.contractProgress = Math.min(spec.target, player.contractProgress + amount)
    if (player.contractProgress >= spec.target) {
      player.contractDone = true
      player.carriedValue = Math.min(0xffff, player.carriedValue + spec.reward)
      this.sendText(player, `合同完成「${spec.name}」+${spec.reward}`)
    } else {
      this.sendText(player, `合同「${spec.name}」${player.contractProgress}/${spec.target}`)
    }
  }

  /** 阶段 9：出网节奏 —— 快照 / 战利品 / 事件。 */
  private stepBroadcast(): void {
    if (this.tick % Math.round(TICK_RATE / SNAPSHOT_RATE) === 0) this.broadcastSnapshot()
    if (this.tick % Math.round(TICK_RATE / LOOT_RATE) === 0) this.publishLoot()
    if (this.pendingEvents.length > 0) this.flushEvents()
  }

  private applyInput(player: Player, input: PlayerInput): void {
    // 快照/开火用"带后坐的瞄准朝向"；移动仍然用 input.yaw/pitch（鼠标原始朝向），
    // 否则按住 W 时枪口上跳会把角色也带得斜着走。
    player.yaw = input.aimYaw ?? input.yaw
    player.pitch = input.aimPitch ?? input.pitch
    player.ads = (input.buttons & Buttons.Ads) !== 0
    // 按住语义，和 ads 一样取"最近一次输入里的这一位"，而不是只在这一 tick 有效：
    // 客户端按 20~30Hz 发输入，若某一 tick 没收到包就当松开，30Hz 的客户端永远搜不完。
    player.interact = (input.buttons & Buttons.Interact) !== 0
    player.heal = (input.buttons & Buttons.Heal) !== 0
    player.lastInput = input

    // 倒地：不能开火/开镜/换弹/冲刺，只能以 35% 速度爬行。
    if (player.downed) {
      input.buttons &= ~(Buttons.Fire | Buttons.Ads | Buttons.Reload | Buttons.Sprint | Buttons.Jump)
      input.forward *= DOWNED_CRAWL_SCALE
      input.right *= DOWNED_CRAWL_SCALE
      player.ads = false
      player.reloading = false
    }

    this.characterStep(player, input)

    // 切枪途中不接受换弹：手上这把还没举稳，谈换弹没有意义；更实际的理由是
    // 换弹计时器只有一个，允许就能"切枪刷新换弹"，两套计时器互相覆盖。
    if (
      !player.reloading &&
      !isSwitching(player.loadout, this.tick) &&
      (input.buttons & Buttons.Reload) !== 0
    ) {
      const spec = heldWeapon(player.loadout)
      // 刀没有弹匣；满弹或备弹为 0 也不该起换弹动作。
      if (canReload(player.loadout)) {
        player.reloading = true
        player.reloadDoneTick = this.tick + Math.ceil(spec.reloadMs / TICK_MS)
      }
    }

    // 刀上右键走 Ads 位：刀没有开镜，这个位在这里的语义就是"重刀"。
    // 只在按下的边沿触发，按住不会每 tick 都砍；切换走/收刀自然清零。
    const heldSpec = heldWeapon(player.loadout)
    const heavyHeld = isKnife(heldSpec) && (input.buttons & Buttons.Ads) !== 0
    const heavyTriggered = heavyHeld && !player.heavyHeld
    if (heavyTriggered) this.tryHeavyMelee(player)
    player.heavyHeld = heavyHeld
    if (!heavyTriggered && (input.buttons & Buttons.Fire) !== 0) this.tryFire(player)
  }

  private characterStep(player: PlayerState, input: PlayerInput): void {
    player.character.step(this.physics, input, TICK_DT)
  }

  private tickTimers(player: Player): void {
    if (player.reloading && this.tick >= player.reloadDoneTick) {
      player.reloading = false
      refillSlot(player.loadout)
    }
    if (player.downed && this.tick >= player.bleedDoneTick) {
      this.kill(player, 0, false)
    }
  }

  // ------------------------------------------------------------ 搜刮

  /**
   * 附近最近的可搜目标：静态点 0..N，或尸体缓存 -2..-64；没有返回 -1。
   *
   * 两类共用一整套搜索状态机：按住、站住、1.4 秒。尸体没有"已搜过"集合，
   * 拿走即从 bodyCaches 里删除。
   */
  private nearestSpot(x: number, z: number): number {
    let best = SPOT_ID_NONE
    // 半径当初始上界：<= SEARCH_RADIUS 才算"够得着"。
    let bestDist = SEARCH_RADIUS
    const spots = this.spots
    if (spots.length > 0) {
      for (let i = 0; i < spots.length; i++) {
        if (this.searchedSpots.has(i)) continue
        const spot = spots[i]!
        const dist = Math.hypot(spot.x - x, spot.z - z)
        if (dist <= bestDist) {
          bestDist = dist
          best = i
        }
      }
    }
    for (const cache of this.bodyCaches) {
      const dist = Math.hypot(cache.x - x, cache.z - z)
      if (dist <= bestDist) {
        bestDist = dist
        best = cache.id
      }
    }
    return best
  }

  /**
   * 推进一个玩家的搜索状态机。每 tick 一次，读的是物理推进后的真实落点。
   *
   * 三件事同时成立才算在搜：按着交互键、站在 SEARCH_RADIUS 内、没挪窝。
   * 任何一条断了进度就归零 —— 进度不允许"存着"，否则可以搜一半跑去打枪再回来
   * 接着搜，1.4 秒的风险窗口就形同虚设。
   */
  private stepSearch(player: Player): void {
    const feet = player.character.feet
    // 提示用的"身边有点"和是否按着键无关，先算出来（死了也照算，客户端好画尸体旁的箱子）。
    player.nearSpotId = this.nearestSpot(feet.x, feet.z)

    if (!player.alive || player.downed || !player.interact || player.nearSpotId === SPOT_ID_NONE) {
      this.abortSearch(player)
      return
    }

    const anchor = player.searchAnchor
    if (anchor === null) {
      player.searchAnchor = { x: feet.x, z: feet.z }
    } else if (Math.hypot(feet.x - anchor.x, feet.z - anchor.z) > SEARCH_MOVE_TOLERANCE) {
      // 边搜边跑无效：重新起锚并从 0 开始。这里不保留任何进度，
      // 否则"按一下走两步"就能把 1.4 秒摊成几十次小位移，等于可以在跑动中搜完。
      player.searchAnchor = { x: feet.x, z: feet.z }
      player.searchMs = 0
      player.searchSpotId = SPOT_ID_NONE
      return
    }

    player.searchSpotId = player.nearSpotId
    player.searchMs += TICK_MS
    if (player.searchMs < this.searchNeed(player)) return
    this.completeSearch(player, player.nearSpotId)
  }

  /** 结算一个点：标记已搜、发奖、给本人一句中文提示。 */
  private completeSearch(player: Player, spotId: number): void {
    if (spotId < SPOT_ID_NONE) {
      this.completeBodySearch(player, spotId)
      return
    }
    const spot = this.spots[spotId]
    if (!spot) {
      this.abortSearch(player)
      return
    }
    // 先落"已搜"，再做奖励：中途抛异常也不会留下一个还能再搜的点。
    this.searchedSpots.add(spotId)
    const roll = rollLoot(spotId, spot.kind, this.lootSeed)
    // 拾荒者：搜刮现金 +25%。乘在"这一点的原始现金"上，所以同一个点对带与不带
    // 这个天赋的人给出的数字不同 —— 这正是"天赋改变了你的收益曲线"。
    // 再乘本局 modifier 的现金倍率：虫潮那种"怪多钱多"的局，收益曲线整条上移。
    const modifier = getModifier(this.modifier)
    // 补给空投的点是关卡外的动态点（下标 >= 关卡自带数量），现金 ×3。
    const dynamic = spotId >= (this.level.searchSpots?.length ?? 0)
    const supplyK = dynamic ? 3 : 1
    const bloodK = this.bloodMoonSpawned ? 1.25 : 1
    let cash = Math.round(roll.cash * lootCashScale(player.traits) * modifier.cashScale * supplyK * bloodK)
    const gains: string[] = [`$${roll.cash}`]

    for (const item of roll.items) {
      // 弹药仍然直接进备弹池：换弹本来就要花时间，"捡到子弹还得先装进弹匣"
      // 只会让交火中断两次。其余战利品一律进背包网格 —— 这就是塔科夫的核心
      // 取舍：值钱的东西占格，占满了就得决定丢什么。
      if (item.id === LOOT_ITEM.Ammo) {
        addReserve(player.loadout, Math.max(1, heldWeapon(player.loadout).magazine))
        gains.push(`${LOOT_ITEM_NAME[item.id]} ×${item.count}`)
        continue
      }
      const key = LOOT_ITEM_KEY[item.id]
      const def = key ? itemDefByKey(key) : null
      const added = key ? this.giveItem(player, key, item.count) : 0
      if (added > 0) gains.push(`${LOOT_ITEM_NAME[item.id]} ×${added}`)
      const lost = item.count - added
      if (lost > 0 && def) {
        // 背包满：装不下的部分折算现金，而不是让玩家白搜一趟。
        // （塔科夫里是"只能就地丢"，但那需要一个地面物品系统；这里先给出口。）
        cash += def.value * lost
        this.sendText(player, `背包已满 · ${LOOT_ITEM_NAME[item.id]} ×${lost} 折算 $${def.value * lost}`)
      }
    }

    player.carriedValue += cash
    // 提示走已有的事件/文本通道发给本人：搜到东西必须有反馈，否则玩家不知道自己拿到了什么。
    this.sendText(player, `搜到 ${gains.join('、')}`)
    this.advanceContract(player, 1, CONTRACT_SEARCH)
    this.abortSearch(player)
  }

  /**
   * 搜完一具尸体：现金/物品直接进背包；如果它带着赏金，搜的人立刻成为携带者。
   *
   * 赏金不刷新 `banishProgress`，因为 Boss 已经死了；直接把阶段拉回 extract，
   * 让"杀掉携带者 → 摸尸体 → 跑路"成为一条完整链路，而不是回血巢再站 25 秒。
   */
  private completeBodySearch(player: Player, cacheId: number): void {
    const index = this.bodyCaches.findIndex((cache) => cache.id === cacheId)
    if (index < 0) {
      this.abortSearch(player)
      return
    }
    const cache = this.bodyCaches[index]!
    // 自己的尸体不能搜：否则“死亡掉光战利品”只是 15 秒后原路捡回来。
    // 这条同时挡住“携带者复活后拿回同一份赏金”。
    if (cache.ownerId === player.id) {
      this.sendText(player, '这是你自己的尸体 · 无法搜刮')
      this.abortSearch(player)
      return
    }
    this.bodyCaches.splice(index, 1)
    player.carriedValue = Math.min(0xffff, player.carriedValue + cache.value)
    const gains: string[] = []
    let overflowValue = 0
    for (const item of cache.items) {
      const def = itemDef(item.def)
      if (def && this.giveItemInstance(player, item)) {
        gains.push(`${def.name} ×${item.count}`)
      } else if (def) {
        // 背包塞不下：这件按价值折算，避免"搜了尸体但东西凭空消失"。
        overflowValue += def.value * item.count
        this.sendText(player, `背包已满 · ${def.name} 折算 $${def.value * item.count}`)
      }
    }
    player.carriedValue = Math.min(0xffff, player.carriedValue + overflowValue)
    this.sendText(player, `尸体搜刮 $${cache.value}${gains.length ? ' · ' + gains.join('、') : ''}`)

    if (cache.bounty && this.match.state.phase !== 'over') {
      this.match.state.bountyCarrier = player.id
      this.match.state.phase = 'extract'
      this.match.state.extractIndex = -1
      this.match.state.extractProgress = 0
      this.sendText(player, '拿到赏金 · 带它去撤离')
      for (const other of this.players.values()) {
        if (other.id !== player.id) this.sendText(other, `${player.nickname} 夺走了赏金`)
      }
    }
    this.abortSearch(player)
  }

  /** 丢掉这一轮进度。松手、走开、死亡、搜完都走这里，保证不会漏清某个字段。 */
  private abortSearch(player: PlayerState): void {
    player.searchMs = 0
    player.searchSpotId = SPOT_ID_NONE
    player.searchAnchor = null
  }

  // ------------------------------------------------------------ 包扎（打药）

  /** 搜完一个点要多久。快手把 1.4 秒打成 0.98 秒。 */
  private searchNeed(player: PlayerState): number {
    return SEARCH_MS * actionScale(player.traits)
  }

  /** 扎一条绷带要多久。 */
  private healNeed(player: PlayerState): number {
    return HEAL_MS * actionScale(player.traits)
  }

  /**
   * 出生背包：空背包 + 出生绷带。
   *
   * 重生/换局都走它 —— 上一次的背包已经随着死亡掉在尸体上了，不能跨命继承。
   */
  private newInventory(): RaidInventory {
    let inv = createRaidInventory()
    const def = itemDefByKey('medkit_small')
    if (!def || STARTING_BANDAGES <= 0) return inv
    for (let i = 0; i < STARTING_BANDAGES; i++) {
      const next = tryAddItem(inv, { uid: this.nextItemUid++, def: def.id, count: 1 })
      if (!next) break
      inv = next
    }
    return inv
  }

  /**
   * 往背包里塞 `count` 件（按堆叠上限分块）。
   *
   * 返回**实际放进去**的数量：背包满时只放一部分，调用方据此把剩下的折算
   * 现金。分块而不是整堆塞：30 发上限的弹药来 100 发时，`addItem` 一次只
   * 能吃 30，不分块会直接判"放不下"。
   */
  private giveItem(player: Player, key: string, count: number): number {
    const def = itemDefByKey(key)
    if (!def) return 0
    let left = count
    let inv = player.inventory
    while (left > 0) {
      const chunk = Math.min(left, def.stack)
      const next = tryAddItem(inv, { uid: this.nextItemUid++, def: def.id, count: chunk })
      if (!next) break
      inv = next
      left -= chunk
    }
    const added = count - left
    if (added > 0) {
      player.inventory = inv
      this.publishInventory(player)
    }
    return added
  }

  /** 塞一件已有实例（尸体缓存里的真实物品）。 */
  private giveItemInstance(player: Player, item: ItemInstance): boolean {
    const next = tryAddItem(player.inventory, item)
    if (!next) return false
    player.inventory = next
    this.publishInventory(player)
    return true
  }

  /** 背包物品 → 旧 LOOT_ITEM 枚举视图（HUD 的战利品列表用它，最多 4 类）。 */
  private lootView(player: Player): LootItem[] {
    const totals = new Map<number, number>()
    for (const container of [player.inventory.backpack, player.inventory.pockets]) {
      for (const placed of container.items) {
        const key = itemDef(placed.item.def)?.key
        if (!key) continue
        const id = LOOT_ITEM_BY_KEY.get(key)
        if (id === undefined) continue
        totals.set(id, (totals.get(id) ?? 0) + placed.item.count)
      }
    }
    return [...totals.entries()]
      .map(([id, count]) => ({ id, count }))
      .sort((a, b) => a.id - b.id)
  }

  /** 组装发给本人的背包包。 */
  private inventoryPacket(player: Player): InventoryPacket {
    const weight = totalWeight(player.inventory.backpack) + totalWeight(player.inventory.pockets)
    const value = totalValue(player.inventory.backpack) + totalValue(player.inventory.pockets)
    return {
      backpack: player.inventory.backpack,
      pockets: player.inventory.pockets,
      weight: Math.round(weight * 100) / 100,
      value,
      equipment: {
        primary: player.loadout.primarySpec.name,
        primaryAmmo: heldAmmo(player.loadout),
        primaryReserve: player.loadout.reserveBySlot[0] ?? 0,
        secondary: WEAPONS[slotWeaponId(player.loadout, 1)]!.name,
        melee: WEAPONS[slotWeaponId(player.loadout, 2)]!.name,
      },
    }
  }

  /** 发背包全量；内容没变就不发（拖拽很频繁，但"没变化"更多）。 */
  private publishInventory(player: Player): void {
    try {
      const buffer = encodeInventory(this.inventoryPacket(player))
      const bytes = new Uint8Array(buffer)
      const last = player.lastInventory
      if (last !== null && last.length === bytes.length && last.every((b, i) => b === bytes[i])) return
      player.lastInventory = bytes
      this.send(player, buffer)
    } catch (error) {
      console.warn('[world] 背包包发送失败', error)
    }
  }

  /**
   * 客户端背包操作（服务端权威）。
   *
   * 只认 uid 与目标坐标，物品定义/数量永远以服务端这份为准 —— 客户端传
   * `def` 就等于把复制漏洞写进协议。失败回一条文本，不改任何状态。
   */
  applyInventoryAction(playerId: number, action: InventoryAction): void {
    const player = this.players.get(playerId)
    if (!player || player.extracted) return
    switch (action.op) {
      case 'move': {
        const result = moveItem(player.inventory, {
          uid: action.uid,
          to: action.to,
          x: action.x,
          y: action.y,
          rotated: action.rotated,
        })
        if (!result.ok) {
          this.sendText(player, `无法移动 · ${result.error}`)
          return
        }
        player.inventory = result.inventory
        break
      }
      case 'split': {
        const result = splitItem(player.inventory, action.uid, action.count, () => this.nextItemUid++)
        if (!result.ok) {
          this.sendText(player, `无法拆分 · ${result.error}`)
          return
        }
        player.inventory = result.inventory
        break
      }
      case 'drop': {
        const result = dropItem(player.inventory, action.uid)
        if (!result.ok) return
        player.inventory = result.inventory
        const def = result.item ? itemDef(result.item.def) : null
        if (def) this.sendText(player, `丢弃 ${def.name} ×${result.item!.count}`)
        break
      }
      case 'pack': {
        // 整理是纯函数：把两个容器各自压紧一遍，再一次性写回。
        player.inventory = {
          pockets: packContainer(player.inventory.pockets),
          backpack: packContainer(player.inventory.backpack),
        }
        break
      }
      case 'use': {
        // 医疗品不在背包里瞬发：现场的"按住 F 包扎"是四秒读条、要站着不动，
        // 背包里点一下就能回满会把那条设计直接作废。这里只给提示。
        this.sendText(player, '不能直接使用 · 包扎请按住 F')
        return
      }
      default:
        return
    }
    this.publishInventory(player)
  }

  /** 撤离：背包清空，物品交给档案入库。 */
  private depositInventory(player: Player): void {
    const items = [...player.inventory.backpack.items, ...player.inventory.pockets.items].map((placed) => placed.item)
    player.inventory = createRaidInventory()
    player.lastInventory = null
    if (items.length > 0) this.onExtract?.(player.profileId, items)
  }

  /**
   * 背包里某件物品还有几个（按旧 LOOT_ITEM 枚举查）。
   *
   * HUD 的"绷带 ×N"与包扎按钮仍然按枚举取值，但账本只有背包这一份：
   * 同一件东西在背包里可能拆成好几堆（玩家手动拆过），所以要全部加起来。
   */
  private itemCount(player: Player, id: number): number {
    const key = LOOT_ITEM_KEY[id]
    if (!key) return 0
    const def = itemDefByKey(key)
    if (!def) return 0
    let total = 0
    for (const container of [player.inventory.backpack, player.inventory.pockets]) {
      const found = this.countDeep(container, def.id)
      total += found
    }
    return total
  }

  /** 递归统计某 def 的总数（子容器里的也算）。 */
  private countDeep(container: { items: { item: ItemInstance }[] }, defId: number): number {
    let total = 0
    for (const placed of container.items) {
      if (placed.item.def === defId) total += placed.item.count
      if (placed.item.inside) total += this.countDeep(placed.item.inside, defId)
    }
    return total
  }

  /**
   * 扣掉一件物品（按旧 LOOT_ITEM 枚举）。
   *
   * 先扣小堆再扣大堆：拆过的弹药会变成 10+20 两堆，从小的开始扣能让背包
   * 更早腾出格子。扣到 0 的条目整件移走（结算列表不该出现 ×0）。
   */
  private consumeItem(player: Player, id: number, count: number): void {
    const key = LOOT_ITEM_KEY[id]
    const def = key ? itemDefByKey(key) : null
    if (!def) return
    let left = count
    // 反复"找最小的一堆 → 扣它"，直到扣够或没有为止。
    for (let guard = 0; guard < 64 && left > 0; guard++) {
      const target = this.smallestStack(player, def.id)
      if (!target) break
      const take = Math.min(left, target.item.count)
      const nextCount = target.item.count - take
      left -= take
      player.inventory = this.mapInventory(player.inventory, (container) => ({
        ...container,
        items:
          nextCount > 0
            ? container.items.map((entry) => (entry.item.uid === target.item.uid ? { ...entry, item: { ...entry.item, count: nextCount } } : entry))
            : container.items.filter((entry) => entry.item.uid !== target.item.uid),
      }))
    }
    this.publishInventory(player)
  }

  /** 背包里该 def 数量最少的一堆（先背包后口袋）。 */
  private smallestStack(player: PlayerState, defId: number): { item: ItemInstance } | null {
    let best: { item: ItemInstance } | null = null
    for (const container of [player.inventory.backpack, player.inventory.pockets]) {
      for (const placed of container.items) {
        if (placed.item.def !== defId) continue
        if (!best || placed.item.count < best.item.count) best = placed
      }
    }
    return best
  }

  /** 对两个容器同时做一次不可变更新。 */
  private mapInventory(
    inv: RaidInventory,
    fn: (container: RaidInventory['backpack']) => RaidInventory['backpack'],
  ): RaidInventory {
    return { backpack: fn(inv.backpack), pockets: fn(inv.pockets) }
  }

  /**
   * 推进包扎进度：按住、站着、身上有绷带、血没满，四条缺一不可。
   *
   * 判定结构与 stepSearch 完全一致（锚点 + 位移容差 + 累积毫秒），刻意不合并成
   * 一个"通用进度"函数：两者在完成时的后果差得太远（一个给钱，一个改血），
   * 合并之后每处都要 if (kind === 'search')，比重复二十行更难读。
   */
  private stepHeal(player: Player): void {
    // 倒地只能爬/被救；自己扎绷带会把“倒地=失去行动能力”变成一句空话。
    if (!player.alive || player.downed) {
      this.abortHeal(player)
      return
    }
    // 边搜边扎等于两件事都不花时间，两边共用同一条时间轴反而更好理解：
    // 手上有活就先把包扎停掉。
    if (player.searchMs > 0 || player.reloading) {
      this.abortHeal(player)
      return
    }
    if (this.itemCount(player, LOOT_ITEM.Bandage) <= 0 || player.health >= player.maxHealth) {
      this.abortHeal(player)
      return
    }

    const feet = player.character.feet
    const anchor = player.healAnchor
    if (anchor === null) {
      player.healAnchor = { x: feet.x, z: feet.z }
    } else if (Math.hypot(feet.x - anchor.x, feet.z - anchor.z) > SEARCH_MOVE_TOLERANCE) {
      // 边走边扎无效，理由同搜刮：否则"按住 F 边跑边蹭"能把 1.8 秒摊进位移里。
      player.healAnchor = { x: feet.x, z: feet.z }
      player.healMs = 0
      return
    }

    player.healMs += TICK_MS
    if (player.healMs < this.healNeed(player)) return

    this.consumeItem(player, LOOT_ITEM.Bandage, 1)
    player.health = Math.min(player.maxHealth, player.health + HEAL_AMOUNT)
    this.sendText(player, `包扎完成 +${HEAL_AMOUNT}`)
    this.abortHeal(player)
  }

  /** 丢掉这一轮包扎。松手、走开、开枪、换枪、死亡都走这里。 */
  private abortHeal(player: PlayerState): void {
    player.healMs = 0
    player.healAnchor = null
  }

  /**
   * 把战利品状态发给每个玩家本人。
   *
   * **10Hz 且只在内容变化时发**，理由和 publishObjective 一样但更强：
   * 这个包是 per-player 的（300 字节上限、每人一份），20Hz 全量推等于拿
   * 带宽换"什么也没变"；而搜索进度只在按住交互时变，物品只在一瞬间变，
   * 携带价值更是几分钟不动。10Hz 已经比人眼需要的（进度条）更快了。
   */
  private publishLoot(): void {
    for (const player of this.players.values()) {
      const buffer = encodeLoot({
        value: player.carriedValue,
        searchPct: Math.min(100, Math.floor((player.searchMs / this.searchNeed(player)) * 100)),
        searchSpotId: player.searchSpotId,
        nearSpotId: player.nearSpotId,
        items: this.lootView(player),
        bandages: this.itemCount(player, LOOT_ITEM.Bandage),
        healPct: Math.min(100, Math.floor((player.healMs / this.healNeed(player)) * 100)),
        contract: player.contract,
        contractProgress: player.contractProgress,
        revivePct: Math.min(100, Math.floor((player.reviveMs / REVIVE_MS) * 100)),
      })
      // 比对编码后的字节而不是逐字段：items 是数组，逐字段比较要单独处理长度和顺序，
      // 而包本身就 9 + 2N 字节，比一遍几乎不要钱。
      const bytes = new Uint8Array(buffer)
      const last = player.lastLoot
      if (last !== null && last.length === bytes.length && last.every((b, i) => b === bytes[i])) continue
      player.lastLoot = bytes
      this.send(player, buffer)
    }
  }

  /** 给单个玩家的系统提示（复用 Msg.Text，不并进广播快照）。 */
  private sendText(player: PlayerSession, text: string): void {
    this.send(player, encodeText(text))
  }

  // ------------------------------------------------------------ 射击

  /**
   * 重刀：刀上右键，单次高伤害、长冷却、更大的刀程与扇形。
   *
   * 和轻刀共用 `lastFireTick`：轻刀后立刻重刀要等 900ms，避免"轻刀接重刀"
   * 白嫖两次伤害。换弹/切枪中直接丢弃，不排队。
   */
  private tryHeavyMelee(player: Player): void {
    const spec = heldWeapon(player.loadout)
    if (!isKnife(spec) || player.reloading) return
    if (isSwitching(player.loadout, this.tick)) return
    const cooldown = Math.ceil(
      (KNIFE_HEAVY_INTERVAL_MS * fireIntervalScale('knife', player.traits)) / TICK_MS,
    )
    if (this.tick - player.loadout.lastFireTick < cooldown) return
    player.loadout.lastFireTick = this.tick
    player.heavyUntilTick = this.tick + cooldown
    this.abortHeal(player)
    this.meleeSwing(player, spec, true)
  }

  private tryFire(player: Player): void {
    const spec = heldWeapon(player.loadout)
    // 换弹与切枪都是"手上的动作还没做完"：这时候的左键直接丢弃，不排队。
    // 排队会让玩家在切枪结束的那一 tick 连喷好几发 —— 那不是手感，是外挂。
    if (player.reloading) return
    // 重刀后的锁定：这段时间轻刀也不能出，否则 900ms 的代价被 380ms 的轻刀绕过。
    if (isKnife(spec) && this.tick < player.heavyUntilTick) return
    if (!canFire(player.loadout, this.tick, fireIntervalScale(spec.kind, player.traits))) return
    // 开枪即中止包扎：手上既然已经抬枪，那条绷带就没扎完，进度不给保留。
    this.abortHeal(player)
    player.loadout.lastFireTick = this.tick

    // 刀不走弹道：不消耗弹药、不逐颗弹丸、不判距离衰减。
    if (isKnife(spec)) {
      this.meleeSwing(player, spec)
      return
    }

    consumeAmmo(player.loadout)
    player.shotCounter++

    const eye = player.character.eye
    // 延迟补偿：不改刚体，按历史帧做解析求交。
    //
    // 原本的写法是把所有人 setTranslation 回历史帧再 propagateModifiedBodyPositions，
    // 但 Rapier 0.21 的 castRay 先过 broad-phase 的 AABB 剪枝，而那些 AABB 只在
    // step() 里刷新：碰撞体的变换跟上了、剪枝用的还是旧位置，结果回滚后的位置反而
    // 打不到（探针实测 0/5），瞄旧位置也 0/5（窄相位已经用新变换，两头都堵死）。
    // 所以现在：静态几何与怪仍交给引擎判遮挡，玩家胶囊用 rayCapsule 按历史位姿求交。
    const rewindTo = this.rewindTickFor(player)
    const rewindTargets = this.rewindTargets(player, rewindTo)

    const seed = ((player.id << 16) ^ this.tick ^ player.shotCounter) >>> 0
    const rand = mulberry32(seed)

    // 每个弹丸单独判定。霰弹枪 10 颗弹、每颗都可能命中不同的人，
    // 所以先把结果收集起来，恢复完位姿再结算伤害。
    const hits: {
      distance: number
      headshot: boolean
      point: Vec3
      target: ShotTarget
      damageScale: number
    }[] = []
    let firstDir: Vec3 | null = null

    // 最多穿过两层掩体。再往上是"子弹在木箱迷宫里无限跳"，没有战术意义，
    // 也会让伤害衰减失去意义。
    const MAX_PENETRATION_LAYERS = 2

    // 姿态/移动/空中都影响散布：不读这些的话，ADAD 平移与跳跃狙的精度
    // 和站定完全一样，枪械的距离/节奏差异会被“谁更会晃”抹平。
    const speed = Math.hypot(player.character.vx, player.character.vz)
    const stance =
      (player.character.crouching ? 0.8 : 1) *
      (1 + Math.min(1.5, speed / 7) * 0.9) *
      (player.character.grounded ? 1 : 2.2)
    const spreadFactor = spreadScale(player.traits) * stance

    for (let pellet = 0; pellet < spec.pellets; pellet++) {
      const dir = aimDirection(
        player.yaw,
        player.pitch,
        spec,
        player.ads,
        (rand() * 0x100000000) >>> 0,
        spreadFactor,
      )
      if (pellet === 0) firstDir = dir

      let origin = eye
      let travel = 0
      let remaining = spec.effectiveRange * 3
      let damageScale = 1
      let target: ShotTarget | null = null
      let hitPoint: Vec3 | null = null
      let hitDistance = 0
      let hitFeetY = 0
      let hitHeadMin = HEAD_MIN_HEIGHT

      for (let layer = 0; layer <= MAX_PENETRATION_LAYERS; layer++) {
        if (remaining <= 0.05) break

        const result = traceShot(this.physics, {
          origin,
          dir,
          maxDistance: remaining,
          exclude: player.character.collider,
          // 玩家胶囊交给下面的解析求交，引擎只负责静态几何与怪。
          filter: (collider) => {
            const hit = this.targetOf(collider)
            return hit === null || hit.kind !== 'player'
          },
          classify: () => null,
        })

        const segmentEnd = travel + (result.hit ? result.distance : remaining)

        // 当前这一段里最近的玩家（按历史位姿）。用绝对距离比较，
        // 这样穿透之后仍然能和同一根弹道上的静态遮挡排出先后。
        let playerHit: {
          d: number
          target: ShotTarget
          feetY: number
          headMinHeight: number
        } | null = null
        for (const other of rewindTargets) {
          const d = rayCapsule(eye, dir, other.a, other.b, PLAYER_RADIUS)
          if (d === null || d <= travel + 1e-4 || d >= segmentEnd - 1e-4) continue
          if (playerHit !== null && d >= playerHit.d) continue
          playerHit = {
            d,
            target: { kind: 'player', player: this.players.get(other.playerId)! },
            feetY: other.feetY,
            headMinHeight: other.headMinHeight,
          }
        }
        if (playerHit !== null) {
          target = playerHit.target
          hitDistance = playerHit.d
          hitPoint = vecAdd(eye, vecScale(dir, playerHit.d))
          hitFeetY = playerHit.feetY
          hitHeadMin = playerHit.headMinHeight
          break
        }

        if (!result.hit || !result.collider) break
        const direct = this.targetOf(result.collider)
        if (direct !== null) {
          // 引擎这一发可以先打到怪（玩家已被 filter 排除）。
          target = direct
          hitDistance = travel + result.distance
          hitPoint = result.point
          hitFeetY = direct.kind === 'monster' ? direct.monster.data.y : 0
          hitHeadMin =
            direct.kind === 'monster'
              ? direct.monster.data.y + MONSTER_SPECS[direct.monster.data.kind].height * 0.78
              : HEAD_MIN_HEIGHT
          break
        }

        // 巢穴骨堆：打中即摧毁，子弹停在这一层。
        const nestIndex = this.nestByCollider.get(result.collider.handle)
        if (nestIndex !== undefined) {
          if (!this.nestDestroyed[nestIndex]) this.destroyNest(nestIndex, player)
          break
        }

        // 灯头：先于"静态遮挡"处理。打在灯上就是打灭它，子弹到灯为止。
        const lampIndex = this.lampByCollider.get(result.collider.handle)
        if (lampIndex !== undefined) {
          if (this.lampLit[lampIndex]) this.breakLamp(lampIndex, player)
          break
        }

        // 静态遮挡：判断它是不是一块"能穿"的关卡盒刷。地面/边界不在
        // level.boxes 里，brushAt 找不到，自然按硬掩体处理。
        const brush = brushAt(this.level, result.point, 0.12)
        if (!brush) break
        const rule = penetrationFor(brush.material, spec.kind)
        if (rule.maxThickness <= 0) break
        const span = boxSpan(brush, origin, dir)
        if (!span) break
        // 命中点必须真的落在这个盒子的入射面上；否则地面/旁边的贴地盒子
        // 会把一次地面命中误判成"可穿的木箱"。
        if (Math.abs(span.enter - result.distance) > 0.12) break
        const thickness = span.exit - Math.max(span.enter, 0)
        if (thickness > rule.maxThickness || layer >= MAX_PENETRATION_LAYERS) break

        // 从背面继续打；伤害按层衰减。
        const advance = span.exit + 0.02
        travel += advance
        origin = vecAdd(eye, vecScale(dir, travel))
        remaining -= advance
        damageScale = Math.max(0.08, damageScale * rule.damageScale)
      }

      if (!target || !hitPoint) continue
      hits.push({
        distance: hitDistance,
        headshot: hitPoint.y - hitFeetY >= hitHeadMin,
        point: hitPoint,
        target,
        damageScale,
      })
    }

    // 开枪事件发给所有人（枪声是情报，本作的核心玩法之一）。
    this.pendingEvents.push({
      kind: EventKind.Shot,
      playerId: player.id,
      origin: eye,
      dir: firstDir ?? { x: 0, y: 0, z: -1 },
      weaponId: spec.id,
      attachment: player.loadout.attachment,
    })

    // 枪声也是怪物的听觉线索：附近还没锁定目标的怪会转成 investigate。
    // 刀不参与 —— 挥刀不该把 12m 外的怪引过来。半径按武器响度给，
    // 消音器由 loadout 的 soundScale 在客户端表现，服务端暂不额外缩半径。
    if (spec.kind !== 'knife') {
      this.alertMonsters(eye.x, eye.z, Math.min(48, 10 + (spec.loudness ?? 1) * 14))
    }

    for (const hit of hits) {
      this.applyHit(
        player,
        hit.target,
        damageAt(spec, hit.distance, hit.headshot) * hit.damageScale,
        hit.headshot,
        hit.point,
        spec.headMultiplier >= 2,
      )
    }
  }

  /**
   * 近战挥砍：扇形判定挑最近的目标，伤害不随距离衰减（刀没有"有效射程"）。
   *
   * 照样发一个 ShotEvent：客户端要靠它播挥刀音效与刀光，否则近战完全没有
   * 反馈；weaponId 是刀的 id，客户端据此知道该放刀声而不是枪声。
   */
  private meleeSwing(player: Player, spec: WeaponSpec, heavy = false): void {
    const eye = player.character.eye
    // 刀不吃散布（spread 0），直接拿视线方向当扇形中心。
    const dir = aimDirection(player.yaw, player.pitch, spec, false, 0)
    const candidates: MeleeCandidate[] = []
    const byId = new Map<number, ShotTarget>()

    for (const other of this.players.values()) {
      // 与射线判定保持一致：不砍自己、不砍尸体。
      if (other === player || !other.alive) continue
      const feet = other.character.feet
      const crouching = other.character.crouching
      const half = crouching ? PLAYER_CROUCH_HALF_HEIGHT : PLAYER_HALF_HEIGHT
      // 胶囊轴线：脚底抬一个半径，向上 2 * halfHeight —— 和 Character 建
      // 碰撞体用的是同一套约定，否则会出现"看得见够不着"的一圈缝。
      const upper = { x: feet.x, y: feet.y + PLAYER_RADIUS + half * 2, z: feet.z }
      candidates.push({
        id: other.id,
        lower: { x: feet.x, y: feet.y + PLAYER_RADIUS, z: feet.z },
        upper,
        radius: PLAYER_RADIUS,
        feetY: feet.y,
        headMinHeight: upper.y + PLAYER_RADIUS - (crouching ? 0.35 : 0.45),
      })
      byId.set(other.id, { kind: 'player', player: other })
    }

    for (const entity of this.monsters) {
      if (entity.data.state === 'dead') continue
      const hb = monsterHurtbox(entity.data)
      candidates.push({
        id: entity.data.id,
        lower: { x: hb.x, y: hb.y - hb.halfHeight, z: hb.z },
        upper: { x: hb.x, y: hb.y + hb.halfHeight, z: hb.z },
        radius: hb.radius,
        feetY: entity.data.y,
        headMinHeight: entity.data.y + MONSTER_SPECS[entity.data.kind].height * 0.78,
      })
      byId.set(entity.data.id, { kind: 'monster', monster: entity })
    }

    this.pendingEvents.push({
      kind: EventKind.Shot,
      playerId: player.id,
      origin: eye,
      dir,
      weaponId: spec.id,
    })

    const hit = meleeStrike(
      eye,
      dir,
      spec,
      candidates,
      heavy ? { range: KNIFE_HEAVY_RANGE, arc: KNIFE_HEAVY_ARC } : undefined,
    )
    if (!hit) return
    // 刀也要看墙：meleeStrike 只遍历胶囊，不做静态遮挡。薄墙后 0.5m 的目标
    // 仍在 2.4m 刀程内，不补这一条就能隔墙/隔月台地板砍人。
    if (hit.distance > 0.08) {
      const blocked = traceShot(this.physics, {
        origin: eye,
        dir: { x: hit.point.x - eye.x, y: hit.point.y - eye.y, z: hit.point.z - eye.z },
        maxDistance: hit.distance - 0.05,
        exclude: player.character.collider,
        classify: () => null,
      })
      if (blocked.hit) return
    }
    const target = byId.get(hit.id)
    if (!target) return
    // 刀的伤害是平的：把距离夹进 effectiveRange 再算，避免 2.3m 处的
    // 一刀莫名其妙比 2.1m 少 3 点伤害。
    this.applyHit(
      player,
      target,
      damageAt(spec, Math.min(hit.distance, spec.effectiveRange), hit.headshot) *
        meleeDamageScale(player.traits) *
        (heavy ? KNIFE_HEAVY_DAMAGE_SCALE : 1),
      hit.headshot,
      hit.point,
    )
  }

  /**
   * 结算一次命中：事件、扣血、死亡全走这里，子弹与刀共用。
   *
   * 单一入口是刻意的 —— 两条路径各写一遍的结果，总有一条忘了发事件
   * （客户端于是没有血雾），或者忘了判 dead。
   */
  private applyHit(
    attacker: Player,
    target: ShotTarget,
    rawDamage: number,
    headshot: boolean,
    point: Vec3,
    headLethal = false,
  ): void {
    const dmg = Math.round(rawDamage)

    if (target.kind === 'monster') {
      const entity = target.monster
      if (entity.data.state === 'dead') return
      // 石甲：Boss 可以把一部分子弹吃掉，但事件里必须报实际扣血量。
      const resist = MONSTER_SPECS[entity.data.kind].bulletResist ?? 1
      const applied = Math.max(1, Math.round(dmg * resist))
      // 怪物不吃延迟补偿的历史位姿（它们几乎不动，且 PvE 目标不值得
      // 为它多存一份 32 帧历史），所以这里直接用当前时刻的状态。
      this.pendingEvents.push({
        kind: EventKind.MonsterHit,
        attackerId: attacker.id,
        monsterId: entity.data.id,
        damage: applied,
        point,
      })
      // damageMonster 返回"这一击打死了"，扣血也由它做 —— 只有一处改生命值的入口。
      if (damageMonster(entity.data, applied, this.tick)) this.killMonster(entity, attacker.id)
      return
    }

    const victim = target.player
    if (!victim.alive) return
    // 同队不友伤（包括补枪倒地队友）。单人模式的 team 唯一，这条永远不生效。
    if (victim.team > 0 && attacker.team === victim.team && attacker.id !== victim.id) return
    // 对倒地的人开枪 = 处决。
    if (victim.downed) {
      victim.health = 0
      this.kill(victim, attacker.id, headshot)
      return
    }
    // 处刑者：打残血目标额外加成。用**这一枪落下之前**的血量比例判定，
    // 否则"这一枪刚好把人打到 39%"也会被算成处刑，读起来是随缘的。
    const ratio = victim.maxHealth > 0 ? victim.health / victim.maxHealth : 1
    const execute = ratio < EXECUTE_BELOW ? executeScale(attacker.traits) : 1
    // 硬皮：受到的伤害 -15%，但**不作用于爆头**。否则满级硬皮+强健会把
    // “一枪爆头”改成“两枪”，直接拆掉三根支柱里的一根。
    // 步枪/神射手这类 headMultiplier >= 2 的武器，爆头直接按剩余生命结算：
    // 不管对方堆了多少生命/减伤，爆头就是倒地/死亡。霰弹/刀仍按倍率算。
    const reduction = headshot ? 1 : damageTakenScale(victim.traits)
    let taken = Math.max(1, Math.round(dmg * execute * reduction))
    if (headshot && headLethal) taken = Math.max(taken, victim.health)
    const lethal = victim.health - taken <= 0
    victim.health = Math.max(0, victim.health - taken)
    this.pendingEvents.push({
      kind: EventKind.Hit,
      attackerId: attacker.id,
      victimId: victim.id,
      damage: taken,
      headshot,
      point,
    })
    if (lethal) {
      // 有活着的队友：倒地等救援；否则直接死。
      if (this.hasLivingTeammate(victim)) this.enterDowned(victim)
      else this.kill(victim, attacker.id, headshot)
    }
  }

  /** killerId 可以是玩家也可以是怪物（共用一套 id 空间），所以只传 id 不传对象。 */
  private kill(victim: Player, killerId: number, headshot: boolean): void {
    const feet = victim.character.feet
    const carried = victim.carriedValue
    // 死亡掉包：背包里的真实物品全部撒在尸体上（保留 uid，同世界唯一）。
    const loot = [...victim.inventory.backpack.items, ...victim.inventory.pockets.items].map((placed) => placed.item)
    const hadBounty = this.match.state.bountyCarrier === victim.id
    victim.health = 0
    victim.alive = false
    victim.downed = false
    victim.bleedDoneTick = 0
    victim.reviveTargetId = 0
    victim.reviveMs = 0
    victim.respawnTick = this.tick + Math.ceil(RESPAWN_DELAY_MS / TICK_MS)
    victim.reloading = false
    // 死即掉落：现金和背包转进尸体缓存，而不是凭空消失。击杀者/其他人必须
    // 走到尸体边按住 E 才能拿走 —— 这就是"击杀有回报"和"死亡有代价"的交点。
    if (carried > 0 || loot.length > 0 || hadBounty) {
      let id = this.nextBodyId--
      if (id < SPOT_ID_MIN) {
        const oldest = this.bodyCaches.shift()
        if (oldest) {
          id = oldest.id
        } else {
          // 池子空但计数器已经跑到底（例如刚清过场）：复位再发，避免永远只复用 -64。
          this.nextBodyId = -2
          id = this.nextBodyId--
        }
      }
      this.bodyCaches.push({
        id,
        x: feet.x,
        z: feet.z,
        value: carried,
        items: loot,
        bounty: hadBounty,
        expiresTick: this.tick + Math.ceil(BODY_CACHE_TTL_MS / TICK_MS),
        ownerId: victim.id,
      })
    }
    victim.carriedValue = 0
    victim.inventory = createRaidInventory()
    victim.lastInventory = null
    this.abortSearch(victim)
    this.abortHeal(victim)
    // 尸体不再挡子弹：否则队友对着尸体开火会被"看不见的墙"吃掉一发。
    victim.character.setColliderEnabled(false)

    // 击杀奖励：只对玩家击杀生效（killerId < MONSTER_ID_BASE），自杀/被怪杀不给。
    if (killerId !== victim.id && killerId < MONSTER_ID_BASE) {
      const killer = this.players.get(killerId)
      if (killer) {
        if (heldWeapon(killer.loadout).kind === 'knife') this.advanceContract(killer, 1, CONTRACT_KNIFE)
        // 击杀奖励每个受害者每局只给一次：15 秒复活 + 固定 $50 会被两人互刷。
        if (!victim.killRewarded) {
          victim.killRewarded = true
          killer.carriedValue = Math.min(0xffff, killer.carriedValue + KILL_REWARD)
          this.sendText(killer, `击杀奖励 +$${KILL_REWARD} · 去尸体处搜刮`)
        }
      }
    }
    if (hadBounty) {
      // 赏金从"回炉"改成"掉落"：阶段保持 extract，cache.bounty 让
      // stepExtract 在有人摸到之前不要退回 banish。
      this.match.state.bountyCarrier = 0
      for (const player of this.players.values()) {
        this.sendText(player, '赏金掉落 · 去尸体处夺取')
      }
    }
    this.pendingEvents.push({
      kind: EventKind.Death,
      victimId: victim.id,
      killerId,
      headshot,
    })
  }

  private respawn(player: Player): void {
    const spawn = this.spawnForPlayer(player)
    player.health = player.maxHealth
    player.alive = true
    player.downed = false
    player.bleedDoneTick = 0
    player.reviveTargetId = 0
    player.reviveMs = 0
    player.reloading = false
    player.ads = false
    player.heavyHeld = false
    player.heavyUntilTick = 0
    // 重生 = 重新配装：上一命打空的弹匣不该跨命继承。
    resetLoadout(player.loadout)
    player.character.teleport(spawn)
    player.character.setColliderEnabled(true)
    this.pendingEvents.push({ kind: EventKind.Respawn, playerId: player.id, position: spawn })
  }

  // ------------------------------------------------------------ 延迟补偿

  /**
   * 把"客户端最后收到的快照 tick"换算成回滚目标 tick。
   *
   * 客户端画出来的敌人在它自己那边还要再晚 `INTERP_DELAY_MS`（插值必须
   * 有两个样本才能插，所以画面天然落后一个快照间隔以上）。只回滚到
   * ackedTick 的话，玩家瞄的是"90ms 前的他"、服务端射的是"现在的他"：
   * 横移 5m/s 就差 0.45m，正好一个身位 —— 也就是所有射击游戏里那个
   * "明明打中了却没中"。所以这里要再往回退同样长的时间。
   *
   * 按 `MAX_REWIND_MS` 夹住上限：不夹的话，玩家伪造一个很小的 ackedTick
   * 就能把对手拽到五秒前的位置开枪，那是作弊而不是补偿。
   */
  private rewindTickFor(player: Player): number {
    // 低延迟玩家不需要 150ms 的回滚窗口：按实测 RTT 收紧，减少“打掩体后旧位置”
    // 的可利用空间；高延迟仍可到全局上限。最少保留一个插值延迟（90ms）。
    // 低延迟玩家至少保留 120ms（7 tick），低于这个值会伤到正常插值补偿。
    const maxMs =
      player.rttMs > 0 ? Math.min(MAX_REWIND_MS, Math.max(120, player.rttMs)) : MAX_REWIND_MS
    // 算法在 shared/src/lagcomp.ts：客户端画“这一枪判的是哪一帧”要用同一份。
    return computeRewindTick(this.tick, player.ackedTick, maxMs)
  }

  /**
   * 取历史帧里其他活人的胶囊位姿（解析式延迟补偿用）。
   *
   * 没有对应历史帧时退化成当下位姿 —— 等价于"不补偿"，比凭空少一个人安全：
   * 握手后的第一发、ackSeq 还是 0 的时候都会走到这里。
   */
  private rewindTargets(shooter: Player, tick: number): RewindTarget[] {
    const frame = this.history.find((f) => f.tick === tick)
    // 只搬"当前"位姿：历史帧里没有的那几个用当前值兜底，规则在 shared 里。
    const actors: RewindActor[] = []
    for (const other of this.players.values()) {
      actors.push({
        id: other.id,
        alive: other.alive,
        center: other.character.body.translation(),
        feetY: other.character.feet.y,
      })
    }
    return computeRewindTargets(frame, actors, shooter.id)
  }

  private pushHistory(): void {
    const entries: HistoryEntry[] = []
    for (const player of this.players.values()) {
      const t = player.character.body.translation()
      entries.push({ playerId: player.id, bx: t.x, by: t.y, bz: t.z })
    }
    this.history.push({ tick: this.tick, entries })
    if (this.history.length > SNAPSHOT_HISTORY) this.history.shift()
  }

  // ------------------------------------------------------------ 兴趣管理

  /**
   * 20Hz 刷新玩家/怪物的相互可见性。
   *
   * 只打静态几何：其他玩家/怪物的胶囊不应该挡住“我能不能看见他”，否则
   * 两个人中间夹第三个人时，前两个会互相消失。射线打不中或命中点接近目标
   * 都算可见；命中更早的墙/箱子算遮挡。
   */
  private refreshInterest(): void {
    this.visiblePlayers.clear()
    this.visibleMonsters.clear()
    const receivers = [...this.players.values()]
    for (const receiver of receivers) {
      const from = receiver.character.eye
      const feet = receiver.character.feet
      for (const target of receivers) {
        if (target.id === receiver.id) continue
        if (target.team > 0 && target.team === receiver.team) continue
        const dist = Math.hypot(
          target.character.feet.x - feet.x,
          target.character.feet.z - feet.z,
        )
        if (dist > INTEREST_FULL_RANGE) continue
        if (this.hasLineOfSight(from, target.character.eye, 0.05)) {
          this.visiblePlayers.add(interestPairKey(receiver.id, target.id))
        }
      }
      for (const entity of this.monsters) {
        if (isBossKind(entity.data.kind)) continue
        const hurt = monsterHurtbox(entity.data)
        const dist = Math.hypot(hurt.x - feet.x, hurt.z - feet.z)
        if (dist > INTEREST_FULL_RANGE) continue
        if (this.hasLineOfSight(from, { x: hurt.x, y: hurt.y, z: hurt.z }, 0.05)) {
          this.visibleMonsters.add(interestPairKey(receiver.id, entity.data.id))
        }
      }
    }
  }

  /** 从 from 到 to 是否没有静态遮挡；只留 5cm 余量，贴墙目标也算被挡。 */
  private hasLineOfSight(from: Vec3, to: Vec3, slack: number): boolean {
    const dx = to.x - from.x
    const dy = to.y - from.y
    const dz = to.z - from.z
    const distance = Math.hypot(dx, dy, dz)
    if (distance < 0.5) return true
    const ray = new Ray(from, { x: dx / distance, y: dy / distance, z: dz / distance })
    const hit = this.physics.castRay(
      ray,
      distance,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      (collider) =>
        !this.byCollider.has(collider.handle) && !this.monstersByCollider.has(collider.handle),
    )
    return hit === null || hit.timeOfImpact >= distance - slack
  }

  /**
   * 音频层玩家：只保留“播声音需要的最小集合”。
   *
   * 位置量化到 2m；速度、朝向、槽位、队伍全部清零/不下发，姿态位只留
   * Alive/Crouching/Reloading/Sprinting/Moving/Downed。否则改客户端仍能
   * 用精确 vx/vz 把 2m 网格积分回亚米级，量化就白做了。
   */
  private audioOnlyPlayerView(view: PlayerSnapshot): PlayerSnapshot {
    const flags =
      view.flags &
      (StateFlags.Alive |
        StateFlags.Crouching |
        StateFlags.Reloading |
        StateFlags.Sprinting |
        StateFlags.Moving |
        StateFlags.Downed)
    return {
      ...view,
      x: quantizePosition(view.x, INTEREST_AUDIO_QUANTUM),
      y: quantizePosition(view.y, INTEREST_AUDIO_QUANTUM),
      z: quantizePosition(view.z, INTEREST_AUDIO_QUANTUM),
      vx: 0,
      vy: 0,
      vz: 0,
      yaw: 0,
      pitch: 0,
      health: 0,
      ammo: 0,
      reserve: 0,
      slot: 0,
      team: 0,
      flags: flags | StateFlags.AudioOnly,
    }
  }

  /** 音频层怪物：量化位置、清朝向，客户端不画模型。 */
  private audioOnlyMonsterView(view: MonsterSnapshot): MonsterSnapshot {
    return {
      ...view,
      x: quantizePosition(view.x, INTEREST_AUDIO_QUANTUM),
      y: quantizePosition(view.y, INTEREST_AUDIO_QUANTUM),
      z: quantizePosition(view.z, INTEREST_AUDIO_QUANTUM),
      yaw: 0,
      health: 0,
      state: MonsterStateCode.AudioOnly,
    }
  }

  // ------------------------------------------------------------ 下行

  private broadcastSnapshot(): void {
    // flags 只和本人姿态有关，与接收者无关 —— 先算好，避免每个接收者重算一遍。
    const views: PlayerSnapshot[] = []
    for (const player of this.players.values()) {
      // 已撤离的人不再出现在快照里：留一个“尸体”在撤离点会误导别人。
      if (player.extracted) continue
      const feet = player.character.feet
      views.push(
        projectPlayer({
          id: player.id,
          x: feet.x,
          y: feet.y,
          z: feet.z,
          vx: player.character.vx,
          vy: player.character.vy,
          vz: player.character.vz,
          yaw: player.yaw,
          pitch: player.pitch,
          health: player.health,
          flags: stateFlagsOf({
            grounded: player.character.grounded,
            crouching: player.character.crouching,
            ads: player.ads,
            alive: player.alive,
            reloading: player.reloading,
            switching: isSwitching(player.loadout, this.tick),
            sliding: player.character.sliding,
            vaulting: player.character.vaulting,
            climbing: player.character.climbing,
            downed: player.downed,
            sprinting: player.character.sprinting,
            moving: Math.hypot(player.character.vx, player.character.vz) > 0.35,
          }),
          team: player.team,
          weaponId: heldWeapon(player.loadout).id,
          ammo: heldAmmo(player.loadout),
          reserve: player.loadout.reserveBySlot[player.loadout.currentSlot] ?? 0,
          slot: player.loadout.currentSlot,
        }),
      )
    }

    // 怪物先建全量视图；每个接收者再按兴趣层级筛成精确/音频层。
    const monsterViews: MonsterSnapshot[] = []
    for (const entity of this.monsters) {
      const data = entity.data
      monsterViews.push({
        id: data.id,
        kind: entity.kindCode,
        state: STATE_CODES[data.state],
        x: data.x,
        y: data.y,
        z: data.z,
        yaw: entity.yaw,
        health: data.health,
      })
    }

    const nowMs = this.tick * TICK_MS
    const monsterById = new Map(this.monsters.map((entity) => [entity.data.id, entity]))
    for (const receiver of this.players.values()) {
      const feet = receiver.character.feet
      // 可见玩家：同队/自己永远精确；敌人通视且 280m 内发精确位姿，
      // 墙后 45m 内只发量化音频层，且必须正在移动/换弹（无声目标不下发）。
      const playersFor: PlayerSnapshot[] = []
      for (const view of views) {
        const target = this.players.get(view.id)
        if (!target) continue
        const sameTeam = target.team > 0 && target.team === receiver.team
        if (view.id === receiver.id || sameTeam) {
          playersFor.push(view)
          continue
        }
        const distance = Math.hypot(view.x - feet.x, view.z - feet.z)
        const tier = interestTier(
          distance,
          this.visiblePlayers.has(interestPairKey(receiver.id, view.id)),
          false,
        )
        if (tier === 'full') playersFor.push(view)
        else if (
          tier === 'audio' &&
          (Math.hypot(target.character.vx, target.character.vz) > 0.35 || target.reloading)
        ) {
          playersFor.push(this.audioOnlyPlayerView(view))
        }
      }

      // 怪物：Boss 是全局目标；普通怪通视且 280m 内精确、45m 墙后音频层，
      // 且只对非 Idle/Dead 的怪发音频层（站桩不出声的怪不暴露位置）。
      const monstersFor: MonsterSnapshot[] = []
      for (const view of monsterViews) {
        const distance = Math.hypot(view.x - feet.x, view.z - feet.z)
        if (view.kind >= 3) {
          // Boss 是全局目标：位置本身已由线索/地图公开。若按距离过滤，
          // 玩家走出 120m 时客户端会误判“Boss 倒下”，血条与吼声全错。
          monstersFor.push(view)
          continue
        }
        const tier = interestTier(
          distance,
          this.visibleMonsters.has(interestPairKey(receiver.id, view.id)),
          false,
          { full: INTEREST_FULL_RANGE, audio: 45 },
        )
        if (tier === 'full') monstersFor.push(view)
        else if (tier === 'audio') {
          const entity = monsterById.get(view.id)
          const moving = entity ? Math.hypot(entity.data.vx, entity.data.vz) > 0.3 : false
          const loud =
            view.state === MonsterStateCode.Attack || view.state === MonsterStateCode.Special
          if (moving || loud) monstersFor.push(this.audioOnlyMonsterView(view))
        }
      }

      receiver.lastSnapshotTick = this.tick
      receiver.lastSnapshotSentAt = performance.now()
      receiver.snapshotSentAt.set(this.tick, receiver.lastSnapshotSentAt)
      if (receiver.snapshotSentAt.size > 80) {
        const cutoff = this.tick - 60
        for (const tick of receiver.snapshotSentAt.keys()) {
          if (tick < cutoff) receiver.snapshotSentAt.delete(tick)
        }
      }
      const index = attachAck(playersFor, receiver.id, receiver.ackSeq)
      this.send(
        receiver,
        encodeSnapshot({
          tick: this.tick,
          serverTime: nowMs,
          players: playersFor,
          monsters: monstersFor,
        }),
      )
      if (index >= 0) clearAck(playersFor, index)
    }
  }

  /**
   * 遍历存活玩家的脚底位置，给 MatchDriver 用。
   *
   * 直接返回生成器而不是数组：每 tick 调一次，60Hz 下每 tick 分配一个数组
   * 就是每秒 60 次 GC 压力，而调用方只是遍历一遍。
   */
  private *aliveActors(): Iterable<{ id: number; alive: boolean; downed: boolean; feet: Vec3 }> {
    for (const player of this.players.values()) {
      yield { id: player.id, alive: player.alive, downed: player.downed, feet: player.character.feet }
    }
  }

  /**
   * 把目标状态发给所有人。
   *
   * **只在内容变化时发**：这个包 12 字节、20Hz 全场广播，看起来不多，但它是
   * 全局单份状态 —— 大多数 tick 什么也没变（线索读条时进度在变、站着不动时
   * 一秒都不变）。比对用整包字段而不是"变化标志位"，因为字段少到这个程度，
   * 逐字段比对比维护一套脏标记更不容易漏。
   */
  private publishObjective(): void {
    const buffer = encodeObjective(this.match.toPacket())
    // 比对**编码后的字节**而不是浮点字段：进度是 0..1 的浮点，逐帧都在动，
    // 而线上只有 256 级；按浮点比较等于每次都发，按字节比较才真的过滤掉
    // "变化不足以显示出来"的 tick。
    const bytes = new Uint8Array(buffer)
    const last = this.lastObjective
    if (last !== null && last.length === bytes.length && last.every((b, i) => b === bytes[i])) return
    this.lastObjective = bytes
    for (const player of this.players.values()) this.send(player, buffer)
  }

  /**
   * 事件也按兴趣层投影：精确事件只给当事人/同队/看得见的人，枪声在
   * 120m 内给量化原点（保声音、不给厘米级雷达），其余直接不下发。
   * Death/MonsterDeath 没有坐标，保留全局击杀播报。
   */
  private flushEvents(): void {
    if (this.pendingEvents.length === 0) return
    for (const player of this.players.values()) {
      const events: GameEvent[] = []
      for (const event of this.pendingEvents) {
        const projected = this.projectEvent(player, event)
        if (projected) events.push(projected)
      }
      if (events.length > 0) this.send(player, encodeEvents(events))
    }
    this.pendingEvents = []
  }

  private sameTeamId(receiver: Player, id: number): boolean {
    if (id === receiver.id) return true
    const target = this.players.get(id)
    return !!target && target.team > 0 && target.team === receiver.team
  }

  private eventDistance(receiver: Player, point: Vec3): number {
    const eye = receiver.character.eye
    return Math.hypot(point.x - eye.x, point.y - eye.y, point.z - eye.z)
  }

  private quantizeEventPoint(point: Vec3): Vec3 {
    return {
      x: quantizePosition(point.x, INTEREST_AUDIO_QUANTUM * 2),
      y: quantizePosition(point.y, INTEREST_AUDIO_QUANTUM * 2),
      z: quantizePosition(point.z, INTEREST_AUDIO_QUANTUM * 2),
    }
  }

  private projectEvent(receiver: Player, event: GameEvent): GameEvent | null {
    switch (event.kind) {
      case EventKind.Shot: {
        if (this.sameTeamId(receiver, event.playerId)) return event
        if (this.visiblePlayers.has(interestPairKey(receiver.id, event.playerId))) return event
        if (this.eventDistance(receiver, event.origin) > INTEREST_EVENT_AUDIO_RANGE) return null
        return {
          ...event,
          origin: this.quantizeEventPoint(event.origin),
          dir: { x: 0, y: 0, z: 0 },
        }
      }
      case EventKind.Hit: {
        if (
          this.sameTeamId(receiver, event.attackerId) ||
          this.sameTeamId(receiver, event.victimId) ||
          this.visiblePlayers.has(interestPairKey(receiver.id, event.attackerId)) ||
          this.visiblePlayers.has(interestPairKey(receiver.id, event.victimId))
        ) {
          return event
        }
        return null
      }
      case EventKind.Respawn: {
        if (this.sameTeamId(receiver, event.playerId)) return event
        if (this.visiblePlayers.has(interestPairKey(receiver.id, event.playerId))) return event
        return null
      }
      case EventKind.MonsterHit: {
        if (
          this.sameTeamId(receiver, event.attackerId) ||
          this.visibleMonsters.has(interestPairKey(receiver.id, event.monsterId))
        ) {
          return event
        }
        return null
      }
      case EventKind.MonsterShot: {
        if (this.visibleMonsters.has(interestPairKey(receiver.id, event.monsterId))) return event
        if (this.eventDistance(receiver, event.origin) > INTEREST_EVENT_AUDIO_RANGE) return null
        return {
          ...event,
          origin: this.quantizeEventPoint(event.origin),
          dir: { x: 0, y: 0, z: 0 },
          distance: Math.round(event.distance / 4) * 4,
        }
      }
      case EventKind.MonsterDeath:
      case EventKind.Death:
      case EventKind.BossPulse:
        // 击杀播报无坐标；Boss 脉冲是全局目标音画，Boss 本身已全图下发。
        return event
      default:
        return null
    }
  }

  private send(player: PlayerSession, buffer: ArrayBuffer): void {
    // readyState 1 = OPEN。玩家可能刚好在这一 tick 掉线。
    if (player.socket.readyState !== 1) return
    // 慢消费者：回 pong 但不读数据的客户端会让快照在 ws 用户态无限排队。
    // 256KB 已经相当于几十秒的快照；超过就断开，别让它把 512MB 容器顶满。
    if (player.socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      try {
        player.socket.close(4011, '下行积压 · 连接已断开')
      } catch {
        // 已关闭：下一 tick 的 readyState 会拦住。
      }
      return
    }
    player.socket.send(buffer)
  }

  /**
   * 选一个出生点：**优先离所有人最远的那个**，而不是纯随机。
   *
   * 纯随机会让两个人以不可忽视的概率落在同一个点上（8 个点、2 个人，
   * 撞车概率 12.5%），而出生就贴脸的结果是"刚进游戏就被背后的人打死"。
   * 取最远点是 O(出生点 × 玩家数)，16 人 8 点也就 128 次距离计算，
   * 相比它在体验上消掉的随机灾难，这笔开销不值得省。
   *
   * 同时带一点随机扰动：完全确定的出生顺序会让玩家能预测"下一个进房的人
   * 从哪来"。用较大的随机下限保证候选之间不会因为浮点相等而总是选 index 0。
   */
  private pickSpawnEntry(): { spawn: Vec3; index: number } {
    const spawns = this.level.spawns
    if (spawns.length === 0) {
      return { spawn: { x: 0, y: this.level.groundY, z: 0 }, index: 0 }
    }

    const occupied: Vec3[] = []
    for (const player of this.players.values()) occupied.push(player.character.feet)

    let best = spawns[0]!
    let bestIndex = 0
    let bestScore = -Infinity
    for (let i = 0; i < spawns.length; i++) {
      const spawn = spawns[i]!
      let nearest = Infinity
      for (const other of occupied) {
        const d = Math.hypot(spawn.x - other.x, spawn.z - other.z)
        if (d < nearest) nearest = d
      }
      // 没有其他玩家时 nearest 仍是 Infinity，加随机扰动把选择打散。
      // 扰动走世界自己的种子流，不用 Math.random：选点曾经是全仓唯一一处
      // 绕过种子的权威随机，只要它在，回放就不可能逐帧复现。
      const score = (nearest === Infinity ? 1e6 : nearest) + this.spawnRng.float() * 4
      if (score > bestScore) {
        bestScore = score
        best = spawn
        bestIndex = i
      }
    }
    return { spawn: best, index: bestIndex }
  }

  private pickSpawn(): Vec3 {
    return this.pickSpawnEntry().spawn
  }

  /**
   * 同队共享出生点：锚点是首个队员入场时抽到的 spawn 下标，后续队员和
   * 所有人重生都用它；两名队员在锚点左右各偏 0.9m，避免胶囊重叠。
   */
  private teamSpawn(team: number, slot: number): Vec3 | null {
    if (team <= 0 || team >= 1000) return null
    const index = this.teamSpawnIndex.get(team)
    if (index === undefined) return null
    const base = this.level.spawns[index]
    if (!base) return null
    const offset = (Math.min(1, Math.max(0, slot)) * 2 - 1) * 0.9
    return { x: base.x + offset, y: base.y, z: base.z }
  }

  /** 重生/回合重开时的出生点：有队伍锚点就用锚点，否则抽一个并记住。 */
  private spawnForPlayer(player: Player): Vec3 {
    if (player.team > 0 && player.team < 1000) {
      const anchored = this.teamSpawn(player.team, player.teamSlot)
      if (anchored) return anchored
    }
    const entry = this.pickSpawnEntry()
    if (player.team > 0 && player.team < 1000 && !this.teamSpawnIndex.has(player.team)) {
      this.teamSpawnIndex.set(player.team, entry.index)
    }
    return entry.spawn
  }

  /** 给 /api/game/status 用的自述，避免外部读私有字段。 */
  describe(): {
    id: string
    tick: number
    players: number
    secondsLeft: number
    phase: string
    roster: { id: number; name: string; team: number; alive: boolean }[]
  } {
    const roster: { id: number; name: string; team: number; alive: boolean }[] = []
    for (const player of this.players.values()) {
      roster.push({ id: player.id, name: player.nickname, team: player.team, alive: player.alive })
    }
    return {
      id: this.id,
      tick: this.tick,
      players: this.players.size,
      secondsLeft: this.match.state.secondsLeft,
      phase: this.match.state.phase,
      roster,
    }
  }
}

// ------------------------------------------------------------ 卡顿自检

/** 环形采样：只留最近 240 个（60Hz 下 4 秒），p99 永远反映"刚刚发生的事"。 */
function pushSample(list: number[], value: number): void {
  list.push(value)
  if (list.length > 240) list.shift()
}

function sampleStats(list: number[]): Record<string, number> {
  if (list.length === 0) return { n: 0, p50: 0, p99: 0, max: 0, over30: 0 }
  const sorted = [...list].sort((a, b) => a - b)
  const at = (q: number): number =>
    Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]! * 100) / 100
  return {
    n: sorted.length,
    p50: at(0.5),
    p99: at(0.99),
    max: Math.round(sorted[sorted.length - 1]! * 100) / 100,
    over30: list.filter((v) => v > 30).length,
  }
}

/** 旧 LOOT_ITEM 枚举的反查表：物品 key → HUD 用的枚举 id。 */
const LOOT_ITEM_BY_KEY = new Map<string, number>(
  Object.entries(LOOT_ITEM_KEY).map(([id, key]) => [key, Number(id)]),
)
