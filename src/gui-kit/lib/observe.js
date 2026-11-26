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

import { GuiError } from './errors.js'
import { DETAILS, resolveDetail } from './policy.js'
import { findWindowTarget } from './targets.js'

/** Defaults chosen by the host-CUA v1 verification (spec §6.2, D3). */
const DEFAULT_MAX_ELEMENTS = 200
const DEFAULT_MAX_IMAGE_DIMENSION = 1280
const HIDDEN_TITLE = '[标题已隐藏]'
const MAX_TITLE_CHARS = 200

/**
 * Last tree snapshot per window, keyed by `pid:windowId`, so `find`/`verify`
 * can answer from the tree the caller most recently observed. Only tree-bearing
 * snapshots are stored: a metadata-only (`none`) or image-only snapshot carries
 * no elements to query, so it must not evict a usable tree.
 */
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
      role: asString(item.role).trim(),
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
      out.push(row)
      continue
    }

    const row = {}
    for (const key of SAFE_ELEMENT_FIELDS) {
      if (element[key] !== undefined) row[key] = element[key]
    }
    if (Array.isArray(row.actions)) row.actions = [...row.actions]
    const role = asString(element.role)
    row.name = isControlRole(role) ? asString(element.name) : redactText(element.name)
    row.value = redactText(element.value)
    out.push(row)
  }
  return out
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
 */
function stateOf(result) {
  if (!result || typeof result !== 'object') return {}

  const fromStructured = stateCandidate(result.structuredContent)
  if (fromStructured) return fromStructured

  for (const value of parsedTextBlocks(result)) {
    const candidate = stateCandidate(value)
    if (candidate) return candidate
  }

  return stateCandidate(result) ?? {}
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

/** Exact `pid:windowId` key; a missing/empty part is never a valid identity. */
function cacheKeyOf(pid, windowId) {
  const pidText = asString(pid).trim()
  const windowText = asString(windowId).trim()
  if (!pidText || !windowText) return null
  return `${pidText}:${windowText}`
}

/** Replace the last tree snapshot for this window (a new snapshot wins). */
function rememberSnapshot(window, elements, snapshotId) {
  const key = cacheKeyOf(window?.pid, window?.windowId)
  if (!key) return
  // Delete before set so Map insertion order tracks freshness for eviction.
  snapshotCache.delete(key)
  snapshotCache.set(key, { elements, snapshotId: asString(snapshotId) })
  while (snapshotCache.size > MAX_CACHED_SNAPSHOTS) {
    snapshotCache.delete(snapshotCache.keys().next().value)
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

  const args = {
    pid: window.pid,
    window_id: window.windowId,
    include_accessibility_tree: wantedTree,
    include_screenshot: wantedImage,
    max_elements: normalizeMaxElements(maxElements),
  }
  if (wantedTree) args.tree_format = 'elements'
  if (wantedImage) args.max_image_dimension = normalizeMaxDimension(maxDimension)
  if (query !== undefined && query !== null && asString(query) !== '') {
    args.query = asString(query)
  }
  if (since !== undefined && since !== null && asString(since) !== '') {
    args.since = asString(since)
  }

  const result = await callDriver(driver, 'get_window_state', args)
  if (result?.isError) throw driverErrorOf(result, { surface: 'window' })
  const state = stateOf(result)

  let rawElements = []
  if (wantedTree) {
    rawElements = normalizeElements(state.elements, 'uia')
    rememberSnapshot(window, rawElements, state.snapshot_id ?? state.snapshotId)
    snap.elements = redactElements(rawElements, level)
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
  snap.truncated = Boolean(state.truncated ?? state.elements_truncated ?? state.is_truncated)
  return { snapshot: snap, rawElements }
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

  const level = detail === undefined || detail === null
    ? resolveDetail(lease, window.app)
    : detail
  if (!DETAILS.includes(level)) {
    throw new GuiError('BAD_ARGS', `unknown detail: ${String(level)}`)
  }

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

/** Does this candidate look like a since-diff payload? */
function diffCandidate(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const nested = value.diff && typeof value.diff === 'object' && !Array.isArray(value.diff)
    ? value.diff
    : null
  const looksLikeDiff = [nested, value].some((source) => (
    source
    && ['added', 'changed', 'removed'].some((key) => (
      Array.isArray(source[key] ?? source[`${key}_elements`])
    ))
  ))
  return looksLikeDiff ? value : null
}

/**
 * Pull the diff payload out of a driver result. `get_window_state({ since })`
 * may answer with `{ added, changed, removed }` at the top level or nested
 * under `diff`, in structured content or a JSON text block.
 */
function diffStateOf(result) {
  if (!result || typeof result !== 'object') return {}

  const fromStructured = diffCandidate(result.structuredContent)
  if (fromStructured) return fromStructured

  for (const value of parsedTextBlocks(result)) {
    const candidate = diffCandidate(value)
    if (candidate) return candidate
  }
  return diffCandidate(result) ?? {}
}

function diffRows(state, key) {
  const source = state.diff && typeof state.diff === 'object' && !Array.isArray(state.diff)
    ? state.diff
    : state
  return normalizeElements(
    source[key] ?? source[`${key}_elements`] ?? state[key] ?? [],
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

/**
 * Resolve the target/app policy and return the tree to answer a query from.
 *
 * A cached tree is reused when present; otherwise a fresh tree snapshot is
 * taken (never a screenshot). `none`/`image` leases have no tree to query:
 * their queries see an empty view rather than capturing content the lease
 * forbids.
 *
 * The raw rows are returned with the *current* lease's detail so `find`/`verify`
 * can redact to exactly the level this caller is allowed to see.
 */
async function snapshotView({ driver, lease, target }) {
  const window = await findWindowTarget(driver, target, lease?.apps)
  const level = resolveDetail(lease, window.app)

  if (level === 'none' || level === 'image') {
    return { elements: [], snapshotId: '', level, minimized: window.minimized }
  }

  const key = cacheKeyOf(window.pid, window.windowId)
  const cached = key ? snapshotCache.get(key) : null
  if (cached) {
    return {
      elements: cached.elements,
      snapshotId: cached.snapshotId,
      level,
      minimized: window.minimized,
    }
  }

  const { snapshot: snap, rawElements } = await captureWindow({
    driver,
    window,
    level,
    screenshot: false,
  })
  return {
    elements: rawElements,
    snapshotId: snap.snapshotId,
    level,
    minimized: window.minimized,
  }
}

/**
 * Query the cached tree for elements whose name or role contains `query`
 * (case-insensitive). Matching sees the raw tree; returned rows are redacted
 * to the lease's detail, so `structure` can find a `[text:N]` row but never
 * read its content.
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
  const matches = view.elements.filter((element) => (
    asString(element.name).toLowerCase().includes(needle)
    || asString(element.role).toLowerCase().includes(needle)
  ))
  return redactElements(matches, view.level)
}

/**
 * Read the driver's since-diff for a window and normalize/redact each side.
 *
 * `since` may be supplied by the caller or default to the snapshot id of the
 * window's last cached tree. With neither available the call is `BAD_ARGS`
 * (a diff needs a baseline) before any driver traffic.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'window', pid: number|string, windowId: number|string }} options.target
 * @param {string} [options.since] Snapshot id to diff from.
 * @returns {Promise<{ added: object[], changed: object[], removed: object[] }>}
 */
export async function diff({ driver, lease, target, since } = {}) {
  if (!driver || typeof driver.call !== 'function') {
    throw new GuiError('BAD_ARGS', 'diff requires a driver')
  }
  if (since !== undefined && since !== null && typeof since !== 'string') {
    throw new GuiError('BAD_ARGS', 'diff requires since to be a string')
  }

  let baseline = typeof since === 'string' ? since.trim() : ''
  if (!baseline && target?.kind === 'window') {
    const key = cacheKeyOf(target.pid, target.windowId)
    baseline = key ? asString(snapshotCache.get(key)?.snapshotId).trim() : ''
  }
  if (!baseline) {
    throw new GuiError('BAD_ARGS', 'diff requires since (no cached snapshot)')
  }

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
  return {
    added: redactElements(diffRows(state, 'added'), level),
    changed: redactElements(diffRows(state, 'changed'), level),
    removed: redactElements(diffRows(state, 'removed'), level),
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
  // never empty, and "1" never matches "01".
  const ref = typeof predicate.ref === 'string'
    ? predicate.ref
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
 * Results never carry the element's name or value, only booleans and codes.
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
  const byRef = new Map()
  for (const element of view.elements) {
    const ref = asString(element.ref).trim()
    if (ref) byRef.set(ref, element)
  }

  return normalized.map((predicate) => {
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
}
