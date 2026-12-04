/**
 * 无指针锁（fallback）时的"边缘持续转向"。
 *
 * 没有 pointer lock 时，转向只能靠鼠标在画布内的坐标差，而坐标是有边界的：
 * 光标顶到屏幕边就再也给不出位移，玩家会感到"视角卡在一个区间，转不过去"。
 * 这正是在浏览器拒绝/丢失指针锁之后最容易出现的抱怨。
 *
 * 做法和大量无锁 FPS 一样：指针进入画布边缘的一条带时，按离边缘的深度
 * 持续累加位移，玩家把鼠标往边上一放，视角就以恒定角速度继续转，直到
 * 转满 360°。中心区域仍然是"移动多少转多少"的精细瞄准。
 *
 * 纯函数、不碰 DOM，方便单测。
 */

/** 边缘触发带占画布宽/高的比例（单侧）。 */
export const EDGE_PAN_ZONE = 0.14
/**
 * 贴到最边缘时的转速（像素/秒）。
 *
 * 乘上 RADIANS_PER_PIXEL(0.0022) ≈ 3.1 rad/s ≈ 177°/s，比正常甩鼠标慢一点：
 * 够快能转身，又不至于一碰边就飞出去。
 */
export const EDGE_PAN_MAX_SPEED = 1400
/**
 * 单帧最大步长（秒）。切标签页回来的第一帧 dt 可能是几十秒，不夹住的话
 * 一次进边缘就是几千像素的位移，视角直接甩飞。
 */
const MAX_STEP = 0.05

export interface PanDelta {
  /** 累加到 accumX（像素，正 = 向右转）。 */
  x: number
  /** 累加到 accumY（像素，正 = 向下看）。 */
  y: number
}

/**
 * 按指针在画布内的归一化位置算这一帧的边缘转向量。
 *
 * @param nx 指针的归一化 X，0 = 左边缘，1 = 右边缘（超出范围按边缘算）
 * @param ny 指针的归一化 Y，0 = 上边缘，1 = 下边缘
 * @param dt 本帧时长（秒）
 */
export function edgePanAxes(
  nx: number,
  ny: number,
  dt: number,
  maxSpeed: number = EDGE_PAN_MAX_SPEED,
): PanDelta {
  const step = Math.max(0, Math.min(dt, MAX_STEP))
  if (step === 0) return { x: 0, y: 0 }

  const axis = (v: number): number => {
    if (!Number.isFinite(v)) return 0
    if (v < EDGE_PAN_ZONE) {
      // t: 0 在触发带内沿，1 在画布边缘；平方让贴边时加速更明显。
      const t = Math.min(1, (EDGE_PAN_ZONE - v) / EDGE_PAN_ZONE)
      return -t * t * maxSpeed * step
    }
    if (v > 1 - EDGE_PAN_ZONE) {
      const t = Math.min(1, (v - (1 - EDGE_PAN_ZONE)) / EDGE_PAN_ZONE)
      return t * t * maxSpeed * step
    }
    return 0
  }

  return { x: axis(nx), y: axis(ny) }
}
