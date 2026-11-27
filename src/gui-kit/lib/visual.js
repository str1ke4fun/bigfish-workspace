/**
 * visual.js —— 内存态桌面视觉状态（spec overlay §5.1）。
 *
 * gui-kit 的 observe/act 在每次成功调用后写入这里；dsh-fish/桌宠通过
 * `GET /control/visual` 只读拉取，用于画边框、候选和动作点。这里不保存
 * 截图、元素值或输入正文，只保存窗口身份、脱敏标题、物理像素 bounds 和
 * 最近动作。
 *
 * TTL（spec overlay §5.1）：
 *   - observe 30s：最近被 `observe.snapshot`/`web.snapshot`/`frames` 看过的目标；
 *   - input 随 claim：动作过的目标由 claim/租约生命周期决定，默认不按时间过期，
 *     由 `forgetLease()` 或 `sweep({ claimedKeys })` 清理；
 *   - blocked 15s：最近动作失败且需要人的目标；
 *   - lastAction 5s：只保留最近一个动作点；
 *   - candidate 60s：候选窗口。
 *
 * 标题隐藏由 detail 决定：`structure`/`none` 返回 `[标题已隐藏]`；denied 候选
 * 无论 detail 都只保留 app 名。调用方通常已经脱敏，这里再兜一次底。
 */

import { targetKey } from './targets.js'

export const HIDDEN_TITLE = '[标题已隐藏]'

export const DEFAULT_VISUAL_TTL = Object.freeze({
  observe: 30_000,
  input: null,
  blocked: 15_000,
  lastAction: 5_000,
  candidate: 60_000,
})

const TARGET_MODES = new Set(['observe', 'input', 'blocked'])
const CANDIDATE_STATUSES = new Set(['allowed', 'denied', 'out_of_scope'])
const HIDDEN_DETAILS = new Set(['structure', 'none'])

function finiteOr(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function cloneBounds(value) {
  if (!value || typeof value !== 'object') return null
  return {
    x: finiteOr(value.x, 0),
    y: finiteOr(value.y, 0),
    width: Math.max(0, finiteOr(value.width, 0)),
    height: Math.max(0, finiteOr(value.height, 0)),
  }
}

function titleFor(entry) {
  if (HIDDEN_DETAILS.has(entry.detail)) return HIDDEN_TITLE
  return String(entry.title ?? '')
}

function identityOf(target) {
  if (target && target.kind === 'window') {
    return { windowId: target.windowId, pid: target.pid }
  }
  if (target && target.kind === 'tab') {
    return { targetId: target.targetId, tabId: target.tabId, browserPid: target.browserPid }
  }
  if (target && target.kind === 'display') {
    return { display: target.id }
  }
  return {}
}

/**
 * Validate and merge TTL overrides. `input` is claim-governed by default: a
 * number turns it into a time TTL, `null` keeps it until the lease/claim ends.
 */
function normalizeTtl(ttl) {
  const source = ttl && typeof ttl === 'object' ? ttl : {}
  const out = { ...DEFAULT_VISUAL_TTL }
  for (const key of ['observe', 'blocked', 'lastAction', 'candidate']) {
    if (source[key] === undefined) continue
    const value = Number(source[key])
    if (!Number.isFinite(value) || value < 0) {
      throw new TypeError(`visual ttl.${key} must be a non-negative number`)
    }
    out[key] = value
  }
  if (source.input !== undefined) {
    if (source.input === null) {
      out.input = null
    } else {
      const value = Number(source.input)
      if (!Number.isFinite(value) || value < 0) {
        throw new TypeError('visual ttl.input must be null or a non-negative number')
      }
      out.input = value
    }
  }
  return out
}

/**
 * Create the process-local visual store.
 *
 * @param {{ now?: () => number, ttl?: object }} [options]
 * @returns {{
 *   observe(entry: object): object | null,
 *   action(entry: object): object | null,
 *   candidate(entry: object): object | null,
 *   dismiss(windowId: number|string, options?: { leaseId?: string }): number,
 *   forgetTarget(options: { leaseId: string, target: object, mode?: string }): number,
 *   forgetLease(leaseId: string): number,
 *   snapshot(options?: { display?: string, claimedKeys?: Set<string> }): object,
 *   sweep(options?: { claimedKeys?: Set<string> }): void,
 * }}
 */
export function createVisualStore({ now = Date.now, ttl } = {}) {
  if (typeof now !== 'function') throw new TypeError('visual now must be a function')
  const settings = normalizeTtl(ttl)

  /** @type {Map<string, object>} */
  const targets = new Map()
  /** @type {Map<string, object>} */
  const candidates = new Map()
  /** @type {object | null} */
  let lastAction = null

  function safeNow() {
    try {
      const value = Number(now())
      return Number.isFinite(value) ? value : 0
    } catch {
      return 0
    }
  }

  function timestampOf(value) {
    const number = Number(value)
    return Number.isFinite(number) ? number : safeNow()
  }

  function expiryFor(mode, at) {
    if (mode === 'input') return settings.input === null ? null : at + settings.input
    if (mode === 'blocked') return at + settings.blocked
    return at + settings.observe
  }

  /** Refresh insertion order so snapshots read oldest → newest deterministically. */
  function touch(map, key, entry) {
    map.delete(key)
    map.set(key, entry)
  }

  function keyOf(target) {
    return targetKey(target)
  }

  function observe({
    leaseId,
    target,
    app,
    title,
    bounds,
    detail,
    mode = 'observe',
    minimized,
    onScreen,
    at,
  } = {}) {
    if (!TARGET_MODES.has(mode)) throw new TypeError(`unknown visual mode: ${String(mode)}`)
    const key = keyOf(target)
    const observedAt = timestampOf(at)
    const prior = targets.get(key)
    // A claim-backed input border is stronger than a passive observe or a
    // foreign lease's blocked failure: neither may downgrade it. An explicit
    // `blocked` write from the owning lease still replaces it so its own
    // failure is visible.
    const foreignInput = prior && prior.mode === 'input' && prior.leaseId !== leaseId
    const keepInput = prior && prior.mode === 'input'
      && (mode === 'observe' || (mode === 'blocked' && foreignInput))
    const nextMode = keepInput ? 'input' : mode
    const entry = {
      key,
      target: { ...target },
      leaseId: keepInput ? prior.leaseId : leaseId,
      app: String(app ?? prior?.app ?? ''),
      title: String(title ?? prior?.title ?? ''),
      bounds: bounds === undefined ? (prior?.bounds ?? null) : cloneBounds(bounds),
      detail: String(detail ?? prior?.detail ?? 'structure'),
      mode: nextMode,
      at: observedAt,
      lastActionAt: prior?.lastActionAt ?? 0,
      taskId: prior?.taskId ?? null,
      minimized: minimized === undefined ? (prior?.minimized ?? false) : Boolean(minimized),
      onScreen: onScreen === undefined ? (prior?.onScreen ?? true) : Boolean(onScreen),
      expiresAt: expiryFor(nextMode, observedAt),
    }
    touch(targets, key, entry)
    return entry
  }

  function action({
    leaseId,
    target,
    action: actionName,
    point,
    app,
    title,
    bounds,
    detail,
    minimized,
    onScreen,
    at,
  } = {}) {
    const key = keyOf(target)
    const actionAt = timestampOf(at)
    const prior = targets.get(key)
    const entry = {
      key,
      target: { ...(prior?.target ?? {}), ...target },
      leaseId,
      app: String(app ?? prior?.app ?? ''),
      title: String(title ?? prior?.title ?? ''),
      bounds: bounds === undefined ? (prior?.bounds ?? null) : cloneBounds(bounds),
      detail: String(detail ?? prior?.detail ?? 'structure'),
      mode: 'input',
      at: prior?.at ?? actionAt,
      lastActionAt: actionAt,
      taskId: prior?.taskId ?? null,
      minimized: minimized === undefined ? (prior?.minimized ?? false) : Boolean(minimized),
      onScreen: onScreen === undefined ? (prior?.onScreen ?? true) : Boolean(onScreen),
      expiresAt: expiryFor('input', actionAt),
    }
    touch(targets, key, entry)

    const normalizedPoint = point && typeof point === 'object' ? { ...point } : null
    const projected = {
      action: String(actionName ?? ''),
      at: actionAt,
      points: normalizedPoint,
      target: { ...target },
      leaseId,
      expiresAt: actionAt + settings.lastAction,
    }
    lastAction = projected
    return entry
  }

  function candidate({
    leaseId,
    target,
    app,
    title,
    bounds,
    display,
    status = 'allowed',
    reason = '',
    detail,
    input = 'deny',
    claimed,
    firstSeen,
    lastSeen,
    at,
  } = {}) {
    if (!CANDIDATE_STATUSES.has(status)) {
      throw new TypeError(`unknown candidate status: ${String(status)}`)
    }
    const targetIdentity = keyOf(target)
    const windowId = target && target.kind === 'window' ? target.windowId : undefined
    const key = windowId === undefined ? `c:${targetIdentity}` : `c:${windowId}`
    const seenAt = timestampOf(at ?? lastSeen)
    const prior = candidates.get(key)
    const entry = {
      key,
      target: { ...target },
      leaseId,
      windowId,
      pid: target && target.kind === 'window' ? target.pid : undefined,
      app: String(app ?? prior?.app ?? ''),
      title: String(title ?? prior?.title ?? ''),
      bounds: bounds === undefined ? (prior?.bounds ?? null) : cloneBounds(bounds),
      display: String(display ?? prior?.display ?? ''),
      status,
      reason: String(reason ?? ''),
      detail: String(detail ?? prior?.detail ?? 'structure'),
      input: String(input ?? prior?.input ?? 'deny'),
      claimed: claimed === undefined ? Boolean(prior?.claimed) : Boolean(claimed),
      firstSeen: prior?.firstSeen ?? timestampOf(firstSeen ?? seenAt),
      lastSeen: seenAt,
      expiresAt: seenAt + settings.candidate,
    }
    touch(candidates, key, entry)
    return entry
  }

  /**
   * Remove candidates by window id. With `{ leaseId }`, only candidates
   * recorded by that lease are removed, so one lease cannot dismiss another
   * lease's candidates. Without it the removal is global (store-level admin).
   */
  function dismiss(windowId, options = {}) {
    if (windowId === undefined || windowId === null || String(windowId) === '') return 0
    const leaseId = options && typeof options === 'object' ? options.leaseId : undefined
    let removed = 0
    for (const [key, entry] of candidates) {
      if (String(entry.windowId) !== String(windowId)) continue
      if (leaseId !== undefined && String(entry.leaseId) !== String(leaseId)) continue
      candidates.delete(key)
      removed += 1
    }
    return removed
  }

  /**
   * Drop one target entry if it is owned by `leaseId` (and, optionally, still
   * in `mode`). Used when an advisory observe claim is released.
   */
  function forgetTarget({ leaseId, target, mode } = {}) {
    if (!leaseId || !target) return 0
    let key
    try {
      key = keyOf(target)
    } catch {
      return 0
    }
    const entry = targets.get(key)
    if (!entry || entry.leaseId !== leaseId) return 0
    if (mode !== undefined && entry.mode !== mode) return 0
    targets.delete(key)
    return 1
  }

  function forgetLease(leaseId) {
    let removed = 0
    for (const [key, entry] of targets) {
      if (entry.leaseId !== leaseId) continue
      targets.delete(key)
      removed += 1
    }
    if (lastAction && lastAction.leaseId === leaseId) lastAction = null
    for (const [key, entry] of candidates) {
      if (entry.leaseId !== leaseId) continue
      candidates.delete(key)
      removed += 1
    }
    return removed
  }

  function sweep({ claimedKeys } = {}) {
    const at = safeNow()
    const claimed = claimedKeys instanceof Set ? claimedKeys : null
    for (const [key, entry] of targets) {
      if (entry.mode === 'input') {
        if (claimed && !claimed.has(key)) {
          targets.delete(key)
          continue
        }
        if (entry.expiresAt !== null && at >= entry.expiresAt) targets.delete(key)
        continue
      }
      if (entry.expiresAt !== null && at >= entry.expiresAt) targets.delete(key)
    }
    if (lastAction && at >= lastAction.expiresAt) lastAction = null
    for (const [key, entry] of candidates) {
      if (at >= entry.expiresAt) candidates.delete(key)
    }
  }

  function displayMatches(entry, display) {
    if (!display) return true
    if (!entry.display) return true
    return entry.display === display
  }

  function projectTarget(entry) {
    const out = {
      ...identityOf(entry.target),
      app: entry.app,
      title: titleFor(entry),
      bounds: entry.bounds ? { ...entry.bounds } : null,
      minimized: Boolean(entry.minimized),
      onScreen: Boolean(entry.onScreen),
      leaseId: entry.leaseId,
      mode: entry.mode,
      claimedBy: entry.mode === 'input' ? entry.leaseId : null,
      taskId: entry.taskId ?? null,
      detail: entry.detail,
      at: entry.at,
      lastActionAt: entry.lastActionAt,
    }
    return out
  }

  function projectLastAction() {
    if (!lastAction) return null
    const out = {
      ...identityOf(lastAction.target),
      action: lastAction.action,
      at: lastAction.at,
    }
    const point = lastAction.points
    if (point) {
      if (typeof point.x === 'number' && Number.isFinite(point.x)) out.x = point.x
      if (typeof point.y === 'number' && Number.isFinite(point.y)) out.y = point.y
      if (typeof point.screenX === 'number' && Number.isFinite(point.screenX)) {
        out.screenX = point.screenX
      }
      if (typeof point.screenY === 'number' && Number.isFinite(point.screenY)) {
        out.screenY = point.screenY
      }
    }
    return out
  }

  function projectCandidate(entry) {
    const out = {
      ...identityOf(entry.target),
      app: entry.app,
      title: entry.status === 'denied' ? HIDDEN_TITLE : titleFor(entry),
      bounds: entry.bounds ? { ...entry.bounds } : null,
      display: entry.display,
      status: entry.status,
      reason: entry.reason,
      detail: entry.detail,
      input: entry.input,
      claimed: Boolean(entry.claimed),
      firstSeen: entry.firstSeen,
      lastSeen: entry.lastSeen,
    }
    return out
  }

  function snapshot({ display, claimedKeys } = {}) {
    sweep({ claimedKeys })
    const targetList = [...targets.values()]
      .filter((entry) => displayMatches(entry, display))
      .sort((left, right) => {
        const leftAt = Math.max(left.at, left.lastActionAt)
        const rightAt = Math.max(right.at, right.lastActionAt)
        return rightAt - leftAt
      })
      .map(projectTarget)
    const candidateList = [...candidates.values()]
      .filter((entry) => displayMatches(entry, display))
      .sort((left, right) => right.lastSeen - left.lastSeen)
      .map(projectCandidate)
    return {
      targets: targetList,
      lastAction: projectLastAction(),
      candidates: candidateList,
      display: display ?? null,
    }
  }

  return {
    observe,
    action,
    candidate,
    dismiss,
    forgetTarget,
    forgetLease,
    snapshot,
    sweep,
  }
}
