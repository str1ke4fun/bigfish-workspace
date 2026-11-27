/**
 * captures.js —— 截图归属登记表（spec §6.3 坐标动作）。
 *
 * 坐标点击/拖拽的 `x`/`y` 是某一张窗口截图的图像像素。只有真正由本租约、
 * 本目标产生、且带着实际像素尺寸的截图才能作为坐标动作的依据：
 *
 *   - 观察面在返回图片时登记 `captureId -> { leaseId, targetKey, width, height }`；
 *   - `act.click` / `act.drag` 在任何驱动调用之前核对 capture 已知、同租约、
 *     同目标、坐标落在图像范围内；否则 `CAPTURE_INVALID`；
 *   - 租约结束时由服务清掉该租约的全部登记，避免旧截图跨租约复用。
 *
 * 这与 `claims.js` 是两件事：claim 管“谁在操作目标”，capture 管“这次坐标
 * 依据的是哪张图”。登记表只存尺寸和归属，从不存像素。
 */

import { GuiError } from './errors.js'
import { targetKey } from './targets.js'

/** 登记表上限；超出后按插入顺序淘汰最旧的条目。 */
const MAX_CAPTURES = 256

/** captureId -> { leaseId, targetKey, width, height } */
const captures = new Map()

function ownerOf(lease) {
  return lease && typeof lease.id === 'string' ? lease.id : ''
}

function keyOf(target) {
  try {
    return targetKey(target)
  } catch {
    return ''
  }
}

function positiveInt(value) {
  const num = Number(value)
  if (!Number.isFinite(num) || num <= 0) return 0
  return Math.floor(num)
}

/**
 * 登记一张已保存的截图。缺 capture id、缺目标或尺寸未知时不登记
 * （坐标动作随后会 fail closed）。
 *
 * @param {{ captureId: string, leaseId?: string, target: object,
 *   width: number, height: number }} options
 * @returns {boolean} 是否登记成功
 */
export function rememberCapture({
  captureId,
  leaseId,
  target,
  width,
  height,
} = {}) {
  const id = typeof captureId === 'string' ? captureId.trim() : ''
  const key = keyOf(target)
  const w = positiveInt(width)
  const h = positiveInt(height)
  if (!id || !key || !w || !h) return false

  // Delete before set so insertion order tracks freshness for eviction.
  captures.delete(id)
  captures.set(id, {
    leaseId: typeof leaseId === 'string' ? leaseId : '',
    targetKey: key,
    width: w,
    height: h,
  })
  while (captures.size > MAX_CAPTURES) {
    captures.delete(captures.keys().next().value)
  }
  return true
}

/**
 * 清除一个租约的全部截图登记。幂等；未知/空租约是 no-op。
 * @param {string} leaseId
 */
export function forgetCapturesForLease(leaseId) {
  if (typeof leaseId !== 'string' || !leaseId) return
  for (const [id, entry] of captures) {
    if (entry.leaseId === leaseId) captures.delete(id)
  }
}

/** 测试/诊断用：清空整个登记表。 */
export function clearCaptures() {
  captures.clear()
}

/**
 * Read-only capture metadata for visual action-point math. Returns image
 * dimensions and ownership; never pixels or content. Unknown ids are null.
 * @param {string} captureId
 * @returns {{ leaseId: string, targetKey: string, width: number, height: number } | null}
 */
export function captureInfo(captureId) {
  const id = typeof captureId === 'string' ? captureId.trim() : ''
  if (!id) return null
  const entry = captures.get(id)
  return entry ? { ...entry } : null
}

/**
 * 校验坐标动作的 capture：必须已知、属于本租约、属于本目标，且每个点都
 * 落在图像范围内。任何一项不满足都抛 `CAPTURE_INVALID`。
 *
 * @param {object} options
 * @param {object} options.lease
 * @param {{ kind: 'window', pid: number|string, windowId: number|string }} options.target
 * @param {string} options.captureId
 * @param {{ x: number, y: number }[]} options.points
 * @returns {{ leaseId: string, targetKey: string, width: number, height: number }}
 */
export function assertCapture({ lease, target, captureId, points } = {}) {
  const id = typeof captureId === 'string' ? captureId.trim() : ''
  const entry = id ? captures.get(id) : null
  const wantedKey = keyOf(target)
  const wantedOwner = ownerOf(lease)

  if (!entry || !wantedKey || !wantedOwner
    || entry.leaseId !== wantedOwner || entry.targetKey !== wantedKey) {
    throw new GuiError('CAPTURE_INVALID', 'captureId is not a known capture for this lease and target')
  }

  for (const point of Array.isArray(points) ? points : []) {
    const x = Number(point?.x)
    const y = Number(point?.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)
      || x < 0 || y < 0 || x >= entry.width || y >= entry.height) {
      throw new GuiError('CAPTURE_INVALID', 'capture coordinates are outside the image bounds')
    }
  }
  return entry
}
