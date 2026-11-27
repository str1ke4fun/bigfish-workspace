/**
 * observe.js —— window snapshots, screenshots and detail-based redaction.
 *
 * One entry point, two authorities:
 *   - `findWindowTarget` re-lists windows and applies the lease allow/deny
 *     policy before this module touches `get_window_state`;
 *   - `redactElements` decides how much of the tree may leave the process.
 *
 * Detail levels (spec §6.2, matching host-CUA v1):
 *   - `full`      — names/values verbatim plus a screenshot; `screenshot:false`
 *                   is an explicit opt-out
 *   - `structure` — control-role names kept, every other name/value `[text:N]`;
 *                   never carries a screenshot
 *   - `image`     — screenshot only, no accessibility tree
 *   - `none`      — metadata only; `get_window_state` is never called
 *
 * Screenshots never cross the boundary as bytes: they are written through the
 * media store and only `{ path, width, height }` is returned.
 */

import { rememberCapture } from './captures.js'
import { GuiError } from './errors.js'
import {
  DETAILS,
  detailAllowsImage,
  effectiveDetail,
  resolveDetail,
} from './policy.js'
import { findWindowTarget } from './targets.js'

/** Defaults chosen by the host-CUA v1 verification (spec §6.2, D3). */
const DEFAULT_MAX_ELEMENTS = 200
const DEFAULT_MAX_IMAGE_DIMENSION = 1280
const HIDDEN_TITLE = '[标题已隐藏]'
const MAX_TITLE_CHARS = 200

/**
 * Last canonical tree snapshot per window, keyed by `app:pid:windowId`, so
 * `find`/`verify` can answer from the tree the caller most recently observed.
 *
 * Only canonical captures are stored: a tree read with no driver-side
 * `query`/`since` filter that actually returned an elements array. A filtered
 * tree, a diff payload, or an empty/absent response must never replace a good
 * entry. The app is part of the key so a recycled HWND cannot serve another
 * application's tree; the TTL bounds how long a reused HWND (same app) can
 * serve an old tree.
 */
const SNAPSHOT_CACHE_TTL_MS = 120_000
const MAX_CACHED_SNAPSHOTS = 64
const snapshotCache = new Map()

/**
 * Roles whose *name* is structural (a button label), not page content.
 * Deliberately narrow: container roles (`list`, `toolbar`, `scrollbar`) and
 * `link` often derive their name from surrounding content, so their names are
 * redacted like body text.
 */
const CONTROL_ROLES = new Set([
  'button', 'tab', 'menuitem', 'checkbox', 'radio',
])

/** Fields a `structure` row may keep besides its redacted name/value. */
const SAFE_ELEMENT_FIELDS = [
  'ref', 'role', 'frame', 'actions', 'parent_index', 'enabled', 'focused', 'password',
]

/** Keys that identify the payload block wanted from an MCP tool result. */
const STATE_KEYS = [
  'elements', 'snapshot_id', 'snapshotId', 'capture_id', 'captureId',
  'display', 'width', 'height', 'screenshot_width', 'screenshot_height',
  'screenshot', 'image', 'error_code', 'errorCode', 'code', 'error',
]

/**
 * Capture/screenshot metadata the real 0.55.0 driver keeps on the *top-level*
 * tool result while `elements`/`snapshot_id` live in `structuredContent`.
 * These are filled into the selected payload only when it lacks the key.
 */
const CAPTURE_FIELDS = [
  'capture_id', 'captureId',
  'screenshot_width', 'screenshot_height', 'screenshot_mime_type',
  'screenshot_png_b64', 'screenshot_base64', 'image_base64',
  'truncated', 'elements_truncated', 'is_truncated', 'elements_complete',
]

/** Fill keys the selected payload does not already define. */
function mergeCaptureFields(target, source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return target
  for (const key of CAPTURE_FIELDS) {
    if (target[key] === undefined && source[key] !== undefined) {
      target[key] = source[key]
    }
  }
  return target
}

function asString(value) {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  return String(value)
}

function redactText(value) {
  const text = asString(value)
  return text ? `[text:${text.length}]` : ''
}

function isControlRole(role) {
  return CONTROL_ROLES.has(asString(role).trim().toLowerCase())
}

function toInt(value) {
  const num = Number(value)
  return Number.isFinite(num) ? Math.round(num) : 0
}

/**
 * Map driver/CDP element rows to the wire element shape.
 *
 * UIA rows are keyed by `element_token`; CDP rows already carry `ref`. The
 * `source` argument only decides which key wins, so a stray legacy token can
 * never shadow a live CDP ref. Optional state (`enabled`, `focused`,
 * `password`) is preserved only when the driver actually reported it: absent
 * fields must stay absent so downstream predicates do not invent state.
 *
 * @param {unknown} raw
 * @param {'uia' | 'cdp' | string} [source]
 * @returns {object[]}
 */
export function normalizeElements(raw, source = 'uia') {
  if (!Array.isArray(raw)) return []
  const elements = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue

    const ref = source === 'cdp'
      ? asString(item.ref ?? item.element_token).trim()
      : asString(item.element_token ?? item.ref).trim()
    const actions = Array.isArray(item.actions) ? [...item.actions] : []

    const element = {
      ref,
      // CDP snapshot refs use `node` for the element role; UIA rows use `role`.
      role: asString(item.role || item.node).trim(),
      // `||`: an empty `name` must not hide a usable `label`.
      name: asString(item.name || item.label),
      value: asString(item.value),
      actions,
      frame: item.frame ?? null,
    }
    if (item.enabled !== undefined) element.enabled = Boolean(item.enabled)
    else if (item.is_enabled !== undefined) element.enabled = Boolean(item.is_enabled)
    if (item.focused !== undefined) element.focused = Boolean(item.focused)
    else if (item.is_focused !== undefined) element.focused = Boolean(item.is_focused)
    if (item.password !== undefined) element.password = Boolean(item.password)
    else if (item.is_password !== undefined) element.password = Boolean(item.is_password)

    elements.push(element)
  }
  return elements
}

/**
 * Apply detail-level redaction to already-normalized elements.
 *
 * Pure: never mutates `elements` and returns fresh rows, so the same cached
 * snapshot can be redacted again for a different caller. Reused by web
 * snapshots, whose elements share the same `{ ref, role, name, value }` shape.
 *
 * `structure` rows are allowlisted: unknown fields (`text`, `href`,
 * `placeholder`, …) are dropped so a web snapshot cannot smuggle content
 * through a field this module does not understand.
 *
 * @param {object[] | null | undefined} elements
 * @param {'full' | 'structure' | 'image' | 'none' | string} [detail]
 * @returns {object[]}
 */
export function redactElements(elements, detail = 'structure') {
  if (!Array.isArray(elements)) return []
  // Unknown levels fall back to `structure` (the strictest tree level).
  const level = DETAILS.includes(detail) ? detail : 'structure'
  if (level === 'none' || level === 'image') return []

  const out = []
  for (const element of elements) {
    if (!element || typeof element !== 'object') continue

    if (level === 'full') {
      const row = { ...element }
      if (Array.isArray(element.actions)) row.actions = [...element.actions]
      if (element.frame && typeof element.frame === 'object') row.frame = { ...element.frame }
      out.push(row)
      continue
    }

    const row = {}
    for (const key of SAFE_ELEMENT_FIELDS) {
      if (element[key] === undefined) continue
      // Copy nested containers so a caller mutating a returned row cannot
      // reach the cached snapshot.
      row[key] = key === 'frame' && element[key] && typeof element[key] === 'object'
        ? { ...element[key] }
        : element[key]
    }
    if (Array.isArray(row.actions)) row.actions = [...row.actions]
    const role = asString(element.role)
    row.name = isControlRole(role) ? asString(element.name) : redactText(element.name)
    row.value = redactText(element.value)
    out.push(row)
  }
  return out
}

/**
 * Client-side substring filter over already-redacted rows. Used below `full`
 * so a `query` never reaches the driver as a substring oracle.
 */
function filterElementsByQuery(elements, query) {
  const needle = asString(query).trim().toLowerCase()
  if (!needle) return elements
  return elements.filter((element) => (
    asString(element?.name).toLowerCase().includes(needle)
    || asString(element?.role).toLowerCase().includes(needle)
  ))
}

/** Parse JSON text blocks, the fallback shape used by older transports. */
function parsedTextBlocks(result) {
  const content = Array.isArray(result?.content) ? result.content : []
  const parsed = []
  for (const block of content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    try {
      const value = JSON.parse(block.text)
      if (value && typeof value === 'object') parsed.push(value)
    } catch {
      // Plain diagnostic text: nothing to extract.
    }
  }
  return parsed
}

/** A candidate only counts if it looks like the payload we asked for. */
function stateCandidate(value) {
  if (Array.isArray(value)) return { elements: value }
  if (!value || typeof value !== 'object') return null
  for (const key of STATE_KEYS) {
    if (value[key] !== undefined) return value
  }
  return null
}

/**
 * Pull the structured payload out of an MCP tool result. Prefer the block that
 * actually carries `elements`/`snapshot_id` (or display/error fields) rather
 * than whichever text block happens to come first.
 *
 * Driver 0.55.0 splits the response: `structuredContent` has
 * `elements`/`snapshot_id`, while `capture_id` and the screenshot metadata are
 * top-level. The selected block stays authoritative for `elements` and
 * `snapshot_id`; missing capture fields are filled from the bare result and
 * parsed text blocks.
 */
function stateOf(result) {
  if (!result || typeof result !== 'object') return {}

  let selected = stateCandidate(result.structuredContent)
  if (!selected) {
    for (const value of parsedTextBlocks(result)) {
      const candidate = stateCandidate(value)
      if (candidate) {
        selected = candidate
        break
      }
    }
  }
  if (!selected) selected = stateCandidate(result)
  if (!selected) return {}

  // Shallow copy so merging never mutates the driver payload / cached object.
  const merged = { ...selected }
  mergeCaptureFields(merged, result)
  for (const value of parsedTextBlocks(result)) mergeCaptureFields(merged, value)
  return merged
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim().toLowerCase()
  }
  return ''
}

function errorCodeOf(result) {
  const state = stateOf(result)
  const code = firstString(
    state.errorCode,
    state.error_code,
    state.code,
    state.error,
    state.error?.code,
    state.error?.errorCode,
    state.error?.error_code,
  )
  if (code) return code

  const content = Array.isArray(result?.content) ? result.content : []
  for (const block of content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    const text = block.text.trim().toLowerCase()
    if (text) return text
  }
  return ''
}

/**
 * Translate a driver `isError` result into a coded error. The driver's own
 * vocabulary is matched first; unknown failures stay `CAPTURE_INVALID` rather
 * than falsely claiming the target is gone (and display capture never does).
 */
function driverErrorOf(result, { surface = 'window' } = {}) {
  const code = errorCodeOf(result)
  const message = `driver ${surface} capture failed${code ? `: ${code}` : ''}`

  if (/background_unavailable/.test(code)) {
    return new GuiError('BACKGROUND_UNAVAILABLE', message)
  }
  if (/(driver_exit|driver_not_connected|driver_not_found|transport|econnreset|econnrefused|epipe|timeout|socket|closed)/.test(code)) {
    return new GuiError('DRIVER_EXIT', message, { retryable: true })
  }
  if (/(bad_args|invalid_argument|invalid_args|invalid_request|malformed|missing_argument)/.test(code)) {
    return new GuiError('BAD_ARGS', message)
  }
  if (
    surface === 'window'
    && /(target_gone|window_not_found|no_such_window|window_gone|not_found)/.test(code)
  ) {
    return new GuiError('TARGET_GONE', message)
  }
  return new GuiError('CAPTURE_INVALID', message)
}

/** Call the driver, turning a raw transport failure into `DRIVER_EXIT`. */
async function callDriver(driver, tool, args) {
  try {
    return await driver.call(tool, args)
  } catch (err) {
    if (err instanceof GuiError) throw err
    throw new GuiError(
      'DRIVER_EXIT',
      `driver ${tool} failed: ${asString(err?.message ?? err)}`,
      { retryable: true, cause: err },
    )
  }
}

function decodeBase64(data) {
  if (typeof data !== 'string' || data === '') return null
  const buffer = Buffer.from(data, 'base64')
  return buffer.length > 0 ? buffer : null
}

function imageBlockOf(result) {
  const content = Array.isArray(result?.content) ? result.content : []
  const block = content.find((entry) => entry?.type === 'image' && typeof entry.data === 'string')
  return block ? decodeBase64(block.data) : null
}

/** Image bytes from an image block or from structured inline fields. */
function imageBufferOf(result, state) {
  return imageBlockOf(result)
    ?? decodeBase64(state.image_base64)
    ?? decodeBase64(state.screenshot_png_b64)
    ?? decodeBase64(state.screenshot_base64)
    ?? decodeBase64(state.image?.data)
    ?? decodeBase64(state.screenshot?.data)
}

/** Read pixel dimensions from a PNG header; null when the buffer is not PNG. */
function pngSize(buffer) {
  if (!buffer || buffer.length < 24) return null
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  for (let index = 0; index < signature.length; index += 1) {
    if (buffer[index] !== signature[index]) return null
  }
  // PNG layout: 8-byte signature, 4-byte length, 'IHDR', then width/height.
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

/**
 * Dimensions of the *saved* image. The PNG header wins because a driver may
 * report native display pixels while `max_image_dimension` downscaled the
 * captured frame; callers using `captureId` coordinates must use the actual
 * image pixels. Non-PNG buffers fall back to the driver's structured fields.
 */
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

function safeTitle(title, detail) {
  if (detail === 'structure' || detail === 'none') return HIDDEN_TITLE
  return asString(title).trim().slice(0, MAX_TITLE_CHARS)
}

function normalizeMaxElements(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_ELEMENTS
  const num = Number(value)
  if (!Number.isFinite(num) || num < 0) {
    throw new GuiError('BAD_ARGS', 'maxElements must be a non-negative number')
  }
  return Math.floor(num)
}

function normalizeMaxDimension(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_IMAGE_DIMENSION
  const num = Number(value)
  if (!Number.isFinite(num) || num <= 0) {
    throw new GuiError('BAD_ARGS', 'maxDimension must be a positive number')
  }
  return Math.floor(num)
}

function displayScopeOf(lease) {
  return asString(lease?.displayScope).trim().toLowerCase() || 'none'
}

/** `any` allows every display; otherwise the scope must name this display id. */
function displayAllowed(lease, id) {
  const scope = displayScopeOf(lease)
  return scope === 'any' || scope === id.trim().toLowerCase()
}

/**
 * Exact `app:pid:windowId` key; a missing/empty part is never a valid
 * identity. The resolved window's app is part of the key so a recycled HWND
 * reported under a different app cannot serve the previous app's tree.
 */
function cacheKeyOf(window) {
  const appText = asString(window?.app).trim().toLowerCase()
  const pidText = asString(window?.pid).trim()
  const windowText = asString(window?.windowId).trim()
  if (!appText || !pidText || !windowText) return null
  return `${appText}:${pidText}:${windowText}`
}

/** Replace the last canonical tree snapshot for this window. */
function rememberSnapshot(window, elements, snapshotId) {
  const key = cacheKeyOf(window)
  if (!key) return
  // Delete before set so Map insertion order tracks freshness for eviction.
  snapshotCache.delete(key)
  snapshotCache.set(key, {
    elements,
    snapshotId: asString(snapshotId),
    at: Date.now(),
  })
  while (snapshotCache.size > MAX_CACHED_SNAPSHOTS) {
    snapshotCache.delete(snapshotCache.keys().next().value)
  }
}

/** Fresh cache entry for this resolved window, or null (missing/stale). */
function cachedSnapshot(window) {
  const key = cacheKeyOf(window)
  if (!key) return null
  const entry = snapshotCache.get(key)
  if (!entry) return null
  if (Date.now() - entry.at > SNAPSHOT_CACHE_TTL_MS) {
    snapshotCache.delete(key)
    return null
  }
  return entry
}

/**
 * Copy of one element frame from the latest canonical tree for this window.
 *
 * The visual layer needs only geometry to draw an action point; raw element
 * names/values never leave the module through this helper. Missing cache,
 * unknown ref or a frameless element returns null.
 *
 * @param {object} window Normalized window target from `findWindowTarget`.
 * @param {string} ref Element ref/token from the most recent snapshot.
 * @returns {{ x: number, y: number, width: number, height: number } | null}
 */
export function cachedElementFrame(window, ref) {
  const entry = cachedSnapshot(window)
  if (!entry) return null
  const wanted = asString(ref).trim()
  if (!wanted) return null
  const element = entry.elements.find((row) => asString(row?.ref).trim() === wanted)
  const frame = element?.frame
  if (!frame || typeof frame !== 'object') return null
  return {
    x: Number(frame.x),
    y: Number(frame.y),
    width: Number(frame.width),
    height: Number(frame.height),
  }
}

/**
 * Capture one already-resolved window at a validated detail level.
 *
 * Internal: `snapshot` resolves the target and detail first. Besides the wire
 * snapshot it returns the *raw* normalized rows so query helpers can match on
 * content before redacting; callers must never hand `rawElements` out.
 */
async function captureWindow({
  driver,
  window,
  level,
  screenshot,
  maxElements,
  maxDimension,
  query,
  since,
  media,
}) {
  const snap = {
    target: { kind: 'window', pid: window.pid, windowId: window.windowId },
    app: window.app,
    title: safeTitle(window.title, level),
    bounds: window.bounds,
    display: null,
    minimized: window.minimized,
    onScreen: window.onScreen,
    snapshotId: '',
    captureId: '',
    image: null,
    source: 'uia',
    elements: [],
    truncated: false,
  }

  // `none` is metadata-only: never touch get_window_state.
  if (level === 'none') return { snapshot: snap, rawElements: [] }

  const wantedTree = level !== 'image'
  // v1 `full` = tree + screenshot. `screenshot:false` is the explicit opt-out;
  // `structure`/`none` can never opt into an image.
  const wantedImage = level === 'image' || (level === 'full' && screenshot !== false)
  if (wantedImage && (!media || typeof media.saveImage !== 'function')) {
    throw new GuiError('BAD_ARGS', 'snapshot with a screenshot requires media.saveImage')
  }

  const elementBudget = normalizeMaxElements(maxElements)
  const args = {
    pid: window.pid,
    window_id: window.windowId,
    include_accessibility_tree: wantedTree,
    include_screenshot: wantedImage,
    max_elements: elementBudget,
  }
  if (wantedTree) args.tree_format = 'elements'
  if (wantedImage) args.max_image_dimension = normalizeMaxDimension(maxDimension)
  const includeQuery = query !== undefined && query !== null && asString(query) !== ''
  const includeSince = since !== undefined && since !== null && asString(since) !== ''
  // A driver-side `query` is a substring oracle: row presence/count would reveal
  // body text that `structure` deliberately redacts. Forward it only at `full`;
  // other levels filter the *redacted* rows client-side (same rule as `find`).
  const forwardQuery = includeQuery && level === 'full'
  if (forwardQuery) args.query = asString(query)
  if (includeSince) args.since = asString(since)

  const result = await callDriver(driver, 'get_window_state', args)
  if (result?.isError) throw driverErrorOf(result, { surface: 'window' })
  const state = stateOf(result)

  let rawElements = []
  if (wantedTree) {
    rawElements = normalizeElements(state.elements, 'uia')
    // A tree the driver truncated, or one that filled the requested element
    // budget, may be missing elements that actually exist. Never let it become
    // the cached tree: `find`/`verify` would answer from a partial view.
    const truncated = Boolean(state.truncated ?? state.elements_truncated ?? state.is_truncated)
      || (elementBudget > 0 && rawElements.length >= elementBudget)
    // Only a canonical, unfiltered tree read may become the cached tree: a
    // driver-side `query` returns a filtered subset, a `since` read returns a
    // diff, and an empty/absent elements field carries no tree. None of them
    // may replace a good entry.
    const canonical = !forwardQuery
      && !includeSince
      && !truncated
      && Array.isArray(state.elements)
      && state.elements.length > 0
    if (canonical) {
      rememberSnapshot(window, rawElements, state.snapshot_id ?? state.snapshotId)
    }
    snap.elements = redactElements(rawElements, level)
    if (includeQuery && !forwardQuery) {
      snap.elements = filterElementsByQuery(snap.elements, query)
    }
    snap.truncated = truncated
  }

  if (wantedImage) {
    const buffer = imageBufferOf(result, state)
    if (!buffer) {
      if (level === 'image') {
        throw new GuiError('CAPTURE_INVALID', 'driver returned no screenshot')
      }
    } else {
      const saved = await media.saveImage(buffer, { prefix: 'window', ext: 'png' })
      if (!saved || typeof saved.path !== 'string' || !saved.path) {
        throw new GuiError('CAPTURE_INVALID', 'media store returned no path')
      }
      snap.image = { path: saved.path, ...imageDimensions(state, buffer) }
    }
  }

  snap.display = asString(state.display) || null
  snap.snapshotId = asString(state.snapshot_id ?? state.snapshotId)
  snap.captureId = asString(state.capture_id ?? state.captureId)
  return { snapshot: snap, rawElements, window }
}

/**
 * Observe one window. Target validation and allow/deny run first through
 * `findWindowTarget`; the driver is only asked for content after that.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'window', pid: number|string, windowId: number|string }} options.target
 * @param {'full'|'structure'|'image'|'none'} [options.detail] Defaults to the lease's per-app detail.
 * @param {boolean} [options.screenshot] `full` captures by default; `false` opts out. `image` always captures.
 * @param {number} [options.maxElements]
 * @param {number} [options.maxDimension] Screenshot downscale limit (default 1280).
 * @param {string} [options.query] Forwarded to the driver's tree query.
 * @param {string} [options.since] Forwarded for `observe.diff`.
 * @param {{ saveImage(buffer: Buffer, options?: object): Promise<{ path: string }> }} [options.media]
 * @returns {Promise<object>} Snapshot (spec §6.2)
 */
export async function snapshot({
  driver,
  lease,
  target,
  detail,
  screenshot,
  maxElements,
  maxDimension,
  query,
  since,
  media,
} = {}) {
  if (!driver || typeof driver.call !== 'function') {
    throw new GuiError('BAD_ARGS', 'snapshot requires a driver')
  }

  const window = await findWindowTarget(driver, target, lease?.apps)

  // The lease grant is the ceiling: a caller may narrow but never widen.
  const level = effectiveDetail(lease, window.app, detail)

  const { snapshot: snap } = await captureWindow({
    driver,
    window,
    level,
    screenshot,
    maxElements,
    maxDimension,
    query,
    since,
    media,
  })
  if (snap.image && snap.captureId) {
    rememberCapture({
      captureId: snap.captureId,
      leaseId: lease?.id,
      target: { kind: 'window', pid: window.pid, windowId: window.windowId },
      width: snap.image.width,
      height: snap.image.height,
    })
  }
  return snap
}

/**
 * Capture the primary display.
 *
 * `get_desktop_state` is asked for an inline image (no `screenshot_out_file`):
 * in the WSL→Windows topology a Linux media path is not writable by the
 * driver. The image block is decoded, stored through media and returned as a
 * path plus the saved image's actual pixel dimensions.
 *
 * `displayScope` is the lease-side gate for screen capture: `any` or the
 * matching display id (`primary`) is required; `none` (the lease default)
 * denies with `MODE_DENIED`.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} [options.lease]
 * @param {{ saveImage(buffer: Buffer, options?: object): Promise<{ path: string }> }} options.media
 * @param {number} [options.maxDimension]
 * @returns {Promise<{ display: string, width: number, height: number,
 *   image: { path: string, width: number, height: number } }>}
 */
export async function displaySnapshot({ driver, lease, media, maxDimension } = {}) {
  if (!driver || typeof driver.call !== 'function') {
    throw new GuiError('BAD_ARGS', 'displaySnapshot requires a driver')
  }
  if (!media || typeof media.saveImage !== 'function') {
    throw new GuiError('BAD_ARGS', 'displaySnapshot requires media.saveImage')
  }

  const requested = 'primary'
  if (!displayAllowed(lease, requested)) {
    throw new GuiError('MODE_DENIED', 'lease does not allow display capture')
  }
  // A display frame is pixels, so the lease must also grant an image-capable
  // detail. `displayScope` says *which* display; detail says *whether* pixels
  // may leave at all. Both are ceilings.
  if (!detailAllowsImage(effectiveDetail(lease, 'display'))) {
    throw new GuiError('MODE_DENIED', 'lease detail does not allow display pixels')
  }

  const limit = normalizeMaxDimension(maxDimension)
  const result = await callDriver(driver, 'get_desktop_state', {
    max_image_dimension: limit,
  })
  if (result?.isError) throw driverErrorOf(result, { surface: 'display' })

  const state = stateOf(result)
  const display = asString(state.display) || requested
  if (!displayAllowed(lease, display)) {
    throw new GuiError('MODE_DENIED', `lease does not allow display: ${display}`)
  }

  const buffer = imageBufferOf(result, state)
  if (!buffer) {
    throw new GuiError('CAPTURE_INVALID', 'driver returned no display screenshot')
  }

  const saved = await media.saveImage(buffer, { prefix: 'display', ext: 'png' })
  if (!saved || typeof saved.path !== 'string' || !saved.path) {
    throw new GuiError('CAPTURE_INVALID', 'media store returned no path')
  }
  const { width, height } = imageDimensions(state, buffer)
  return { display, width, height, image: { path: saved.path, width, height } }
}

// ---------------------------------------------------------------------------
// Query helpers: find / diff / verify
// ---------------------------------------------------------------------------

const PREDICATE_KINDS = new Set(['exists', 'text', 'enabled', 'visible'])

const DIFF_KEYS = ['added', 'changed', 'removed']

/** A payload's diff blocks: nested `diff` first, then the payload itself. */
function diffSources(value) {
  const nested = value?.diff && typeof value.diff === 'object' && !Array.isArray(value.diff)
    ? value.diff
    : null
  return nested ? [nested, value] : [value]
}

/** First array for `key` (or its `*_elements` alias) across the sources. */
function diffPart(value, key) {
  for (const source of diffSources(value)) {
    if (!source || typeof source !== 'object') continue
    if (Array.isArray(source[key])) return source[key]
    if (Array.isArray(source[`${key}_elements`])) return source[`${key}_elements`]
  }
  return null
}

/**
 * Map a raw diff payload to `{ added, changed, removed }` arrays, or null when
 * the payload is not a recognized diff. A payload that recognizes no side at
 * all is *not* an empty diff: returning three empty arrays would claim "nothing
 * changed" for an unrecognized response.
 */
function diffPayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const parts = {}
  let recognized = false
  for (const key of DIFF_KEYS) {
    const rows = diffPart(value, key)
    if (rows) recognized = true
    parts[key] = rows ?? []
  }
  return recognized ? parts : null
}

/**
 * Pull the diff payload out of a driver result. `get_window_state({ since })`
 * may answer with `{ added, changed, removed }` at the top level or nested
 * under `diff`, in structured content or a JSON text block. Returns null when
 * no side is recognizable.
 */
function diffStateOf(result) {
  if (!result || typeof result !== 'object') return null

  const fromStructured = diffPayload(result.structuredContent)
  if (fromStructured) return fromStructured

  for (const value of parsedTextBlocks(result)) {
    const candidate = diffPayload(value)
    if (candidate) return candidate
  }
  return diffPayload(result)
}

/** Diff rows may be bare refs (`removed: ["s1:9"]`) or element rows. */
function normalizeDiffRows(rows) {
  return normalizeElements(
    rows.map((row) => (typeof row === 'string' ? { ref: row } : row)),
    'uia',
  )
}

/** Is this row visible? A minimized window is not; an explicit empty frame is not. */
function elementVisible(element, minimized) {
  if (minimized) return false
  const frame = element?.frame
  if (!frame || typeof frame !== 'object') return true
  const width = Number(frame.width)
  const height = Number(frame.height)
  if (!Number.isFinite(width) || !Number.isFinite(height)) return true
  return width > 0 && height > 0
}

/** Attach the snapshot id without changing the array wire shape. */
function tagSnapshotId(rows, snapshotId) {
  Object.defineProperty(rows, 'snapshotId', {
    value: asString(snapshotId),
    enumerable: false,
    configurable: true,
    writable: false,
  })
  return rows
}

/**
 * Resolve the target/app policy and return the tree to answer a query from.
 *
 * A cached canonical tree is reused when present and fresh; otherwise a fresh
 * tree snapshot is taken (never a screenshot). `none`/`image` leases have no
 * tree to query: `tree` is false and no capture happens, so a cache entry
 * created under a broader lease can never be read through them.
 *
 * The returned rows are **raw** and module-private. Callers must redact them
 * to `level` before matching or returning anything.
 */
async function snapshotView({ driver, lease, target }) {
  const window = await findWindowTarget(driver, target, lease?.apps)
  const level = effectiveDetail(lease, window.app)

  if (level === 'none' || level === 'image') {
    return {
      tree: false,
      elements: [],
      snapshotId: '',
      level,
      minimized: window.minimized,
      truncated: false,
    }
  }

  const cached = cachedSnapshot(window)
  if (cached) {
    // Only canonical, non-truncated trees are ever cached.
    return {
      tree: true,
      elements: cached.elements,
      snapshotId: cached.snapshotId,
      level,
      minimized: window.minimized,
      truncated: false,
    }
  }

  const { snapshot: snap, rawElements } = await captureWindow({
    driver,
    window,
    level,
    screenshot: false,
  })
  return {
    tree: true,
    elements: rawElements,
    snapshotId: snap.snapshotId,
    level,
    minimized: window.minimized,
    truncated: Boolean(snap.truncated),
  }
}

/**
 * Query the cached tree for elements whose name or role contains `query`
 * (case-insensitive). Matching evaluates the *redacted* rows for this lease's
 * detail: at `structure` control labels remain queryable, but body text is
 * `[text:N]` and cannot be probed by repeated substring queries. At `full`
 * matching sees verbatim names.
 *
 * The returned array carries a non-enumerable `snapshotId` so callers can
 * detect that the tree they matched against is stale.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'window', pid: number|string, windowId: number|string }} options.target
 * @param {string} options.query Required, non-empty.
 * @returns {Promise<object[]>} Redacted elements (newest snapshot order)
 */
export async function find({ driver, lease, target, query } = {}) {
  if (!driver || typeof driver.call !== 'function') {
    throw new GuiError('BAD_ARGS', 'find requires a driver')
  }
  if (typeof query !== 'string' || query.trim() === '') {
    throw new GuiError('BAD_ARGS', 'find requires a non-empty query')
  }
  const needle = query.trim().toLowerCase()

  const view = await snapshotView({ driver, lease, target })
  const rows = redactElements(view.elements, view.level)
  const matches = rows.filter((element) => (
    asString(element.name).toLowerCase().includes(needle)
    || asString(element.role).toLowerCase().includes(needle)
  ))
  return tagSnapshotId(matches, view.snapshotId)
}

/**
 * Read the driver's since-diff for a window and normalize/redact each side.
 *
 * `since` is always required: the baseline is never inferred from hidden cache
 * state, so the same request behaves the same way everywhere. A missing or
 * non-string `since` is `BAD_ARGS` before any driver traffic.
 *
 * A driver response that carries no recognizable diff payload is
 * `CAPTURE_INVALID`; returning three empty arrays would falsely claim that
 * nothing changed.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'window', pid: number|string, windowId: number|string }} options.target
 * @param {string} options.since Snapshot id to diff from.
 * @returns {Promise<{ added: object[], changed: object[], removed: object[] }>}
 */
export async function diff({ driver, lease, target, since } = {}) {
  if (!driver || typeof driver.call !== 'function') {
    throw new GuiError('BAD_ARGS', 'diff requires a driver')
  }
  if (typeof since !== 'string' || since.trim() === '') {
    throw new GuiError('BAD_ARGS', 'diff requires since to be a non-empty string')
  }
  const baseline = since.trim()

  const window = await findWindowTarget(driver, target, lease?.apps)
  const level = resolveDetail(lease, window.app)
  if (level === 'none' || level === 'image') {
    throw new GuiError('DETAIL_NONE', 'diff requires a tree-capable detail')
  }

  const result = await callDriver(driver, 'get_window_state', {
    pid: window.pid,
    window_id: window.windowId,
    include_accessibility_tree: true,
    include_screenshot: false,
    tree_format: 'elements',
    since: baseline,
  })
  if (result?.isError) throw driverErrorOf(result, { surface: 'window' })

  const state = diffStateOf(result)
  if (!state) {
    throw new GuiError('CAPTURE_INVALID', 'driver returned no recognizable diff payload')
  }
  return {
    added: redactElements(normalizeDiffRows(state.added), level),
    changed: redactElements(normalizeDiffRows(state.changed), level),
    removed: redactElements(normalizeDiffRows(state.removed), level),
  }
}

/** Normalize one predicate, rejecting malformed input as BAD_ARGS. */
function normalizePredicate(predicate, index) {
  if (!predicate || typeof predicate !== 'object' || Array.isArray(predicate)) {
    throw new GuiError('BAD_ARGS', `predicate ${index} must be an object`)
  }
  const kind = typeof predicate.kind === 'string'
    ? predicate.kind.trim().toLowerCase()
    : ''
  if (!PREDICATE_KINDS.has(kind)) {
    throw new GuiError('BAD_ARGS', `predicate ${index} has an unknown kind`)
  }

  // `ref` may be numeric, but it is compared as an exact string: 0 is "0",
  // never empty, and "1" never matches "01". Like `text`, a string ref is
  // trimmed before comparison.
  const ref = typeof predicate.ref === 'string'
    ? predicate.ref.trim()
    : (typeof predicate.ref === 'number' && Number.isFinite(predicate.ref) ? String(predicate.ref) : '')
  if (!ref) {
    throw new GuiError('BAD_ARGS', `predicate ${index} requires a ref`)
  }

  if (kind === 'text') {
    if (typeof predicate.text !== 'string' || predicate.text.trim() === '') {
      throw new GuiError('BAD_ARGS', `text predicate ${index} requires text`)
    }
    return { kind, ref, needle: predicate.text.trim().toLowerCase() }
  }
  return { kind, ref }
}

/**
 * Assert predicates against the cached tree. One `{ kind, ok }` per predicate;
 * a ref that is not in the snapshot yields `{ ok:false, code:'TARGET_GONE' }`.
 *
 * Assertions evaluate the *redacted* rows for this lease's detail, so a
 * `text` predicate at `structure` cannot probe body text (`[text:N]`), while
 * control labels remain queryable; at `full` behavior is verbatim. A lease
 * whose detail has no tree (`none`/`image`) yields a distinct
 * `DETAIL_NONE` code per predicate rather than claiming the element is gone.
 *
 * Results never carry the element's name or value, only booleans and codes.
 * The returned array carries a non-enumerable `snapshotId` for staleness
 * detection.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'window', pid: number|string, windowId: number|string }} options.target
 * @param {{ kind: 'exists'|'text'|'enabled'|'visible', ref?: string|number, text?: string }[]} options.predicates
 * @returns {Promise<{ kind: string, ok: boolean, code?: string }[]>}
 */
export async function verify({ driver, lease, target, predicates } = {}) {
  if (!driver || typeof driver.call !== 'function') {
    throw new GuiError('BAD_ARGS', 'verify requires a driver')
  }
  if (!Array.isArray(predicates)) {
    throw new GuiError('BAD_ARGS', 'verify requires a predicates array')
  }
  if (predicates.length === 0) return []
  const normalized = predicates.map(normalizePredicate)

  const view = await snapshotView({ driver, lease, target })
  if (!view.tree) {
    return tagSnapshotId(normalized.map((predicate) => ({
      kind: predicate.kind,
      ok: false,
      code: 'DETAIL_NONE',
    })), view.snapshotId)
  }
  // A truncated tree may be missing elements that exist; answering `TARGET_GONE`
  // from it would be a false negative. Refuse the whole assertion set instead.
  if (view.truncated) {
    return tagSnapshotId(normalized.map((predicate) => ({
      kind: predicate.kind,
      ok: false,
      code: 'SNAPSHOT_TRUNCATED',
    })), view.snapshotId)
  }

  const rows = redactElements(view.elements, view.level)
  const byRef = new Map()
  for (const element of rows) {
    const ref = asString(element.ref).trim()
    if (ref) byRef.set(ref, element)
  }

  const results = normalized.map((predicate) => {
    const element = byRef.get(predicate.ref)
    if (!element) return { kind: predicate.kind, ok: false, code: 'TARGET_GONE' }

    switch (predicate.kind) {
      case 'exists':
        return { kind: 'exists', ok: true }
      case 'text': {
        const ok = asString(element.name).toLowerCase().includes(predicate.needle)
          || asString(element.value).toLowerCase().includes(predicate.needle)
        return { kind: 'text', ok }
      }
      case 'enabled':
        // Absent state is unknown, not "enabled": only an explicit true passes.
        return { kind: 'enabled', ok: element.enabled === true }
      case 'visible':
        return { kind: 'visible', ok: elementVisible(element, view.minimized) }
      default:
        // Unreachable: normalizePredicate rejected anything else.
        return { kind: predicate.kind, ok: false }
    }
  })
  return tagSnapshotId(results, view.snapshotId)
}
