/**
 * web.js —— browser targets over CDP: isolated profiles, existing-profile
 * binding and tab state.
 *
 * Every operation goes through the driver's browser tools; this module never
 * speaks CDP itself and never falls back to pixel automation:
 *
 *   - `browser_prepare` creates/opens an isolated profile or attaches to an
 *     existing browser window with an explicit `existing_profile` strategy;
 *   - `get_browser_state` mints the tab identity. Isolated prepares use the
 *     snapshot shape `{ target_id, tab_id }`; existing-profile binds use the
 *     bind shape `{ pid, window_id }`.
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

import { GuiError } from './errors.js'
import { isOriginAllowed } from './policy.js'
import { targetKey } from './targets.js'

const PROFILE_MODES = new Set(['isolated_new', 'isolated_named'])
const TITLE_LIMIT = 200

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

/** A required non-empty string, trimmed. */
function requireText(value, field) {
  if (isMissing(value)) bad(`${field} is required`)
  const text = asString(value).trim()
  if (!text) bad(`${field} is required`)
  return text
}

/** A required id kept in its original type (window ids may be numeric). */
function requireId(value, field) {
  if (isMissing(value) || !asString(value).trim()) bad(`${field} is required`)
  return value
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

/** Best-effort short driver error token (never used in a client message). */
function errorCodeOf(result) {
  const payload = payloadOf(result)
  const raw = payload.error_code ?? payload.errorCode ?? payload.code ?? payload.error
  if (typeof raw === 'string' && raw.trim()) return raw.trim().toLowerCase()
  if (raw && typeof raw === 'object') {
    const nested = raw.error_code ?? raw.errorCode ?? raw.code
    if (typeof nested === 'string' && nested.trim()) return nested.trim().toLowerCase()
  }
  const content = Array.isArray(result?.content) ? result.content : []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      return block.text.trim().toLowerCase()
    }
  }
  return ''
}

/**
 * Map a driver error token onto the gui-kit vocabulary. The message stays
 * generic so raw driver text (which may echo page data) never reaches callers.
 *
 * @param {string} code
 * @param {string} tool
 * @param {string} fallback Code used when the token is unrecognized.
 */
function mappedError(code, tool, fallback) {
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
  if (/(driver_exit|driver_not_connected|driver_not_found|transport|econnreset|econnrefused|epipe|timeout|socket|closed)/.test(text)) {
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

  if (result?.isError) throw mappedError(errorCodeOf(result), tool, fallback)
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
  if (!isOriginAllowed(asString(url), lease?.web?.origins)) {
    throw new GuiError('ORIGIN_NOT_ALLOWED', 'tab origin is not allowed')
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
  if (isMissing(name)) {
    if (profileMode === 'isolated_named') bad('isolated_named requires a profile name')
  } else {
    if (typeof name !== 'string') bad('name must be a string')
    profile.name = requireText(name, 'name')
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
  const window = requireId(windowId, 'windowId')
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

  const ids = tabIdsOf(statePayload, preparedPayload)
  const target = tabTarget(
    browserPidOf(statePayload, preparedPayload) || browserPid,
    ids.targetId,
    ids.tabId,
  )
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
 * `include_screenshot` is sent only when `screenshot === true`; when a media
 * store is supplied the image is saved and returned as `{ path }`, otherwise
 * the bytes are discarded rather than returned inline.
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
  requireTabTarget(target)
  assertWebGrant(lease)

  const args = { target_id: target.targetId, tab_id: target.tabId }
  if (screenshot === true) args.include_screenshot = true

  const result = await callBrowser(driver, 'get_browser_state', args, 'WEB_NOT_READY')
  const state = payloadOf(result)
  const url = urlOf(state)
  assertOrigin(lease, url)

  const out = { url, title: safeTitle(state.title) }

  if (screenshot === true && media && typeof media.saveImage === 'function') {
    const buffer = imageBufferOf(result, state)
    if (buffer) {
      const saved = await media.saveImage(buffer, { prefix: 'web', ext: 'png' })
      if (saved && typeof saved.path === 'string' && saved.path) {
        out.image = { path: saved.path }
      }
    }
  }
  return out
}
