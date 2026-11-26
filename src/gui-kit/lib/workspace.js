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
 *     `start_recording` requires `output_dir`, so it is never omitted. One
 *     lease owns the recording at a time; the service stops it on lease end.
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
import { forgetWebTarget, prepareBrowser, rebindBrowser } from './web.js'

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
  // Match the service vocabulary: revoked leases are `LEASE_REQUIRED`,
  // expired leases are `LEASE_EXPIRED`. The lease store sets `revokedReason`
  // on both transitions; expiry timing itself stays the service's authority.
  if (lease.revokedReason === 'expired') {
    throw new GuiError('LEASE_EXPIRED', 'lease has expired')
  }
  if (lease.revokedReason) {
    throw new GuiError('LEASE_REQUIRED', 'lease has been revoked')
  }
}

/** Desktop-mutating workspace actions never run under an observe lease. */
function assertNotObserve(lease, action) {
  if (lease?.mode === 'observe') {
    throw new GuiError('MODE_DENIED', `observe leases cannot ${action}`)
  }
}

/** Optional launch selector string: absent/empty → '', non-string → BAD_ARGS. */
function optionalSelector(value, field) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') bad(`${field} must be a string`)
  return value.trim()
}

/** Last path component of a POSIX or Windows-style path. */
function basenameOfPath(value) {
  const text = String(value).trim().replace(/\\/g, '/')
  return text.slice(text.lastIndexOf('/') + 1)
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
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

/** App name comparison: case-insensitive, trailing `.exe` stripped. */
function normalizeAppForMatch(value) {
  return String(value ?? '').trim().toLowerCase().replace(/\.exe$/, '')
}

/** Stable `pid:windowId` identity; '' when either part is missing. */
function windowKeyOf(window) {
  if (!window?.pid || isMissing(window.windowId)) return ''
  return `${window.pid}:${window.windowId}`
}

/** Raw window rows a `launch_app` payload may carry. */
function launchRows(payload) {
  if (Array.isArray(payload)) return payload
  if (!payload || typeof payload !== 'object') return []
  if (Array.isArray(payload.windows)) return payload.windows
  if (payload.window && typeof payload.window === 'object') return [payload.window]
  if (!isMissing(payload.window_id) || !isMissing(payload.windowId)) return [payload]
  return []
}

/**
 * Pick the window that appeared because of this launch.
 *
 * Win11 packaged apps can route activation into an existing process, so the
 * returned pid does not own the new window: identity must come from the
 * pre/post `list_windows` diff, not from `launch_app`'s pid. A candidate must
 * be absent from the pre-launch set and its app must match the requested app.
 * The launched pid only breaks ties when several new windows match.
 */
function newLaunchWindow(rows, beforeKeys, requestedApp, preferredPid) {
  const wantedApp = normalizeAppForMatch(requestedApp)
  if (!wantedApp) return null
  const candidates = rows
    .map(normalizeWindow)
    .filter((window) => {
      const key = windowKeyOf(window)
      return key && !beforeKeys.has(key)
    })
    .filter((window) => normalizeAppForMatch(window.app) === wantedApp)
  if (candidates.length === 0) return null
  const preferred = candidates.find(
    (window) => Number(window.pid) === Number(preferredPid),
  )
  return preferred ?? candidates[0]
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
 * Map a driver failure onto the gui-kit vocabulary. Explicit transport tokens
 * may become `DRIVER_EXIT`; every other failure is action-level so it cannot
 * make the service revoke healthy leases. Target/argument vetoes run before
 * the known-code passthrough, so `not_found` becomes `TARGET_GONE` rather than
 * `NOT_FOUND`. Launch and frame timeouts are non-fatal.
 */
function mappedError(code, tool, fallback, { structured = true } = {}) {
  const text = String(code ?? '').trim().toLowerCase()
  const message = `driver ${tool} failed`

  // Only an explicit transport token is proof of a dead/unreachable driver.
  // `socket` and `closed` alone are not; an unstructured text token never is.
  if (/(driver_exit|driver_not_connected|driver_not_found|econnreset|econnrefused|epipe)/.test(text)) {
    return structured
      ? new GuiError('DRIVER_EXIT', message, { retryable: true })
      : new GuiError(fallback, message)
  }
  if (/target_gone|window_not_found|no_such_window|window_gone|not_found/.test(text)) {
    return new GuiError('TARGET_GONE', message)
  }
  if (/bad_args|invalid_argument|invalid_args|invalid_request|malformed|missing_argument/.test(text)) {
    return new GuiError('BAD_ARGS', message)
  }
  if (/launch_timeout|launch_failed|launch_not_ready|not_ready/.test(text)) {
    return new GuiError('WEB_NOT_READY', message, { retryable: true })
  }
  if (/timeout/.test(text)) {
    return new GuiError('CAPTURE_INVALID', message)
  }

  const known = text ? CODES[text.toUpperCase()] : null
  if (known) return new GuiError(text.toUpperCase(), message)
  return new GuiError(fallback, message)
}

/** One workspace tool call with fail-closed error mapping. */
async function callTool(driver, tool, args, fallback = 'INTERNAL') {
  let result
  try {
    result = await driver.call(tool, args)
  } catch (error) {
    if (error instanceof GuiError) throw error
    // A thrown non-GuiError is a transport/lifecycle failure; action-level
    // failures arrive as `isError` results below. Never downgrade this to an
    // action error, which would hide a dead child.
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
  const added = !owned.has(key)
  owned.add(key)
  return { key, added }
}

/** Record a target and, only when it is new, queue its key for rollback. */
function trackNewOwned(lease, target, added) {
  const entry = rememberOwned(lease, target)
  if (entry.added) added.push(entry.key)
  return entry.key
}

/** Remove one exact key added by this call; used to unwind a failed action. */
function forgetOwnedKey(leaseId, key) {
  const owned = ownedByLease.get(String(leaseId))
  if (!owned) return false
  const removed = owned.delete(key)
  if (owned.size === 0) ownedByLease.delete(String(leaseId))
  return removed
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
// Recording ownership
// ---------------------------------------------------------------------------
//
// One driver connection can only sensibly run one trajectory recording. Track
// which lease started it so another lease cannot stop or replace it, and so a
// revoked/expired lease can be stopped by the service instead of leaving a
// recorder running after its owner is gone.

/** @type {{ leaseId: string, label: string } | null} */
let recordingOwner = null

/**
 * Remove and return the recording owner if it belongs to this lease. The
 * service calls this on revoke/expiry and then issues `stop_recording`.
 * @param {string} leaseId
 * @returns {{ leaseId: string, label: string } | null}
 */
export function takeRecordingOwner(leaseId) {
  if (!recordingOwner || recordingOwner.leaseId !== leaseId) return null
  const owner = recordingOwner
  recordingOwner = null
  return owner
}

// ---------------------------------------------------------------------------
// Workspace actions
// ---------------------------------------------------------------------------

/**
 * Launch an app hidden/minimized. Never requests foreground activation.
 *
 * The driver's `launch_app` accepts exactly one selector:
 * `{ name }`, `{ path }` or `{ aumid }`. Packaged apps (Windows 11 Notepad,
 * Calculator) must use an AUMID — the driver may answer `background_unavailable`
 * for a `name`/`path` that resolves to a packaged activation.
 *
 * `app` is the lease allow/deny subject and is independent of the selector, so
 * a caller can pass `app:'notepad.exe'` together with a Notepad AUMID. When no
 * explicit selector is given, `app` is forwarded as `name` (legacy behavior).
 *
 * Packaged activation is asynchronous, and Win11 packaged apps may route
 * activation into an existing process: `launch_app`'s pid can be unrelated to
 * the new window's pid. The launched window is therefore identified by a
 * pre/post `list_windows` diff (new `pid:windowId` whose app matches the
 * requested app), with the returned pid only breaking ties. This polls for up
 * to `windowTimeoutMs` (default 5 s) and only then fails.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {string} [options.app] Lease policy subject (and legacy `name`).
 * @param {string} [options.name] Launch-by-name selector.
 * @param {string} [options.aumid] Packaged-app AUMID selector.
 * @param {string} [options.bundleId] Alias of `aumid`.
 * @param {string} [options.path] Executable path selector.
 * @param {string[]} [options.args] Extra command-line arguments.
 * @param {boolean} [options.minimize] Launch minimized to the taskbar.
 * @param {() => number} [options.now] Clock override for the window poll.
 * @param {(ms: number) => Promise<void>} [options.sleep] Sleep override.
 * @param {number} [options.windowTimeoutMs] How long to wait for a window.
 * @param {number} [options.pollIntervalMs] Poll interval.
 * @returns {Promise<{ ok: true, target: object }>}
 * @throws {GuiError} `BAD_ARGS` without a selector or policy subject;
 *   `CAPTURE_INVALID` when the launch succeeds but no window appears (the pid
 *   is included in the message). The app may still be running; no ownership is
 *   recorded, so the caller can inspect `list_windows`.
 */
export async function launch({
  driver,
  lease,
  app,
  name,
  aumid,
  bundleId,
  path,
  args,
  minimize,
  now = Date.now,
  sleep = defaultSleep,
  windowTimeoutMs = 5000,
  pollIntervalMs = 100,
} = {}) {
  requireDriver(driver, 'launch')
  assertLease(lease)
  assertNotObserve(lease, 'launch')

  const appText = optionalSelector(app, 'app')
  const nameText = optionalSelector(name, 'name')
  const aumidText = optionalSelector(aumid, 'aumid')
  const bundleText = optionalSelector(bundleId, 'bundleId')
  const pathText = optionalSelector(path, 'path')

  if (aumidText && bundleText && aumidText !== bundleText) {
    bad('aumid and bundleId must agree when both are given')
  }
  const appId = aumidText || bundleText

  const explicit = [
    appId ? 'aumid' : '',
    pathText ? 'path' : '',
    nameText ? 'name' : '',
  ].filter(Boolean)
  if (explicit.length > 1) {
    bad('launch accepts only one of aumid, path or name')
  }

  // The policy subject must be something the lease allow/deny can match. A
  // bare AUMID has no app name, so require `app`/`name`/`path` alongside it.
  const subject = appText
    || nameText
    || (pathText ? basenameOfPath(pathText) : '')
  if (!subject) {
    bad('launch requires app (or name/path) for the lease allow/deny check')
  }
  if (!isAppAllowed(subject, lease.apps)) {
    throw new GuiError('APP_NOT_ALLOWED', `app not allowed: ${subject}`)
  }

  const extraArguments = normalizeArgs(args)
  if (minimize !== undefined && typeof minimize !== 'boolean') {
    bad('minimize must be a boolean')
  }

  let selectorKind = explicit[0]
  let selectorValue = appId || pathText || nameText
  if (!selectorKind) {
    // Legacy: `app` doubles as the launch name.
    selectorKind = 'name'
    selectorValue = appText
  }
  if (!selectorValue) bad('launch requires aumid, path, name or app')

  const callArgs = { [selectorKind]: selectorValue }
  if (extraArguments.length > 0) callArgs.additional_arguments = extraArguments
  if (minimize === true) callArgs.start_minimized = true

  // Identity of the launched window comes from the pre/post diff. Win11
  // packaged activation can land in an existing process, so `launch_app`'s pid
  // is only a tie-breaker, never the lookup key.
  const before = await callTool(driver, 'list_windows', { on_screen_only: false }, 'INTERNAL')
  const beforeKeys = new Set(
    windowsFromResult(before)
      .map(normalizeWindow)
      .map(windowKeyOf)
      .filter(Boolean),
  )

  const result = await callTool(driver, 'launch_app', callArgs, 'INTERNAL')
  const payload = payloadOf(result)
  const launchedPid = positiveInt(payload.pid)
  let window = newLaunchWindow(launchRows(payload), beforeKeys, subject, launchedPid)

  if (!window) {
    const timeout = Number.isFinite(windowTimeoutMs) && windowTimeoutMs >= 0
      ? windowTimeoutMs
      : 5000
    const interval = Number.isFinite(pollIntervalMs) && pollIntervalMs > 0
      ? pollIntervalMs
      : 100
    const startedAt = Number(now())
    const deadline = Number.isFinite(startedAt) ? startedAt + timeout : Number.NaN
    const maxPolls = Math.max(1, Math.ceil(timeout / interval) + 1)
    for (let attempt = 0; attempt < maxPolls; attempt += 1) {
      const listed = await callTool(driver, 'list_windows', { on_screen_only: false }, 'INTERNAL')
      window = newLaunchWindow(windowsFromResult(listed), beforeKeys, subject, launchedPid)
      if (window) break
      const current = Number(now())
      if (Number.isFinite(deadline) && Number.isFinite(current) && current >= deadline) break
      if (attempt + 1 >= maxPolls) break
      await sleep(interval)
    }
  }
  if (!window) {
    // The app may have launched successfully; there is simply no window to own
    // or return. CAPTURE_INVALID says "unusable launch result" without implying
    // the window disappeared; the pid and app make the report actionable.
    throw new GuiError(
      'CAPTURE_INVALID',
      `launch succeeded but no new ${subject} window appeared (pid ${launchedPid || 'unknown'})`,
    )
  }
  // The caller's `app` passed the lease check above; the window the driver
  // actually produced must be allowed too.
  if (!isAppAllowed(window.app, lease.apps)) {
    throw new GuiError('APP_NOT_ALLOWED', `launched window app not allowed: ${window.app}`)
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
 * A tab target is rejected (`CAPTURE_INVALID`): placement takes a window.
 * Moving a browser window can remint its CDP target/tab ids, so callers that
 * place one should re-bind (`workspace.browser` does this internally and
 * returns the fresh target); tabs from before the placement must not be reused.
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
 * `driver` is accepted for signature consistency with the other workspace
 * actions, but no driver close tool is called.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} [options.driver]
 * @param {object} options.lease
 * @param {{ kind: 'window'|'tab', ... }} options.target
 * @returns {Promise<{ ok: true, closed: false, limited: string }>}
 */
export async function close({ driver, lease, target } = {}) {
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
  // Track exactly the keys this call added so a failed prepare/resolve/place
  // can unwind them instead of leaving permanently owned targets.
  const added = []

  try {
    let prepared = await prepareBrowser({
      driver,
      lease,
      mode,
      name,
      allowLaunch: true,
    })
    trackNewOwned(lease, prepared.target, added)

    const window = await resolveBrowserWindow(driver, prepared.browserPid)
    if (window) trackNewOwned(lease, window, added)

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

    if (placed) {
      // `set_window_frame` on a browser window can remint the CDP target/tab
      // ids. Re-bind so callers never receive the pre-placement target.
      const oldKey = targetKey(prepared.target)
      try {
        const fresh = await rebindBrowser({
          driver,
          lease,
          pid: prepared.browserPid,
          windowId: window.windowId,
          previousTarget: prepared.target,
        })
        if (targetKey(fresh.target) !== oldKey) {
          forgetWebTarget(lease, prepared.target)
          forgetOwnedKey(lease.id, oldKey)
          const tracked = added.indexOf(oldKey)
          if (tracked >= 0) added.splice(tracked, 1)
          trackNewOwned(lease, fresh.target, added)
        }
        prepared = { ...prepared, ...fresh, target: fresh.target }
      } catch (error) {
        // The old ids may already be dead; never leave them registered.
        forgetWebTarget(lease, prepared.target)
        throw error
      }
    }

    const out = { ok: true, ...prepared, placed }
    if (window) out.window = window
    return out
  } catch (error) {
    for (const key of added) forgetOwnedKey(lease.id, key)
    throw error
  }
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
  if (recordingOwner && recordingOwner.leaseId !== lease.id) {
    throw new GuiError('TARGET_BUSY', 'recording is already owned by another lease')
  }
  // Claim synchronously before the first await so two concurrent starts from
  // different leases cannot both pass the check. Restore on any failure.
  const previous = recordingOwner
  recordingOwner = { leaseId: lease.id, label: '' }
  try {
    const dir = await requireRecordingDirectory(directory, { hostPath, statFile })
    await callTool(driver, 'start_recording', { output_dir: dir }, 'INTERNAL')
    return { ok: true, directory: dir }
  } catch (error) {
    if (recordingOwner?.leaseId === lease.id) recordingOwner = previous
    throw error
  }
}

/**
 * Stop trajectory recording. The driver tool is unconditional, so this refuses
 * to stop another lease's recording (`TARGET_BUSY`). Without a label it stops
 * the calling connection's recording.
 * @returns {Promise<{ ok: true, session?: string }>}
 */
export async function recordStop({ driver, lease, label } = {}) {
  requireDriver(driver, 'record.stop')
  assertLease(lease)
  if (recordingOwner && recordingOwner.leaseId !== lease.id) {
    throw new GuiError('TARGET_BUSY', 'recording is owned by another lease')
  }
  const session = optionalLabel(label)
  const args = session ? { session } : {}
  await callTool(driver, 'stop_recording', args, 'INTERNAL')
  recordingOwner = null
  return session ? { ok: true, session } : { ok: true }
}
