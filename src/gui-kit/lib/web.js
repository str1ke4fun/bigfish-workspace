/**
 * web.js —— browser targets over CDP: isolated profiles, existing-profile
 * binding, tab state, page observation and page actions.
 *
 * Every operation goes through the driver's browser tools; this module never
 * speaks CDP itself and never falls back to pixel automation:
 *
 *   - `browser_prepare` creates/opens an isolated profile or attaches to an
 *     existing browser window with an explicit `existing_profile` strategy;
 *   - `get_browser_state` mints the tab identity. Isolated prepares use the
 *     snapshot shape `{ target_id, tab_id }`; existing-profile binds use the
 *     bind shape `{ pid, window_id }`;
 *   - `browser_navigate`, `browser_click`, `browser_type`, `browser_select`,
 *     `browser_set_input_files`, `browser_download` and `browser_dialog` drive
 *     the bound page by semantic ref. Every action re-reads the tab state and
 *     re-checks its origin before the action tool runs.
 *
 * The tab URL is always read from the driver state and checked against
 * `lease.web.origins` (scheme + host + port). A missing, invalid or mismatched
 * origin fails closed with `ORIGIN_NOT_ALLOWED` before the target is returned,
 * so no later action can operate on an unauthorized page.
 *
 * The driver is the authority on whether an existing profile may be attached.
 * This module never retries with a looser strategy and passes `WEB_BIND_FAILED`
 * / `BACKGROUND_UNAVAILABLE` through unchanged.
 *
 * Returned shapes only ever carry identity and page metadata. Cookie,
 * localStorage and profile data from the driver's state payload are dropped;
 * screenshot bytes go through the media store and are never returned inline.
 */

import { stat } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'

import { looksLikeSecret } from './act.js'
import { GuiError } from './errors.js'
import { normalizeElements, redactElements } from './observe.js'
import { DETAILS, checkBudget, isOriginAllowed, resolveDetail } from './policy.js'
import { targetKey } from './targets.js'

const PROFILE_MODES = new Set(['isolated_new', 'isolated_named'])
/** One path component only: no separators, leading dot, traversal or drives. */
const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const TITLE_LIMIT = 200
const HIDDEN_TITLE = '[标题已隐藏]'

function bad(message) {
  throw new GuiError('BAD_ARGS', message)
}

function asString(value) {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  return String(value)
}

function isMissing(value) {
  return value === undefined || value === null || value === ''
}

/** A required id kept in its original type (window ids may be numeric). */
function requireWindowId(value, field = 'windowId') {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) bad(`${field} must be a string or finite number`)
    return value
  }
  if (typeof value === 'string') {
    if (!value.trim()) bad(`${field} is required`)
    return value
  }
  bad(`${field} must be a string or finite number`)
}

/**
 * Profile names become directory names on the driver side, so only a single
 * safe path component is allowed. Rejecting separators, drives, traversal,
 * leading dots, control characters and overlong names keeps an "isolated"
 * profile from being pointed at a real browser profile.
 */
function requireProfileName(value) {
  if (typeof value !== 'string') bad('profile name must be a string')
  const name = value.trim()
  if (!PROFILE_NAME_RE.test(name) || name.includes('..') || name.endsWith('.')) {
    bad('profile name must be a safe slug')
  }
  return name
}

/** A required positive integer process id. */
function requirePid(value, field) {
  if (isMissing(value)) bad(`${field} is required`)
  const num = Number(value)
  if (!Number.isSafeInteger(num) || num <= 0) {
    bad(`${field} must be a positive integer`)
  }
  return num
}

/** JSON text blocks, the fallback shape used by older transports. */
function parsedBlocks(result) {
  const content = Array.isArray(result?.content) ? result.content : []
  const parsed = []
  for (const block of content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    try {
      const value = JSON.parse(block.text)
      if (value && typeof value === 'object' && !Array.isArray(value)) parsed.push(value)
    } catch {
      // Plain diagnostic text: nothing to extract.
    }
  }
  return parsed
}

/**
 * Structured payload of one driver result. Prefers `structuredContent`, then a
 * JSON text block, then the bare result object. Never exposed verbatim.
 */
function payloadOf(result) {
  if (!result || typeof result !== 'object') return {}
  const structured = result.structuredContent
  if (structured && typeof structured === 'object' && !Array.isArray(structured)) {
    return structured
  }
  const blocks = parsedBlocks(result)
  if (blocks.length > 0) return blocks[0]
  return result
}

/** A short machine token; verbose free text is never treated as a code. */
function shortToken(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (!text || text.length > 64) return ''
  if (!/^[A-Za-z0-9_.:-]+$/.test(text)) return ''
  return text.toLowerCase()
}

/**
 * Best-effort driver error token. Structured `error_code`/`code` fields win;
 * a short single-token text block is only a last resort and is marked
 * unstructured so it can never invalidate leases as a driver exit.
 *
 * @returns {{ code: string, structured: boolean }}
 */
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
 * Map a driver error token onto the gui-kit vocabulary. The message stays
 * generic so raw driver text (which may echo page data) never reaches callers.
 *
 * Only structured codes may become `DRIVER_EXIT`: a verbose/free-text timeout
 * or socket message must not invalidate every lease in the service.
 *
 * @param {string} code
 * @param {string} tool
 * @param {string} fallback Code used when the token is unrecognized.
 * @param {{ structured?: boolean }} [options]
 */
function mappedError(code, tool, fallback, { structured = true } = {}) {
  const text = asString(code).toLowerCase()
  const message = `driver ${tool} failed`
  if (/web_bind_failed|bind_failed|existing_profile_not_allowed|profile_bind_failed/.test(text)) {
    return new GuiError('WEB_BIND_FAILED', message)
  }
  if (/background_unavailable/.test(text)) {
    return new GuiError('BACKGROUND_UNAVAILABLE', message)
  }
  if (/web_not_ready|browser_not_ready|launch_failed|launch_timeout|not_ready/.test(text)) {
    return new GuiError('WEB_NOT_READY', message)
  }
  if (structured && /(driver_exit|driver_not_connected|driver_not_found|transport|econnreset|econnrefused|epipe|timeout|socket|closed)/.test(text)) {
    return new GuiError('DRIVER_EXIT', message, { retryable: true })
  }
  if (/(target_gone|tab_not_found|target_not_found|no_such_target|no_such_tab|window_not_found|not_found)/.test(text)) {
    return new GuiError('TARGET_GONE', message)
  }
  if (/(bad_args|invalid_argument|invalid_args|invalid_request|malformed|missing_argument)/.test(text)) {
    return new GuiError('BAD_ARGS', message)
  }
  return new GuiError(fallback, message)
}

/**
 * One browser tool call. Driver rejections preserve gui-kit errors (driver
 * lifecycle/allowlist failures) and map everything else to `DRIVER_EXIT`.
 */
async function callBrowser(driver, tool, args, fallback) {
  if (!driver || typeof driver.call !== 'function') {
    bad(`${tool} requires a driver`)
  }

  let result
  try {
    result = await driver.call(tool, args)
  } catch (error) {
    if (error instanceof GuiError) throw error
    const code = asString(error?.code)
    if (code) throw mappedError(code, tool, 'DRIVER_EXIT')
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

/** The lease must grant at least one web origin before any browser traffic. */
function assertWebGrant(lease) {
  const origins = lease?.web?.origins
  if (!Array.isArray(origins) || origins.length === 0) {
    throw new GuiError('ORIGIN_NOT_ALLOWED', 'lease does not allow any web origin')
  }
}

/**
 * Exact-origin check on the URL reported by the driver. Missing/invalid URLs
 * and non-http(s) schemes never match, so this fails closed.
 */
function assertOrigin(lease, url) {
  // `safeUrl` drops userinfo; `isOriginAllowed` then compares scheme/host/port.
  if (!isOriginAllowed(safeUrl(url), lease?.web?.origins)) {
    throw new GuiError('ORIGIN_NOT_ALLOWED', 'tab origin is not allowed')
  }
}

/** URLs never echo credentials embedded in userinfo. */
function safeUrl(value) {
  const text = asString(value)
  if (!text) return ''
  try {
    const url = new URL(text)
    url.username = ''
    url.password = ''
    return url.toString()
  } catch {
    return text
  }
}

/** A nested `target` object some driver versions wrap ids in. */
function nestedTarget(payload) {
  const target = payload?.target
  return target && typeof target === 'object' && !Array.isArray(target) ? target : {}
}

function stringField(source, keys) {
  for (const key of keys) {
    const value = source?.[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}

function pidField(source, keys) {
  for (const key of keys) {
    const num = Number(source?.[key])
    if (Number.isSafeInteger(num) && num > 0) return num
  }
  return 0
}

/** Browser process id from any payload (`browser_pid`, `pid`, nested target). */
function browserPidOf(...payloads) {
  for (const payload of payloads) {
    const nested = nestedTarget(payload)
    const pid = pidField(payload, ['browser_pid', 'browserPid', 'pid'])
      || pidField(nested, ['browser_pid', 'browserPid', 'pid'])
    if (pid) return pid
  }
  return 0
}

/** `{ targetId, tabId }` from any payload; later payloads only fill gaps. */
function tabIdsOf(...payloads) {
  let targetId = ''
  let tabId = ''
  for (const payload of payloads) {
    const nested = nestedTarget(payload)
    if (!targetId) {
      targetId = stringField(payload, ['target_id', 'targetId'])
        || stringField(nested, ['target_id', 'targetId', 'id'])
    }
    if (!tabId) {
      tabId = stringField(payload, ['tab_id', 'tabId'])
        || stringField(nested, ['tab_id', 'tabId'])
    }
  }
  return { targetId, tabId }
}

/** A state payload must describe the tab it was asked about, when it names one. */
function assertStateTarget(state, target) {
  const ids = tabIdsOf(state)
  if (ids.targetId && ids.targetId !== String(target.targetId)) {
    throw new GuiError('TARGET_GONE', 'driver state is for a different target')
  }
  if (ids.tabId && ids.tabId !== String(target.tabId)) {
    throw new GuiError('TARGET_GONE', 'driver state is for a different tab')
  }
}

function windowIdOf(...payloads) {
  for (const payload of payloads) {
    const nested = nestedTarget(payload)
    const value = payload?.window_id ?? payload?.windowId
      ?? nested.window_id ?? nested.windowId
    if (!isMissing(value) && asString(value).trim()) return value
  }
  return ''
}

function urlOf(...payloads) {
  for (const payload of payloads) {
    const nested = nestedTarget(payload)
    const url = stringField(payload, ['url', 'page_url', 'pageUrl'])
      || stringField(nested, ['url', 'page_url', 'pageUrl'])
    if (url) return url
  }
  return ''
}

/** Build the tab target shape; a missing id means the bind did not complete. */
function tabTarget(browserPid, targetId, tabId) {
  if (!browserPid || !targetId || !tabId) {
    throw new GuiError('WEB_BIND_FAILED', 'driver returned no tab target')
  }
  return { kind: 'tab', browserPid, targetId, tabId }
}

function targetResult(target) {
  return {
    browserPid: target.browserPid,
    targetId: target.targetId,
    tabId: target.tabId,
    target,
  }
}

/**
 * Create or open an isolated browser profile and mint its tab target.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {'isolated_new'|'isolated_named'} options.mode
 * @param {string} [options.name] Required for `isolated_named`.
 * @param {boolean} [options.allowLaunch] Forwarded as `allow_launch`.
 * @returns {Promise<{ browserPid: number, targetId: string, tabId: string,
 *   target: { kind: 'tab', browserPid: number, targetId: string, tabId: string } }>}
 */
export async function prepareBrowser({
  driver,
  lease,
  mode,
  name,
  allowLaunch,
} = {}) {
  if (!driver || typeof driver.call !== 'function') {
    bad('prepareBrowser requires a driver')
  }
  const profileMode = asString(mode).trim().toLowerCase()
  if (!PROFILE_MODES.has(profileMode)) {
    bad(`unknown browser profile mode: ${asString(mode)}`)
  }
  if (allowLaunch !== undefined && typeof allowLaunch !== 'boolean') {
    bad('allowLaunch must be a boolean')
  }

  const profile = { mode: profileMode }
  if (!isMissing(name)) {
    if (profileMode === 'isolated_new') bad('isolated_new does not accept a profile name')
    profile.name = requireProfileName(name)
  } else if (profileMode === 'isolated_named') {
    bad('isolated_named requires a profile name')
  }

  assertWebGrant(lease)

  const prepared = await callBrowser(driver, 'browser_prepare', {
    allow_launch: allowLaunch === true,
    profile,
    delivery_mode: 'background',
  }, 'WEB_BIND_FAILED')
  const preparedPayload = payloadOf(prepared)

  // The normal isolated flow mints ids in browser_prepare; a driver that only
  // returns the prepared window can still be read through bind mode.
  let preparedIds = tabIdsOf(preparedPayload)
  let statePayload
  if (preparedIds.targetId && preparedIds.tabId) {
    const state = await callBrowser(driver, 'get_browser_state', {
      target_id: preparedIds.targetId,
      tab_id: preparedIds.tabId,
    }, 'WEB_NOT_READY')
    statePayload = payloadOf(state)
  } else {
    const pid = browserPidOf(preparedPayload)
    const windowId = windowIdOf(preparedPayload)
    if (!pid || !windowId) {
      throw new GuiError('WEB_BIND_FAILED', 'driver returned no tab target')
    }
    const state = await callBrowser(driver, 'get_browser_state', {
      pid,
      window_id: windowId,
    }, 'WEB_NOT_READY')
    statePayload = payloadOf(state)
  }

  // The state is authoritative: it reports the live tab ids and URL.
  const ids = tabIdsOf(statePayload, preparedPayload)
  const target = tabTarget(browserPidOf(statePayload, preparedPayload), ids.targetId, ids.tabId)
  assertOrigin(lease, urlOf(statePayload))
  return targetResult(target)
}

/**
 * Attach to an existing browser window with the driver's `existing_profile`
 * strategy, then mint its tab target. No launch is requested; if the driver
 * does not grant attachment, `WEB_BIND_FAILED` surfaces unchanged.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {number|string} options.pid Browser process id.
 * @param {number|string} options.windowId Browser window id.
 */
export async function bindBrowser({ driver, lease, pid, windowId } = {}) {
  if (!driver || typeof driver.call !== 'function') {
    bad('bindBrowser requires a driver')
  }
  const browserPid = requirePid(pid, 'pid')
  const window = requireWindowId(windowId)
  assertWebGrant(lease)

  const prepared = await callBrowser(driver, 'browser_prepare', {
    pid: browserPid,
    window_id: window,
    strategy: { kind: 'existing_profile' },
    allow_launch: false,
    delivery_mode: 'background',
  }, 'WEB_BIND_FAILED')
  const preparedPayload = payloadOf(prepared)

  const state = await callBrowser(driver, 'get_browser_state', {
    pid: browserPid,
    window_id: window,
  }, 'WEB_BIND_FAILED')
  const statePayload = payloadOf(state)

  // Never silently follow the driver to a different process than the caller
  // asked for: a mismatched pid means the bind did not land where expected.
  const reportedPid = browserPidOf(statePayload, preparedPayload)
  if (reportedPid && reportedPid !== browserPid) {
    throw new GuiError('WEB_BIND_FAILED', 'driver bound a different browser process')
  }

  const ids = tabIdsOf(statePayload, preparedPayload)
  const target = tabTarget(browserPid, ids.targetId, ids.tabId)
  assertOrigin(lease, urlOf(statePayload))
  return targetResult(target)
}

function decodeBase64(data) {
  if (typeof data !== 'string' || data === '') return null
  const buffer = Buffer.from(data, 'base64')
  return buffer.length > 0 ? buffer : null
}

/** Image bytes from an image block or structured inline fields. */
function imageBufferOf(result, state) {
  const content = Array.isArray(result?.content) ? result.content : []
  const block = content.find((entry) => entry?.type === 'image' && typeof entry.data === 'string')
  return (block ? decodeBase64(block.data) : null)
    ?? decodeBase64(state.image_base64)
    ?? decodeBase64(state.screenshot_base64)
    ?? decodeBase64(state.image?.data)
    ?? decodeBase64(state.screenshot?.data)
}

function safeTitle(value) {
  return asString(value).trim().slice(0, TITLE_LIMIT)
}

/** A complete tab target or `CAPTURE_INVALID`; uses the shared targetKey. */
function requireTabTarget(target) {
  if (!target || typeof target !== 'object' || target.kind !== 'tab') {
    throw new GuiError('CAPTURE_INVALID', 'web state requires a tab target')
  }
  targetKey(target)
}

/**
 * Read the current state of a bound tab.
 *
 * The fresh state's URL is re-checked against the lease, so a page that
 * navigated to another origin cannot be observed through an old binding.
 *
 * A requested screenshot is fetched in a second call: first the plain state is
 * read and its origin checked, then `include_screenshot` is sent. A page that
 * has moved off the allowlist is therefore never captured. Screenshot bytes
 * always go through the media store; without one the request is `BAD_ARGS`,
 * and a driver that returns no bytes is `CAPTURE_INVALID`.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'tab', browserPid: number, targetId: string, tabId: string }} options.target
 * @param {boolean} [options.screenshot]
 * @param {{ saveImage(buffer: Buffer, options?: object): Promise<{ path: string }> }} [options.media]
 * @returns {Promise<{ url: string, title: string, image?: { path: string } }>}
 */
export async function browserState({
  driver,
  lease,
  target,
  screenshot,
  media,
} = {}) {
  if (!driver || typeof driver.call !== 'function') {
    bad('browserState requires a driver')
  }
  if (screenshot !== undefined && typeof screenshot !== 'boolean') {
    bad('screenshot must be a boolean')
  }
  requireTabTarget(target)
  assertWebGrant(lease)
  if (screenshot === true && (!media || typeof media.saveImage !== 'function')) {
    bad('browserState with a screenshot requires media.saveImage')
  }

  const args = { target_id: target.targetId, tab_id: target.tabId }

  // Observe first without pixels, so a disallowed page is never captured.
  const result = await callBrowser(driver, 'get_browser_state', args, 'WEB_NOT_READY')
  const state = payloadOf(result)
  assertStateTarget(state, target)
  const url = urlOf(state)
  assertOrigin(lease, url)

  const out = { url: safeUrl(url), title: safeTitle(state.title) }
  if (screenshot !== true) return out

  const shotResult = await callBrowser(driver, 'get_browser_state', {
    ...args,
    include_screenshot: true,
  }, 'WEB_NOT_READY')
  const shotState = payloadOf(shotResult)
  assertStateTarget(shotState, target)
  // A screenshot state that omits the URL is covered by the first check.
  assertOrigin(lease, urlOf(shotState) || url)

  const buffer = imageBufferOf(shotResult, shotState)
  if (!buffer) throw new GuiError('CAPTURE_INVALID', 'driver returned no screenshot')
  const saved = await media.saveImage(buffer, { prefix: 'web', ext: 'png' })
  if (!saved || typeof saved.path !== 'string' || !saved.path) {
    throw new GuiError('CAPTURE_INVALID', 'media store returned no path')
  }
  out.image = { path: saved.path }
  return out
}

// ---------------------------------------------------------------------------
// Page observation and actions over CDP
// ---------------------------------------------------------------------------
//
// Every action below re-reads `get_browser_state` and re-checks the live tab
// origin against `lease.web.origins` *before* issuing the action tool, so a
// page that redirected to another origin cannot be driven through an old
// binding. Input actions also consume the lease budget. Elements are always
// addressed by semantic `ref`; no pixel coordinate ever reaches the driver.
//
// After `webNavigate` the refs from an earlier snapshot are invalid: the new
// document has a new ref space, so callers must take a fresh `webSnapshot`
// before clicking or typing.

function tabArgs(target) {
  return { target_id: target.targetId, tab_id: target.tabId }
}

function targetCopy(target) {
  return {
    kind: 'tab',
    browserPid: target.browserPid,
    targetId: target.targetId,
    tabId: target.tabId,
  }
}

/** One state read whose URL is checked against the lease before it is used. */
async function readTabState({ driver, lease, target, extra, fallback }) {
  const result = await callBrowser(driver, 'get_browser_state', {
    ...tabArgs(target),
    ...extra,
  }, fallback ?? 'WEB_NOT_READY')
  const state = payloadOf(result)
  assertStateTarget(state, target)
  const url = urlOf(state)
  assertOrigin(lease, url)
  return { state, url, result }
}

/** Re-check the current page origin before every action. */
async function preflightTab({ driver, lease, target }) {
  return readTabState({ driver, lease, target })
}

/** `observe` leases may never drive web input, even outside the service. */
function assertNotObserve(lease) {
  if (lease?.mode === 'observe') {
    throw new GuiError('MODE_DENIED', 'observe leases cannot drive web input')
  }
}

/** A finite clock for the shared budget state. */
function clockOf(now) {
  let ms
  try {
    ms = Number(now())
  } catch {
    ms = Number.NaN
  }
  if (!Number.isFinite(ms)) bad('web actions require a finite now')
  return ms
}

function requireWebRef(ref, action) {
  if (typeof ref !== 'string' || !ref.trim()) {
    bad(`${action} requires a ref`)
  }
  return ref.trim()
}

function resolveWebDetail(lease, detail) {
  if (detail === undefined || detail === null) return resolveDetail(lease, '')
  if (typeof detail !== 'string' || !DETAILS.includes(detail)) {
    bad(`unknown detail: ${String(detail)}`)
  }
  return detail
}

function titleForDetail(title, level) {
  if (level === 'structure' || level === 'none') return HIDDEN_TITLE
  return safeTitle(title)
}

function actionOk() {
  return { ok: true }
}

/** Absolute, existing file paths only; the driver reads them, never us. */
async function requireExistingFiles(paths) {
  if (!Array.isArray(paths) || paths.length === 0) {
    bad('webUpload requires a non-empty paths array')
  }
  const out = []
  for (const raw of paths) {
    if (typeof raw !== 'string' || !raw.trim()) {
      bad('upload paths must be non-empty strings')
    }
    const path = raw.trim()
    if (!isAbsolute(path)) bad('upload paths must be absolute')
    let info
    try {
      info = await stat(path)
    } catch {
      bad(`upload path does not exist: ${safeFileName(path)}`)
    }
    if (!info.isFile()) bad(`upload path is not a file: ${safeFileName(path)}`)
    out.push(path)
  }
  return out
}

/** Absolute, existing directory only. */
async function requireExistingDirectory(directory) {
  if (typeof directory !== 'string' || !directory.trim()) {
    bad('webDownload requires a directory')
  }
  const path = directory.trim()
  if (!isAbsolute(path)) bad('download directory must be absolute')
  let info
  try {
    info = await stat(path)
  } catch {
    bad(`download directory does not exist: ${safeFileName(path)}`)
  }
  if (!info.isDirectory()) bad('download directory must be a directory')
  return path
}

/** A bare file name from either POSIX or Windows-style driver metadata. */
function safeFileName(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim().replace(/\\/g, '/')
  if (!text) return ''
  return basename(text).trim()
}

/**
 * Download metadata is reduced to file names. The driver may report paths or
 * file contents; neither is returned (spec: audit only file names).
 */
function downloadNamesOf(result) {
  const state = payloadOf(result)
  const names = []
  const add = (value) => {
    const name = safeFileName(value)
    if (name) names.push(name)
  }
  for (const key of ['files', 'downloads']) {
    const rows = state[key]
    if (!Array.isArray(rows)) continue
    for (const row of rows) {
      if (typeof row === 'string') add(row)
      else if (row && typeof row === 'object') add(row.name ?? row.path ?? row.filename)
    }
  }
  add(state.filename)
  add(state.file)
  add(state.path)
  return [...new Set(names)]
}

/** A navigable destination: absolute http(s), no embedded credentials. */
function requireNavigationUrl(value) {
  if (typeof value !== 'string' || !value.trim()) {
    bad('webNavigate requires a url')
  }
  const text = value.trim()
  let url
  try {
    url = new URL(text)
  } catch {
    bad('webNavigate requires an absolute http(s) url')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    bad('webNavigate only supports http(s) urls')
  }
  if (url.username || url.password) {
    bad('webNavigate refuses urls with embedded credentials')
  }
  return text
}

/**
 * Observe one bound tab and map its CDP semantic refs onto the shared element
 * shape `{ ref, role, name, value, actions, frame }`.
 *
 * Redaction matches windows: `full` keeps text, `structure` keeps control
 * roles/names and redacts body text, `image` returns only the screenshot, and
 * `none` returns metadata without reading the page at all. A screenshot is
 * captured only after the plain state's origin check, and its bytes always go
 * through `media.saveImage`.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'tab', browserPid: number, targetId: string, tabId: string }} options.target
 * @param {'full'|'structure'|'image'|'none'} [options.detail] Defaults to the lease detail.
 * @param {boolean} [options.screenshot] Capture alongside a tree level; `image` always captures.
 * @param {string} [options.query] Forwarded to the driver's tree query.
 * @param {{ saveImage(buffer: Buffer, options?: object): Promise<{ path: string }> }} [options.media]
 * @returns {Promise<object>} Snapshot with a CDP `source` and semantic refs.
 */
export async function webSnapshot({
  driver,
  lease,
  target,
  detail,
  screenshot,
  media,
  query,
} = {}) {
  if (!driver || typeof driver.call !== 'function') {
    bad('webSnapshot requires a driver')
  }
  requireTabTarget(target)
  assertWebGrant(lease)
  if (screenshot !== undefined && typeof screenshot !== 'boolean') {
    bad('screenshot must be a boolean')
  }
  const level = resolveWebDetail(lease, detail)

  const snap = {
    target: targetCopy(target),
    url: '',
    title: HIDDEN_TITLE,
    detail: level,
    snapshotId: '',
    captureId: '',
    source: 'cdp',
    image: null,
    elements: [],
    truncated: false,
  }
  // `none` is metadata-only: never touch get_browser_state.
  if (level === 'none') return snap

  const wantedTree = level !== 'image'
  // `image` is the screenshot-only level. A tree level captures only when the
  // caller explicitly asks, so a plain `full` snapshot never requires media.
  const wantedImage = level === 'image' || (wantedTree && screenshot === true)
  if (wantedImage && (!media || typeof media.saveImage !== 'function')) {
    throw new GuiError('BAD_ARGS', 'webSnapshot with a screenshot requires media.saveImage')
  }

  const args = {}
  if (query !== undefined && query !== null && asString(query).trim() !== '') {
    if (typeof query !== 'string') bad('query must be a string')
    args.query = query.trim()
  }

  const { state, url } = await readTabState({
    driver,
    lease,
    target,
    extra: args,
  })

  if (wantedTree) {
    snap.elements = redactElements(normalizeElements(state.elements, 'cdp'), level)
  }
  snap.url = safeUrl(url)
  snap.title = titleForDetail(state.title, level)
  snap.snapshotId = asString(state.snapshot_id ?? state.snapshotId)
  snap.captureId = asString(state.capture_id ?? state.captureId)
  snap.truncated = Boolean(state.truncated ?? state.elements_truncated ?? state.is_truncated)

  if (!wantedImage) return snap

  const shot = await readTabState({
    driver,
    lease,
    target,
    extra: { ...args, include_screenshot: true },
  })
  const buffer = imageBufferOf(shot.result, shot.state)
  if (!buffer) throw new GuiError('CAPTURE_INVALID', 'driver returned no screenshot')
  const saved = await media.saveImage(buffer, { prefix: 'web', ext: 'png' })
  if (!saved || typeof saved.path !== 'string' || !saved.path) {
    throw new GuiError('CAPTURE_INVALID', 'media store returned no path')
  }
  snap.image = { path: saved.path }
  return snap
}

/**
 * Navigate a bound tab.
 *
 * The destination is validated (absolute http(s), no userinfo) and checked
 * against `lease.web.origins` before the driver is called. The current page's
 * origin is re-checked next, then `browser_navigate` runs, and a fresh state
 * read returns the final URL/title (a redirect outside the allowlist fails
 * here). **All refs from an earlier snapshot are invalid after this call**;
 * take a new `webSnapshot` before the next click/type.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'tab', browserPid: number, targetId: string, tabId: string }} options.target
 * @param {string} options.url Absolute http(s) destination.
 * @returns {Promise<{ target: object, url: string, title: string }>}
 */
export async function webNavigate({ driver, lease, target, url } = {}) {
  if (!driver || typeof driver.call !== 'function') {
    bad('webNavigate requires a driver')
  }
  requireTabTarget(target)
  assertWebGrant(lease)
  const destination = requireNavigationUrl(url)
  assertOrigin(lease, destination)

  // Fail closed when the bound page itself has moved off the allowlist.
  await preflightTab({ driver, lease, target })

  await callBrowser(driver, 'browser_navigate', {
    ...tabArgs(target),
    url: destination,
  }, 'WEB_NOT_READY')

  const { state, url: finalUrl } = await readTabState({ driver, lease, target })
  return {
    target: targetCopy(target),
    url: safeUrl(finalUrl),
    title: safeTitle(state.title),
  }
}

/**
 * Click a semantic CDP ref after re-checking the live origin.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'tab', browserPid: number, targetId: string, tabId: string }} options.target
 * @param {string} options.ref Semantic ref from the latest `webSnapshot`.
 * @param {() => number} [options.now] Clock override for the budget.
 * @returns {Promise<{ ok: true }>}
 */
export async function webClick({ driver, lease, target, ref, now = Date.now } = {}) {
  if (!driver || typeof driver.call !== 'function') {
    bad('webClick requires a driver')
  }
  requireTabTarget(target)
  assertWebGrant(lease)
  assertNotObserve(lease)
  const refText = requireWebRef(ref, 'webClick')
  checkBudget(lease, { kind: 'web.click' }, clockOf(now))

  await preflightTab({ driver, lease, target })
  await callBrowser(driver, 'browser_click', {
    ...tabArgs(target),
    ref: refText,
  }, 'DRIVER_EXIT')
  return actionOk()
}

/**
 * Type into a semantic CDP ref. Credential-shaped text is `INPUT_DENIED` and
 * the characters are charged to the lease budget before any driver traffic.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'tab', browserPid: number, targetId: string, tabId: string }} options.target
 * @param {string} options.ref Semantic ref from the latest `webSnapshot`.
 * @param {string} options.text
 * @param {boolean} [options.replace]
 * @param {() => number} [options.now]
 * @returns {Promise<{ ok: true }>}
 */
export async function webType({ driver, lease, target, ref, text, replace, now = Date.now } = {}) {
  if (!driver || typeof driver.call !== 'function') {
    bad('webType requires a driver')
  }
  requireTabTarget(target)
  assertWebGrant(lease)
  assertNotObserve(lease)
  const refText = requireWebRef(ref, 'webType')
  if (typeof text !== 'string') bad('webType requires text')
  if (looksLikeSecret(text).hit) {
    throw new GuiError('INPUT_DENIED', 'webType refuses credential-shaped text')
  }
  if (replace !== undefined && typeof replace !== 'boolean') {
    bad('replace must be a boolean')
  }
  checkBudget(lease, { kind: 'web.type', text }, clockOf(now))

  const args = { ...tabArgs(target), ref: refText, text }
  if (typeof replace === 'boolean') args.replace = replace

  await preflightTab({ driver, lease, target })
  await callBrowser(driver, 'browser_type', args, 'DRIVER_EXIT')
  return actionOk()
}

/**
 * Select an option value on a semantic CDP ref.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'tab', browserPid: number, targetId: string, tabId: string }} options.target
 * @param {string} options.ref
 * @param {string} options.value
 * @param {() => number} [options.now]
 * @returns {Promise<{ ok: true }>}
 */
export async function webSelect({ driver, lease, target, ref, value, now = Date.now } = {}) {
  if (!driver || typeof driver.call !== 'function') {
    bad('webSelect requires a driver')
  }
  requireTabTarget(target)
  assertWebGrant(lease)
  assertNotObserve(lease)
  const refText = requireWebRef(ref, 'webSelect')
  if (typeof value !== 'string') bad('webSelect requires a string value')
  if (looksLikeSecret(value).hit) {
    throw new GuiError('INPUT_DENIED', 'webSelect refuses credential-shaped text')
  }
  checkBudget(lease, { kind: 'web.select' }, clockOf(now))

  await preflightTab({ driver, lease, target })
  await callBrowser(driver, 'browser_select', {
    ...tabArgs(target),
    ref: refText,
    value,
  }, 'DRIVER_EXIT')
  return actionOk()
}

/**
 * Set the input files of a file input. Every path must be absolute and exist;
 * only names (never contents) are ever reported.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'tab', browserPid: number, targetId: string, tabId: string }} options.target
 * @param {string} options.ref
 * @param {string[]} options.paths Absolute existing file paths.
 * @param {() => number} [options.now]
 * @returns {Promise<{ ok: true }>}
 */
export async function webUpload({
  driver,
  lease,
  target,
  ref,
  paths,
  now = Date.now,
} = {}) {
  if (!driver || typeof driver.call !== 'function') {
    bad('webUpload requires a driver')
  }
  requireTabTarget(target)
  assertWebGrant(lease)
  assertNotObserve(lease)
  const refText = requireWebRef(ref, 'webUpload')
  const files = await requireExistingFiles(paths)
  checkBudget(lease, { kind: 'web.upload' }, clockOf(now))

  await preflightTab({ driver, lease, target })
  await callBrowser(driver, 'browser_set_input_files', {
    ...tabArgs(target),
    ref: refText,
    paths: files,
  }, 'DRIVER_EXIT')
  return actionOk()
}

/**
 * Download through a semantic ref into an existing absolute directory.
 *
 * The driver's result is reduced to bare file names; paths and contents are
 * never returned.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'tab', browserPid: number, targetId: string, tabId: string }} options.target
 * @param {string} options.ref
 * @param {string} options.directory Absolute existing directory.
 * @returns {Promise<{ ok: true, files?: string[] }>}
 */
export async function webDownload({ driver, lease, target, ref, directory } = {}) {
  if (!driver || typeof driver.call !== 'function') {
    bad('webDownload requires a driver')
  }
  requireTabTarget(target)
  assertWebGrant(lease)
  const refText = requireWebRef(ref, 'webDownload')
  const targetDirectory = await requireExistingDirectory(directory)

  await preflightTab({ driver, lease, target })
  const result = await callBrowser(driver, 'browser_download', {
    ...tabArgs(target),
    ref: refText,
    directory: targetDirectory,
  }, 'DRIVER_EXIT')

  const files = downloadNamesOf(result)
  return files.length > 0 ? { ok: true, files } : actionOk()
}

/**
 * Accept or dismiss a JavaScript dialog.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'tab', browserPid: number, targetId: string, tabId: string }} options.target
 * @param {'accept'|'dismiss'|string} options.action
 * @param {() => number} [options.now]
 * @returns {Promise<{ ok: true }>}
 */
export async function webDialog({ driver, lease, target, action, now = Date.now } = {}) {
  if (!driver || typeof driver.call !== 'function') {
    bad('webDialog requires a driver')
  }
  requireTabTarget(target)
  assertWebGrant(lease)
  assertNotObserve(lease)
  if (typeof action !== 'string' || !action.trim()) {
    bad('webDialog requires an action')
  }
  const normalized = action.trim().toLowerCase()
  checkBudget(lease, { kind: 'web.dialog' }, clockOf(now))

  await preflightTab({ driver, lease, target })
  await callBrowser(driver, 'browser_dialog', {
    ...tabArgs(target),
    action: normalized,
  }, 'DRIVER_EXIT')
  return actionOk()
}
