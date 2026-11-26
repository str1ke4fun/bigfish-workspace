/**
 * lease.js —— 租约的签发、校验、撤销与 TTL。
 *
 * 一个租约是一组能力的边界（spec §7.1）：哪些应用能看、看多少、能不能输入、
 * 网页 origins、动作/频率/字符预算，以及有效期。默认拒绝贯穿始终：
 * 没有 allow 就没有能力，没有显式 input allow 就不能输入。
 *
 * 安全约定：
 *   - `create(spec)` 只在返回值里给一次 32 字节随机 secret（64 位十六进制），
 *     服务端只保存它的 SHA-256；
 *   - 公开的 lease 对象（create/verify/get/list/status）永远不含 secret 或哈希；
 *   - 每次 verify 都检查 TTL，过期即记录 `revokedReason: 'expired'`；
 *   - spec 在任何写入/审计之前完成校验，非法则抛 GuiError。
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

import { GuiError } from './errors.js'
import { DETAILS, DEFAULT_BUDGET, INPUTS, attachBudgetState } from './policy.js'

/** 默认 TTL：15 分钟（spec §7.1）。 */
export const DEFAULT_TTL_MS = 900000
/** 租约模式（spec §7.1）。 */
export const MODES = Object.freeze(['observe', 'managed', 'exclusive'])
/** 过期/撤销的租约在状态里保留多久再清理（默认 1 小时）。 */
export const DEFAULT_PRUNE_AFTER_MS = 3_600_000

const MAX_TIMER_MS = 2_147_483_647
const SECRET_BYTES = 32

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function bad(message) {
  throw new GuiError('BAD_ARGS', message)
}

function readStrings(value, field) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) bad(`${field} must be an array`)
  const out = []
  for (const entry of value) {
    if (typeof entry !== 'string') bad(`${field} entries must be strings`)
    const trimmed = entry.trim()
    if (trimmed) out.push(trimmed)
  }
  return out
}

function readEnumMap(value, allowed, field) {
  if (value === undefined || value === null) return {}
  if (!isPlainObject(value)) bad(`${field} must be an object`)
  const out = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string' || !allowed.includes(entry)) {
      bad(`${field}.${key} must be one of ${allowed.join(', ')}`)
    }
    out[key.trim()] = entry
  }
  return out
}

function readEnum(value, allowed, fallback, field) {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !allowed.includes(value)) {
    bad(`${field} must be one of ${allowed.join(', ')}`)
  }
  return value
}

function readBudget(value) {
  const budget = { ...DEFAULT_BUDGET }
  if (value === undefined || value === null) return budget
  if (!isPlainObject(value)) bad('budget must be an object')
  for (const key of ['maxActions', 'maxActionsPer10s', 'maxTypedChars']) {
    if (value[key] === undefined) continue
    const min = key === 'maxTypedChars' ? 0 : 1
    if (!Number.isInteger(value[key]) || value[key] < min) {
      bad(`budget.${key} must be an integer >= ${min}`)
    }
    budget[key] = value[key]
  }
  return budget
}

/**
 * 校验并归一化一个租约 spec。纯函数：不读时钟、不写状态。
 * @param {object} provided
 * @param {number} ttlDefault
 */
function normalizeSpec(provided, ttlDefault) {
  if (provided === undefined) provided = {}
  if (!isPlainObject(provided)) bad('lease spec must be an object')

  const mode = provided.mode === undefined ? 'managed' : provided.mode
  if (typeof mode !== 'string' || !MODES.includes(mode)) {
    bad(`mode must be one of ${MODES.join(', ')}`)
  }

  const actor = provided.actor === undefined ? '' : provided.actor
  if (typeof actor !== 'string') bad('actor must be a string')

  const ttlMs = provided.ttlMs === undefined ? ttlDefault : provided.ttlMs
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    bad('ttlMs must be a positive finite number')
  }

  const appsRaw = provided.apps
  if (appsRaw !== undefined && appsRaw !== null && !isPlainObject(appsRaw)) {
    bad('apps must be an object')
  }
  const apps = {
    allow: readStrings(appsRaw?.allow, 'apps.allow'),
    deny: readStrings(appsRaw?.deny, 'apps.deny'),
  }

  const webRaw = provided.web
  if (webRaw !== undefined && webRaw !== null && !isPlainObject(webRaw)) {
    bad('web must be an object')
  }
  const web = { origins: readStrings(webRaw?.origins, 'web.origins') }

  const detail = readEnumMap(provided.detail, DETAILS, 'detail')
  const defaultDetail = readEnum(provided.defaultDetail, DETAILS, 'structure', 'defaultDetail')
  const input = readEnumMap(provided.input, INPUTS, 'input')
  const defaultInput = readEnum(provided.defaultInput, INPUTS, 'deny', 'defaultInput')
  const budget = readBudget(provided.budget)

  // Display capture is deny-by-default: a lease must opt into `any` or name
  // the display id (`primary`) before displaySnapshot will capture.
  const displayScope = provided.displayScope === undefined ? 'none' : provided.displayScope
  if (typeof displayScope !== 'string' || !displayScope.trim()) {
    bad('displayScope must be a non-empty string')
  }

  const presence = provided.presence === undefined ? false : provided.presence
  if (typeof presence !== 'boolean') bad('presence must be a boolean')

  // observe 只能看：任何显式 input allow（含 defaultInput）都拒绝。
  if (mode === 'observe') {
    if (defaultInput === 'allow' || Object.values(input).includes('allow')) {
      throw new GuiError('MODE_DENIED', 'observe leases cannot grant input')
    }
  }

  return {
    actor: actor.trim().slice(0, 200),
    mode,
    apps,
    web,
    detail,
    defaultDetail,
    input,
    defaultInput,
    ttlMs,
    budget,
    displayScope: displayScope.trim(),
    presence,
  }
}

/** 只含公开字段的租约副本（不含 secret/哈希）。 */
function snapshot(record) {
  const lease = record.lease
  const out = {
    id: lease.id,
    actor: lease.actor,
    mode: lease.mode,
    apps: { allow: [...lease.apps.allow], deny: [...lease.apps.deny] },
    web: { origins: [...lease.web.origins] },
    detail: { ...lease.detail },
    defaultDetail: lease.defaultDetail,
    input: { ...lease.input },
    defaultInput: lease.defaultInput,
    ttlMs: lease.ttlMs,
    budget: { ...lease.budget },
    displayScope: lease.displayScope,
    presence: lease.presence,
    createdAt: lease.createdAt,
    expiresAt: lease.expiresAt,
  }
  if (record.revokedReason) out.revokedReason = record.revokedReason
  // Attach the record's budget counters so every snapshot of this lease shares
  // the same window; pruning the record also drops the counters.
  attachBudgetState(out, record.budgetState)
  return out
}

function normalizeReason(reason) {
  if (typeof reason !== 'string') return 'revoked'
  const cleaned = reason.trim().replace(/[\r\n]+/g, ' ').slice(0, 200)
  return cleaned || 'revoked'
}

/**
 * 创建租约存储。
 *
 * @param {{
 *   now?: () => number,
 *   audit?: { write(entry: object): unknown },
 *   ttlDefault?: number,
 *   pruneAfterMs?: number,
 *   onRevoke?: (lease: object) => void,
 *   onExpire?: (lease: object) => void,
 * }} [options]
 *   `pruneAfterMs` is how long an expired/revoked lease stays visible in
 *   `get`/`list`/`status` before its record (and budget state) is removed.
 *   `onRevoke`/`onExpire` run once when a lease transitions to that state, so
 *   the service can release its claims and stop an unneeded driver. Hook
 *   failures are swallowed like audit failures.
 * @returns {{
 *   create(spec?: object): { lease: object, secret: string },
 *   verify(secret: string): object | null,
 *   get(id: string): object | null,
 *   revoke(id: string, reason?: string): boolean,
 *   list(): object[],
 *   status(): { active: number, total: number, leases: object[] },
 *   dispose(): void,
 * }}
 */
export function createLeaseStore({
  now = Date.now,
  audit,
  ttlDefault = DEFAULT_TTL_MS,
  pruneAfterMs = DEFAULT_PRUNE_AFTER_MS,
  onRevoke,
  onExpire,
} = {}) {
  if (typeof now !== 'function') throw new TypeError('lease now must be a function')
  if (audit !== undefined && (audit === null || typeof audit.write !== 'function')) {
    throw new TypeError('lease audit must expose write(entry)')
  }
  if (onRevoke !== undefined && typeof onRevoke !== 'function') {
    throw new TypeError('lease onRevoke must be a function')
  }
  if (onExpire !== undefined && typeof onExpire !== 'function') {
    throw new TypeError('lease onExpire must be a function')
  }
  if (typeof ttlDefault !== 'number' || !Number.isFinite(ttlDefault) || ttlDefault <= 0) {
    throw new TypeError('lease ttlDefault must be a positive finite number')
  }
  if (typeof pruneAfterMs !== 'number' || !Number.isFinite(pruneAfterMs) || pruneAfterMs < 0) {
    throw new TypeError('lease pruneAfterMs must be a non-negative finite number')
  }

  /** id -> { lease, hash, revokedReason, revokedAt, timer, budgetState } */
  const records = new Map()
  let disposed = false

  function currentTime() {
    try {
      const ms = Number(now())
      return Number.isFinite(ms) ? ms : null
    } catch {
      return null
    }
  }

  function emit(entry) {
    if (!audit) return
    try {
      const pending = audit.write(entry)
      if (pending && typeof pending.then === 'function') {
        pending.then(undefined, () => {})
      }
    } catch {
      // 审计失败不影响租约本身（spec §7.5）。
    }
  }

  /** Run a lifecycle hook once; a broken hook must not break the lease op. */
  function notify(hook, record) {
    if (!hook) return
    try {
      hook(snapshot(record))
    } catch {
      // The store stays authoritative even when a consumer hook fails.
    }
  }

  function clearTimer(record) {
    if (record.timer) {
      clearTimeout(record.timer)
      record.timer = null
    }
  }

  function expire(record, at) {
    if (record.revokedReason) return false
    record.revokedReason = 'expired'
    record.revokedAt = Number.isFinite(at) ? at : record.lease.expiresAt
    clearTimer(record)
    emit({ event: 'lease.expire', leaseId: record.lease.id })
    notify(onExpire, record)
    return true
  }

  /** Drop revoked/expired records once the grace period has elapsed. */
  function pruneRevoked(at) {
    for (const [id, record] of records) {
      if (!record.revokedReason || record.revokedAt === null) continue
      if (at - record.revokedAt >= pruneAfterMs) {
        clearTimer(record)
        records.delete(id)
      }
    }
  }

  /** Mark one lease's TTL and prune it when it is past the grace period. */
  function sweepOne(record) {
    const ms = currentTime()
    if (ms === null) return
    if (!record.revokedReason && ms >= record.lease.expiresAt) expire(record, ms)
    if (record.revokedReason && record.revokedAt !== null && ms - record.revokedAt >= pruneAfterMs) {
      clearTimer(record)
      records.delete(record.lease.id)
    }
  }

  function sweepAll(ms = currentTime()) {
    if (ms === null) return
    for (const record of records.values()) {
      if (!record.revokedReason && ms >= record.lease.expiresAt) expire(record, ms)
    }
    pruneRevoked(ms)
  }

  function scheduleExpiry(record) {
    const ms = currentTime()
    if (ms === null) return
    const delay = record.lease.expiresAt - ms
    if (delay <= 0) {
      expire(record, ms)
      return
    }
    // setTimeout cannot represent delays beyond a signed 32-bit int. Larger
    // TTLs stay lazy: every verify/get/list/status still enforces the TTL.
    if (delay > MAX_TIMER_MS) return
    record.timer = setTimeout(() => {
      record.timer = null
      const at = currentTime()
      if (at !== null && at >= record.lease.expiresAt) {
        expire(record, at)
        pruneRevoked(at)
      }
    }, delay)
    record.timer.unref?.()
  }

  function create(spec) {
    if (disposed) bad('lease store is disposed')

    // Validate everything before allocating an id or touching state/audit.
    const normalized = normalizeSpec(spec, ttlDefault)
    const createdAt = currentTime()
    if (createdAt === null) bad('clock returned a non-finite time')
    const expiresAt = createdAt + normalized.ttlMs
    if (!Number.isFinite(expiresAt)) bad('ttlMs overflows the lease timestamp')

    let id
    do {
      id = `lse_${randomBytes(12).toString('hex')}`
    } while (records.has(id))

    const secret = randomBytes(SECRET_BYTES).toString('hex')
    const hash = createHash('sha256').update(secret, 'utf8').digest()

    const lease = {
      id,
      actor: normalized.actor,
      mode: normalized.mode,
      apps: normalized.apps,
      web: normalized.web,
      detail: normalized.detail,
      defaultDetail: normalized.defaultDetail,
      input: normalized.input,
      defaultInput: normalized.defaultInput,
      ttlMs: normalized.ttlMs,
      budget: normalized.budget,
      displayScope: normalized.displayScope,
      presence: normalized.presence,
      createdAt,
      expiresAt,
    }

    const record = {
      lease,
      hash,
      revokedReason: null,
      revokedAt: null,
      timer: null,
      budgetState: { count: 0, typedChars: 0, times: [] },
    }
    records.set(id, record)
    scheduleExpiry(record)
    emit({
      event: 'lease.create',
      leaseId: id,
      actor: lease.actor,
      mode: lease.mode,
      ttlMs: lease.ttlMs,
    })

    return { lease: snapshot(record), secret }
  }

  function verify(secret) {
    if (disposed) return null
    if (typeof secret !== 'string' || secret.length === 0) return null

    const presented = createHash('sha256').update(secret, 'utf8').digest()
    const ms = currentTime()
    // A broken clock cannot enforce the TTL, so fail closed.
    if (ms === null) return null

    // Expire/prune stale leases before scanning so the map stays bounded and
    // verify is O(live leases), not O(every lease ever issued).
    sweepAll(ms)

    for (const record of records.values()) {
      let matches = false
      try {
        matches = timingSafeEqual(record.hash, presented)
      } catch {
        matches = false
      }
      if (!matches) continue

      if (ms >= record.lease.expiresAt) {
        expire(record, ms)
        return null
      }
      if (record.revokedReason) return null
      return snapshot(record)
    }
    return null
  }

  function get(id) {
    if (disposed) return null
    const record = records.get(id)
    if (!record) return null
    sweepOne(record)
    // sweepOne may have pruned a lease past the grace period.
    return records.has(id) ? snapshot(record) : null
  }

  function revoke(id, reason) {
    if (disposed) return false
    const record = records.get(id)
    if (!record) return false

    // If the TTL already elapsed, expiry wins and is recorded as such.
    sweepOne(record)
    if (!records.has(id)) return false
    if (record.revokedReason) {
      clearTimer(record)
      return true
    }

    record.revokedReason = normalizeReason(reason)
    record.revokedAt = currentTime() ?? record.lease.expiresAt
    clearTimer(record)
    emit({ event: 'lease.revoke', leaseId: record.lease.id, reason: record.revokedReason })
    notify(onRevoke, record)
    return true
  }

  function list() {
    if (disposed) return []
    sweepAll()
    return [...records.values()].map(snapshot)
  }

  function status() {
    if (disposed) return { active: 0, total: 0, leases: [] }
    sweepAll()
    const leases = [...records.values()].map(snapshot)
    return {
      active: leases.filter((lease) => !lease.revokedReason).length,
      total: leases.length,
      leases,
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const record of records.values()) clearTimer(record)
    records.clear()
  }

  return { create, verify, get, revoke, list, status, dispose }
}
