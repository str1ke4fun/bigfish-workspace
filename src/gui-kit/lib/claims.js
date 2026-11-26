/**
 * claims.js —— 目标归属与输入串行（spec §7.4）。
 *
 * 一个 claim 表示“某个租约正在操作某个目标”。key 用 targets.js 的
 * `targetKey`：`w:<pid>:<windowId>`、`t:<browserPid>:<targetId>:<tabId>`、
 * `d:<displayId>`。
 *
 * 规则：
 *   - 观察不需要 claim，只有输入动作 acquire；
 *   - 非独占 claim 遇到别的租约 → `TARGET_BUSY`；
 *   - `exclusive` 租约可以抢占非独占 claim（记审计后成为新 owner）；
 *   - `exclusive` 不能抢占另一个 `exclusive` claim，同样 `TARGET_BUSY`：
 *     两个独占租约互踩只会让两边都不安全；
 *   - 同一租约重复 acquire 保持 owner 不变、可以把自己升级成 exclusive，
 *     并给 (leaseId, key) 的引用计数加一；release 减一，减到零才真正释放。
 *     这样同一租约的并发动作不会因为先完成的那个 release 而提前丢掉归属；
 *   - release / releaseAll 只释放该租约自己的 claim，重复调用幂等；
 *   - 任何租约都能读 owner，但不能释放别人的 claim。
 *
 * claim 只存在内存里，服务重启即全部消失。审计条目只含
 * `{ kind:'claim', key, leaseId, action }`，不含输入内容；审计写失败不影响
 * claim 本身。租约撤销/过期时由上层（服务层）调用 releaseAll。
 *
 * `withTargetLock(key, fn)` 与 claim 正交：它按 key 串行化执行，同一 key 的
 * 两次调用绝不重叠，不同 key 可以并发；某个 fn 抛错不会毒化后续调用。
 */

import { GuiError } from './errors.js'

function bad(message) {
  throw new GuiError('BAD_ARGS', message)
}

/** leaseId / key 都是非空字符串；返回值已去掉首尾空白。 */
function requireText(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    bad(`${field} must be a non-empty string`)
  }
  return value.trim()
}

/**
 * 创建目标归属表。
 *
 * @param {{
 *   now?: () => number,
 *   audit?: { write(entry: object): unknown },
 * }} [options]
 * @returns {{
 *   acquire(leaseId: string, key: string, options?: { exclusive?: boolean }): true,
 *   owner(key: string): string | null,
 *   release(leaseId: string, key?: string): number,
 *   releaseAll(leaseId: string): number,
 *   list(): Array<{ key: string, leaseId: string, exclusive: boolean, since?: number }>,
 * }}
 */
export function createClaims({ now = Date.now, audit } = {}) {
  if (typeof now !== 'function') throw new TypeError('claims now must be a function')
  if (audit !== undefined && (audit === null || typeof audit.write !== 'function')) {
    throw new TypeError('claims audit must expose write(entry)')
  }

  /** key -> { leaseId, exclusive, count, since } */
  const claims = new Map()

  function currentTime() {
    try {
      const ms = Number(now())
      return Number.isFinite(ms) ? ms : undefined
    } catch {
      return undefined
    }
  }

  /** 审计失败不影响归属（spec §7.5）。 */
  function emit(entry) {
    if (!audit) return
    try {
      const pending = audit.write(entry)
      if (pending && typeof pending.then === 'function') {
        pending.then(undefined, () => {})
      }
    } catch {
      // A broken sink must not break input serialization.
    }
  }

  function acquire(leaseId, key, options) {
    const id = requireText(leaseId, 'leaseId')
    const targetKey = requireText(key, 'key')
    const opts = options === undefined ? {} : options
    if (opts === null || typeof opts !== 'object' || Array.isArray(opts)) {
      bad('claim options must be an object')
    }
    const exclusive = opts.exclusive === undefined ? false : opts.exclusive
    if (typeof exclusive !== 'boolean') {
      bad('claim exclusive must be a boolean')
    }

    const existing = claims.get(targetKey)
    if (!existing) {
      claims.set(targetKey, { leaseId: id, exclusive, count: 1, since: currentTime() })
      emit({ kind: 'claim', key: targetKey, leaseId: id, action: 'acquire' })
      return true
    }

    // Same lease: keep ownership, add a reference, and an exclusive request
    // upgrades the claim. Only the last release frees it.
    if (existing.leaseId === id) {
      existing.count += 1
      if (exclusive) existing.exclusive = true
      return true
    }

    // Another lease owns it. Only a non-exclusive owner can be preempted.
    if (!exclusive || existing.exclusive) {
      throw new GuiError('TARGET_BUSY', 'target is claimed by another lease')
    }

    claims.set(targetKey, { leaseId: id, exclusive: true, count: 1, since: currentTime() })
    emit({ kind: 'claim', key: targetKey, leaseId: id, action: 'preempt' })
    return true
  }

  function owner(key) {
    const targetKey = requireText(key, 'key')
    return claims.get(targetKey)?.leaseId ?? null
  }

  /**
   * 释放本租约的 claim。传 `key` 只释放该目标的一个引用（act 每个动作结束
   * 用这个）：引用计数减到零才真正删除并记审计。不传则释放该租约的全部
   * claim（等同于 releaseAll）。别的租约的 claim 永远不受影响。
   *
   * @returns {number} 实际释放的引用数
   */
  function release(leaseId, key) {
    const id = requireText(leaseId, 'leaseId')
    if (key === undefined || key === null) return releaseAll(id)

    const targetKey = requireText(key, 'key')
    const existing = claims.get(targetKey)
    if (!existing || existing.leaseId !== id) return 0

    if (existing.count > 1) {
      existing.count -= 1
      return 1
    }

    claims.delete(targetKey)
    emit({ kind: 'claim', key: targetKey, leaseId: id, action: 'release' })
    return 1
  }

  /** 不管引用计数，释放该租约的全部 claim（撤销/过期时用）。 */
  function releaseAll(leaseId) {
    const id = requireText(leaseId, 'leaseId')
    let released = 0
    for (const [key, claim] of claims) {
      if (claim.leaseId !== id) continue
      claims.delete(key)
      emit({ kind: 'claim', key, leaseId: id, action: 'release' })
      released += 1
    }
    return released
  }

  function list() {
    return [...claims.entries()].map(([key, claim]) => {
      const out = { key, leaseId: claim.leaseId, exclusive: claim.exclusive }
      if (claim.since !== undefined) out.since = claim.since
      return out
    })
  }

  return { acquire, owner, release, releaseAll, list }
}

/** key -> 当前队尾 promise。队尾只用来排队，不承载结果。 */
const lockTails = new Map()

/**
 * 同一个 key 的 `fn` 串行执行；不同 key 互不影响。
 * 前一个调用失败时，后一个照常执行。
 *
 * @template T
 * @param {string} key 目标 key（`targetKey` 的结果）
 * @param {() => T | Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withTargetLock(key, fn) {
  const targetKey = requireText(key, 'key')
  if (typeof fn !== 'function') bad('withTargetLock requires a function')

  const previous = lockTails.get(targetKey) ?? Promise.resolve()
  let finish
  const gate = new Promise((resolve) => {
    finish = resolve
  })
  // `gate` resolves in this call's finally; the tail resolves after it.
  const tail = previous.then(() => gate, () => gate)
  lockTails.set(targetKey, tail)

  // A rejected predecessor is not an error for this call.
  await previous.then(undefined, () => {})
  try {
    return await fn()
  } finally {
    finish()
    // Only the last queued call removes the entry, so the map stays bounded.
    if (lockTails.get(targetKey) === tail) lockTails.delete(targetKey)
  }
}
