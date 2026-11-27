/**
 * act.js —— 窗口输入动作（spec §6.3）。
 *
 * 每个动作都走同一道关：
 *   1. 重新核对租约（过期/撤销 → `LEASE_EXPIRED`），先于任何驱动调用；
 *   2. 解析 delivery：默认 `background`，只有 `exclusive` 租约能请求
 *      `foreground`（`MODE_DENIED`），且永不自动升级；
 *   3. 重新列窗口、套用租约 allow/deny；`detail:'none'` 拒绝（`DETAIL_NONE`），
 *      未显式允许输入的应用拒绝（`INPUT_DENIED`）；
 *   4. `checkBudget` 记动作/频率/字符预算（`RATE_LIMITED` / `ACTION_BUDGET`）；
 *   5. 调用驱动，`delivery_mode` 原样带上；驱动错误保留自己的 code。
 *
 * 坐标点击必须带 `captureId`（`CAPTURE_REQUIRED`），坐标是窗口截图图像像素。
 * 输入文字先过凭据形态检查（`sk-`、Bearer、password/cookie 赋值、长 base64），
 * 命中即 `INPUT_DENIED`；普通代码和中文不拦。
 *
 * 本文件不碰剪贴板，也不暴露 `run_script` / `kill_app` / `move_cursor` /
 * `bring_to_front`。
 *
 * 目标归属（spec §7.4）：调用方可以提供可选的 `claims`。提供时，每个动作在
 * 任何驱动调用之前先 acquire 目标 key（`targetKey(target)`）；别的租约占用
 * 同一目标 → `TARGET_BUSY`，exclusive 租约可以抢占非独占 claim。动作结束
 * （成功或失败）只释放本租约这一个 key 的 claim。没有 `claims` 时行为不变。
 * 注意 claim 只是归属/记账，不替代本层的租约、delivery、input、预算闸门。
 */

import { assertCapture, captureInfo } from './captures.js'
import { CODES, GuiError } from './errors.js'
import { cachedElementFrame } from './observe.js'
import { checkBudget, resolveDetail, resolveInput } from './policy.js'
import { findWindowTarget, targetKey } from './targets.js'

/** 允许的 delivery；`foreground` 还要求 `lease.mode === 'exclusive'`。 */
const DELIVERIES = Object.freeze(['background', 'foreground'])
const HIDDEN_TITLE = '[标题已隐藏]'
/** 驱动只接受这三个修饰键（与 host-cua v1 一致）。 */
const MODIFIERS = Object.freeze(['ctrl', 'shift', 'alt'])
/**
 * 允许按下的单键：字母、数字、导航/编辑键与 F1–F12。按白名单而不是黑名单，
 * 因为别名（`esc`、`del`、`lwin`…）会让黑名单漏掉宿主级组合。没有列出的
 * 一律拒绝。
 */
const SAFE_KEYS = new Set([
  ...'abcdefghijklmnopqrstuvwxyz'.split(''),
  ...'0123456789'.split(''),
  'space', 'tab', 'enter', 'return', 'escape', 'backspace', 'delete',
  'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown',
  ...Array.from({ length: 12 }, (_, index) => `f${index + 1}`),
])
/** 键名/修饰符里出现这些片段就是在操作宿主系统。 */
const HOST_KEY_PARTS = ['win', 'super', 'meta', 'cmd', 'os']
const SCROLL_DIRECTIONS = new Set(['up', 'down', 'left', 'right'])


/**
 * 凭据形态。故意窄：宁可漏掉一句，也不要把普通代码/中文当成秘密。
 *   - `sk-` / Bearer 是明确的 API 凭据前缀；
 *   - password/cookie/token 赋值只在右侧是紧凑 token 时才命中，
 *     `token = getToken()`、`req.body.password` 这类代码不会误报；
 *   - 长 base64（40+ 字符）是常见 token 形态。
 */
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /\b(?:password|passwd|pwd|cookie|session(?:id)?|token|api[_-]?key|access[_-]?key|secret(?:[_-]?key)?|client[_-]?secret)\b\s*[:=：]\s*["']?[A-Za-z0-9+/_~:-]{4,}["']?(?![\w.(])/i,
  /(?:密码|口令|密钥|令牌)\s*[:=：]\s*[A-Za-z0-9+/_~:-]{4,}(?![\w.])/,
  /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/=])/,
]

function bad(message) {
  throw new GuiError('BAD_ARGS', message)
}

/**
 * 这段文字看起来像不像凭据。
 * @param {unknown} text
 * @returns {{ hit: boolean, why: string }}
 */
export function looksLikeSecret(text) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  if (!value) return { hit: false, why: '' }
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(value)) return { hit: true, why: String(pattern) }
  }
  return { hit: false, why: '' }
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/** 调用方注入的时钟；坏了就 fail closed（预算需要有限时间戳）。 */
function clockOf(now) {
  let ms
  try {
    ms = Number(now())
  } catch {
    ms = Number.NaN
  }
  if (!Number.isFinite(ms)) bad('act requires a finite now')
  return ms
}

/**
 * 再次确认租约仍然可用。租约对象由 lease store 校验后直接传入，budget 状态
 * 是符号键，任何展开/克隆都会丢计数，所以这里只读、不改。
 */
function assertLiveLease(lease, at) {
  if (!lease || typeof lease !== 'object' || typeof lease.id !== 'string' || !lease.id.trim()) {
    throw new GuiError('LEASE_REQUIRED', 'act requires a verified lease')
  }
  if (lease.revokedReason) {
    throw new GuiError('LEASE_EXPIRED', 'lease has been revoked')
  }
  // Fail closed: a lease without a usable expiry is not trusted, even though
  // store-issued leases always carry one. This is the second authorization
  // check, so a hand-built/forged lease must not become immortal here.
  const expiresAt = Number(lease.expiresAt)
  if (!Number.isFinite(expiresAt) || at >= expiresAt) {
    throw new GuiError('LEASE_EXPIRED', 'lease has no valid expiry')
  }
}

/** `background` 是默认；`foreground` 只属于 exclusive 租约，绝不自动升级。 */
function resolveDelivery(lease, delivery) {
  const mode = delivery === undefined || delivery === null ? 'background' : delivery
  if (typeof mode !== 'string' || !DELIVERIES.includes(mode)) {
    bad(`delivery must be one of ${DELIVERIES.join(', ')}`)
  }
  if (mode === 'foreground' && lease.mode !== 'exclusive') {
    throw new GuiError('MODE_DENIED', 'foreground delivery requires an exclusive lease')
  }
  return mode
}

/** 可选的 ref：缺失/空字符串视为未提供，非字符串或纯空白报错。 */
function optionalRef(ref) {
  if (ref === undefined || ref === null) return ''
  if (typeof ref !== 'string') bad('ref must be a string')
  return ref.trim()
}

function requiredRef(ref, field = 'ref') {
  const value = optionalRef(ref)
  if (!value) bad(`${field} is required`)
  return value
}

/** 坐标动作的 captureId：缺失/空 → `CAPTURE_REQUIRED`。 */
function requiredCapture(captureId) {
  if (typeof captureId !== 'string' || !captureId.trim()) {
    throw new GuiError('CAPTURE_REQUIRED', 'coordinate actions require a captureId')
  }
  return captureId.trim()
}

function optionalButton(button) {
  if (button === undefined || button === null) return ''
  if (typeof button !== 'string' || !button.trim()) bad('button must be a non-empty string')
  return button.trim()
}

function optionalCount(count) {
  if (count === undefined || count === null) return 0
  const value = Number(count)
  if (!Number.isInteger(value) || value < 1) bad('count must be a positive integer')
  return value
}

/** 单个按键：小写、必须在安全白名单里；`ctrl+n` 要用 modifiers 分开传。 */
function normalizeKey(key) {
  if (typeof key !== 'string') bad('pressKey requires a key')
  const value = key.trim().toLowerCase()
  const hostKey = HOST_KEY_PARTS.some((part) => value.includes(part))
  if (!value || hostKey || !SAFE_KEYS.has(value)) {
    bad(`pressKey does not support key: ${key}`)
  }
  return value
}

function normalizeModifiers(modifiers) {
  if (modifiers === undefined || modifiers === null) return []
  if (!Array.isArray(modifiers)) bad('pressKey modifiers must be an array')
  const out = []
  for (const raw of modifiers) {
    if (typeof raw !== 'string') bad('pressKey modifiers must be strings')
    const value = raw.trim().toLowerCase()
    const hostModifier = HOST_KEY_PARTS.some((part) => value.includes(part))
    if (hostModifier || !MODIFIERS.includes(value)) {
      bad('pressKey modifiers must be ctrl, shift or alt')
    }
    if (!out.includes(value)) out.push(value)
  }
  return out
}

/** 这些组合会操作宿主系统（切窗、关程序、注销），不是在目标窗口里打字。 */
function assertSafeCombo(key, modifiers) {
  const mods = new Set(modifiers)
  if (mods.has('alt') && (key === 'f4' || key === 'tab' || key === 'escape')) {
    bad(`pressKey refuses system combo: alt+${key}`)
  }
  if (mods.has('ctrl') && mods.has('shift') && key === 'escape') {
    bad('pressKey refuses system combo: ctrl+shift+escape')
  }
  if (mods.has('ctrl') && mods.has('alt') && key === 'delete') {
    bad('pressKey refuses system combo: ctrl+alt+delete')
  }
  if (mods.has('ctrl') && key === 'escape') {
    bad('pressKey refuses system combo: ctrl+escape')
  }
}

function pointOf(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    bad(`drag requires a ${field} point`)
  }
  if (!isFiniteNumber(value.x) || !isFiniteNumber(value.y)) {
    bad(`drag ${field} point requires numeric x and y`)
  }
  return { x: value.x, y: value.y }
}

function normalizeMenuPath(path) {
  const entries = typeof path === 'string' ? [path] : path
  if (!Array.isArray(entries) || entries.length === 0) {
    bad('invokeMenu requires a non-empty path')
  }
  const out = []
  for (const entry of entries) {
    if (typeof entry !== 'string' || !entry.trim()) {
      bad('invokeMenu path entries must be non-empty strings')
    }
    out.push(entry.trim())
  }
  return out
}

/** `driver.supports` 是可选的驱动能力探测；没有声明就是不支持。 */
function supportsReplace(driver) {
  if (typeof driver?.supports !== 'function') return false
  try {
    return driver.supports('replace') === true || driver.supports('type_text.replace') === true
  } catch {
    return false
  }
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim().toLowerCase()
  }
  return ''
}

/** 驱动结果的载荷：structuredContent 优先，其次 JSON text block，最后原对象。 */
function payloadOf(result) {
  if (!result || typeof result !== 'object') return {}
  const structured = result.structuredContent
  if (structured && typeof structured === 'object' && !Array.isArray(structured)) {
    return structured
  }
  const content = Array.isArray(result.content) ? result.content : []
  for (const block of content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    try {
      const parsed = JSON.parse(block.text)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      // Plain diagnostic text: nothing structured to read.
    }
  }
  return result
}

function errorCodeOf(result) {
  const state = payloadOf(result)
  const code = firstString(
    state.error_code,
    state.errorCode,
    state.code,
    state.error?.code,
    state.error?.errorCode,
    state.error?.error_code,
    typeof state.error === 'string' ? state.error : '',
  )
  if (code) return code

  const content = Array.isArray(result?.content) ? result.content : []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      return block.text.trim().toLowerCase()
    }
  }
  return ''
}

/**
 * 驱动失败 → GuiError。已知 code 原样保留（`background_unavailable` 会变成
 * `BACKGROUND_UNAVAILABLE`，不会自动升级 delivery）；未知失败按 `DRIVER_EXIT`
 * 处理，保证错误不会被当成成功。
 */
function driverFailure(code, tool, cause) {
  const raw = String(code ?? '')
  const message = `driver ${tool} failed${raw ? `: ${raw}` : ''}`
  const upper = raw.replace(/-/g, '_').toUpperCase()
  if (upper && CODES[upper]) return new GuiError(upper, message, { cause })

  const needle = raw.toLowerCase()
  if (/(target_gone|window_not_found|no_such_window|window_gone|not_found)/.test(needle)) {
    return new GuiError('TARGET_GONE', message, { cause })
  }
  if (/(bad_args|invalid_argument|invalid_args|invalid_request|malformed|missing_argument)/.test(needle)) {
    return new GuiError('BAD_ARGS', message, { cause })
  }
  return new GuiError('DRIVER_EXIT', message, { retryable: true, cause })
}

/** 调驱动：GuiError 原样穿透，传输层失败统一成 DRIVER_EXIT。 */
async function callDriver(driver, tool, args) {
  let result
  try {
    result = await driver.call(tool, args)
  } catch (err) {
    if (err instanceof GuiError) throw err
    throw driverFailure(err?.code, tool, err)
  }
  if (result?.isError) throw driverFailure(errorCodeOf(result), tool)
  return result
}

/**
 * 只负责调驱动。目标归属在 `runAction` 里完成。
 */
async function dispatch({ driver, tool, args }) {
  return callDriver(driver, tool, args)
}

/**
 * Task 9：目标归属。有 `claims` 时先 acquire 目标 key，再执行 `run`
 * （目标解析、闸门、驱动调用），最后在 `finally` 里用 acquire 返回的 token
 * 释放本次引用。
 *
 * acquire 失败（`TARGET_BUSY`）发生在任何驱动调用之前；exclusive 租约用
 * 抢占语义 acquire。token 带 epoch，被抢占前的旧 release 不会删除抢占后
 * 重新 acquire 的新 claim。release 失败不能掩盖动作结果（或驱动错误），
 * 所以单独包 try/catch。
 *
 * 串行化边界：act 只做引用计数，不负责同一租约内部调用的先后顺序。调用方
 * （Task 10 服务）如果会对同一个目标并发发起输入，必须用
 * `withTargetLock(targetKey(target), fn)` 包住整段调用；claim 的释放只保证
 * 归属不提前消失，不保证输入不交错。
 *
 * @template T
 * @param {{ claims?: object, lease: object, target: object }} deps
 * @param {() => T | Promise<T>} run
 * @returns {Promise<T>}
 */
async function runAction({ claims, lease, target }, run) {
  if (claims === undefined || claims === null) return run()
  if (typeof claims.acquire !== 'function' || typeof claims.release !== 'function') {
    bad('claims must expose acquire and release')
  }

  const key = targetKey(target)
  const token = claims.acquire(lease.id, key, { exclusive: lease.mode === 'exclusive' })
  // `false` is the legacy "busy" signal; createClaims throws instead.
  if (token === false) {
    throw new GuiError('TARGET_BUSY', 'target is claimed by another lease')
  }
  try {
    return await run()
  } finally {
    try {
      if (token !== null && typeof token === 'object') {
        claims.release(token)
      } else {
        // Legacy claims implementations return true and have no token.
        claims.release(lease.id, key)
      }
    } catch {
      // A custom release throwing must not mask the action result or a driver
      // error; the claim then lingers until releaseAll(leaseId).
    }
  }
}

function actionResponse(delivery, result) {
  const out = { ok: true, delivery }
  const state = result?.structuredContent
  if (state && typeof state === 'object' && !Array.isArray(state)) {
    for (const [key, value] of Object.entries(state)) {
      // `ok` and `delivery` are authoritative here: a driver echo must not
      // claim success/failure or a different delivery mode.
      if (key === 'ok' || key === 'delivery') continue
      out[key] = value
    }
  }
  return out
}

/** Center of an element frame in window-local pixels, or null. */
function frameCenter(frame) {
  if (!frame || typeof frame !== 'object') return null
  const x = Number(frame.x)
  const y = Number(frame.y)
  const width = Number(frame.width)
  const height = Number(frame.height)
  if (![x, y, width, height].every(Number.isFinite)) return null
  return { x: x + width / 2, y: y + height / 2 }
}

/** Convert capture-image pixels to window-local pixels (scale by bounds). */
function imagePointToWindow(point, capture, bounds) {
  if (!point || !capture) return null
  const width = Number(bounds?.width)
  const height = Number(bounds?.height)
  if (!(capture.width > 0) || !(capture.height > 0) || !(width > 0) || !(height > 0)) {
    return null
  }
  const x = Number(point.x)
  const y = Number(point.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  return { x: x * (width / capture.width), y: y * (height / capture.height) }
}

/**
 * Screen point for the overlay: window-local x/y plus desktop screenX/screenY.
 * `bounds` are physical desktop pixels, so no DIP conversion is needed here.
 */
function screenPoint(local, bounds) {
  if (!local) return null
  const originX = Number(bounds?.x)
  const originY = Number(bounds?.y)
  return {
    x: Math.round(local.x),
    y: Math.round(local.y),
    screenX: Math.round((Number.isFinite(originX) ? originX : 0) + local.x),
    screenY: Math.round((Number.isFinite(originY) ? originY : 0) + local.y),
  }
}

/**
 * Resolve the visual action point and the target metadata the overlay needs.
 * Element refs use the latest cached snapshot frame; coordinates use the
 * capture image scale; everything else falls back to the window center.
 */
function visualMeta({ window, lease, action, ref, x, y, captureId, to }) {
  const bounds = window.bounds ?? {}
  const detail = resolveDetail(lease, window.app)
  const frame = ref ? cachedElementFrame(window, ref) : null
  let local = frameCenter(frame)
  if (!local && (action === 'click' || action === 'drag')) {
    const pixel = action === 'drag'
      ? to
      : (Number.isFinite(Number(x)) && Number.isFinite(Number(y)) ? { x, y } : null)
    local = imagePointToWindow(pixel, captureInfo(captureId), bounds)
  }
  if (!local) {
    const width = Number(bounds.width)
    const height = Number(bounds.height)
    if (width > 0 && height > 0) local = { x: width / 2, y: height / 2 }
  }
  return {
    action,
    point: screenPoint(local, bounds),
    app: window.app,
    title: detail === 'structure' || detail === 'none'
      ? HIDDEN_TITLE
      : String(window.title ?? ''),
    bounds: bounds && typeof bounds === 'object' ? { ...bounds } : null,
    detail,
    minimized: Boolean(window.minimized),
    onScreen: Boolean(window.onScreen),
  }
}

/** Attach visual metadata without changing the JSON/act wire shape. */
function withVisualMeta(response, meta) {
  Object.defineProperty(response, 'actionVisual', {
    value: meta,
    enumerable: false,
    configurable: true,
  })
  return response
}

/** 公共前置：驱动、时钟、租约存活、delivery。 */
function begin({ driver, lease, now, delivery }) {
  if (!driver || typeof driver.call !== 'function') bad('act requires a driver')
  const at = clockOf(now)
  assertLiveLease(lease, at)
  const mode = resolveDelivery(lease, delivery)
  return { at, mode }
}

/** 公共闸门：重新解析目标 → detail → input → 预算。 */
async function gate({ driver, lease, target, at, kind }) {
  let window
  try {
    window = await findWindowTarget(driver, target, lease.apps)
  } catch (err) {
    if (err instanceof GuiError) throw err
    throw driverFailure(err?.code, 'list_windows', err)
  }
  if (resolveDetail(lease, window.app) === 'none') {
    throw new GuiError('DETAIL_NONE', 'lease detail is none for this app')
  }
  if (resolveInput(lease, window.app) !== 'allow') {
    throw new GuiError('INPUT_DENIED', 'lease does not allow input for this app')
  }
  checkBudget(lease, kind, at)
  return window
}

function baseArgs(window, delivery) {
  return { pid: window.pid, window_id: window.windowId, delivery_mode: delivery }
}

/** The window identity a capture was recorded under. */
function windowTargetOf(window) {
  return { kind: 'window', pid: window.pid, windowId: window.windowId }
}

/**
 * 点击：`ref` 或 (`x` AND `y`) 二选一；坐标必须带 `captureId`。
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'window', pid: number|string, windowId: number|string }} options.target
 * @param {string} [options.ref]
 * @param {number} [options.x] 截图图像像素 x（窗口局部）
 * @param {number} [options.y] 截图图像像素 y（窗口局部）
 * @param {string} [options.captureId]
 * @param {string} [options.button]
 * @param {number} [options.count]
 * @param {'background'|'foreground'} [options.delivery]
 * @param {() => number} [options.now] Clock override (tests).
 * @param {{ acquire(leaseId: string, key: string, options?: object): unknown, release(leaseId: string, key?: string): unknown }} [options.claims]
 *   Optional target claims; when provided the target is acquired before any
 *   driver call and released in `finally`.
 * @returns {Promise<{ ok: true, delivery: string } & object>}
 */
export async function click({
  driver,
  lease,
  target,
  ref,
  x,
  y,
  captureId,
  button,
  count,
  delivery,
  now = Date.now,
  claims,
} = {}) {
  const { at, mode } = begin({ driver, lease, now, delivery })

  const refText = optionalRef(ref)
  const wantsXY = x !== undefined || y !== undefined
  if (refText && wantsXY) bad('click accepts either ref or x/y, not both')
  if (!refText && !wantsXY) bad('click requires ref or x/y')

  let captureText = ''
  if (wantsXY) {
    if (!isFiniteNumber(x) || !isFiniteNumber(y)) {
      bad('click requires numeric x and y')
    }
    captureText = requiredCapture(captureId)
  }
  const buttonText = optionalButton(button)
  const clickCount = optionalCount(count)

  return runAction({ claims, lease, target }, async () => {
    const window = await gate({ driver, lease, target, at, kind: { kind: 'act.click' } })
    const args = baseArgs(window, mode)
    if (refText) {
      args.element_token = refText
    } else {
      // Coordinates are pixels of a known capture owned by this lease/target.
      assertCapture({
        lease,
        target: windowTargetOf(window),
        captureId: captureText,
        points: [{ x, y }],
      })
      args.x = x
      args.y = y
      args.capture_id = captureText
    }
    if (buttonText) args.button = buttonText
    if (clickCount) args.count = clickCount

    const result = await dispatch({ driver, tool: 'click', args })
    return withVisualMeta(actionResponse(mode, result), visualMeta({
      window,
      lease,
      action: 'click',
      ref: refText,
      x,
      y,
      captureId: captureText,
    }))
  })
}

/**
 * 输入文字。文字先过凭据形态检查，再计入字符预算。
 *
 * `replace` 只在 `driver.supports('replace')` 或
 * `driver.supports('type_text.replace')` 为 true 时转发；驱动没有声明能力时
 * 忽略该参数（不假装支持）。
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown>, supports?: Function }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'window', pid: number|string, windowId: number|string }} options.target
 * @param {string} [options.ref]
 * @param {string} options.text
 * @param {boolean} [options.replace]
 * @param {'background'|'foreground'} [options.delivery]
 * @param {() => number} [options.now]
 * @param {{ acquire(leaseId: string, key: string, options?: object): unknown, release(leaseId: string, key?: string): unknown }} [options.claims]
 *   Optional target claims; when provided the target is acquired before any
 *   driver call and released in `finally`.
 * @returns {Promise<{ ok: true, delivery: string } & object>}
 */
export async function typeText({
  driver,
  lease,
  target,
  ref,
  text,
  replace,
  delivery,
  now = Date.now,
  claims,
} = {}) {
  const { at, mode } = begin({ driver, lease, now, delivery })

  if (typeof text !== 'string') bad('typeText requires text')
  if (looksLikeSecret(text).hit) {
    throw new GuiError('INPUT_DENIED', 'typeText refuses credential-shaped text')
  }
  const refText = optionalRef(ref)
  if (replace !== undefined && typeof replace !== 'boolean') {
    bad('replace must be a boolean')
  }

  return runAction({ claims, lease, target }, async () => {
    const window = await gate({ driver, lease, target, at, kind: { kind: 'act.type', text } })
    const args = { ...baseArgs(window, mode), text }
    if (refText) args.element_token = refText
    if (typeof replace === 'boolean' && supportsReplace(driver)) args.replace = replace

    const result = await dispatch({ driver, tool: 'type_text', args })
    return withVisualMeta(actionResponse(mode, result), visualMeta({
      window,
      lease,
      action: 'type',
      ref: refText,
    }))
  })
}

/**
 * 按键/组合键。拒绝 `win` 等系统键和会操作宿主系统的组合。
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'window', pid: number|string, windowId: number|string }} options.target
 * @param {string} options.key Single key, e.g. `enter`、`f5`、`a`.
 * @param {string[]} [options.modifiers] Only `ctrl`/`shift`/`alt`.
 * @param {'background'|'foreground'} [options.delivery]
 * @param {() => number} [options.now]
 * @param {{ acquire(leaseId: string, key: string, options?: object): unknown, release(leaseId: string, key?: string): unknown }} [options.claims]
 *   Optional target claims; when provided the target is acquired before any
 *   driver call and released in `finally`.
 * @returns {Promise<{ ok: true, delivery: string } & object>}
 */
export async function pressKey({
  driver,
  lease,
  target,
  key,
  modifiers,
  delivery,
  now = Date.now,
  claims,
} = {}) {
  const { at, mode } = begin({ driver, lease, now, delivery })

  const keyText = normalizeKey(key)
  const mods = normalizeModifiers(modifiers)
  assertSafeCombo(keyText, mods)

  return runAction({ claims, lease, target }, async () => {
    const window = await gate({ driver, lease, target, at, kind: { kind: 'act.key' } })
    const args = { ...baseArgs(window, mode), key: keyText }
    if (mods.length > 0) args.modifiers = mods

    const result = await dispatch({ driver, tool: 'press_key', args })
    return withVisualMeta(actionResponse(mode, result), visualMeta({
      window,
      lease,
      action: 'key',
    }))
  })
}

/**
 * 滚动。`direction` 为 up/down/left/right，`amount` 为正数。
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'window', pid: number|string, windowId: number|string }} options.target
 * @param {string} [options.ref]
 * @param {'up'|'down'|'left'|'right'} options.direction
 * @param {number} options.amount
 * @param {'background'|'foreground'} [options.delivery]
 * @param {() => number} [options.now]
 * @param {{ acquire(leaseId: string, key: string, options?: object): unknown, release(leaseId: string, key?: string): unknown }} [options.claims]
 *   Optional target claims; when provided the target is acquired before any
 *   driver call and released in `finally`.
 * @returns {Promise<{ ok: true, delivery: string } & object>}
 */
export async function scroll({
  driver,
  lease,
  target,
  ref,
  direction,
  amount,
  delivery,
  now = Date.now,
  claims,
} = {}) {
  const { at, mode } = begin({ driver, lease, now, delivery })

  const refText = optionalRef(ref)
  const dir = typeof direction === 'string' ? direction.trim().toLowerCase() : ''
  if (!SCROLL_DIRECTIONS.has(dir)) bad('scroll requires direction up/down/left/right')
  if (!isFiniteNumber(amount) || amount <= 0) bad('scroll requires a positive amount')

  return runAction({ claims, lease, target }, async () => {
    const window = await gate({ driver, lease, target, at, kind: { kind: 'act.scroll' } })
    const args = { ...baseArgs(window, mode), direction: dir, amount }
    if (refText) args.element_token = refText

    const result = await dispatch({ driver, tool: 'scroll', args })
    return withVisualMeta(actionResponse(mode, result), visualMeta({
      window,
      lease,
      action: 'scroll',
      ref: refText,
    }))
  })
}

/**
 * 拖拽。`from`/`to` 是 `{ x, y }`；坐标是 `captureId` 那张截图的图像像素，
 * 因此 `captureId` 必填，且必须属于本租约、本目标并落在图像范围内。
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'window', pid: number|string, windowId: number|string }} options.target
 * @param {{ x: number, y: number }} options.from
 * @param {{ x: number, y: number }} options.to
 * @param {string} options.captureId Known capture owned by this lease/target.
 * @param {'background'|'foreground'} [options.delivery]
 * @param {() => number} [options.now]
 * @param {{ acquire(leaseId: string, key: string, options?: object): unknown, release(leaseId: string, key?: string): unknown }} [options.claims]
 *   Optional target claims; when provided the target is acquired before any
 *   driver call and released in `finally`.
 * @returns {Promise<{ ok: true, delivery: string } & object>}
 */
export async function drag({
  driver,
  lease,
  target,
  from,
  to,
  captureId,
  delivery,
  now = Date.now,
  claims,
} = {}) {
  const { at, mode } = begin({ driver, lease, now, delivery })

  const start = pointOf(from, 'from')
  const end = pointOf(to, 'to')
  // Drag coordinates are image pixels too: the same known-capture rule applies.
  const captureText = requiredCapture(captureId)

  return runAction({ claims, lease, target }, async () => {
    const window = await gate({ driver, lease, target, at, kind: { kind: 'act.drag' } })
    assertCapture({
      lease,
      target: windowTargetOf(window),
      captureId: captureText,
      points: [start, end],
    })
    const args = {
      ...baseArgs(window, mode),
      scope: 'window',
      from_x: start.x,
      from_y: start.y,
      to_x: end.x,
      to_y: end.y,
      capture_id: captureText,
    }

    const result = await dispatch({ driver, tool: 'drag', args })
    return withVisualMeta(actionResponse(mode, result), visualMeta({
      window,
      lease,
      action: 'drag',
      to: end,
      captureId: captureText,
    }))
  })
}

/**
 * 调起窗口菜单。`path` 是菜单项路径（数组或单个字符串）。
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'window', pid: number|string, windowId: number|string }} options.target
 * @param {string|string[]} options.path
 * @param {'background'|'foreground'} [options.delivery]
 * @param {() => number} [options.now]
 * @param {{ acquire(leaseId: string, key: string, options?: object): unknown, release(leaseId: string, key?: string): unknown }} [options.claims]
 *   Optional target claims; when provided the target is acquired before any
 *   driver call and released in `finally`.
 * @returns {Promise<{ ok: true, delivery: string } & object>}
 */
export async function invokeMenu({
  driver,
  lease,
  target,
  path,
  delivery,
  now = Date.now,
  claims,
} = {}) {
  const { at, mode } = begin({ driver, lease, now, delivery })

  const menuPath = normalizeMenuPath(path)

  return runAction({ claims, lease, target }, async () => {
    const window = await gate({ driver, lease, target, at, kind: { kind: 'act.menu' } })
    const args = { ...baseArgs(window, mode), path: menuPath }

    const result = await dispatch({ driver, tool: 'invoke_menu', args })
    return withVisualMeta(actionResponse(mode, result), visualMeta({
      window,
      lease,
      action: 'menu',
    }))
  })
}

/**
 * 给控件赋值。与 typeText 一样先过凭据形态检查，避免绕过文字检查。
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'window', pid: number|string, windowId: number|string }} options.target
 * @param {string} options.ref
 * @param {string} options.value
 * @param {'background'|'foreground'} [options.delivery]
 * @param {() => number} [options.now]
 * @param {{ acquire(leaseId: string, key: string, options?: object): unknown, release(leaseId: string, key?: string): unknown }} [options.claims]
 *   Optional target claims; when provided the target is acquired before any
 *   driver call and released in `finally`.
 * @returns {Promise<{ ok: true, delivery: string } & object>}
 */
export async function setValue({
  driver,
  lease,
  target,
  ref,
  value,
  delivery,
  now = Date.now,
  claims,
} = {}) {
  const { at, mode } = begin({ driver, lease, now, delivery })

  const refText = requiredRef(ref)
  if (typeof value !== 'string') bad('setValue requires a string value')
  if (looksLikeSecret(value).hit) {
    throw new GuiError('INPUT_DENIED', 'setValue refuses credential-shaped text')
  }

  return runAction({ claims, lease, target }, async () => {
    const window = await gate({ driver, lease, target, at, kind: { kind: 'act.setValue' } })
    const args = { ...baseArgs(window, mode), element_token: refText, value }

    const result = await dispatch({ driver, tool: 'set_value', args })
    return withVisualMeta(actionResponse(mode, result), visualMeta({
      window,
      lease,
      action: 'set_value',
      ref: refText,
    }))
  })
}
