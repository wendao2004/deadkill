/**
 * 键鼠输入 → 每帧一个 PlayerInput。
 *
 * 三个约定，都是射击游戏手感的基础：
 *
 * 1. **鼠标位移累积到下一帧消费**，而不是在 mousemove 里直接转相机。
 *    mousemove 的频率跟着鼠标回报率走（125~1000Hz），而相机每帧只该转一次；
 *    在事件里直接转会让高回报率鼠标的灵敏度比低回报率的高一倍。
 * 2. **视角按"角度"累积，不按像素**、且不设上限地 wrap 到 [-π, π]。
 *    时间长了浮点数会掉精度（尤其是连续加几万次），位置诡异。
 * 3. **开火是"按下的瞬间"也算一次**。只按 `buttons` 的当前状态发的话，
 *    一次短促点击可能落在两帧之间，被完全丢掉。
 */

import { Buttons, clamp, wrapAngle } from '@dk/shared'

import { DEFAULT_KEYMAP, DEFAULT_SETTINGS, type Action, type Keymap, type MenuSettings } from './settings.ts'
import { edgePanAxes } from './look-pan.ts'

/** 每像素转动多少弧度。1200 DPI 的鼠标横穿屏幕约 0.6π，接近常见射击游戏。 */
const RADIANS_PER_PIXEL = 0.0022
const PITCH_LIMIT = Math.PI / 2 - 0.02

/** 指针锁生效后这段时间内的鼠标按下不算开火（吞掉"点画面拿锁定"的那一下）。 */
const FIRE_GRACE_MS = 250

/** 指针锁生效后多久内丢弃鼠标位移（与上面那个手势窗口同源，理由见 handleMouseMove）。 */
const LOOK_GRACE_MS = 250

/** 单次 mousemove 的位移上限（像素）。真人甩鼠标 60fps 下一帧也就 70px 左右。 */
const MAX_LOOK_DELTA = 160

/**
 * 指针锁请求失败后的重试冷却（毫秒）。
 *
 * Chrome 在锁被释放后的一小段时间内会拒绝新的锁请求（Esc 退出尤其明显）。
 * 玩家"鼠标甩出画面 → 立刻点回来"几乎必然命中这个窗口，旧实现把这一次
 * 拒绝当成"环境不支持"，从此永久降级成无锁转向 —— 这就是
 * "视角固定在一个活动区间、无法转向"的根源。这个冷却只负责别连点，
 * 不代表弃权：过了冷却，点击仍然可以重新拿回锁。
 */
const LOCK_RETRY_MS = 1400
/**
 * 自动重试锁定的失败上限。连续失败说明环境真的锁不上（iframe 权限策略等），
 * 继续每次点击都试只会白白吞掉玩家的一发子弹 —— 此时转为纯降级转向，
 * 仍保留"继续游戏"这类显式入口可以强制再试。
 */
const MAX_LOCK_FAILURES = 3
/**
 * 同一次拒绝的"双路径"去重窗口（毫秒）。
 *
 * 浏览器拒绝时会同时 reject Promise 与派发 pointerlockerror，两者只差
 * 几毫秒，都算一次即可；但窗口不能开大 —— 玩家隔 100~200ms 连点两次是
 * 两次真实失败，吞掉第二次会让"连续失败上限"永远到不了，退避形同虚设。
 */
const LOCK_FAIL_DEDUPE_MS = 20

/**
 * 武器槽位号。
 *
 * 与 shared 的 `DEFAULT_SLOT_ORDER` 同序（0 主武器 / 1 副武器 / 2 近战），
 * 但输入层**不查表**：哪个槽装哪把枪由服务端说了算，这里只管"玩家想切到几号槽"，
 * 具体切哪把枪是 game.ts 拿快照里的 slot 去对。
 */
export const SLOT_PRIMARY = 0
export const SLOT_SECONDARY = 1
export const SLOT_MELEE = 2
/** 循环切枪（Q 与滚轮共用）：-1 下一把、-2 上一把。负数是刻意的 —— 它不是槽位号。 */
export const SLOT_CYCLE_FORWARD = -1
export const SLOT_CYCLE_BACK = -2

export class InputController {
  yaw = 0
  pitch = 0
  private keys = new Set<string>()
  private accumX = 0
  private accumY = 0
  private fireQueued = false
  private reloadQueued = false
  private jumpQueued = false
  /** 待消费的切枪请求，语义见 takeSlotRequest()。 */
  private slotQueued: number | null = null
  private locked = false
  /**
   * 指针锁不可用/被拒绝时的降级：不锁指针，鼠标在画布上移动即转向。
   *
   * 浏览器/iframe 可能直接没有 Pointer Lock API，或者有 API 但请求被拒绝
   * （sandbox、权限策略、某些远程桌面）。这种情况下拒绝进游戏是最差的选择；
   * 有键盘就能移动，转向退化成"移动鼠标"，仍然可玩。
   */
  private fallback = false
  /** 非锁定模式下的 client 坐标差，避免部分设备 movementX 恒为 0。 */
  private lastX = 0
  private lastY = 0
  private hasLast = false
  /** 指针锁生效的时刻（ms）。用来吞掉「请求锁的那一下点击」变成的开火。 */
  private lockAt = 0
  /** 是否成功拿到过指针锁。只有成功过，才值得在降级时自动重试锁定。 */
  private everLocked = false
  /** 连续失败的锁定尝试次数；见 MAX_LOCK_FAILURES。 */
  private lockFailures = 0
  /** 早于这个时刻不再自动请求锁（避开浏览器的 lock 冷却）。 */
  private lockRetryAt = 0
  /** 最近一次记录锁定失败的时刻，用来给两条失败路径去重（见 onLockRefused）。 */
  private lastLockFailAt = 0
  /** 降级模式下指针在画布内的最近位置（client 坐标），供边缘持续转向。 */
  private pointerX = 0
  private pointerY = 0
  private pointerInside = false
  /** 供 HUD 显示的最近一次按键状态（疾跑/蹲下提示用）。 */
  sprinting = false
  crouching = false
  ads = false
  /**
   * 当前手持近战：右键不再是开镜，而是重刀。
   *
   * 协议不改：刀上右键仍然发 Ads 位，服务端按"刀 + Ads = 重刀"解释。
   * 这样不用新增输入位，也不必动输入包的位宽。
   */
  meleeMode = false
  /**
   * 玩家设置。默认一份拷贝而不是引用 DEFAULT_SETTINGS —— 否则任何一次
   * 就地修改都会污染"出厂默认"，而设置面板的"恢复默认"按钮靠它。
   */
  private settings: MenuSettings = { ...DEFAULT_SETTINGS }
  /** 当前键位表。默认一份拷贝，设置页改键后 applySettings 整份替换。 */
  private keymap: Keymap = { ...DEFAULT_KEYMAP }
  /** 键位表的反查集合：keydown 时决定要不要 preventDefault，避免每次 Object.values。 */
  private keymapCodes = new Set<string>(Object.values(DEFAULT_KEYMAP))

  constructor(
    private readonly target: HTMLElement,
    private readonly onLockChange?: (locked: boolean) => void,
    private readonly onLookMode?: (mode: 'locked' | 'fallback' | 'idle') => void,
  ) {
    window.addEventListener('keydown', this.handleKeyDown)
    window.addEventListener('keyup', this.handleKeyUp)
    window.addEventListener('mousemove', this.handleMouseMove)
    window.addEventListener('mousedown', this.handleMouseDown)
    window.addEventListener('mouseup', this.handleMouseUp)
    window.addEventListener('wheel', this.handleWheel, { passive: false })
    window.addEventListener('blur', this.handleBlur)
    document.addEventListener('pointerlockchange', this.handlePointerLock)
    document.addEventListener('pointerlockerror', this.handlePointerLockError)
    target.addEventListener('click', this.handleCanvasClick)
    target.addEventListener('mouseleave', this.handleMouseLeave)
    // 非锁定模式下右键是开镜/重刀，不能让浏览器弹出上下文菜单。
    target.addEventListener('contextmenu', this.handleContextMenu)
    if (typeof this.target.requestPointerLock !== 'function') {
      this.setFallbackLook(true)
    }
  }

  get pointerLocked(): boolean {
    return this.locked
  }

  /** 是否在使用"无指针锁"的降级转向。 */
  get fallbackLook(): boolean {
    return this.fallback
  }

  /** 降级态下还值得自动重试锁定吗（环境支持过、且没连续失败太多次）。 */
  get canRelock(): boolean {
    return this.everLocked && this.lockFailures < MAX_LOCK_FAILURES
  }

  /**
   * 请求指针锁定。
   *
   * 必须在真实用户手势里调用（点击/按键）。返回是否真的发起了请求。
   * `force` 用于"继续游戏"这类明确动作：无视冷却与失败计数再试一次，
   * 因为这时玩家刚刚点过按钮，手势是新鲜的。
   */
  requestLock(force = false): boolean {
    if (typeof this.target.requestPointerLock !== 'function') {
      this.setFallbackLook(true)
      return false
    }
    if (this.locked) return false
    const now = performance.now()
    if (force) {
      this.lockFailures = 0
    } else {
      if (this.lockFailures >= MAX_LOCK_FAILURES) return false
      if (now < this.lockRetryAt) return false
    }
    this.lockRetryAt = now + LOCK_RETRY_MS
    try {
      const result = this.target.requestPointerLock() as unknown as Promise<void> | undefined
      // Chrome 113+ 返回 Promise，被拒绝时会 reject；不接住会变成
      // unhandled rejection。pointerlockerror 事件仍会到，两条路径都兜住。
      if (result && typeof result.catch === 'function') {
        void result.catch(() => this.onLockRefused())
      }
    } catch {
      this.onLockRefused()
      return false
    }
    return true
  }

  /**
   * 锁定被拒：记一次失败、退避，并转入降级转向。
   *
   * Chrome 拒绝时会同时 reject Promise 与派发 pointerlockerror 事件，两条
   * 路径都会走到这里；LOCK_FAIL_DEDUPE_MS 内只记一次，否则一次失败被算成
   * 两次、重试上限会提前耗尽（表现为"点了两下就再也不试了"）。
   */
  private onLockRefused(): void {
    const now = performance.now()
    if (now - this.lastLockFailAt > LOCK_FAIL_DEDUPE_MS) {
      this.lockFailures += 1
      this.lastLockFailAt = now
      this.lockRetryAt = now + LOCK_RETRY_MS * Math.min(this.lockFailures, MAX_LOCK_FAILURES)
    }
    this.setFallbackLook(true)
  }

  /**
   * 降级转向的"边缘持续转向"：每渲染帧调一次。
   *
   * 没有指针锁时，鼠标在屏幕内的坐标是有边界的 —— 光标顶到屏幕边就再也
   * 给不出位移，视角便"固定在一个活动区间"。这里在指针进入画布边缘带时
   * 持续累加位移，鼠标贴边就能一直转（可转满 360°）。
   */
  tickLook(dt: number): void {
    if (!this.fallback || !this.pointerInside) return
    const rect = this.target.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const nx = (this.pointerX - rect.left) / rect.width
    const ny = (this.pointerY - rect.top) / rect.height
    // 指针已经出了画布（mouseleave 可能没到，比如直接拖出浏览器窗口）：
    // 立刻停转，绝不能在外面继续自转。
    if (nx < 0 || nx > 1 || ny < 0 || ny > 1) {
      this.pointerInside = false
      return
    }
    const pan = edgePanAxes(nx, ny, dt)
    this.accumX += pan.x
    this.accumY += pan.y
  }

  /**
   * 开启/关闭降级转向。API 缺失、请求被拒绝时自动调用；也可以由外层显式指定。
   * 关闭时恢复系统光标。
   */
  setFallbackLook(enabled: boolean): void {
    if (this.fallback === enabled) return
    this.fallback = enabled
    this.hasLast = false
    this.pointerInside = false
    // 降级转向靠光标位置，光标必须是看得见的：藏起来玩家既不知道鼠标在哪，
    // 也理解不了"往边缘推会一直转"。锁定态由浏览器自己藏光标。
    this.target.style.cursor = enabled ? 'crosshair' : ''
    if (enabled) {
      this.locked = false
      this.handleBlur()
    }
    this.onLookMode?.(enabled ? 'fallback' : this.locked ? 'locked' : 'idle')
  }

  dispose(): void {
    window.removeEventListener('keydown', this.handleKeyDown)
    window.removeEventListener('keyup', this.handleKeyUp)
    window.removeEventListener('mousemove', this.handleMouseMove)
    window.removeEventListener('mousedown', this.handleMouseDown)
    window.removeEventListener('mouseup', this.handleMouseUp)
    window.removeEventListener('wheel', this.handleWheel)
    window.removeEventListener('blur', this.handleBlur)
    document.removeEventListener('pointerlockchange', this.handlePointerLock)
    document.removeEventListener('pointerlockerror', this.handlePointerLockError)
    this.target.removeEventListener('click', this.handleCanvasClick)
    this.target.removeEventListener('mouseleave', this.handleMouseLeave)
    this.target.removeEventListener('contextmenu', this.handleContextMenu)
    this.target.style.cursor = ''
  }

  /** 一局开始时把视角设成服务端给的朝向，避免继承上一局的鼠标状态。 */
  reset(yaw: number, pitch: number): void {
    this.yaw = yaw
    this.pitch = pitch
    this.accumX = 0
    this.accumY = 0
    this.keys.clear()
    this.hasLast = false
    this.pointerInside = false
    this.fireQueued = false
    this.reloadQueued = false
    this.jumpQueued = false
    this.slotQueued = null
  }

  /**
   * 每帧消费一次的切枪请求。
   *
   * 返回 0/1/2 是绝对槽位，SLOT_CYCLE_FORWARD / SLOT_CYCLE_BACK 是循环。
   * 切成边沿触发而不是"按住 Digit1 就一直发"：切枪在服务端是有耗时的
   * （switchMs），连发只会把玩家的操作排成一队、手感变成"按了没反应"。
   */
  takeSlotRequest(): number | null {
    const request = this.slotQueued
    this.slotQueued = null
    return request
  }

  /** 设置面板改动后立刻生效，不需要重开一局。 */
  applySettings(next: MenuSettings): void {
    this.settings = { ...next, keymap: { ...next.keymap } }
    this.keymap = this.settings.keymap
    this.keymapCodes = new Set(Object.values(this.keymap))
  }

  /**
   * 把这一帧攒下的鼠标位移落到视角上。
   *
   * 必须**每渲染帧**调一次，不能留在 sample() 里跟着模拟步走：模拟是固定
   * 60Hz 累加器，屏幕可能是 144Hz、也可能卡到 45fps，视角只在模拟步里更新
   * 就会"有的帧不动、有的帧一次转两下"，手感上就是枪跟不上手。
   * 视角是纯表现层的相机姿态，不需要与 tick 对齐 —— 服务端只认最后落在输入
   * 包里的那个角度。
   */
  consumeLook(): void {
    // 开镜灵敏度要按"这一帧"的右键状态算，不能等到下一个模拟步。
    this.ads = this.mouseRight && !this.meleeMode
    if (this.accumX === 0 && this.accumY === 0) return
    // 开镜时视野窄，同样的鼠标位移在屏幕上扫过的角度更大 —— 不按开镜倍率
    // 压一档的话，一开镜准星就像被甩出去，微调根本压不住。
    const scale = RADIANS_PER_PIXEL * this.settings.sensitivity * (this.ads ? this.settings.adsSensitivity : 1)
    const dy = this.settings.invertY ? -this.accumY : this.accumY
    this.yaw = wrapAngle(this.yaw - this.accumX * scale)
    this.pitch = clamp(this.pitch - dy * scale, -PITCH_LIMIT, PITCH_LIMIT)
    this.accumX = 0
    this.accumY = 0
  }

  private down(action: Action): boolean {
    return this.keys.has(this.keymap[action])
  }

  sample(): { yaw: number; pitch: number; buttons: number; forward: number; right: number } {
    const forward = (this.down('forward') ? 1 : 0) - (this.down('back') ? 1 : 0)
    const right = (this.down('right') ? 1 : 0) - (this.down('left') ? 1 : 0)
    this.crouching = this.down('crouch')
    this.sprinting = this.down('sprint')

    let buttons = 0
    if (this.jumpQueued || this.down('jump')) buttons |= Buttons.Jump
    if (this.sprinting) buttons |= Buttons.Sprint
    if (this.crouching) buttons |= Buttons.Crouch
    // 刀上右键骗过开镜判定，直接占 Ads 位当重刀；服务端按武器类型分流。
    if (this.meleeMode ? this.mouseRight : this.ads) buttons |= Buttons.Ads
    if (this.fireQueued || this.mouseLeft) buttons |= Buttons.Fire
    if (this.reloadQueued || this.down('reload')) buttons |= Buttons.Reload
    // 交互是**持续**语义而不是边沿：服务端按按住时长累积搜索进度，松开就清零。
    // 做成边沿的话"按住 1.4 秒"这件事在协议里根本表达不出来。
    if (this.down('interact')) buttons |= Buttons.Interact
    // 包扎：按住 F。和 E 分开是因为"站在箱子边上又想先止血"是完全正常的一步，
    // 复用同一个键会让两个动作互相抢。
    if (this.down('heal')) buttons |= Buttons.Heal

    // 边沿触发的按键只发一帧。持续按住 Space 会连跳，那是另一回事
    // （服务端只在 grounded 时接受跳跃，不会二段跳）。
    this.fireQueued = false
    this.reloadQueued = false
    this.jumpQueued = false

    return { yaw: this.yaw, pitch: this.pitch, buttons, forward, right }
  }

  private mouseLeft = false
  private mouseRight = false

  private handleKeyDown = (event: KeyboardEvent): void => {
    const code = event.code
    // 所有已绑定动作都拦浏览器默认行为：空格滚页、Ctrl 快捷键、F5 刷新
    // 都必须在游戏里让位给玩家自己绑的键。
    if (code === 'Tab' || this.keymapCodes.has(code)) event.preventDefault()
    if (event.repeat) return
    this.keys.add(code)
    if (code === this.keymap.jump) this.jumpQueued = true
    if (code === this.keymap.reload) this.reloadQueued = true
    if (code === this.keymap.slot1) this.slotQueued = SLOT_PRIMARY
    if (code === this.keymap.slot2) this.slotQueued = SLOT_SECONDARY
    if (code === this.keymap.slot3) this.slotQueued = SLOT_MELEE
    // Q 是射击游戏的肌肉记忆：切回上一把。这里只发"循环"，谁是谁由 game.ts 定。
    if (code === this.keymap.cycle) this.slotQueued = SLOT_CYCLE_BACK
  }

  private handleWheel = (event: WheelEvent): void => {
    // 非锁定模式只在画布上滚，避免在暂停层/菜单里误切枪。
    if (!this.locked && (!this.fallback || event.target !== this.target)) return
    if (event.deltaY === 0) return
    // 只看符号：鼠标一格 deltaY 是 100，触控板是小数，用大小判方向会飘。
    this.slotQueued = event.deltaY > 0 ? SLOT_CYCLE_FORWARD : SLOT_CYCLE_BACK
    event.preventDefault()
  }

  private handleKeyUp = (event: KeyboardEvent): void => {
    this.keys.delete(event.code)
  }

  private handleMouseMove = (event: MouseEvent): void => {
    if (this.locked) {
      // 锁刚拿到的那几毫秒里，Chrome 会补发一个"光标被挪到窗口中心"的位移，
      // 值可以上千像素 —— 落到视角上就是"一转进游戏，视角自己甩了大半圈"。
      // 它和 handleMouseDown 里吞掉的那一击是同一个理由、同一个时间窗。
      this.pointerInside = false
      if (performance.now() - this.lockAt < LOOK_GRACE_MS) return
      // 单事件位移上限：真人甩鼠标一秒 4000px，60fps 下也就 66px/帧；而系统级
      // 光标跳变、驱动抽风、切换全屏时的一次重排能给出几千像素。夹住它，宁可
      // 丢这一帧的极端位移 —— 视角猛然翻转会让玩家之后几秒都找不回刚才瞄的人。
      this.accumX += clamp(event.movementX, -MAX_LOOK_DELTA, MAX_LOOK_DELTA)
      this.accumY += clamp(event.movementY, -MAX_LOOK_DELTA, MAX_LOOK_DELTA)
      return
    }

    if (!this.fallback) {
      this.pointerInside = false
      return
    }
    // 降级模式只认画布上的移动：鼠标移到暂停层/菜单上时不能继续转视角。
    // pointerInside 同步维护：它决定 tickLook 要不要做边缘持续转向，
    // 光标一旦离开画布（"划出画面"）必须立刻停，否则视角会自己转。
    if (event.target !== this.target) {
      this.hasLast = false
      this.pointerInside = false
      return
    }
    this.pointerInside = true
    this.pointerX = event.clientX
    this.pointerY = event.clientY
    // 部分浏览器/触控板在非锁定状态下 movementX 恒为 0，用 client 坐标差兜底。
    // 第一次进入画布只记起点，不产生位移（否则从菜单点进来的那一下会甩视角）。
    if (!this.hasLast) {
      this.lastX = event.clientX
      this.lastY = event.clientY
      this.hasLast = true
      return
    }
    const dx = event.clientX - this.lastX
    const dy = event.clientY - this.lastY
    this.lastX = event.clientX
    this.lastY = event.clientY
    this.accumX += clamp(dx, -MAX_LOOK_DELTA, MAX_LOOK_DELTA)
    this.accumY += clamp(dy, -MAX_LOOK_DELTA, MAX_LOOK_DELTA)
  }

  private handleMouseDown = (event: MouseEvent): void => {
    if (this.locked) {
      // 锁生效与这次点击到达只差几毫秒：这次点击是「点画面拿锁定」的手势，
      // 不是开火指令。不吞掉它，进游戏就会凭空少一发子弹。
      if (performance.now() - this.lockAt < FIRE_GRACE_MS) return
    } else {
      // 非锁定模式：只有点在画布上才算开火/瞄准，点暂停层按钮不能走火。
      if (!this.fallback || event.target !== this.target) return
      // 降级态里这一击如果是用来"把鼠标锁回来"的，就不要再开火 —— 玩家的
      // 意图和「点击画面继续」一样，不是想空打一枪。只有确实成功锁过
      // （环境支持）才这么干，纯无锁环境仍然正常开火。
      if (event.button === 0 && this.canRelock && this.requestLock()) return
    }
    if (event.button === 0) {
      this.mouseLeft = true
      this.fireQueued = true
    }
    if (event.button === 2) this.mouseRight = true
  }

  private handleMouseUp = (event: MouseEvent): void => {
    if (event.button === 0) this.mouseLeft = false
    if (event.button === 2) this.mouseRight = false
  }

  private handleBlur = (): void => {
    // 切走窗口时松开所有键，否则回来时人物会自己一直往前走。
    this.keys.clear()
    this.mouseLeft = false
    this.mouseRight = false
    // 窗口失焦时鼠标可能已经不在画布上了，边缘转向必须停。
    this.pointerInside = false
    this.hasLast = false
  }

  private handleCanvasClick = (): void => {
    // 点画布永远是"我要控制权"的手势。锁定态不用管；无锁/降级态直接重试
    // 锁定 —— 旧实现在降级后直接 return，等于永久放弃锁定：玩家只要被
    // 浏览器的 lock 冷却拒绝一次（Esc 退出后立刻点回来就会），从此视角
    // 只能靠屏幕内那点坐标移动，就成了"固定在一个活动区间"。
    if (this.locked) return
    this.requestLock()
  }

  private handlePointerLockError = (): void => {
    // 有 API 但被拒绝（iframe sandbox / 权限策略 / 浏览器的 lock 冷却）：
    // 不要卡在"点画面没反应"。先退化成移动鼠标转向保住可玩性，但**不弃权**
    // —— 冷却结束后点击仍然可以重新拿回锁。
    this.onLockRefused()
  }

  private handlePointerLock = (): void => {
    this.locked = document.pointerLockElement === this.target
    if (this.locked) {
      this.lockAt = performance.now()
      this.everLocked = true
      this.lockFailures = 0
      this.lockRetryAt = 0
      this.hasLast = false
      this.pointerInside = false
      // 之前因为一次失败进了降级，后来锁又成功了：恢复系统光标与正常路径。
      if (this.fallback) this.setFallbackLook(false)
    } else {
      // 锁丢失时清掉攒下的位移：否则重新拿到锁的第一帧会把这段时间的鼠标
      // 移动一次性补进视角（"点回画面，视角猛甩一圈"）。
      this.accumX = 0
      this.accumY = 0
      this.hasLast = false
      this.pointerInside = false
      this.handleBlur()
      // 曾经锁成功过 → 环境是支持的，立刻转成降级转向保住可玩性，等玩家
      // 点击时再拿回来。这里的降级只是一次"临时状态"，不是判决。
      if (!this.fallback) this.setFallbackLook(true)
    }
    this.onLockChange?.(this.locked)
  }

  private handleMouseLeave = (): void => {
    // 光标离开画布后，下一次回来要重新记起点，否则会按离开前的坐标算出一个大跳。
    // pointerInside 同时归零：边缘持续转向必须立刻停。
    this.hasLast = false
    this.pointerInside = false
  }

  private handleContextMenu = (event: Event): void => {
    // 右键是开镜/重刀；非锁定模式下必须自己吞掉浏览器菜单。
    event.preventDefault()
  }
}
