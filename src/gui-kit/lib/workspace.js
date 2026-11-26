/**
 * workspace.js —— 工作区动作：启动、摆放、聚焦、关闭、打开浏览器，以及会话与录制。
 *
 * These are the desktop-setup primitives a game/SaaS scenario uses before it
 * starts driving a target:
 *
 *   - `launch` starts an app through `launch_app` with `start_minimized` when
 *     asked. The driver launches with SW_SHOWNOACTIVATE, so the app is never
 *     fronted; this module never asks for a foreground launch.
 *   - `place` moves one exact window through `set_window_frame` using the
 *     desktop coordinate space reported by `list_windows`.
 *   - `focus` is exclusive-only. After the exclusive and allowlist checks it
 *     calls the driver's `bring_to_front`; a non-exclusive lease is
 *     `MODE_DENIED` before any driver traffic.
 *   - `close` only accepts targets this lease launched or bound. The driver
 *     ceiling also has no window-close tool (`kill_app` is deliberately
 *     withheld), so `close` relinquishes ownership and reports a limitation;
 *     it never force-terminates a process.
 *   - `openBrowser` composes `prepareBrowser` (isolated_new/isolated_named)
 *     with `place` on the chosen display and returns the tab target.
 *   - sessions and recording forward to `start_session` / `end_session` /
 *     `start_recording` / `stop_recording`. Recording requires an explicit
 *     driver-side directory validated like upload/download; the driver's
 *     `start_recording` requires `output_dir`, so it is never omitted.
 *
 * Ownership is per lease and in memory (`Map<leaseId, Set<targetKey>>`). The
 * service calls `releaseOwned(leaseId)` when a lease is revoked or expires, so
 * a later lease can never close a window an earlier one left behind.
 *
 * Lease-mode classification (kept in sync with `INPUT_NAMES` in
 * capabilities.js): every workspace action that mutates the desktop
 * (`launch`, `place`, `focus`, `close`, `browser`) is an input capability and
 * is refused under an `observe` lease. Sessions and recording are lifecycle
 * operations and are not input. None of these workspace actions is charged to
 * the action budget (`policy.js` already lists them as free): they are setup,
 * not per-target input. `place`, `focus` and `close` are serialized per target
 * by the capability registry; `launch` and `browser` have no target before the
 * driver call and are not target-locked.
 */

import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

import { CODES, GuiError } from './errors.js'
import { isAppAllowed } from './policy.js'
import { findWindowTarget, normalizeWindow, targetKey } from './targets.js'
import { prepareBrowser } from './web.js'

/** `C:\...` / `C:/...`: absolute from the driver's Windows perspective. */
const WINDOWS_DRIVE_RE = /^([A-Za-z]):[\\/](.*)$/

/** leaseId -> Set<targetKey> for windows/tabs this lease launched or bound. */
const ownedByLease = new Map()

function bad(message) {
  throw new GuiError('BAD_ARGS', message)
}

function isMissing(value) {
  return value === undefined || value === null || value === ''
}

function requireDriver(driver, action) {
  if (!driver || typeof driver.call !== 'function') bad(`${action} requires a driver`)
}

function assertLease(lease) {
  if (!lease || typeof lease !== 'object' || typeof lease.id !== 'string' || !lease.id.trim()) {
    throw new GuiError('LEASE_REQUIRED', 'workspace action requires a lease')
  }
  if (lease.revokedReason) {
    throw new GuiError('LEASE_EXPIRED', 'lease has been revoked')
  }
}

/** Desktop-mutating workspace actions never run under an observe lease. */
function assertNotObserve(lease, action) {
  if (lease?.mode === 'observe') {
    throw new GuiError('MODE_DENIED', `observe leases cannot ${action}`)
  }
}

function requireAppName(value) {
  if (typeof value !== 'string' || !value.trim()) bad('launch requires an app name')
  return value.trim()
}

function normalizeArgs(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) bad('launch args must be an array of strings')
  return value.map((entry) => {
    if (typeof entry !== 'string') bad('launch args entries must be strings')
    return entry
  })
}

function optionalLabel(value, field = 'session label') {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') bad(`${field} must be a string`)
  const label = value.trim()
  if (!label) bad(`${field} must be non-empty`)
  return label
}

function positiveInt(value) {
  const num = Number(value)
  return Number.isSafeInteger(num) && num > 0 ? num : 0
}

/**
 * `primary` is the only display v1 knows. Display enumeration does not exist
 * yet, so any other id is a caller error rather than a silent (0,0) guess.
 */
function displayOrigin(display) {
  if (typeof display !== 'string' || !display.trim()) {
    bad('display must be a non-empty string')
  }
  const id = display.trim().toLowerCase()
  if (id === 'primary') return { x: 0, y: 0 }
  throw new GuiError('BAD_ARGS', `unknown display: ${display}`)
}

/**
 * Resolve the requested frame. `display:'primary'` supplies the origin (0,0);
 * explicit x/y win over the origin. x/y may be negative because desktop
 * coordinates include displays to the left of the primary one. Width and
 * height must be positive integers.
 */
function resolveFrame({ display, x, y, width, height }) {
  let origin = null
  if (display !== undefined && display !== null) origin = displayOrigin(display)

  const left = x === undefined || x === null ? origin?.x : x
  const top = y === undefined || y === null ? origin?.y : y
  if (left === undefined || left === null) bad('place requires x (or a display)')
  if (top === undefined || top === null) bad('place requires y (or a display)')
  if (!Number.isSafeInteger(left)) bad('place x must be an integer')
  if (!Number.isSafeInteger(top)) bad('place y must be an integer')
  if (!Number.isSafeInteger(width) || width <= 0) {
    bad('place width must be a positive integer')
  }
  if (!Number.isSafeInteger(height) || height <= 0) {
    bad('place height must be a positive integer')
  }
  return { x: left, y: top, width, height }
}

/**
 * The driver is a Windows process while this module may run in WSL. A path is
 * driver-absolute when it is POSIX-absolute or a Windows drive path. A Windows
 * drive path is checked at `/mnt/<drive>/...` on the host; the original path is
 * always what gets forwarded to the driver. Mirrors `webUpload`/`webDownload`.
 */
function isDriverAbsolute(path) {
  return isAbsolute(path) || WINDOWS_DRIVE_RE.test(path)
}

function hostPathFor(path) {
  if (isAbsolute(path)) return path
  const match = WINDOWS_DRIVE_RE.exec(path)
  if (!match) return path
  if (process.platform === 'win32') return path
  return `/mnt/${match[1].toLowerCase()}/${match[2].replace(/\\/g, '/')}`
}

/**
 * A required, existing recording output directory. Same form and host-mapping
 * rules as upload/download: absolute POSIX or Windows-drive, checked through
 * the host mapping, and must already be a directory. The driver requires
 * `output_dir`, so gui-kit never invents or omits one.
 *
 * `hostPath`/`statFile` are injectable for tests; production uses the WSL drive
 * mapping and the real filesystem.
 */
async function requireRecordingDirectory(
  directory,
  { hostPath = hostPathFor, statFile = stat } = {},
) {
  if (typeof directory !== 'string' || !directory.trim()) {
    bad('record.start requires a directory')
  }
  const path = directory.trim()
  if (!isDriverAbsolute(path)) {
    bad('record.start directory must be absolute')
  }
  let info
  try {
    info = await statFile(hostPath(path))
  } catch {
    bad('record.start directory does not exist')
  }
  if (!info.isDirectory()) bad('record.start directory is not a directory')
  return path
}

// ---------------------------------------------------------------------------
// Driver result helpers
// ---------------------------------------------------------------------------

/** Structured payload: `structuredContent`, then a JSON text block, then the result. */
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
      // Plain diagnostic text: nothing to extract.
    }
  }
  return result
}

/** Window rows from any driver result shape (bare array, `{ windows }`, text). */
function windowsFromResult(result) {
  if (Array.isArray(result)) return result
  if (!result || typeof result !== 'object') return []
  const structured = result.structuredContent
  if (Array.isArray(structured)) return structured
  if (Array.isArray(structured?.windows)) return structured.windows
  if (Array.isArray(result.windows)) return result.windows
  const content = Array.isArray(result.content) ? result.content : []
  for (const block of content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    try {
      const parsed = JSON.parse(block.text)
      if (Array.isArray(parsed)) return parsed
      if (Array.isArray(parsed?.windows)) return parsed.windows
    } catch {
      // Plain diagnostic text.
    }
  }
  return []
}

/**
 * Pick one window out of a `launch_app` payload. The driver returns a `windows`
 * array in the same shape `list_windows` uses; a single `window` object or a
 * bare row is also accepted for older transports. Prefer the launched pid,
 * then an on-screen restored window.
 */
function windowTargetOf(payload, preferredPid = 0) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  let rows = []
  if (Array.isArray(payload.windows)) rows = payload.windows
  else if (payload.window && typeof payload.window === 'object') rows = [payload.window]
  else if (!isMissing(payload.window_id) || !isMissing(payload.windowId)) rows = [payload]

  const candidates = []
  for (const row of rows) {
    const window = normalizeWindow(row)
    if (!window.pid || isMissing(window.windowId)) continue
    candidates.push(window)
  }
  if (candidates.length === 0) return null
  if (preferredPid) {
    const match = candidates.find((window) => Number(window.pid) === Number(preferredPid))
    if (match) return match
  }
  return candidates.find((window) => window.onScreen && !window.minimized) ?? candidates[0]
}

/** One window of the requested pid from a `list_windows` result. */
function windowFromList(result, pid) {
  const candidates = windowsFromResult(result)
    .map(normalizeWindow)
    .filter((window) => window.pid && !isMissing(window.windowId))
    .filter((window) => Number(window.pid) === Number(pid))
  return candidates.find((window) => window.onScreen && !window.minimized) ?? candidates[0] ?? null
}

/** The browser's main window: on-screen and restored first, then any. */
async function resolveBrowserWindow(driver, browserPid) {
  const result = await callTool(driver, 'list_windows', {
    pid: browserPid,
    on_screen_only: false,
  }, 'INTERNAL')
  const candidates = windowsFromResult(result)
    .map(normalizeWindow)
    .filter((window) => window.pid && !isMissing(window.windowId))
    .filter((window) => Number(window.pid) === Number(browserPid))
  if (candidates.length === 0) return null
  const score = (window) => (window.onScreen ? 4 : 0)
    + (window.minimized ? 0 : 2)
    + (window.bounds.width > 0 && window.bounds.height > 0 ? 1 : 0)
  return candidates.sort((a, b) => score(b) - score(a))[0]
}

/** A short machine token; verbose free text is never treated as a code. */
function shortToken(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (!text || text.length > 64) return ''
  if (!/^[A-Za-z0-9_.:-]+$/.test(text)) return ''
  return text.toLowerCase()
}

function errorCodeOf(result) {
  const payload = payloadOf(result)
  const structured = shortToken(payload.error_code ?? payload.errorCode)
  if (structured) return { code: structured, structured: true }
  const code = shortToken(payload.code)
  if (code) return { code, structured: true }
  const error = payload.error
  if (typeof error === 'string') {
    const token = shortToken(error)
    if (token) return { code: token, structured: true }
  } else if (error && typeof error === 'object') {
    const nested = shortToken(error.error_code ?? error.errorCode ?? error.code)
    if (nested) return { code: nested, structured: true }
  }
  const content = Array.isArray(result?.content) ? result.content : []
  for (const block of content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    const token = shortToken(block.text)
    if (token) return { code: token, structured: false }
  }
  return { code: '', structured: false }
}

/**
 * Map a driver failure onto the gui-kit vocabulary. Known codes pass through,
 * window/target failures become `TARGET_GONE`, argument failures `BAD_ARGS`,
 * and structured transport failures `DRIVER_EXIT`. Anything else falls back to
 * the caller's action-level code so an ordinary launch/frame failure never
 * masquerades as a driver death (which would invalidate every lease).
 */
function mappedError(code, tool, fallback, { structured = true } = {}) {
  const text = String(code ?? '').trim().toLowerCase()
  const message = `driver ${tool} failed`
  const known = text ? CODES[text.toUpperCase()] : null
  if (known) return new GuiError(text.toUpperCase(), message)
  if (/target_gone|window_not_found|no_such_window|window_gone|not_found/.test(text)) {
    return new GuiError('TARGET_GONE', message)
  }
  if (/bad_args|invalid_argument|invalid_args|invalid_request|malformed|missing_argument/.test(text)) {
    return new GuiError('BAD_ARGS', message)
  }
  if (structured && /(driver_exit|driver_not_connected|driver_not_found|transport|econnreset|econnrefused|epipe|timeout|socket|closed)/.test(text)) {
    return new GuiError('DRIVER_EXIT', message, { retryable: true })
  }
  return new GuiError(fallback, message)
}

/** One workspace tool call with fail-closed error mapping. */
async function callTool(driver, tool, args, fallback = 'INTERNAL') {
  let result
  try {
    result = await driver.call(tool, args)
  } catch (error) {
    if (error instanceof GuiError) throw error
    const code = String(error?.code ?? '')
    if (code) throw mappedError(code, tool, fallback)
    throw new GuiError('DRIVER_EXIT', `driver ${tool} failed`, {
      retryable: true,
      cause: error,
    })
  }
  if (result?.isError) {
    const info = errorCodeOf(result)
    throw mappedError(info.code, tool, fallback, { structured: info.structured })
  }
  return result
}

/** Re-resolve a window through `list_windows`, preserving gui-kit errors. */
async function resolveWindow(driver, target, lease) {
  try {
    return await findWindowTarget(driver, target, lease.apps)
  } catch (error) {
    if (error instanceof GuiError) throw error
    throw new GuiError('DRIVER_EXIT', 'driver list_windows failed', {
      retryable: true,
      cause: error,
    })
  }
}

// ---------------------------------------------------------------------------
// Ownership
// ---------------------------------------------------------------------------

function rememberOwned(lease, target) {
  const key = targetKey(target)
  const leaseId = String(lease.id)
  let owned = ownedByLease.get(leaseId)
  if (!owned) {
    owned = new Set()
    ownedByLease.set(leaseId, owned)
  }
  owned.add(key)
  return key
}

/**
 * True when this lease launched or bound the exact target. Invalid targets and
 * unknown leases are simply `false` (never an authorization error).
 * @param {string} leaseId
 * @param {object} target
 */
export function ownsTarget(leaseId, target) {
  if (typeof leaseId !== 'string' || !leaseId) return false
  const owned = ownedByLease.get(leaseId)
  if (!owned) return false
  let key
  try {
    key = targetKey(target)
  } catch {
    return false
  }
  return owned.has(key)
}

/**
 * Drop every target owned by one lease. The service calls this on revoke and
 * expiry; calling it twice is harmless.
 * @param {string} leaseId
 * @returns {boolean} true when an ownership set existed
 */
export function releaseOwned(leaseId) {
  if (typeof leaseId !== 'string' || !leaseId) return false
  return ownedByLease.delete(leaseId)
}

// ---------------------------------------------------------------------------
// Workspace actions
// ---------------------------------------------------------------------------

/**
 * Launch an app hidden/minimized. Never requests foreground activation.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {string} options.app App display name (forwarded as `name`).
 * @param {string[]} [options.args] Extra command-line arguments.
 * @param {boolean} [options.minimize] Launch minimized to the taskbar.
 * @returns {Promise<{ ok: true, target: object }>}
 */
export async function launch({ driver, lease, app, args, minimize } = {}) {
  requireDriver(driver, 'launch')
  assertLease(lease)
  assertNotObserve(lease, 'launch')

  const name = requireAppName(app)
  if (!isAppAllowed(name, lease.apps)) {
    throw new GuiError('APP_NOT_ALLOWED', `app not allowed: ${name}`)
  }
  const extraArguments = normalizeArgs(args)
  if (minimize !== undefined && typeof minimize !== 'boolean') {
    bad('minimize must be a boolean')
  }

  const callArgs = { name }
  if (extraArguments.length > 0) callArgs.additional_arguments = extraArguments
  if (minimize === true) callArgs.start_minimized = true

  const result = await callTool(driver, 'launch_app', callArgs, 'INTERNAL')
  const payload = payloadOf(result)
  const launchedPid = positiveInt(payload.pid)
  let window = windowTargetOf(payload, launchedPid)
  if (!window && launchedPid) {
    // The driver documents a rare transient where the launch settles before a
    // window materializes; one filtered list_windows read is the supported fix.
    const listed = await callTool(driver, 'list_windows', { pid: launchedPid }, 'INTERNAL')
    window = windowFromList(listed, launchedPid)
  }
  if (!window) {
    throw new GuiError('TARGET_GONE', 'launch did not report a window')
  }

  rememberOwned(lease, window)
  return { ok: true, target: window }
}

/**
 * Move one exact window to a desktop rectangle.
 *
 * `display:'primary'` supplies the (0,0) origin; `x`/`y` may be negative and
 * are absolute desktop coordinates when given. Only `primary` is known until
 * display enumeration exists.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'window', pid: number|string, windowId: number|string }} options.target
 * @param {string} [options.display] `primary` only.
 * @param {number} [options.x] Desktop x; required without a display.
 * @param {number} [options.y] Desktop y; required without a display.
 * @param {number} options.width Positive integer.
 * @param {number} options.height Positive integer.
 * @returns {Promise<{ ok: true, frame: { x: number, y: number, width: number, height: number } }>}
 */
export async function place({
  driver,
  lease,
  target,
  display,
  x,
  y,
  width,
  height,
} = {}) {
  requireDriver(driver, 'place')
  assertLease(lease)
  assertNotObserve(lease, 'place')

  const frame = resolveFrame({ display, x, y, width, height })
  const window = await resolveWindow(driver, target, lease)

  await callTool(driver, 'set_window_frame', {
    pid: window.pid,
    window_id: window.windowId,
    x: frame.x,
    y: frame.y,
    width: frame.width,
    height: frame.height,
  }, 'TARGET_GONE')

  return { ok: true, frame }
}

/**
 * Focus a window. Exclusive leases only.
 *
 * A non-exclusive lease is refused with `MODE_DENIED` before any driver call.
 * For an exclusive lease the target is re-checked against the lease's app
 * policy and the driver's `bring_to_front` activates the exact window. This is
 * the deliberate foreground escalation exclusive mode exists for.
 *
 * @returns {Promise<{ ok: true, focused: true }>}
 */
export async function focus({ driver, lease, target } = {}) {
  requireDriver(driver, 'focus')
  assertLease(lease)
  if (lease.mode !== 'exclusive') {
    throw new GuiError('MODE_DENIED', 'focus requires an exclusive lease')
  }

  const window = await resolveWindow(driver, target, lease)
  await callTool(driver, 'bring_to_front', {
    pid: window.pid,
    window_id: window.windowId,
  }, 'TARGET_GONE')

  return { ok: true, focused: true }
}

/**
 * Close a target this lease launched or bound.
 *
 * The driver ceiling has no window-close tool (`kill_app` is withheld), so
 * this releases ownership and reports the limitation. A target owned by
 * another lease is `TARGET_GONE`; this never terminates a process.
 *
 * @returns {Promise<{ ok: true, closed: false, limited: string }>}
 */
export async function close({ lease, target } = {}) {
  assertLease(lease)
  if (lease.mode === 'observe') {
    throw new GuiError('MODE_DENIED', 'observe leases cannot close targets')
  }
  if (!target || typeof target !== 'object' || target.kind === 'display') {
    throw new GuiError('CAPTURE_INVALID', 'close requires a window or tab target')
  }

  const key = targetKey(target)
  const owned = ownedByLease.get(lease.id)
  if (!owned || !owned.has(key)) {
    throw new GuiError('TARGET_GONE', 'target is not owned by this lease')
  }
  owned.delete(key)
  if (owned.size === 0) ownedByLease.delete(lease.id)

  return {
    ok: true,
    closed: false,
    limited: target.kind === 'tab' ? 'tab_close_unavailable' : 'window_close_unavailable',
  }
}

/**
 * Open an isolated browser workspace and optionally place its window.
 *
 * `prepareBrowser` creates/opens the isolated profile (origin-checked) and
 * mints the tab target; when a display is chosen, the browser's own window is
 * moved to that display's origin while keeping its current size. Both the tab
 * and the window are recorded as owned by this lease.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {'isolated_new'|'isolated_named'} options.mode
 * @param {string} [options.name] Required for `isolated_named`.
 * @param {string} [options.display] `primary` only; omit to skip placement.
 * @returns {Promise<object>} prepared tab target plus `window`, `placed` and `ok`.
 */
export async function openBrowser({ driver, lease, mode, name, display } = {}) {
  requireDriver(driver, 'browser')
  assertLease(lease)
  assertNotObserve(lease, 'browser')

  const wantsPlacement = display !== undefined && display !== null
  const origin = wantsPlacement ? displayOrigin(display) : null

  const prepared = await prepareBrowser({
    driver,
    lease,
    mode,
    name,
    allowLaunch: true,
  })
  rememberOwned(lease, prepared.target)

  const window = await resolveBrowserWindow(driver, prepared.browserPid)
  if (window) rememberOwned(lease, window)

  let placed = false
  if (wantsPlacement) {
    if (!window) {
      throw new GuiError('TARGET_GONE', 'browser window is not available for placement')
    }
    if (window.bounds.width <= 0 || window.bounds.height <= 0) {
      throw new GuiError('TARGET_GONE', 'browser window has no usable bounds')
    }
    await place({
      driver,
      lease,
      target: window,
      display: 'primary',
      x: origin.x,
      y: origin.y,
      width: window.bounds.width,
      height: window.bounds.height,
    })
    placed = true
  }

  const out = { ok: true, ...prepared, placed }
  if (window) out.window = window
  return out
}

// ---------------------------------------------------------------------------
// Sessions and recording
// ---------------------------------------------------------------------------

/**
 * Create or reuse a named driver session.
 *
 * `cursor` is accepted for API parity but is not forwarded: agent-cursor
 * control needs `set_agent_cursor_enabled` / `cursor_theme`, which are not in
 * the v1 tool ceiling.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease
 * @param {string} [options.label] Public session label.
 * @param {boolean} [options.cursor] Accepted; not forwarded.
 * @returns {Promise<{ ok: true, session?: string }>}
 */
export async function sessionStart({ driver, lease, label, cursor } = {}) {
  requireDriver(driver, 'session.start')
  assertLease(lease)
  const session = optionalLabel(label)
  if (cursor !== undefined && typeof cursor !== 'boolean') {
    bad('cursor must be a boolean')
  }

  const args = session ? { session } : {}
  await callTool(driver, 'start_session', args, 'INTERNAL')
  return session ? { ok: true, session } : { ok: true }
}

/**
 * End one session. Without a label the driver ends the implicit session.
 * @returns {Promise<{ ok: true, session?: string }>}
 */
export async function sessionEnd({ driver, lease, label } = {}) {
  requireDriver(driver, 'session.end')
  assertLease(lease)
  const session = optionalLabel(label)
  const args = session ? { session } : {}
  await callTool(driver, 'end_session', args, 'INTERNAL')
  return session ? { ok: true, session } : { ok: true }
}

/**
 * Start trajectory recording for the calling session.
 *
 * `start_recording` requires `output_dir`, so the caller must pass an explicit
 * `directory`. It is driver-side (the driver may be a Windows process) and is
 * validated like upload/download: absolute POSIX or Windows-drive form, host
 * mapped for the existence check, and already a directory. A missing,
 * relative, nonexistent or non-directory path is `BAD_ARGS` before any driver
 * traffic. The original path is forwarded as `output_dir`. The optional
 * `target` from the spec is not used: `start_recording` is session-wide, not
 * target-scoped.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease
 * @param {string} options.directory Absolute POSIX or Windows-drive directory.
 * @param {(path: string) => string} [options.hostPath] Windows->WSL mapper (tests).
 * @param {(path: string) => Promise<object>} [options.statFile] Filesystem stat (tests).
 * @returns {Promise<{ ok: true, directory: string }>}
 */
export async function recordStart({
  driver,
  lease,
  directory,
  hostPath,
  statFile,
} = {}) {
  requireDriver(driver, 'record.start')
  assertLease(lease)
  const dir = await requireRecordingDirectory(directory, { hostPath, statFile })
  await callTool(driver, 'start_recording', { output_dir: dir }, 'INTERNAL')
  return { ok: true, directory: dir }
}

/**
 * Stop trajectory recording. The driver tool is unconditional; without a label
 * it stops the calling connection's recording.
 * @returns {Promise<{ ok: true, session?: string }>}
 */
export async function recordStop({ driver, lease, label } = {}) {
  requireDriver(driver, 'record.stop')
  assertLease(lease)
  const session = optionalLabel(label)
  const args = session ? { session } : {}
  await callTool(driver, 'stop_recording', args, 'INTERNAL')
  return session ? { ok: true, session } : { ok: true }
}
