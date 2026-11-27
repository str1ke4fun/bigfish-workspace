/**
 * claims.js —— 目标归属与输入串行（spec §7.4）。
 *
 * 一个 claim 表示“某个租约正在操作某个目标”。key 用 targets.js 的
 * `targetKey`：`w:<pid>:<windowId>`、`t:<targetId>:<tabId>`、
 * `d:<displayId>`。网页 tab 不带 browserPid：同一个 tab 换一个 pid 也不能
 * 分裂成两个 claim/lock 身份。
 *
 * 规则：
 *   - 观察不需要 claim，只有输入动作 acquire；
 *   - 非独占 claim 遇到别的租约 → `TARGET_BUSY`；
 *   - `exclusive` 租约可以抢占非独占 claim（记审计后成为新 owner）；
 *   - `exclusive` 不能抢占另一个 `exclusive` claim，同样 `TARGET_BUSY`：
 *     两个独占租约互踩只会让两边都不安全；
 *   - 同一租约重复 acquire 保持 owner 不变、可以把自己升级成 exclusive，
 *     并给 (leaseId, key) 的引用计数加一。每次 acquire 返回一个
 *     `{ leaseId, key, epoch }` token；release(token) 只在 token 的 epoch
 *     与当前记录一致时生效。这样同一租约的并发动作不会因为先完成的那个
 *     release 而提前丢掉归属，被抢占前的旧 release 也不会误删抢占后重新
 *     acquire 的新 claim（stale release 是 no-op）；
 *   - release / releaseAll 只释放该租约自己的 claim，重复调用幂等；
 *   - 任何租约都能读 owner，但不能释放别人的 claim。
 *
 * claim 只存在内存里，服务重启即全部消失。审计条目只含
 * `{ kind:'claim', key, leaseId, action }`（抢占时另有 `previousLeaseId`，
 * 并为被抢占的 owner 记一条 release），不含输入内容；审计写失败不影响
 * claim 本身。租约撤销/过期时由上层（服务层）调用 releaseAll。
 *
 * 持久 claim（desk 的 `desk_claim`）通过 `claim({leaseId,target,mode})`
 * 建立，存活到显式 `release({leaseId,target})` 或 `releaseAll(leaseId)`：
 *   - `input` 进入与动作 claim 同一张归属表，同一时刻只有一个 owner；
 *     别的租约 claim 或 acquire → `TARGET_BUSY`。记录用 `count:0` 表示
 *     没有在途动作，动作 acquire/release 只加减 count，不会删掉持久归属；
 *     同一租约重复 claim 幂等，不增加引用。
 *   - `observe` 是 advisory，存在单独的观察表里，多个租约可以同时观察，
 *     也不会阻塞动作 claim 或 input claim。`list()` 用 `mode:'observe'`
 *     暴露它们；动作 claim 的历史形状保持不变（没有 `mode` 字段，视为 input）。
 *
 * `withTargetLock(key, fn)` 与 claim 正交：它按 key 串行化执行，同一 key 的
 * 两次调用绝不重叠，不同 key 可以并发；某个 fn 抛错不会毒化后续调用。
 */

import { GuiError } from './errors.js'
import { targetKey } from './targets.js'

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
 *   claim(options: { leaseId: string, target: object, mode?: 'observe'|'input' }):
 *     { ok: true, claim: { leaseId: string, key: string, target?: object, mode: string, since?: number } },
 *   acquire(leaseId: string, key: string, options?: { exclusive?: boolean }):
 *     { leaseId: string, key: string, epoch: number },
 *   owner(key: string): string | null,
 *   release(
 *     leaseIdOrToken: string | { leaseId: string, key: string, epoch: number } | { leaseId: string, target: object },
 *     keyOrToken?: string | { leaseId: string, key: string, epoch: number },
 *   ): number | { ok: true },
 *   releaseAll(leaseId: string): number,
 *   list(): Array<{ key: string, leaseId: string, exclusive?: boolean, mode?: string, since?: number }>,
 * }}
 */
export function createClaims({ now = Date.now, audit } = {}) {
  if (typeof now !== 'function') throw new TypeError('claims now must be a function')
  if (audit !== undefined && (audit === null || typeof audit.write !== 'function')) {
    throw new TypeError('claims audit must expose write(entry)')
  }

  /** key -> { leaseId, exclusive, count, epoch, since, persistent?, target? } */
  const claims = new Map()
  /**
   * Advisory observe claims. Multiple leases may observe one key, so this is
   * key -> leaseId -> claim entry. They never participate in input ownership.
   */
  const observes = new Map()
  /**
   * 每个 claim 记录一个单调递增的 epoch，新建 key 和抢占时都会换新。
   * token 携带它，用来识别“这个 release 属于哪一次获得”。实例内的 token
   * 只对颁发它的实例有意义。
   */
  let nextEpoch = 1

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

  function newEpoch() {
    const epoch = nextEpoch
    nextEpoch += 1
    return epoch
  }

  /** 每次 acquire 都发一个新 token；同一租约的重复 acquire 共享 epoch。 */
  function tokenOf(record, key) {
    return Object.freeze({ leaseId: record.leaseId, key, epoch: record.epoch })
  }

  /**
   * Persistent claim 使用 targets.js 的 key；非法目标统一映射为 BAD_ARGS，
   * 让 capability 层只暴露 BAD_ARGS / TARGET_BUSY / TARGET_GONE。
   */
  function keyOfTarget(target) {
    if (!target || typeof target !== 'object' || Array.isArray(target)) {
      bad('target must be an object')
    }
    try {
      return targetKey(target)
    } catch {
      bad('target must be a valid target')
    }
  }

  function claimOf(record, key) {
    const claim = {
      leaseId: record.leaseId,
      key,
      mode: 'input',
    }
    if (record.target) claim.target = { ...record.target }
    if (record.since !== undefined) claim.since = record.since
    return Object.freeze(claim)
  }

  function removeObserve(key, leaseId) {
    const owners = observes.get(key)
    if (!owners || !owners.delete(leaseId)) return false
    if (owners.size === 0) observes.delete(key)
    return true
  }

  function claimInput(leaseId, key, target) {
    const existing = claims.get(key)
    if (existing) {
      // A different lease can never share input ownership with a persistent
      // claim; an exclusive acquire does not preempt it either.
      if (existing.leaseId !== leaseId) {
        throw new GuiError('TARGET_BUSY', 'target is claimed by another lease')
      }
      // Idempotent: mark the existing (possibly in-flight) record persistent.
      existing.persistent = true
      if (!existing.target) existing.target = { ...target }
      return { ok: true, claim: claimOf(existing, key) }
    }

    const record = {
      leaseId,
      exclusive: false,
      count: 0,
      epoch: newEpoch(),
      since: currentTime(),
      persistent: true,
      target: { ...target },
    }
    claims.set(key, record)
    emit({ kind: 'claim', key, leaseId, action: 'claim', mode: 'input' })
    return { ok: true, claim: claimOf(record, key) }
  }

  function claimObserve(leaseId, key, target) {
    let owners = observes.get(key)
    if (!owners) {
      owners = new Map()
      observes.set(key, owners)
    }
    const existing = owners.get(leaseId)
    if (existing) return { ok: true, claim: existing }

    const claim = Object.freeze({
      leaseId,
      key,
      target: { ...target },
      mode: 'observe',
      since: currentTime(),
    })
    owners.set(leaseId, claim)
    emit({ kind: 'claim', key, leaseId, action: 'claim', mode: 'observe' })
    return { ok: true, claim }
  }

  /**
   * Establish a persistent claim for desk use.
   *
   * Unlike `acquire`, this does not take a reference: calling it again for the
   * same lease/target/mode is idempotent. `input` ownership lasts until
   * `release({leaseId,target})` or `releaseAll(leaseId)`; an in-flight action
   * may add count references in the meantime.
   */
  function claim(options) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      bad('claim requires an options object')
    }
    const id = requireText(options.leaseId, 'leaseId')
    const mode = options.mode === undefined ? 'input' : options.mode
    if (mode !== 'input' && mode !== 'observe') {
      bad("claim mode must be 'observe' or 'input'")
    }
    const key = keyOfTarget(options.target)
    const target = { ...options.target }
    return mode === 'input'
      ? claimInput(id, key, target)
      : claimObserve(id, key, target)
  }

  /** Release a persistent claim. Foreign/unknown claims are a no-op. */
  function releasePersistent(leaseId, target) {
    const id = requireText(leaseId, 'leaseId')
    const key = keyOfTarget(target)

    const existing = claims.get(key)
    if (existing && existing.leaseId === id && existing.persistent) {
      existing.persistent = false
      // An in-flight action keeps the record serialized until its token
      // releases; otherwise the persistent claim is gone immediately.
      //
      // Caveat: while count > 0 and persistent is already false, an exclusive
      // foreign lease may preempt the record. The preempted action's token then
      // no-ops (lease/epoch mismatch) and cannot free the new owner's claim.
      if (existing.count <= 0) {
        claims.delete(key)
        emit({ kind: 'claim', key, leaseId: id, action: 'release', mode: 'input' })
      }
    }
    if (removeObserve(key, id)) {
      emit({ kind: 'claim', key, leaseId: id, action: 'release', mode: 'observe' })
    }
    return { ok: true }
  }

  /**
   * 获取目标归属。成功返回 token `{ leaseId, key, epoch }`；目标被别的租约
   * 占用时**抛 `TARGET_BUSY`**（不会返回 false）。同一租约重复 acquire 增加
   * 引用计数，epoch 不变；抢占或首次获得会使用新 epoch。
   */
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
      const record = {
        leaseId: id,
        exclusive,
        count: 1,
        epoch: newEpoch(),
        since: currentTime(),
      }
      claims.set(targetKey, record)
      emit({ kind: 'claim', key: targetKey, leaseId: id, action: 'acquire' })
      return tokenOf(record, targetKey)
    }

    // Same lease: keep ownership, add a reference, and an exclusive request
    // upgrades the claim. Only the last release frees it.
    // Sticky: an upgrade is never downgraded by a later non-exclusive acquire.
    // act always passes `lease.mode`, so this is not reachable through act.
    if (existing.leaseId === id) {
      existing.count += 1
      if (exclusive) existing.exclusive = true
      return tokenOf(existing, targetKey)
    }

    // Another lease owns it. A persistent desk claim is never preempted; only
    // a transient non-exclusive claim can be evicted by an exclusive lease.
    if (existing.persistent) {
      throw new GuiError('TARGET_BUSY', 'target is claimed by another lease')
    }
    if (!exclusive || existing.exclusive) {
      throw new GuiError('TARGET_BUSY', 'target is claimed by another lease')
    }

    const previousLeaseId = existing.leaseId
    const record = {
      leaseId: id,
      exclusive: true,
      count: 1,
      epoch: newEpoch(),
      since: currentTime(),
    }
    claims.set(targetKey, record)
    // Audit both sides: the evicted owner's claim ended, and the new owner
    // preempted it. `previousLeaseId` makes the link unambiguous.
    emit({ kind: 'claim', key: targetKey, leaseId: previousLeaseId, action: 'release' })
    emit({
      kind: 'claim',
      key: targetKey,
      leaseId: id,
      previousLeaseId,
      action: 'preempt',
    })
    return tokenOf(record, targetKey)
  }

  function owner(key) {
    const targetKey = requireText(key, 'key')
    return claims.get(targetKey)?.leaseId ?? null
  }

  /** token 必须是本实例颁发的形状；字段不合法 → BAD_ARGS。 */
  function readToken(token) {
    if (!token || typeof token !== 'object' || Array.isArray(token)) {
      bad('release requires an acquisition token')
    }
    const leaseId = requireText(token.leaseId, 'token.leaseId')
    const key = requireText(token.key, 'token.key')
    if (!Number.isSafeInteger(token.epoch) || token.epoch < 1) {
      bad('token.epoch must be a positive integer')
    }
    return { leaseId, key, epoch: token.epoch }
  }

  /** 引用计数减一；到零才删除并记审计。返回释放的引用数（0/1）。 */
  function decrement(targetKey, record, leaseId) {
    if (record.count > 1) {
      record.count -= 1
      return 1
    }
    // A persistent desk claim survives the last in-flight action; only an
    // explicit release/releaseAll removes it.
    if (record.persistent) {
      record.count = 0
      return 1
    }
    claims.delete(targetKey)
    emit({ kind: 'claim', key: targetKey, leaseId, action: 'release' })
    return 1
  }

  /**
   * token 定向释放：只有当前记录仍属于同一租约且 epoch 相同才减引用。
   * 被抢占前的旧 token（stale）返回 0，不会误删抢占后重新 acquire 的 claim。
   */
  function releaseToken(token) {
    const existing = claims.get(token.key)
    if (!existing) return 0
    if (existing.leaseId !== token.leaseId) return 0
    if (existing.epoch !== token.epoch) return 0
    return decrement(token.key, existing, token.leaseId)
  }

  /**
   * 释放 claim。推荐用 `release(token)`（act 采用）：epoch 不匹配的旧 token
   * 是 no-op。
   *
   * 兼容形式：
   *   - `release(leaseId)` 释放该租约全部 claim（等同于 releaseAll）；
   *   - `release(leaseId, key)` 按 key 减当前记录的引用，**不带 epoch、
   *     不是 stale-safe**，只留给管理/测试使用；
   *   - `release(leaseId, token)` 在 leaseId 与 token 一致时按 token 处理。
   *
   * 返回值约定：`release` 的 token/lease 形式返回本次减少/释放的**引用数**；
   * desk 的 `release({leaseId,target})` 形式返回 `{ ok:true }`；`releaseAll`
   * 返回释放的**claim（含观察）数**。都对不存在的 claim 幂等。
   *
   * @returns {number | { ok: true }}
   */
  function release(leaseIdOrToken, keyOrToken) {
    // Desk persistent form: release({ leaseId, target }).
    if (
      leaseIdOrToken !== null
      && typeof leaseIdOrToken === 'object'
      && !Array.isArray(leaseIdOrToken)
      && Object.prototype.hasOwnProperty.call(leaseIdOrToken, 'target')
    ) {
      return releasePersistent(leaseIdOrToken.leaseId, leaseIdOrToken.target)
    }

    if (leaseIdOrToken !== null && typeof leaseIdOrToken === 'object') {
      return releaseToken(readToken(leaseIdOrToken))
    }

    const id = requireText(leaseIdOrToken, 'leaseId')
    if (keyOrToken === undefined || keyOrToken === null) return releaseAll(id)

    if (typeof keyOrToken === 'object') {
      const token = readToken(keyOrToken)
      if (token.leaseId !== id) return 0
      return releaseToken(token)
    }

    // Legacy key-targeted release: no epoch, so not stale-safe.
    const targetKey = requireText(keyOrToken, 'key')
    const existing = claims.get(targetKey)
    if (!existing || existing.leaseId !== id) return 0
    return decrement(targetKey, existing, id)
  }

  /**
   * 不管引用计数，释放该租约的全部 claim（撤销/过期时用）。
   * @returns {number} 释放的 claim 数
   */
  function releaseAll(leaseId) {
    const id = requireText(leaseId, 'leaseId')
    let released = 0
    for (const [key, claim] of claims) {
      if (claim.leaseId !== id) continue
      claims.delete(key)
      emit({ kind: 'claim', key, leaseId: id, action: 'release' })
      released += 1
    }
    for (const [key, owners] of observes) {
      if (!owners.delete(id)) continue
      if (owners.size === 0) observes.delete(key)
      emit({ kind: 'claim', key, leaseId: id, action: 'release', mode: 'observe' })
      released += 1
    }
    return released
  }

  function list() {
    const entries = []
    for (const [key, claim] of claims) {
      const out = { key, leaseId: claim.leaseId, exclusive: claim.exclusive }
      if (claim.since !== undefined) out.since = claim.since
      // Transient action claims keep their historical shape (no mode); the
      // visual layer treats them as input by default.
      if (claim.persistent) out.mode = 'input'
      entries.push(out)
    }
    for (const [key, owners] of observes) {
      for (const claim of owners.values()) {
        const out = { key, leaseId: claim.leaseId, mode: 'observe' }
        if (claim.since !== undefined) out.since = claim.since
        entries.push(out)
      }
    }
    return entries
  }

  return { claim, acquire, owner, release, releaseAll, list }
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
