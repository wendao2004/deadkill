/**
 * 角色物理体：**客户端与服务端共用的那一个实现**。
 *
 * 为什么必须共用：命中判定与移动判定都在服务端跑，但客户端要立刻看到自己的
 * 移动（预测）。只要两边的胶囊尺寸、控制器参数、重力、加速有任何一处不同，
 * 预测位置就会与权威位置持续偏移，表现为"贴着墙走会抖""跳起来落点不准"。
 * 这类 bug 的排查成本极高，所以宁可让 shared 依赖 Rapier，也不接受两份实现。
 *
 * Rapier 的 `@dimforge/rapier3d-compat` 把 WASM 内联成 base64，所以服务端
 * `node src/index.ts` 直接跑、客户端 Vite 也不用 wasm 插件。代价是使用任何
 * 构造函数之前必须 `await RAPIER.init()` 一次。
 */

import type {
  Collider,
  KinematicCharacterController,
  RigidBody,
  World,
} from '@dimforge/rapier3d-compat'
import { Capsule, ColliderDesc, Ray, RigidBodyDesc } from '@dimforge/rapier3d-compat'

import {
  Buttons,
  CHARACTER_OFFSET,
  COYOTE_TIME,
  GRAVITY,
  JUMP_BUFFER,
  JUMP_COOLDOWN,
  JUMP_SPEED,
  MAX_HEALTH,
  PLAYER_CROUCH_HALF_HEIGHT,
  PLAYER_CROUCH_EYE_HEIGHT,
  PLAYER_EYE_HEIGHT,
  PLAYER_HALF_HEIGHT,
  PLAYER_RADIUS,
  SLIDE_BOOST_TIME,
  SLIDE_BRAKE,
  SLIDE_CANCEL_BOOST,
  SLIDE_COOLDOWN,
  SLIDE_DRAG,
  SLIDE_DRAG_LOW,
  SLIDE_DURATION,
  SLIDE_ENTRY_SPEED,
  SLIDE_EXIT_SPEED,
  SLIDE_MIN_ENTRY,
  SLIDE_ENTRY_MULT,
  SLIDE_HOP_COOLDOWN,
  SLIDE_JUMP_UP_MULT,
  SLIDE_MIN_SPEED_TO_START,
  SLIDE_STEER,
  JUMP_CUT_FACTOR,
  JUMP_CUT_MIN_VY,
  WALL_CONTACT_WINDOW,
  WALL_JUMP_COOLDOWN,
  WALL_JUMP_MAX_SPEED,
  WALL_JUMP_PUSH,
  WALL_JUMP_UP,
  WALL_REACH,
  SPEED_SPRINT,
  SPRINT_FORWARD_DOT,
  SPRINT_FADE_TIME,
  SPRINT_START_DELAY,
  StateFlags,
  TERMINAL_SPEED,
  VAULT_AIR_MAX_VY,
  VAULT_MAX_HEIGHT,
  VAULT_MIN_HEIGHT,
  VAULT_REACH,
  VAULT_SPEED,
  VAULT_SPEED_MAX,
  VAULT_TIME,
} from './constants.ts'
import { yawToForward, yawToRight, type Vec3 } from './math.ts'
import type { PlayerInput } from './protocol.ts'
import { computeMoveVelocity, type MoveState } from './sim.ts'

/** 站在地上时向下施加的贴地速度，避免角色控制器每帧"落地→离地→落地"抖动。 */
const GROUND_STICK_VY = 0

/**
 * 翻越落点探测的三个深度（米），沿朝前射线从墙面往外量。
 *
 * 一发不行：0.28m 只够薄木板墙；教堂 0.8m 的石墙会探进墙体内部，
 * 从盒内往下的射线打到盒底，台面高度算成负数，翻越永远失败。
 * 三个深度从浅到深逐个试，落在哪层真实顶面上就用哪个。
 */
const VAULT_LAND_OFFSETS = [0.18, 0.5, 0.85]

/**
 * 站在地上时不要每帧把重力积进 vy。
 *
 * Rapier 的角色控制器允许毫米级的向下穿透；如果 grounded 时仍然
 * `vy += GRAVITY*dt`，角色每帧会往下走 g*dt²（约 5mm），几十帧后陷进地面，
 * 控制器不再报告 grounded，角色突然自由落体。lagcomp 回归里表现为
 * "瞄历史位姿 4/4 → 1/4"，因为 A 掉到地面以下后射线被地面挡住。
 *
 * 站在地上就清零垂直速度，走下台阶/斜坡交给 enableSnapToGround。
 */

export interface CharacterOptions {
  halfHeight?: number
  radius?: number
  crouchHalfHeight?: number
  eyeHeight?: number
  crouchEyeHeight?: number
}

export class Character {
  readonly body: RigidBody
  readonly collider: Collider
  readonly controller: KinematicCharacterController

  vx = 0
  vy = 0
  vz = 0
  grounded = false
  crouching = false
  /** 冲刺状态（含 0.05s 起步延迟）。速度选择在 sim.ts 里读它。 */
  sprinting = false
  private sprintHold = 0
  /** 冲刺退出渐变 0..1：松 Shift 后从 1 衰减到 0，速度目标随之回落。 */
  private sprintFade = 1
  /** 滑铲状态：冲刺中按下蹲触发，胶囊立刻变蹲姿。 */
  sliding = false
  private slideTime = 0
  private slideCooldown = 0
  private slideDirX = 0
  private slideDirZ = 0
  /**
   * 滑铲中已连续离地的时长（秒）。
   *
   * 胶囊在起滑那一帧变矮，角色控制器会先报一帧"离地"再贴回地面 ——
   * 如果一离地就结束滑铲，每次滑铲都会"断一帧再重开"，玩家看到的是抖。
   * 只有真正掉了 0.08s 以上（滑出高台边缘）才结束。
   */
  private slideAir = 0
  private prevCrouchHeld = false
  /** 翻越状态：一段短促的脚本位移，期间不接受普通移动输入。 */
  vaulting = false
  private vaultTime = 0
  private vaultDirX = 0
  private vaultDirZ = 0
  private vaultFromY = 0
  private vaultToY = 0
  private vaultProgressY = 0
  /** 翻越期水平速度：入场动量的 85%，不写死。 */
  private vaultSpeed = VAULT_SPEED
  /** 空中攀沿的冷却：避免贴着一面墙每帧重试。 */
  private mantleCooldown = 0
  /**
   * 硬着陆缓冲：从高处砸下来后的 0.16s 内不能起跑。
   *
   * 不是"惩罚玩家"，而是让落地有重量：没有这一步，从屋顶跳下来和从台阶
   * 走下来在体感上完全一样，Apex 那种"落地要有个缓冲再起跑"的节奏就没了。
   */
  private landingLag = 0
  /** 本次离地期间的最大下落速度（米/秒，正数）。 */
  private fallSpeed = 0
  /**
   * 攀爬机制已移除（2026-12-04 跑酷重做）：抓墙向上爬把动量吃掉、再把
   * 玩家钉在墙上一秒，正是"爬墙过度不自然"的来源。墙面玩法改成**蹬墙跳**
   * ——一拳弹开，切向速度保留。字段保留只是为了快照/远端动画的读取路径
   * 不用改（恒为 false）。
   */
  readonly climbing = false
  /** 本次离地后最近一次贴墙的法线（由碰撞结果记录），蹬墙跳的兜底判定。 */
  private wallNormalX = 0
  private wallNormalZ = 0
  /** 碰撞记录的有效期；>0 表示"刚刚确实贴着墙"。 */
  private wallContactTimer = 0
  /** 蹬墙跳冷却：允许两墙连跳，不允许对同一面墙原地无限蹬。 */
  private wallJumpCooldown = 0
  /** 本次跳跃是否已经做过"松键切断"（每次起跳重置）。 */
  private jumpCutDone = false
  /**
   * 本次离地时定格的水平速率上限（米/秒）。空中转向时目标速率取它，
   * 而不是逐帧衰减的当前速率 —— 否则 7m/s 转个弯就只剩 3.8。
   */
  private airCap = 0
  /** 跳跃容错窗口：预输入、coyote、冷却。三者都是"隐藏输入误差"的。 */
  private jumpBuffer = 0
  private jumpCooldown = 0
  private coyote = 0
  private prevJumpHeld = false
  /**
   * 一次按键只跳一次。即使输入层/重放因为丢包把 Jump 位重复送来，
   * 也必须先松开再按才能再跳 —— 这是"按住空格一直卡跳"的保险丝。
   */
  private jumpLatch = false

  /** 当前胶囊半高（蹲下与站立不同）。 */
  private halfHeight: number
  private readonly radius: number
  private readonly standHalfHeight: number
  private readonly crouchHalfHeight: number
  private readonly eyeHeight: number
  private readonly crouchEyeHeight: number

  constructor(world: World, spawn: Vec3, options: CharacterOptions = {}) {
    this.standHalfHeight = options.halfHeight ?? PLAYER_HALF_HEIGHT
    this.radius = options.radius ?? PLAYER_RADIUS
    this.crouchHalfHeight = options.crouchHalfHeight ?? PLAYER_CROUCH_HALF_HEIGHT
    this.eyeHeight = options.eyeHeight ?? PLAYER_EYE_HEIGHT
    this.crouchEyeHeight = options.crouchEyeHeight ?? PLAYER_CROUCH_EYE_HEIGHT
    this.halfHeight = this.standHalfHeight

    // 运动学刚体：位置由我们（角色控制器）决定，物理引擎不施加冲量。
    // 用 dynamic 会被重力和其它刚体推动，角色就站不稳了。
    this.body = world.createRigidBody(
      RigidBodyDesc.kinematicPositionBased().setTranslation(
        spawn.x,
        spawn.y + this.halfHeight + this.radius,
        spawn.z,
      ),
    )
    this.collider = world.createCollider(
      ColliderDesc.capsule(this.halfHeight, this.radius).setFriction(0),
      this.body,
    )

    this.controller = world.createCharacterController(CHARACTER_OFFSET)
    // 台阶：允许自动跨过 40cm 高的箱子边角，否则木箱堆之间会被卡住。
    this.controller.enableAutostep(0.4, 0.2, true)
    // 下坡吸附：不做的话走下斜坡会一段段腾空。
    this.controller.enableSnapToGround(0.3)
    this.controller.setMaxSlopeClimbAngle((50 * Math.PI) / 180)
    this.controller.setMinSlopeSlideAngle((35 * Math.PI) / 180)
    this.controller.setApplyImpulsesToDynamicBodies(true)
    this.controller.setCharacterMass(80)
  }

  /** 脚底位置（胶囊中心减去半高与半径）。 */
  get feet(): Vec3 {
    const t = this.body.translation()
    const bottom = this.halfHeight + this.radius
    return { x: t.x, y: t.y - bottom, z: t.z }
  }

  /** 眼睛位置 —— 射线起点。 */
  get eye(): Vec3 {
    const f = this.feet
    return { x: f.x, y: f.y + (this.crouching ? this.crouchEyeHeight : this.eyeHeight), z: f.z }
  }

  get eyeHeightCurrent(): number {
    return this.crouching ? this.crouchEyeHeight : this.eyeHeight
  }

  /**
   * 传送到某个位置。
   *
   * `keepInputState` 给**预测回滚**用：回滚会把角色拨回服务端确认的位置，
   * 再重放尚未确认的输入。如果这里把跳跃的边沿状态（prevJumpHeld / jumpLatch）
   * 清零，重放的第一帧就会把"正按住的空格"当成一次新的按下 —— 长按空格时
   * 每次网络修正都多跳一次，表现就是人物/镜头持续抖动。
   *
   * 同理，`keepInputState` 时**只拨位置**，不动滑铲/冲刺/攀爬/翻越这些动作
   * 状态机。它们记录的是"按住某个键以后持续了多久"，快照里没有、服务端也
   * 不替我们保管；回滚时清掉等于每收到一次快照就把动作打断一次。修复前实测：
   * 20Hz 快照下一次 1.15s 的滑铲只活 3 帧（滑行 5.3m，之后速度在 1.74 与
   * 2.44 之间来回跳），冲刺也永远攒不满 0.05s 起步延迟 —— 玩家体感就是
   * "人物一走一卡"。
   *
   * 复活/出生仍然用默认值，它们本来就该把输入状态全部重置。
   */
  teleport(feet: Vec3, keepInputState = false): void {
    // 速度永远要清：它是"上一帧算出来的结果"，重放会重新积分。
    this.vx = 0
    this.vy = 0
    this.vz = 0
    if (!keepInputState) {
      // 复活/出生/换图：人物是"新的一具"，所有状态都要归零。
      this.sprinting = false
      this.sprintHold = 0
      this.sprintFade = 1
      this.sliding = false
      this.slideTime = 0
      this.slideCooldown = 0
      this.vaulting = false
      this.vaultTime = 0
      this.mantleCooldown = 0
      this.landingLag = 0
      this.fallSpeed = 0
      this.wallJumpCooldown = 0
      this.wallContactTimer = 0
      this.jumpCutDone = false
      this.airCap = 0
      this.prevCrouchHeld = false
      this.jumpBuffer = 0
      this.jumpCooldown = 0
      this.coyote = 0
      this.prevJumpHeld = false
      this.jumpLatch = false
    }
    this.body.setTranslation(
      {
        x: feet.x,
        y: feet.y + this.halfHeight + this.radius,
        z: feet.z,
      },
      true,
    )
  }

  /**
   * 预测回滚：按服务端快照恢复"动作姿态"。
   *
   * teleport(keepInputState=true) 只拨位置、保留动作状态 —— 这解决了"回滚
   * 打断滑铲"，但留下了另一半问题：**客户端的状态比服务端超前**（它已经
   * 处理了快照里还没确认的输入）。重放一旦从"超前的姿态"开始，就和当初
   * 那次推演不一致：滑铲的 slideTime 对不上、胶囊高矮对不上（蹲姿差 0.25m），
   * 于是重放出来的位置总是偏差几个厘米，每次快照又触发一次修正 ——
   * 表现就是局内滑铲"一卡一卡"、跳跃按下去先弹起来又被打回地面。
   *
   * 正确的做法是：回滚到服务端那一步的姿态，再重放未确认输入。姿态里
   * 只有这三个位在协议里（Sliding / Crouching / Sprinting），slideTime
   * 这类内部计时器没法同步，按"刚进滑铲"重建（只影响滑行的阻力曲线）。
   */
  syncAuthoritativePose(
    flags: { sliding: boolean; crouching: boolean; sprinting: boolean },
    /** 未确认输入的累计时长（秒）：slideTime 要倒退回服务端那一步。 */
    rewind = 0,
  ): void {
    const crouch = flags.sliding || flags.crouching
    if (crouch !== this.crouching) {
      this.crouching = crouch
      this.setCapsuleHalfHeight(crouch ? this.crouchHalfHeight : this.standHalfHeight)
    }
    this.sliding = flags.sliding
    // 不能归零：归零等于每次快照都把滑铲退回"低阻力爆发段"，客户端会比
    // 服务端滑得更远、更快，然后被反复修回去。按未确认输入的总时长倒推。
    this.slideTime = Math.max(0, this.slideTime - rewind)
    this.slideAir = 0
    this.sprinting = flags.sprinting
    if (flags.sprinting) this.sprintFade = 1
  }

  /**
   * 重放前清空"按键边沿"状态。
   *
   * 重放会从头再执行一遍未确认的输入，按下/松开的边沿必须回到"还没发生过"，
   * 否则重放里的那一次起跳会被上一次执行留下的 jumpLatch 吃掉 —— 玩家看到
   * 的就是"跳了一下又被拽回地面"。冷却也一起归零，否则重放出来的跳跃时刻
   * 会和当初那次推演差几帧。
   */
  resetInputEdges(): void {
    this.jumpLatch = false
    this.prevJumpHeld = false
    this.jumpBuffer = 0
    this.prevCrouchHeld = false
    this.jumpCooldown = 0
    this.wallJumpCooldown = 0
  }

  /** 用来让尸体不再阻挡子弹/射线。 */
  setColliderEnabled(enabled: boolean): void {
    this.collider.setEnabled(enabled)
  }

  /**
   * 推进一帧：算出能走的位移并提交给刚体，**但不 step 世界**。
   *
   * `world.step()` 由外层在每个 tick 末尾统一调用一次。如果每个角色各 step
   * 一次，物理时间就会被乘上玩家数量 —— 两个人的世界里重力变成三倍，
   * 而且这种 bug 只在多人同时在线时才显现。
   *
   * 提交用的是 `setNextKinematicTranslation`，要等下一次 `world.step()`
   * 才真正生效。所以调用顺序必须是：所有角色 step → 一次 world.step() →
   * 读取所有人的新位置。
   */
  step(world: World, input: PlayerInput, dt: number): void {
    const wasGrounded = this.grounded
    this.landingLag = Math.max(0, this.landingLag - dt)
    const wantsCrouch = (input.buttons & Buttons.Crouch) !== 0
    const ads = (input.buttons & Buttons.Ads) !== 0
    this.prevCrouchHeld = wantsCrouch
    this.slideCooldown = Math.max(0, this.slideCooldown - dt)
    this.wallJumpCooldown = Math.max(0, this.wallJumpCooldown - dt)
    this.wallContactTimer = Math.max(0, this.wallContactTimer - dt)

    // 翻越是一段脚本位移：期间不接受普通移动/跳跃输入，结束后自动落地。
    if (this.vaulting) {
      this.stepVault(dt)
      return
    }

    // 空中朝墙按住前进 → 自动翻沿：0.5~1.3m 的矮台直接撑上去，不让玩家
    // "跳向箱子被挡停再原地跳"。只在下落/顶点段生效，上升段交给普通跳跃
    // （否则跳跃才起跳就被翻越动作截断，看起来像跳不起来）。
    if (!this.grounded && !this.sliding && input.forward > 0.5) {
      if (this.vy <= VAULT_AIR_MAX_VY && this.mantleCooldown <= 0 && this.tryVault(world, input)) {
        this.mantleCooldown = 0.6
        return
      }
    }

    if (this.grounded && this.vy < 0) this.vy = GROUND_STICK_VY
    if (this.grounded) this.airCap = 0

    // ---- 跳跃窗口：只要一次按下，按住不会连跳 ----
    this.jumpCooldown = Math.max(0, this.jumpCooldown - dt)
    this.jumpBuffer = Math.max(0, this.jumpBuffer - dt)
    if (this.grounded) this.coyote = COYOTE_TIME
    else this.coyote = Math.max(0, this.coyote - dt)

    const jumpHeld = (input.buttons & Buttons.Jump) !== 0
    if (!jumpHeld) this.jumpLatch = false
    if (jumpHeld && !this.prevJumpHeld && !this.jumpLatch) this.jumpBuffer = JUMP_BUFFER
    this.prevJumpHeld = jumpHeld

    // ---- 蹬墙跳：空中按跳 + 贴着墙 → 沿法线弹开、切向速度保留 ----
    // 攀爬已移除：墙面玩法是"弹"不是"爬"。放在滑铲/地面逻辑之前——空中
    // 只有这一个跳跃入口，不能被 "wantsCrouch/落地" 这类地面条件吃掉。
    if (
      !this.grounded &&
      this.jumpBuffer > 0 &&
      this.wallJumpCooldown <= 0 &&
      this.tryWallJump(world, input)
    ) {
      return
    }

    // ---- 滑铲 ----
    const speedNow = Math.hypot(this.vx, this.vz)
    // 滑出高台边缘：连续离地 0.08s 以上才算"滑出去了"，保留速度交回空中
    // 控制（冷却清零，落地按住蹲就能续滑）。起滑那一帧的假离地不算。
    if (this.sliding) {
      this.slideAir = this.grounded ? 0 : this.slideAir + dt
      if (this.slideAir > 0.08) this.endSlide(false, 0)
    } else {
      this.slideAir = 0
    }
    // 按住蹲 + 速度够 → 滑铲。用"按住"而不是"按下瞬间"：滑铲跳落地时
    // 玩家通常一直按着蹲，那一刻不该要求重新点一下（Apex 的续滑就是按住续的）。
    if (
      !this.sliding &&
      this.grounded &&
      wantsCrouch &&
      this.landingLag <= 0 &&
      speedNow >= SLIDE_MIN_SPEED_TO_START &&
      this.slideCooldown <= 0
    ) {
      this.beginSlide(input, speedNow)
    }
    if (this.sliding) {
      // 松开蹲、超时、或速度掉到退出阈值以下，都结束滑铲。
      // 只有"主动早松蹲"算取消，给一小口速度奖励；超时/掉速是自然结束。
      const cancelled =
        !wantsCrouch && this.slideTime < SLIDE_DURATION && speedNow > SLIDE_EXIT_SPEED
      if (!wantsCrouch || this.slideTime > SLIDE_DURATION || speedNow < SLIDE_EXIT_SPEED) {
        this.endSlide(cancelled)
      }
    }

    // 冲刺是状态而不是一次性判定：必须有 0.05s 按住延迟与"前向意图"。
    // 这样倒退/横移不会意外冲刺，抬枪或蹲下会立刻退出。
    const rawInput = Math.hypot(input.forward, input.right)
    const forwardIntent = rawInput > 1e-4 ? input.forward / rawInput : 0
    const wantSprint =
      !this.sliding &&
      (input.buttons & Buttons.Sprint) !== 0 &&
      rawInput > 0.45 &&
      forwardIntent > SPRINT_FORWARD_DOT &&
      !wantsCrouch &&
      !ads &&
      this.landingLag <= 0 &&
      (this.grounded || this.sprinting)
    if (wantSprint) {
      this.sprintHold += dt
      if (this.sprintHold >= SPRINT_START_DELAY) {
        this.sprinting = true
        this.sprintFade = 1
      }
    } else if (
      // 只松开 Shift、但仍按住前进：不要瞬间掉回步行，让冲刺速度在
      // SPRINT_FADE_TIME 内平滑回落到步行。蹲下/开镜/停手仍然立刻断。
      this.sprinting &&
      (input.buttons & Buttons.Sprint) === 0 &&
      rawInput > 0.45 &&
      forwardIntent > SPRINT_FORWARD_DOT &&
      !wantsCrouch &&
      !ads &&
      !this.sliding
    ) {
      this.sprintHold = 0
      this.sprintFade = Math.max(0, this.sprintFade - dt / SPRINT_FADE_TIME)
      if (this.sprintFade <= 0) this.sprinting = false
    } else {
      this.sprintHold = 0
      this.sprinting = false
      this.sprintFade = 1
    }

    if (this.sliding) {
      this.stepSlide(input, dt)
    } else {
      const state: MoveState = {
        vx: this.vx,
        vy: this.vy,
        vz: this.vz,
        grounded: this.grounded,
        sprinting: this.sprinting,
        sprintFade: this.sprintFade,
        airCap: this.airCap > 0 ? this.airCap : undefined,
      }
      const move = computeMoveVelocity(input, state, dt, ads)
      this.vx = move.vx
      this.vz = move.vz
    }

    // 滑铲期间强制蹲姿胶囊；其余时间按蹲键正常升降。
    if (this.sliding) {
      if (!this.crouching) {
        this.setCapsuleHalfHeight(this.crouchHalfHeight)
        this.crouching = true
      }
    } else {
      this.applyCrouch(world, wantsCrouch)
    }

    // ---- 空中攀沿冷却 ----
    // 触发已经前移到"翻沿先于抓墙"的空部门口（见 step 开头）；这里只剩
    // 冷却计时。旧的原地重试块删掉了：它在抓墙判定之后才跑，永远轮不到
    // 执行，白白每 tick 多打三条射线。
    this.mantleCooldown = Math.max(0, this.mantleCooldown - dt)

    // ---- 起跳：蹲着/滑铲先站起，头顶被挡就不跳 ----
    let jumpedThisTick = false
    if (!this.vaulting && !this.jumpLatch && this.jumpBuffer > 0 && this.jumpCooldown <= 0 && (this.grounded || this.coyote > 0)) {
      let canJump = true
      if (this.crouching) {
        if (this.canStandUp(world)) {
          this.setCapsuleHalfHeight(this.standHalfHeight)
          this.crouching = false
        } else {
          canJump = false
        }
      }
      // 跳向 0.5~1.3m 的台面时优先翻越：不再"撞墙再原地起跳"，而是撑上去。
      if (canJump && !this.sliding && !wantsCrouch && this.tryVault(world, input)) {
        this.jumpBuffer = 0
        this.jumpCooldown = JUMP_COOLDOWN
        this.coyote = 0
        this.jumpLatch = true
        jumpedThisTick = true
        canJump = false
      }
      if (canJump) {
        const slideJump = this.sliding
        if (slideJump) {
          // 滑铲跳：带着滑行速度起跳，这是整套身法的节奏核心。
          // 速度封顶 SLIDE_ENTRY_SPEED（空中不会放大动量，见 sim.ts）；
          // 下限给 SLIDE_MIN_ENTRY，避免"滑到尾速只剩 2.6 跳一下"变得没有意义。
          const sp = Math.hypot(this.vx, this.vz)
          const carry = Math.max(SLIDE_MIN_ENTRY, Math.min(SLIDE_ENTRY_SPEED, sp))
          if (sp > 1e-4) {
            this.vx *= carry / sp
            this.vz *= carry / sp
          }
          this.sliding = false
          this.slideTime = 0
          // 短冷却：落地按住蹲就能续滑（Apex 的 slide-hop 就是这样连的）。
          this.slideCooldown = SLIDE_HOP_COOLDOWN
        }
        this.vy = JUMP_SPEED * (slideJump ? SLIDE_JUMP_UP_MULT : 1)
        // 离地定格：空中转向的目标速率就按这一跳的离地速度算。
        this.airCap = Math.max(this.airCap, Math.hypot(this.vx, this.vz))
        this.jumpCutDone = false
        this.jumpBuffer = 0
        this.jumpCooldown = JUMP_COOLDOWN
        this.coyote = 0
        this.grounded = false
        this.jumpLatch = true
        jumpedThisTick = true
      }
    }

    // 可变跳跃高度：还在上升段就松手 → 把剩余垂直速度切掉一半。
    // 按住跳满 0.60m、点一下只抬 0.35m —— 上箱子/翻窗时这一下差别很大。
    if (
      !jumpedThisTick &&
      !this.grounded &&
      !this.jumpCutDone &&
      !jumpHeld &&
      this.vy > JUMP_CUT_MIN_VY
    ) {
      this.vy *= JUMP_CUT_FACTOR
      this.jumpCutDone = true
    }

    if (!jumpedThisTick) {
      if (this.grounded && this.vy <= 0) {
        // 站定/滑铲：不再累积重力，避免毫米级穿透逐帧累积（见 GROUND_STICK_VY）。
        this.vy = 0
      } else {
        // 垂直速度单独推：跳跃是瞬时赋值，之后交给重力。
        this.vy += GRAVITY * dt
        if (this.vy < -TERMINAL_SPEED) this.vy = -TERMINAL_SPEED
      }
    }

    const desired = {
      x: this.vx * dt,
      y: this.vy * dt,
      z: this.vz * dt,
    }

    this.controller.computeColliderMovement(this.collider, desired)
    const moved = this.controller.computedMovement()
    this.grounded = this.controller.computedGrounded()

    // 记下"刚刚撞到垂直墙面"的法线：蹬墙跳的兜底判定。射线只在按跳那一帧
    // 打，撞墙这一帧的法线更可靠（玩家可能根本没按方向键、只是被墙擦到）。
    if (!this.grounded) {
      const count = this.controller.numComputedCollisions()
      for (let i = 0; i < count; i++) {
        const collision = this.controller.computedCollision(i)
        if (!collision) continue
        // normal1 = 障碍物表面的外法线，天然指向玩家、背离墙面。
        const n = collision.normal1
        const horiz = Math.hypot(n.x, n.z)
        if (horiz < 0.55 || Math.abs(n.y) > 0.55) continue
        this.wallNormalX = n.x / horiz
        this.wallNormalZ = n.z / horiz
        this.wallContactTimer = WALL_CONTACT_WINDOW
        break
      }
    }

    // 硬着陆：记下离地期间的最大下落速度，落地那一下决定要不要缓冲。
    if (!wasGrounded && this.grounded) {
      if (this.fallSpeed > 8) this.landingLag = 0.16
      this.fallSpeed = 0
    } else if (!this.grounded) {
      this.fallSpeed = Math.max(this.fallSpeed, -this.vy)
    }

    const t = this.body.translation()
    this.body.setNextKinematicTranslation({
      x: t.x + moved.x,
      y: t.y + moved.y,
      z: t.z + moved.z,
    })

    // 速度要跟实际位移对齐：撞墙后那个朝墙的速度分量必须归零，
    // 否则下一帧会继续往外顶、再被挡住，表现为贴着墙持续抖动。
    this.vx = dt > 0 ? moved.x / dt : 0
    this.vz = dt > 0 ? moved.z / dt : 0
    if (this.grounded && this.vy < 0) this.vy = GROUND_STICK_VY
  }

  /** 进入滑铲：方向取当前速度（速度太低时取输入方向），速度给一次爆发。 */
  private beginSlide(input: PlayerInput, currentSpeed: number): void {
    let dx = this.vx
    let dz = this.vz
    let length = Math.hypot(dx, dz)
    if (length < 0.4) {
      const fwd = yawToForward(input.yaw)
      const right = yawToRight(input.yaw)
      dx = fwd.x * input.forward + right.x * input.right
      dz = fwd.z * input.forward + right.z * input.right
      length = Math.hypot(dx, dz)
    }
    if (length < 1e-4) return

    dx /= length
    dz /= length
    // 入场爆发：冲刺 7.01 × 1.32 ≈ 9.25（被 SLIDE_ENTRY_SPEED 封顶）。
    // 从高速落地续滑时不会被"再放大"，因为档位本来就顶着上限。
    const target = Math.max(SLIDE_MIN_ENTRY, Math.min(SLIDE_ENTRY_SPEED, currentSpeed * SLIDE_ENTRY_MULT))
    this.vx = dx * target
    this.vz = dz * target
    this.sliding = true
    this.slideTime = 0
    this.slideDirX = dx
    this.slideDirZ = dz
    this.sprinting = false
    this.sprintHold = 0
    if (!this.crouching) {
      this.setCapsuleHalfHeight(this.crouchHalfHeight)
      this.crouching = true
    }
  }

  /**
   * 滑铲积分：只保留横向转向权限，速度指数衰减 + 线性制动。
   * 转向按"输入在滑行方向右侧的分量"施加，所以能拐弯但不能原地掉头。
   */
  private stepSlide(input: PlayerInput, dt: number): void {
    this.slideTime += dt
    let speed = Math.hypot(this.vx, this.vz)
    // 撞墙/被怪顶住：上一帧的实际位移被吃掉，速度归零。
    //
    // 这里必须**先**判退出再返回。早先写成 `if (speed < 1e-5) return`，
    // 结果是贴墙滑铲时 slideTime 一直在涨、exit 判定却永远走不到 ——
    // sliding 卡在 true：按着蹲又不能站起、不能冲刺、不能重新滑，只能
    // 松开蹲键自救。玩家描述为"滑铲完了人卡在那儿"。
    if (speed < SLIDE_EXIT_SPEED) {
      this.endSlide()
      return
    }

    let dx = this.vx / speed
    let dz = this.vz / speed
    const fwd = yawToForward(input.yaw)
    const right = yawToRight(input.yaw)
    let wx = fwd.x * input.forward + right.x * input.right
    let wz = fwd.z * input.forward + right.z * input.right
    const wishLen = Math.hypot(wx, wz)
    if (wishLen > 0.05) {
      wx /= wishLen
      wz /= wishLen
      const lateral = wx * -dz + wz * dx
      const steer = lateral * SLIDE_STEER * dt
      const nx = dx - dz * steer
      const nz = dz + dx * steer
      const len = Math.hypot(nx, nz) || 1
      dx = nx / len
      dz = nz / len
    }

    // 两段阻力：前 0.22s 保住入场爆发，之后才开始刹车。
    const boosting = this.slideTime < SLIDE_BOOST_TIME
    speed = speed * Math.exp(-(boosting ? SLIDE_DRAG_LOW : SLIDE_DRAG) * dt)
    if (!boosting) speed -= SLIDE_BRAKE * dt
    if (speed < 0) speed = 0
    this.vx = dx * speed
    this.vz = dz * speed
    this.slideDirX = dx
    this.slideDirZ = dz

    if (this.slideTime > SLIDE_DURATION) this.endSlide()
  }

  /**
   * 结束滑铲。
   *
   * `cancelled` = 玩家主动松开蹲键（而不是超时/掉速自然结束）。取消时补
   * 一口速度：早松蹲的回报是"站起来还能跑"，而不是白白浪费一次滑铲。
   * 上限仍是入场速度，不能靠反复滑铲叠加速度。
   */
  private endSlide(cancelled = false, cooldown = SLIDE_COOLDOWN): void {
    if (cancelled) {
      const speed = Math.hypot(this.vx, this.vz)
      if (speed > 1e-4) {
        const target = Math.min(SLIDE_ENTRY_SPEED, speed + SLIDE_CANCEL_BOOST)
        const k = target / speed
        this.vx *= k
        this.vz *= k
      }
    }
    this.sliding = false
    this.slideTime = 0
    this.slideCooldown = cooldown
  }

  /**
   * 跳向 0.5~1.3m 的台面时，把它变成一次翻越。
   *
   * 判定用两条射线：胸口朝前一条找障碍，障碍上方朝下一条找台面高度。
   * 台面之上再打一条向上的射线确认胶囊放得下 —— 只高 0.2m 的檐口不是
   * "能翻过去的台子"，钻进去只会卡在半空。
   *
   * 落点探测沿射线方向打**三个深度**（0.18 / 0.5 / 0.85m）：
   * 只打固定 0.28m 时，薄墙（0.3m）刚好落在墙顶之外、厚墙（0.4~0.8m，
   * 比如教堂的石墙）却落在墙体内部 —— 从盒内往下的射线打到的是盒底，
   * 算出来的台面高度是负的，翻越直接失败。结果就是厚墙永远翻不上去，
   * 只能抓着墙皮往上爬（爬墙过度的另一个来源）。三个深度逐个试，
   * 哪个落在真实顶面上用哪个。
   */
  private tryVault(world: World, input: PlayerInput): boolean {
    if (input.forward < 0.35) return false
    const feet = this.feet
    const fwd = yawToForward(input.yaw)
    const origin = { x: feet.x, y: feet.y + 0.55, z: feet.z }
    const dir = { x: fwd.x, y: 0, z: fwd.z }
    const hit = world.castRay(
      new Ray(origin, dir),
      VAULT_REACH + this.radius,
      true,
      undefined,
      undefined,
      this.collider,
    )
    if (!hit) return false

    const probeTop = feet.y + VAULT_MAX_HEIGHT + 1.3
    const probeDepth = VAULT_MAX_HEIGHT + 1.5
    for (const depth of VAULT_LAND_OFFSETS) {
      const hx = feet.x + fwd.x * (hit.timeOfImpact + depth)
      const hz = feet.z + fwd.z * (hit.timeOfImpact + depth)
      const down = world.castRay(
        new Ray({ x: hx, y: probeTop, z: hz }, { x: 0, y: -1, z: 0 }),
        probeDepth,
        true,
        undefined,
        undefined,
        this.collider,
      )
      if (!down) continue
      const topY = probeTop - down.timeOfImpact
      const height = topY - feet.y
      if (height < VAULT_MIN_HEIGHT || height > VAULT_MAX_HEIGHT) continue

      // 台面之上必须有容纳胶囊的空间（顶部横梁、屋檐会在这里被挡下）。
      const up = world.castRay(
        new Ray({ x: hx, y: topY + 0.06, z: hz }, { x: 0, y: 1, z: 0 }),
        this.standHalfHeight * 2 + this.radius * 2 + 0.35,
        true,
        undefined,
        undefined,
        this.collider,
      )
      if (up) continue

      this.vaulting = true
      this.vaultTime = 0
      this.vaultDirX = fwd.x
      this.vaultDirZ = fwd.z
      this.vaultFromY = feet.y
      this.vaultToY = topY + 0.02
      this.vaultProgressY = 0
      this.sliding = false
      this.slideTime = 0
      this.vy = 0
      // 保留入场动量：冲刺/滑铲跳接翻越时按 85% 带过去，不再被脚本速度
      // 改写成 4.2 —— 那会让"跳一下卡一下"。仍封顶，不放大动量。
      const carry = Math.hypot(this.vx, this.vz)
      const speed = Math.min(VAULT_SPEED_MAX, Math.max(VAULT_SPEED, carry * 0.85))
      this.vaultSpeed = speed
      this.vx = fwd.x * speed
      this.vz = fwd.z * speed
      if (this.crouching) {
        this.setCapsuleHalfHeight(this.standHalfHeight)
        this.crouching = false
      }
      return true
    }
    return false
  }

  /**
   * 翻越积分：先抬后推。
   *
   * 竖直方向用 1.35 倍的缓动提前到位，再让水平速度把身体带过去 —— 如果
   * 两者同步，胶囊会在台面边缘被挡住，表现为"贴着台子原地耸动"。
   */
  private stepVault(dt: number): void {
    this.vaultTime += dt
    const t = Math.min(1, this.vaultTime / VAULT_TIME)
    const ease = Math.min(1, t * t * (3 - 2 * t) * 1.35)
    const targetY = this.vaultFromY + (this.vaultToY - this.vaultFromY) * ease
    const feet = this.feet
    const stepY = targetY - feet.y

    this.controller.computeColliderMovement(this.collider, {
      x: this.vaultDirX * this.vaultSpeed * dt,
      y: stepY,
      z: this.vaultDirZ * this.vaultSpeed * dt,
    })
    const moved = this.controller.computedMovement()
    this.grounded = this.controller.computedGrounded()
    const tr = this.body.translation()
    this.body.setNextKinematicTranslation({
      x: tr.x + moved.x,
      y: tr.y + moved.y,
      z: tr.z + moved.z,
    })
    this.vx = dt > 0 ? moved.x / dt : 0
    this.vz = dt > 0 ? moved.z / dt : 0
    this.vy = 0

    if (t >= 1) {
      this.vaulting = false
      this.vaultTime = 0
      this.vy = 0
    }
  }

  /**
   * 蹬墙跳：空中贴着墙按跳 → 沿墙面法线弹开，切向动量保留。
   *
   * 和旧的"抓墙-向上爬"是两种哲学：
   * - 爬墙：动量清零 → 向上挪 1.3m → 掉下来，慢、粘、不可连；
   * - 蹬墙：切向速度原样带走（沿墙跑多快，弹出去就多快），法线方向补
   *   WALL_JUMP_PUSH 的推力，垂直给 WALL_JUMP_UP。两墙之间能连跳，
   *   滑铲跳带 9m/s 撞墙再蹬 → 9.6m/s 的弹射，这就是身法。
   *
   * 判定顺序：先信上一帧的碰撞法线（0.12s 内有效），再用四条射线兜底
   * —— 起跳瞬间机体可能已被控制器推开几厘米，射线保证"擦着墙按跳"
   * 也算数。
   */
  private tryWallJump(world: World, input: PlayerInput): boolean {
    const normal = this.findWallNormal(world, input)
    if (!normal) return false

    const nx = normal.x
    const nz = normal.z
    // 切向：去掉朝墙里的速度分量（into < 0），沿墙的分量原样保留。
    const into = this.vx * nx + this.vz * nz
    let vx = this.vx - nx * Math.min(into, 0)
    let vz = this.vz - nz * Math.min(into, 0)
    // 沿法线弹出去。
    vx += nx * WALL_JUMP_PUSH
    vz += nz * WALL_JUMP_PUSH

    // 封顶：不让"贴墙反复蹬"变成速度放大器。
    const speed = Math.hypot(vx, vz)
    if (speed > WALL_JUMP_MAX_SPEED) {
      const k = WALL_JUMP_MAX_SPEED / speed
      vx *= k
      vz *= k
    }

    this.vx = vx
    this.vz = vz
    this.vy = WALL_JUMP_UP
    this.grounded = false
    this.sliding = false
    this.jumpBuffer = 0
    this.jumpLatch = true
    // 蹬墙后重新定格空气上限：弹射出来的速度就是新的"动量预算"。
    this.airCap = Math.hypot(vx, vz)
    // 蹬墙跳不吃"松键切断"：这是一次固定力度的弹射，不是可以短按的可变跳。
    // 否则点一下跳就只弹 0.2m 高，两墙之间根本连不起来。
    this.jumpCutDone = true
    this.wallJumpCooldown = WALL_JUMP_COOLDOWN
    this.wallContactTimer = 0
    if (this.crouching && this.canStandUp(world)) {
      this.setCapsuleHalfHeight(this.standHalfHeight)
      this.crouching = false
    }
    return true
  }

  /** 找身边的垂直墙面：先信最近的碰撞法线，再用四条射线兜底。 */
  private findWallNormal(world: World, input: PlayerInput): { x: number; z: number } | null {
    if (this.wallContactTimer > 0) return { x: this.wallNormalX, z: this.wallNormalZ }
    const feet = this.feet
    const y = feet.y + 1.0
    const fwd = yawToForward(input.yaw)
    const right = yawToRight(input.yaw)
    const dirs: { x: number; z: number }[] = [fwd, { x: -fwd.x, z: -fwd.z }, right, { x: -right.x, z: -right.z }]
    // 速度方向也算一条：贴着墙横飞时最可能朝那边。
    const sp = Math.hypot(this.vx, this.vz)
    if (sp > 0.5) dirs.push({ x: this.vx / sp, z: this.vz / sp })

    const reach = this.radius + WALL_REACH
    let best: { x: number; z: number } | null = null
    let bestImpact = Infinity
    for (const dir of dirs) {
      const hit = world.castRayAndGetNormal(
        new Ray({ x: feet.x, y, z: feet.z }, { x: dir.x, y: 0, z: dir.z }),
        reach,
        true,
        undefined,
        undefined,
        this.collider,
      )
      if (!hit) continue
      const n = hit.normal
      const horiz = Math.hypot(n.x, n.z)
      // 只认竖墙：地面/斜坡/台阶不是蹬墙的载体。
      if (horiz < 0.55 || Math.abs(n.y) > 0.55) continue
      if (hit.timeOfImpact >= bestImpact) continue
      bestImpact = hit.timeOfImpact
      best = { x: n.x / horiz, z: n.z / horiz }
    }
    return best
  }

  private applyCrouch(world: World, wantsCrouch: boolean): void {
    if (wantsCrouch === this.crouching) return

    if (wantsCrouch) {
      // 蹲下：胶囊变短，中心要同步下移，否则脚会离地。
      this.setCapsuleHalfHeight(this.crouchHalfHeight)
      this.crouching = true
      return
    }

    // 站起来之前先检查头顶有没有东西，避免卡进天花板。
    if (this.canStandUp(world)) {
      this.setCapsuleHalfHeight(this.standHalfHeight)
      this.crouching = false
    }
  }

  private canStandUp(world: World): boolean {
    const extra = this.standHalfHeight - this.crouchHalfHeight
    const t = this.body.translation()
    // 用一颗略小的圆柱近似站立后的胶囊上部空间；只要不与任何东西重叠即可。
    const probe = new Capsule(extra, this.radius * 0.9)
    const hit = world.intersectionWithShape(
      { x: t.x, y: t.y + this.crouchHalfHeight + this.radius + extra, z: t.z },
      { x: 0, y: 0, z: 0, w: 1 },
      probe,
      undefined,
      undefined,
      this.collider,
    )
    return hit === null
  }

  private setCapsuleHalfHeight(halfHeight: number): void {
    const delta = this.halfHeight - halfHeight
    this.halfHeight = halfHeight
    this.collider.setHalfHeight(halfHeight)
    const t = this.body.translation()
    // 保持脚底不动：胶囊变短时中心下移同样的量。
    this.body.setTranslation({ x: t.x, y: t.y - delta, z: t.z }, true)
  }
}

/** 由角色状态生成快照里的状态位。 */
export function stateFlagsOf(c: {
  grounded: boolean
  crouching: boolean
  ads: boolean
  alive: boolean
  reloading: boolean
  /** 切枪动作未完成。可选：不关心切枪的调用方（HUD、回放）不必传。 */
  switching?: boolean
  /** 滑铲中。可选：旧调用方不传时保持原行为。 */
  sliding?: boolean
  /** 翻越中。可选：旧调用方不传时保持原行为。 */
  vaulting?: boolean
  /** 攀爬中。可选：旧调用方不传时保持原行为。 */
  climbing?: boolean
  /** 倒地等待救援。可选：旧调用方不传时保持原行为。 */
  downed?: boolean
  /** 只用于音频的量化实体。可选：正常快照不传。 */
  audioOnly?: boolean
  /** 冲刺中。可选：旧调用方不传时保持原行为。 */
  sprinting?: boolean
  /** 正在移动（水平速度 > 0.35m/s）。可选。 */
  moving?: boolean
}): number {
  let f = 0
  if (c.grounded) f |= StateFlags.Grounded
  if (c.crouching) f |= StateFlags.Crouching
  if (c.ads) f |= StateFlags.Ads
  if (c.alive) f |= StateFlags.Alive
  if (c.reloading) f |= StateFlags.Reloading
  if (c.switching) f |= StateFlags.Switching
  if (c.sliding) f |= StateFlags.Sliding
  if (c.vaulting) f |= StateFlags.Vaulting
  if (c.climbing) f |= StateFlags.Climbing
  if (c.downed) f |= StateFlags.Downed
  if (c.audioOnly) f |= StateFlags.AudioOnly
  if (c.sprinting) f |= StateFlags.Sprinting
  if (c.moving) f |= StateFlags.Moving
  return f
}

export const INITIAL_HEALTH = MAX_HEALTH
