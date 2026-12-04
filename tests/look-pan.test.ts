/**
 * 无锁转向的边缘持续转向（`client/src/look-pan.ts`）。
 *
 * 这些数字直接决定"鼠标贴边能不能转满一圈"，所以要钉死：中区不动、
 * 左右方向与鼠标位移同号、越贴边越快、异常 dt 不会把视角甩飞。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { EDGE_PAN_MAX_SPEED, EDGE_PAN_ZONE, edgePanAxes } from '../client/src/look-pan.ts'

const DT = 1 / 60

test('画布中心区域不产生边缘转向', () => {
  const mid = edgePanAxes(0.5, 0.5, DT)
  assert.equal(mid.x, 0)
  assert.equal(mid.y, 0)
})

test('右边缘向右转、左边缘向左转（与鼠标位移同号）', () => {
  const right = edgePanAxes(0.99, 0.5, DT)
  const left = edgePanAxes(0.01, 0.5, DT)
  assert.ok(right.x > 0, `右边缘应该给正值（${right.x}）`)
  assert.ok(left.x < 0, `左边缘应该给负值（${left.x}）`)
  // 上下：pitch 的符号与鼠标下移一致。
  const bottom = edgePanAxes(0.5, 0.99, DT)
  const top = edgePanAxes(0.5, 0.01, DT)
  assert.ok(bottom.y > 0, '下边缘应该往下看')
  assert.ok(top.y < 0, '上边缘应该往上看')
})

test('越贴边转得越快（平方曲线）', () => {
  const justInside = edgePanAxes(1 - EDGE_PAN_ZONE + 0.001, 0.5, DT)
  const deepEdge = edgePanAxes(0.999, 0.5, DT)
  assert.ok(deepEdge.x > justInside.x * 3, `贴边的转速应明显更高（${deepEdge.x} vs ${justInside.x}）`)
})

test('单帧步长夹在 50ms 内：切标签页回来的超大 dt 不会甩飞视角', () => {
  const huge = edgePanAxes(0.999, 0.5, 30)
  const clamped = edgePanAxes(0.999, 0.5, 0.05)
  assert.equal(huge.x, clamped.x)
  assert.ok(Math.abs(huge.x) <= EDGE_PAN_MAX_SPEED * 0.05 + 1e-6)
})

test('指针坐标异常（NaN/超出画布）不会产生转向或崩溃', () => {
  const nan = edgePanAxes(Number.NaN, Number.NaN, DT)
  assert.equal(nan.x, 0)
  assert.equal(nan.y, 0)
  // 超出 [0,1] 按最边缘处理，不会得到无穷大。
  const out = edgePanAxes(-5, 9, DT)
  assert.ok(Number.isFinite(out.x) && Number.isFinite(out.y))
  assert.ok(Math.abs(out.x) <= EDGE_PAN_MAX_SPEED * DT + 1e-6)
  assert.ok(Math.abs(out.y) <= EDGE_PAN_MAX_SPEED * DT + 1e-6)
})
