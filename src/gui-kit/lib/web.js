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

import { randomBytes } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'

import { looksLikeSecret } from './act.js'
import { rememberCapture } from './captures.js'
import { GuiError } from './errors.js'
import { normalizeElements, redactElements } from './observe.js'
import {
  checkBudget,
  detailAllowsImage,
  effectiveDetail,
  isOriginAllowed,
  resolveInput,
} from './policy.js'
import { targetKey } from './targets.js'

const PROFILE_MODES = new Set(['isolated_new', 'isolated_named'])
/** One path component only: no separators, leading dot, traversal or drives. */
const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const TITLE_LIMIT = 200
const HIDDEN_TITLE = '[标题已隐藏]'
const DIALOG_ACTIONS = new Set(['accept', 'dismiss'])
/** `C:\...` and `C:/...` are absolute from the driver's Windows perspective. */
const WINDOWS_DRIVE_RE = /^([A-Za-z]):[\\/](.*)$/
/** Bounded per-tab ref freshness tracking (`t:<targetId>:<tabId>` -> state). */
const MAX_TRACKED_TABS = 128
const lastRefsByTab = new Map()

/**
 * Server-side tab -> app registry. The caller resends `target.app` on every
 * web call, so that field is untrusted: per-app detail/input policy must come
 * from the app that actually owned the tab when it was prepared/bound.
 *
 * `targetKey(tab)` -> `{ app, origins, leaseId }`. Unknown tabs fail closed.
 */
const MAX_KNOWN_TARGETS = 128
const knownTargets = new Map()

/**
 * Driver 0.55.0 requires an explicit `session` on every browser operation;
 * a sessionless `get_browser_state` is refused with authorization_host_failed.
 * Each binding gets one short label used by prepare/bind/rebind and every
 * later browser call for that tab.
 */
function newSessionLabel() {
  return `web-${randomBytes(6).toString('hex')}`
}

/** Deterministic fallback for direct module/test bindings without a label. */
function sessionLabelFor(lease) {
  const raw = `web-${asString(lease?.id) || 'anonymous'}`
  return raw.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64) || 'web-anonymous'
}

/**
 * Record the app that owns a just-bound tab. Internal: called by
 * `prepareBrowser`/`bindBrowser`, and by tests that drive the module directly.
 *
 * @param {object} lease Verified lease that bound the tab.
 * @param {{ kind: 'tab', targetId: string, tabId: string }} target
 * @param {string} app Driver-reported browser app (may be empty → default deny).
 * @param {string} [title] Title observed at bind time (snapshot mode has none).
 * @param {string} [session] Driver session label for this binding.
 */
export function rememberWebTarget(lease, target, app, title = '', session = '') {
  let key
  try {
    key = targetKey(target)
  } catch {
    return
  }
  const origins = Array.isArray(lease?.web?.origins)
    ? lease.web.origins.filter((origin) => typeof origin === 'string')
    : []
  const label = asString(session).trim() || sessionLabelFor(lease)
  knownTargets.delete(key)
  knownTargets.set(key, {
    app: asString(app).trim(),
    title: asString(title).trim(),
    origins,
    session: label,
    leaseId: typeof lease?.id === 'string' ? lease.id : '',
  })
  while (knownTargets.size > MAX_KNOWN_TARGETS) {
    knownTargets.delete(knownTargets.keys().next().value)
  }
}

/**
 * Remove every tab registration owned by a lease and return its driver session
 * labels so the service can `end_session` them. The profile itself is not
 * deleted (`isolated_named` persistence is intentional).
 *
 * @param {string} leaseId
 * @returns {{ sessions: string[] }}
 */
export function takeWebTargetsForLease(leaseId) {
  const sessions = []
  if (typeof leaseId !== 'string' || !leaseId) return { sessions }
  for (const [key, entry] of knownTargets) {
    if (entry.leaseId !== leaseId) continue
    if (entry.session && !sessions.includes(entry.session)) sessions.push(entry.session)
    knownTargets.delete(key)
  }
  return { sessions }
}

/**
 * Drop every tab registration owned by a lease. Called when the lease ends so
 * a later lease cannot inherit another lease's app policy.
 * @param {string} leaseId
 */
export function forgetWebTargetsForLease(leaseId) {
  takeWebTargetsForLease(leaseId)
}

/**
 * Remove one tab registration owned by this lease. Used when placement or a
 * fresh bind mints new CDP ids: the old key must not linger next to the new one.
 */
export function forgetWebTarget(lease, target) {
  let key
  try {
    key = targetKey(target)
  } catch {
    return
  }
  const entry = knownTargets.get(key)
  const owner = typeof lease?.id === 'string' ? lease.id : ''
  if (entry && owner && entry.leaseId === owner) knownTargets.delete(key)
}

/** Test/diagnostics helper: clear the whole tab registry. */
export function clearWebTargets() {
  knownTargets.clear()
}

/**
 * The registered app for this tab, or null when the tab is unknown or belongs
 * to another lease. Never consults `target.app`.
 */
function knownWebTarget(lease, target) {
  let key
  try {
    key = targetKey(target)
  } catch {
    return null
  }
  const entry = knownTargets.get(key)
  if (!entry) return null
  const owner = typeof lease?.id === 'string' ? lease.id : ''
  if (!owner || entry.leaseId !== owner) return null
  return entry
}

/** Fail closed for an unbound/foreign tab before any policy or driver work. */
function requireKnownWebTarget(lease, target) {
  const entry = knownWebTarget(lease, target)
  if (!entry) {
    throw new GuiError('WEB_NOT_READY', 'tab is not bound by this lease')
  }
  return entry
}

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
 *
 * `allowInitial` is reserved for a freshly prepared isolated profile: the
 * driver owns the first page (`about:blank` / `chrome://newtab` / no URL yet),
 * so it cannot match a lease origin. Navigation still enforces the destination
 * origin, and existing-profile binds never set this flag.
 */
function assertOrigin(lease, url, { allowInitial = false } = {}) {
  if (allowInitial && isDriverOwnedInitialUrl(url)) return
  // `safeUrl` drops userinfo; `isOriginAllowed` then compares scheme/host/port.
  if (!isOriginAllowed(safeUrl(url), lease?.web?.origins)) {
    throw new GuiError('ORIGIN_NOT_ALLOWED', 'tab origin is not allowed')
  }
}

/** The browser-owned first page of an isolated profile (or no URL yet). */
function isDriverOwnedInitialUrl(value) {
  const text = asString(value).trim().toLowerCase()
  if (!text) return true
  return text === 'about:blank'
    || text === 'about:newtab'
    || text === 'chrome://newtab'
    || text === 'edge://newtab'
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

/**
 * Browser process id from any payload: `browser_pid`, then the 0.55.0
 * `prepared_pid` (browser_prepare returns no `pid`), then `pid`.
 */
function browserPidOf(...payloads) {
  const keys = ['browser_pid', 'browserPid', 'prepared_pid', 'preparedPid', 'pid']
  for (const payload of payloads) {
    const nested = nestedTarget(payload)
    const pid = pidField(payload, keys) || pidField(nested, keys)
    if (pid) return pid
  }
  return 0
}

/** The active tab row (or the first tab) of a `get_browser_state` bind payload. */
function activeTabOf(payload) {
  const tabs = payload?.tabs
  if (!Array.isArray(tabs)) return null
  const usable = tabs.filter((tab) => tab && typeof tab === 'object' && !Array.isArray(tab))
  return usable.find((tab) => tab.active === true) ?? usable[0] ?? null
}

/** A field from the active tab row, if any. */
function tabField(payload, keys) {
  const tab = activeTabOf(payload)
  return tab ? stringField(tab, keys) : ''
}

/**
 * `{ targetId, tabId }` from any payload; later payloads only fill gaps.
 *
 * 0.55.0 bind mode returns `target_id` plus `tabs: [{ tab_id, active, … }]`
 * with no top-level `tab_id`, so the active tab row is part of the search.
 */
function tabIdsOf(...payloads) {
  let targetId = ''
  let tabId = ''
  for (const payload of payloads) {
    const nested = nestedTarget(payload)
    if (!targetId) {
      targetId = stringField(payload, ['target_id', 'targetId'])
        || stringField(nested, ['target_id', 'targetId', 'id'])
        || tabField(payload, ['target_id', 'targetId'])
    }
    if (!tabId) {
      tabId = stringField(payload, ['tab_id', 'tabId'])
        || stringField(nested, ['tab_id', 'tabId'])
        || tabField(payload, ['tab_id', 'tabId'])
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
      // 0.55.0 bind mode carries the URL on the active tab row.
      || tabField(payload, ['url', 'page_url', 'pageUrl'])
    if (url) return url
  }
  return ''
}

/**
 * Page title from any payload: top-level `title`, then the active tab's
 * `title`, then `native_title` (the window title). Snapshot mode returns no
 * title at all, so callers fall back to the bound tab title.
 */
function titleOf(...payloads) {
  for (const payload of payloads) {
    const nested = nestedTarget(payload)
    const title = stringField(payload, ['title'])
      || tabField(payload, ['title'])
      || stringField(payload, ['native_title', 'nativeTitle'])
      || stringField(nested, ['title', 'native_title', 'nativeTitle'])
    if (title) return title
  }
  return ''
}

/** Window rows from any driver result shape. */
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
      // Plain diagnostic text: nothing to extract.
    }
  }
  return []
}

const BROWSER_APP_RE = /chrome|msedge|brave|firefox|edge/i

/**
 * Resolve the browser window id from `list_windows({pid})`.
 *
 * 0.55.0 `browser_prepare` returns `prepared_pid` but no window id, so bind mode
 * needs the window. Prefer a browser-named window for the pid; if the driver
 * ignores the pid filter, still refuse an unrelated app.
 */
async function resolveBrowserWindowId(driver, browserPid) {
  if (!browserPid) return ''
  const result = await callBrowser(driver, 'list_windows', {
    pid: browserPid,
    on_screen_only: false,
  }, 'WEB_BIND_FAILED')
  const rows = windowsFromResult(result)
    .filter((row) => !isMissing(windowIdOf(row)))
  const forPid = rows.filter((row) => Number(pidField(row, ['pid'])) === Number(browserPid))
  const browserRow = (list) => list.find((row) => BROWSER_APP_RE.test(appFieldOf(row)))
  const chosen = browserRow(forPid) ?? forPid[0] ?? browserRow(rows) ?? rows[0]
  return chosen ? windowIdOf(chosen) : ''
}

/** Browser app name from a window row, tab target or state payload. */
function appFieldOf(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return ''
  const nested = nestedTarget(source)
  const browser = source.browser
  return stringField(source, ['app_name', 'appName', 'app'])
    || stringField(nested, ['app_name', 'appName', 'app'])
    || (browser && typeof browser === 'object'
      ? stringField(browser, ['app_name', 'appName', 'app'])
      : '')
}

/**
 * Capture the browser app so web input can be resolved against the lease's
 * per-app `detail`/`input` policy. `list_windows` by browser pid is the
 * authority; a state payload that names the app is the fallback. Discovery is
 * best effort: an unknown app means the lease defaults (deny by default).
 */
async function discoverBrowserApp(driver, browserPid, statePayload) {
  const stateApp = appFieldOf(statePayload)
  if (!browserPid) return stateApp
  try {
    const result = await driver.call('list_windows', { on_screen_only: false })
    const match = windowsFromResult(result)
      .find((window) => Number(window?.pid) === Number(browserPid))
    const app = appFieldOf(match)
    if (app) return app
  } catch {
    // list_windows is optional metadata here; binding must not depend on it.
  }
  return stateApp
}

/** Build the tab target shape; a missing id means the bind did not complete. */
function tabTarget(browserPid, targetId, tabId, app) {
  if (!browserPid || !targetId || !tabId) {
    throw new GuiError('WEB_BIND_FAILED', 'driver returned no tab target')
  }
  const target = { kind: 'tab', browserPid, targetId, tabId }
  if (typeof app === 'string' && app.trim()) target.app = app.trim()
  return target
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
  // 0.55.0 requires an explicit session on every browser operation.
  const session = newSessionLabel()

  const prepared = await callBrowser(driver, 'browser_prepare', {
    allow_launch: allowLaunch === true,
    profile,
    session,
    delivery_mode: 'background',
  }, 'WEB_BIND_FAILED')
  const preparedPayload = payloadOf(prepared)

  // The normal isolated flow mints ids in browser_prepare; a driver that only
  // returns the prepared window can still be read through bind mode.
  const preparedIds = tabIdsOf(preparedPayload)
  let statePayload
  if (preparedIds.targetId && preparedIds.tabId) {
    const state = await callBrowser(driver, 'get_browser_state', {
      target_id: preparedIds.targetId,
      tab_id: preparedIds.tabId,
      session,
    }, 'WEB_NOT_READY')
    statePayload = payloadOf(state)
  } else {
    // 0.55.0 isolated launch returns `prepared_pid` only; find its window via
    // list_windows and bind with {pid, window_id}.
    const pid = browserPidOf(preparedPayload)
    if (!pid) {
      throw new GuiError('WEB_BIND_FAILED', 'driver returned no browser pid')
    }
    let windowId = windowIdOf(preparedPayload)
    if (isMissing(windowId)) windowId = await resolveBrowserWindowId(driver, pid)
    if (isMissing(windowId)) {
      throw new GuiError('WEB_BIND_FAILED', 'driver returned no browser window')
    }
    const state = await callBrowser(driver, 'get_browser_state', {
      pid,
      window_id: windowId,
      session,
    }, 'WEB_NOT_READY')
    statePayload = payloadOf(state)
  }

  // The state is authoritative: it reports the live tab ids and URL.
  const ids = tabIdsOf(statePayload, preparedPayload)
  const browserPid = browserPidOf(statePayload, preparedPayload)
  // An isolated profile opens on a browser-owned page; only that first page is
  // exempt. Once navigation happens, readTabState/preflight enforce origins.
  assertOrigin(lease, urlOf(statePayload), { allowInitial: true })
  const app = await discoverBrowserApp(driver, browserPid, statePayload)
  const target = tabTarget(browserPid, ids.targetId, ids.tabId, app)
  rememberWebTarget(lease, target, app, titleOf(statePayload), session)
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
  const session = newSessionLabel()

  const prepared = await callBrowser(driver, 'browser_prepare', {
    pid: browserPid,
    window_id: window,
    strategy: { kind: 'existing_profile' },
    session,
    allow_launch: false,
    delivery_mode: 'background',
  }, 'WEB_BIND_FAILED')
  const preparedPayload = payloadOf(prepared)

  const state = await callBrowser(driver, 'get_browser_state', {
    pid: browserPid,
    window_id: window,
    session,
  }, 'WEB_BIND_FAILED')
  const statePayload = payloadOf(state)

  // Never silently follow the driver to a different process than the caller
  // asked for: a mismatched pid means the bind did not land where expected.
  const reportedPid = browserPidOf(statePayload, preparedPayload)
  if (reportedPid && reportedPid !== browserPid) {
    throw new GuiError('WEB_BIND_FAILED', 'driver bound a different browser process')
  }

  const ids = tabIdsOf(statePayload, preparedPayload)
  assertOrigin(lease, urlOf(statePayload))
  const app = await discoverBrowserApp(
    driver,
    browserPidOf(statePayload, preparedPayload) || browserPid,
    statePayload,
  )
  const target = tabTarget(browserPid, ids.targetId, ids.tabId, app)
  rememberWebTarget(lease, target, app, titleOf(statePayload), session)
  return targetResult(target)
}

/**
 * Re-read a browser window in bind mode and mint its *current* tab target.
 *
 * `set_window_frame` on a browser window can remint the CDP target/tab ids
 * (driver 0.55.0), so a target captured before placement is stale. This binds
 * by `{pid, window_id}` again, re-checks the origin (a freshly prepared
 * isolated profile may still be on the browser-owned initial page), and
 * registers the fresh target. The caller must drop the old registry entry with
 * `forgetWebTarget` when the ids changed.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {number|string} options.pid Browser process id.
 * @param {number|string} options.windowId Browser window id.
 * @param {{ kind: 'tab', targetId: string, tabId: string }} [options.previousTarget]
 *   The pre-placement target; its registry entry supplies the driver session.
 * @returns {Promise<{ browserPid: number, targetId: string, tabId: string,
 *   target: object }>}
 */
export async function rebindBrowser({
  driver,
  lease,
  pid,
  windowId,
  previousTarget,
} = {}) {
  if (!driver || typeof driver.call !== 'function') {
    bad('rebindBrowser requires a driver')
  }
  const browserPid = requirePid(pid, 'pid')
  const window = requireWindowId(windowId)
  assertWebGrant(lease)

  // The driver session was created when this binding was prepared/bound; a
  // fresh label would not authorize the same browser.
  const previous = previousTarget ? knownWebTarget(lease, previousTarget) : null
  const session = previous?.session || ''
  if (!session) {
    throw new GuiError('WEB_NOT_READY', 'browser session is not bound')
  }

  const state = await callBrowser(driver, 'get_browser_state', {
    pid: browserPid,
    window_id: window,
    session,
  }, 'WEB_NOT_READY')
  const statePayload = payloadOf(state)
  const ids = tabIdsOf(statePayload)
  // Placement does not navigate: an isolated profile may still be on the
  // browser-owned initial page, exactly like the immediate post-prepare bind.
  assertOrigin(lease, urlOf(statePayload), { allowInitial: true })
  const app = await discoverBrowserApp(driver, browserPid, statePayload)
  const target = tabTarget(browserPid, ids.targetId, ids.tabId, app)
  rememberWebTarget(lease, target, app, titleOf(statePayload), session)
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

function toInt(value) {
  const num = Number(value)
  return Number.isFinite(num) ? Math.round(num) : 0
}

/** Read pixel dimensions from a PNG header; null when the buffer is not PNG. */
function pngSize(buffer) {
  if (!buffer || buffer.length < 24) return null
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  for (let index = 0; index < signature.length; index += 1) {
    if (buffer[index] !== signature[index]) return null
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

/** Actual saved-image dimensions; the PNG header wins over driver fields. */
function imageDimensions(state, buffer) {
  const png = pngSize(buffer)
  if (png) return png
  const pairs = [
    [state.screenshot_width, state.screenshot_height],
    [state.width, state.height],
    [state.image?.width, state.image?.height],
    [state.screenshot?.width, state.screenshot?.height],
  ]
  for (const [rawWidth, rawHeight] of pairs) {
    const width = toInt(rawWidth)
    const height = toInt(rawHeight)
    if (width > 0 && height > 0) return { width, height }
  }
  return { width: 0, height: 0 }
}

/** URL detail rule: `structure` never carries query/fragment; none is empty. */
function urlForDetail(url, level) {
  if (level === 'none') return ''
  const safe = safeUrl(url)
  if (level !== 'structure') return safe
  try {
    return new URL(safe).origin
  } catch {
    return ''
  }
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
  // Policy comes from the server-side binding, never from caller `target.app`.
  const known = requireKnownWebTarget(lease, target)
  const level = effectiveDetail(lease, known.app)
  if (screenshot === true && !detailAllowsImage(level)) {
    throw new GuiError('MODE_DENIED', `detail ${level} does not allow a screenshot`)
  }
  if (screenshot === true && (!media || typeof media.saveImage !== 'function')) {
    bad('browserState with a screenshot requires media.saveImage')
  }

  const args = tabArgs(target, known.session)

  // Observe first without pixels, so a disallowed page is never captured.
  const result = await callBrowser(driver, 'get_browser_state', args, 'WEB_NOT_READY')
  const state = payloadOf(result)
  assertStateTarget(state, target)
  const url = urlOf(state)
  assertOrigin(lease, url)

  // `web.state` obeys detail: title/URL are content, so `structure`/`none`
  // redact them; `none` returns metadata only.
  // Snapshot mode carries no title; fall back to the title seen at bind time.
  const out = {
    url: urlForDetail(url, level),
    title: titleForDetail(titleOf(state) || known.title, level),
  }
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

function tabArgs(target, session) {
  return {
    target_id: target.targetId,
    tab_id: target.tabId,
    ...(session ? { session } : {}),
  }
}

function targetCopy(target) {
  const out = {
    kind: 'tab',
    browserPid: target.browserPid,
    targetId: target.targetId,
    tabId: target.tabId,
  }
  if (typeof target.app === 'string' && target.app.trim()) out.app = target.app.trim()
  return out
}

/** One state read whose URL is checked against the lease before it is used. */
async function readTabState({
  driver,
  lease,
  target,
  session,
  extra,
  fallback,
  allowInitial = false,
}) {
  const result = await callBrowser(driver, 'get_browser_state', {
    ...tabArgs(target, session),
    ...extra,
  }, fallback ?? 'WEB_NOT_READY')
  const state = payloadOf(result)
  assertStateTarget(state, target)
  const url = urlOf(state)
  assertOrigin(lease, url, { allowInitial })
  return { state, url, result }
}

/** Re-check the current page origin before every action. */
async function preflightTab({ driver, lease, target, session, allowInitial = false }) {
  return readTabState({ driver, lease, target, session, allowInitial })
}

/** `observe` leases may never drive web input, even outside the service. */
function assertNotObserve(lease) {
  if (lease?.mode === 'observe') {
    throw new GuiError('MODE_DENIED', 'observe leases cannot drive web input')
  }
}

/**
 * Apply the lease's per-app detail/input policy, in the same order as act.js.
 * An unknown app resolves through `defaultDetail`/`defaultInput`, which deny
 * by default. This must run before any budget or driver traffic.
 */
function assertWebInput(lease, target) {
  // The tab's registered app — not the caller-supplied `target.app` — is the
  // policy subject. An unbound/foreign tab fails closed before any traffic.
  const known = requireKnownWebTarget(lease, target)
  if (effectiveDetail(lease, known.app) === 'none') {
    throw new GuiError('DETAIL_NONE', 'lease detail is none for this web app')
  }
  if (resolveInput(lease, known.app) !== 'allow') {
    throw new GuiError('INPUT_DENIED', 'lease does not allow input for this web app')
  }
  return known
}

/**
 * Acquire the tab's input claim around preflight + action, releasing it in
 * `finally` like act.js. A claim failure happens before any driver traffic.
 */
async function withTabClaim({ claims, lease, target }, run) {
  if (claims === undefined || claims === null) return run()
  const hasAcquire = typeof claims.acquire === 'function'
  const hasRelease = typeof claims.release === 'function'
  // An empty stub from capability tests is equivalent to "no claims".
  if (!hasAcquire && !hasRelease && Object.keys(claims).length === 0) return run()
  if (!hasAcquire || !hasRelease) {
    bad('claims must expose acquire and release')
  }

  const key = targetKey(target)
  const token = claims.acquire(lease.id, key, { exclusive: lease.mode === 'exclusive' })
  // `false` is the legacy busy signal; createClaims throws instead.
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
        claims.release(lease.id, key)
      }
    } catch {
      // A broken release must not mask the action result.
    }
  }
}

/** Ref freshness is tracked per lease and tab; snapshots do not leak across leases. */
function refStateKey(lease, target) {
  return `${asString(lease?.id)}|${targetKey(target)}`
}

function setRefState(lease, target, state) {
  const key = refStateKey(lease, target)
  lastRefsByTab.delete(key)
  lastRefsByTab.set(key, state)
  while (lastRefsByTab.size > MAX_TRACKED_TABS) {
    lastRefsByTab.delete(lastRefsByTab.keys().next().value)
  }
}

/** Remember the ref space of the latest snapshot for this lease/tab. */
function rememberRefs(lease, target, snapshotId) {
  setRefState(lease, target, {
    snapshotId: asString(snapshotId).trim(),
    valid: true,
  })
}

/** A navigation replaces the document: every earlier ref is stale. */
function invalidateRefs(lease, target) {
  setRefState(lease, target, { snapshotId: '', valid: false })
}

/** Reject a ref from an older snapshot or from before a navigation. */
function assertFreshRef(lease, target, ref) {
  const entry = lastRefsByTab.get(refStateKey(lease, target))
  if (!entry) return
  const stale = () => {
    throw new GuiError('TARGET_GONE', 'ref is stale; take a new web snapshot')
  }
  if (entry.valid === false) stale()
  if (!entry.snapshotId) return
  const refSnapshot = /^(p\d+):/.exec(ref)?.[1] ?? ''
  if (refSnapshot && /^p\d+$/.test(entry.snapshotId) && refSnapshot !== entry.snapshotId) {
    stale()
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

function titleForDetail(title, level) {
  if (level === 'structure' || level === 'none') return HIDDEN_TITLE
  return safeTitle(title)
}

function actionOk() {
  return { ok: true }
}

/**
 * The driver is a Windows process, so a path may be POSIX-absolute or a
 * Windows drive path even though this process may run on Linux. Existence is
 * checked on the host: when running in WSL, `C:\dir\file` maps to
 * `/mnt/c/dir/file`; on Windows the path is used unchanged. The original path
 * is always what gets forwarded to the driver.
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
 * Absolute, existing file paths only. `hostPath`/`statFile` are injectable for
 * tests; production uses the WSL drive mapping and the real filesystem.
 */
async function requireExistingFiles(
  paths,
  { hostPath = hostPathFor, statFile = stat } = {},
) {
  if (!Array.isArray(paths) || paths.length === 0) {
    bad('webUpload requires a non-empty paths array')
  }
  const out = []
  for (const raw of paths) {
    if (typeof raw !== 'string' || !raw.trim()) {
      bad('upload paths must be non-empty strings')
    }
    const path = raw.trim()
    if (!isDriverAbsolute(path)) bad('upload paths must be absolute')
    let info
    try {
      info = await statFile(hostPath(path))
    } catch {
      bad(`upload path does not exist: ${safeFileName(path)}`)
    }
    if (!info.isFile()) bad(`upload path is not a file: ${safeFileName(path)}`)
    out.push(path)
  }
  return out
}

/** Absolute, existing directory only; same Windows/WSL mapping as uploads. */
async function requireExistingDirectory(
  directory,
  { hostPath = hostPathFor, statFile = stat } = {},
) {
  if (typeof directory !== 'string' || !directory.trim()) {
    bad('webDownload requires a directory')
  }
  const path = directory.trim()
  if (!isDriverAbsolute(path)) bad('download directory must be absolute')
  let info
  try {
    info = await statFile(hostPath(path))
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
 * through `media.saveImage`. `full` captures by default (`screenshot:false`
 * opts out); `image` always captures; `structure`/`none` with
 * `screenshot:true` are rejected.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'tab', browserPid: number, targetId: string, tabId: string }} options.target
 * @param {'full'|'structure'|'image'|'none'} [options.detail] Defaults to the lease detail.
 * @param {boolean} [options.screenshot] `full` captures by default; `false` opts out.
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
  // Policy app comes from the server-side binding; the lease is the detail
  // ceiling, so a caller may narrow `detail` but never widen it.
  const known = requireKnownWebTarget(lease, target)
  const level = effectiveDetail(lease, known.app, detail)
  if (screenshot === true && !detailAllowsImage(level)) {
    bad(`detail ${level} cannot request a screenshot`)
  }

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
  // v1 `full` = tree + screenshot; `screenshot:false` is the explicit opt-out.
  const wantedImage = level === 'image' || (level === 'full' && screenshot !== false)
  if (wantedImage && (!media || typeof media.saveImage !== 'function')) {
    throw new GuiError('BAD_ARGS', 'webSnapshot with a screenshot requires media.saveImage')
  }

  const includeQuery = query !== undefined && query !== null && asString(query).trim() !== ''
  if (includeQuery && typeof query !== 'string') bad('query must be a string')
  // A driver-side `query` is a substring oracle below `full`: row presence and
  // count would reveal body text that `structure` redacts. Forward only at
  // `full`; otherwise filter the redacted rows here (same rule as `find`).
  const forwardQuery = includeQuery && level === 'full'
  const args = {}
  if (forwardQuery) args.query = query.trim()

  const { state, url } = await readTabState({
    driver,
    lease,
    target,
    session: known.session,
    extra: args,
  })

  if (wantedTree) {
    // 0.55.0 snapshot mode returns semantic rows as `refs`; older transports
    // use `elements`.
    const rows = Array.isArray(state.elements) ? state.elements : state.refs
    snap.elements = redactElements(normalizeElements(rows, 'cdp'), level)
    if (includeQuery && !forwardQuery) {
      const needle = query.trim().toLowerCase()
      snap.elements = snap.elements.filter((element) => (
        asString(element?.name).toLowerCase().includes(needle)
        || asString(element?.role).toLowerCase().includes(needle)
      ))
    }
  }
  snap.url = urlForDetail(url, level)
  // 0.55.0 snapshot mode returns no title; use the bind/tab title if we saw one.
  snap.title = titleForDetail(titleOf(state) || known.title, level)
  snap.snapshotId = asString(state.snapshot_id ?? state.snapshotId)
  snap.captureId = asString(state.capture_id ?? state.captureId)
  snap.truncated = Boolean(state.truncated ?? state.elements_truncated ?? state.is_truncated)

  if (!wantedImage) {
    if (wantedTree) rememberRefs(lease, target, snap.snapshotId)
    return snap
  }

  const shot = await readTabState({
    driver,
    lease,
    target,
    session: known.session,
    extra: { ...args, include_screenshot: true },
  })
  const buffer = imageBufferOf(shot.result, shot.state)
  if (!buffer) throw new GuiError('CAPTURE_INVALID', 'driver returned no screenshot')
  const saved = await media.saveImage(buffer, { prefix: 'web', ext: 'png' })
  if (!saved || typeof saved.path !== 'string' || !saved.path) {
    throw new GuiError('CAPTURE_INVALID', 'media store returned no path')
  }
  snap.image = { path: saved.path, ...imageDimensions(shot.state, buffer) }
  if (snap.captureId) {
    rememberCapture({
      captureId: snap.captureId,
      leaseId: lease?.id,
      target,
      width: snap.image.width,
      height: snap.image.height,
    })
  }
  if (wantedTree) rememberRefs(lease, target, snap.snapshotId)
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
  const known = requireKnownWebTarget(lease, target)
  const destination = requireNavigationUrl(url)
  assertOrigin(lease, destination)

  // Fail closed when the bound page itself has moved off the allowlist, but
  // let navigation start from the browser-owned page of a fresh profile. The
  // destination above is already checked, and the post-state below is not
  // allowed the initial-page exemption.
  await preflightTab({
    driver,
    lease,
    target,
    session: known.session,
    allowInitial: true,
  })

  await callBrowser(driver, 'browser_navigate', {
    ...tabArgs(target, known.session),
    url: destination,
  }, 'WEB_NOT_READY')
  // The document changed even if the final state turns out to be disallowed.
  invalidateRefs(lease, target)

  const { state, url: finalUrl } = await readTabState({
    driver,
    lease,
    target,
    session: known.session,
  })
  const level = effectiveDetail(lease, known.app)
  return {
    target: targetCopy(target),
    url: urlForDetail(finalUrl, level),
    // Snapshot mode may omit the title; the post-navigation title is unknown
    // rather than the stale pre-navigation one.
    title: titleForDetail(titleOf(state), level),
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
 * @param {{ acquire(leaseId: string, key: string, options?: object): unknown, release(...args: unknown[]): unknown }} [options.claims]
 * @returns {Promise<{ ok: true }>}
 */
export async function webClick({
  driver,
  lease,
  target,
  ref,
  now = Date.now,
  claims,
} = {}) {
  if (!driver || typeof driver.call !== 'function') {
    bad('webClick requires a driver')
  }
  requireTabTarget(target)
  assertWebGrant(lease)
  assertNotObserve(lease)
  const refText = requireWebRef(ref, 'webClick')
  const known = assertWebInput(lease, target)
  checkBudget(lease, { kind: 'web.click' }, clockOf(now))

  return withTabClaim({ claims, lease, target }, async () => {
    await preflightTab({ driver, lease, target, session: known.session })
    assertFreshRef(lease, target, refText)
    await callBrowser(driver, 'browser_click', {
      ...tabArgs(target, known.session),
      ref: refText,
    }, 'CAPTURE_INVALID')
    return actionOk()
  })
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
 * @param {{ acquire(leaseId: string, key: string, options?: object): unknown, release(...args: unknown[]): unknown }} [options.claims]
 * @returns {Promise<{ ok: true }>}
 */
export async function webType({
  driver,
  lease,
  target,
  ref,
  text,
  replace,
  now = Date.now,
  claims,
} = {}) {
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
  const known = assertWebInput(lease, target)
  checkBudget(lease, { kind: 'web.type', text }, clockOf(now))

  const args = { ...tabArgs(target, known.session), ref: refText, text }
  if (typeof replace === 'boolean') args.replace = replace

  return withTabClaim({ claims, lease, target }, async () => {
    await preflightTab({ driver, lease, target, session: known.session })
    assertFreshRef(lease, target, refText)
    await callBrowser(driver, 'browser_type', args, 'CAPTURE_INVALID')
    return actionOk()
  })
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
 * @param {{ acquire(leaseId: string, key: string, options?: object): unknown, release(...args: unknown[]): unknown }} [options.claims]
 * @returns {Promise<{ ok: true }>}
 */
export async function webSelect({
  driver,
  lease,
  target,
  ref,
  value,
  now = Date.now,
  claims,
} = {}) {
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
  const known = assertWebInput(lease, target)
  checkBudget(lease, { kind: 'web.select' }, clockOf(now))

  return withTabClaim({ claims, lease, target }, async () => {
    await preflightTab({ driver, lease, target, session: known.session })
    assertFreshRef(lease, target, refText)
    await callBrowser(driver, 'browser_select', {
      ...tabArgs(target, known.session),
      ref: refText,
      value,
    }, 'CAPTURE_INVALID')
    return actionOk()
  })
}

/**
 * Set the input files of a file input. Every path must be absolute (POSIX or a
 * Windows drive path) and exist; only names (never contents) are ever
 * reported. On WSL a Windows path is checked at `/mnt/<drive>/...` and the
 * original path is forwarded to the Windows driver.
 *
 * The budget is checked before any filesystem stat, so an over-budget caller
 * gets no filesystem oracle and no lock is held during I/O.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'tab', browserPid: number, targetId: string, tabId: string }} options.target
 * @param {string} options.ref
 * @param {string[]} options.paths Absolute existing file paths.
 * @param {() => number} [options.now]
 * @param {{ acquire(leaseId: string, key: string, options?: object): unknown, release(...args: unknown[]): unknown }} [options.claims]
 * @param {(path: string) => string} [options.hostPath] Windows->WSL mapper (tests).
 * @param {(path: string) => Promise<object>} [options.statFile] Filesystem stat (tests).
 * @returns {Promise<{ ok: true }>}
 */
export async function webUpload({
  driver,
  lease,
  target,
  ref,
  paths,
  now = Date.now,
  claims,
  hostPath,
  statFile,
} = {}) {
  if (!driver || typeof driver.call !== 'function') {
    bad('webUpload requires a driver')
  }
  requireTabTarget(target)
  assertWebGrant(lease)
  assertNotObserve(lease)
  const refText = requireWebRef(ref, 'webUpload')
  const known = assertWebInput(lease, target)
  checkBudget(lease, { kind: 'web.upload' }, clockOf(now))
  const files = await requireExistingFiles(paths, { hostPath, statFile })

  return withTabClaim({ claims, lease, target }, async () => {
    await preflightTab({ driver, lease, target, session: known.session })
    assertFreshRef(lease, target, refText)
    await callBrowser(driver, 'browser_set_input_files', {
      ...tabArgs(target, known.session),
      ref: refText,
      paths: files,
    }, 'CAPTURE_INVALID')
    return actionOk()
  })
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
 * @param {(path: string) => string} [options.hostPath] Windows->WSL mapper (tests).
 * @param {(path: string) => Promise<object>} [options.statFile] Filesystem stat (tests).
 * @returns {Promise<{ ok: true, files?: string[] }>}
 */
export async function webDownload({
  driver,
  lease,
  target,
  ref,
  directory,
  hostPath,
  statFile,
} = {}) {
  if (!driver || typeof driver.call !== 'function') {
    bad('webDownload requires a driver')
  }
  requireTabTarget(target)
  assertWebGrant(lease)
  const known = requireKnownWebTarget(lease, target)
  const refText = requireWebRef(ref, 'webDownload')
  const targetDirectory = await requireExistingDirectory(directory, { hostPath, statFile })

  await preflightTab({ driver, lease, target, session: known.session })
  assertFreshRef(lease, target, refText)
  const result = await callBrowser(driver, 'browser_download', {
    ...tabArgs(target, known.session),
    ref: refText,
    directory: targetDirectory,
  }, 'CAPTURE_INVALID')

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
 * @param {'accept'|'dismiss'} options.action
 * @param {() => number} [options.now]
 * @param {{ acquire(leaseId: string, key: string, options?: object): unknown, release(...args: unknown[]): unknown }} [options.claims]
 * @returns {Promise<{ ok: true }>}
 */
export async function webDialog({
  driver,
  lease,
  target,
  action,
  now = Date.now,
  claims,
} = {}) {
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
  if (!DIALOG_ACTIONS.has(normalized)) {
    bad('webDialog action must be accept or dismiss')
  }
  const known = assertWebInput(lease, target)
  checkBudget(lease, { kind: 'web.dialog' }, clockOf(now))

  return withTabClaim({ claims, lease, target }, async () => {
    await preflightTab({ driver, lease, target, session: known.session })
    await callBrowser(driver, 'browser_dialog', {
      ...tabArgs(target, known.session),
      action: normalized,
    }, 'CAPTURE_INVALID')
    return actionOk()
  })
}
