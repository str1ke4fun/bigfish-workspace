/**
 * observe.js —— window snapshots, screenshots and detail-based redaction.
 *
 * One entry point, two authorities:
 *   - `findWindowTarget` re-lists windows and applies the lease allow/deny
 *     policy before this module touches `get_window_state`;
 *   - `redactElements` decides how much of the tree may leave the process.
 *
 * Detail levels (spec §6.2):
 *   - `full`      — names/values verbatim; screenshot only on `screenshot:true`
 *   - `structure` — control-role names kept, every other name/value `[text:N]`;
 *                   never carries a screenshot
 *   - `image`     — screenshot only, no accessibility tree
 *   - `none`      — metadata only; `get_window_state` is never called
 *
 * Screenshots never cross the boundary as bytes: they are written through the
 * media store and only `{ path, width, height }` is returned.
 */

import { mkdir, readFile, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'

import { GuiError } from './errors.js'
import { DETAILS, resolveDetail } from './policy.js'
import { findWindowTarget } from './targets.js'

/** Defaults chosen by the host-CUA v1 verification (spec §6.2, D3). */
const DEFAULT_MAX_ELEMENTS = 200
const DEFAULT_MAX_IMAGE_DIMENSION = 1280
const HIDDEN_TITLE = '[标题已隐藏]'
const MAX_TITLE_CHARS = 200

/** Roles whose *name* is structural (a button label), not page content. */
const CONTROL_ROLES = new Set([
  'button', 'tab', 'menuitem', 'checkbox', 'radio', 'link', 'toolbar', 'list', 'scrollbar',
])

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
      name: asString(item.name ?? item.label),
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
    const row = { ...element }
    if (Array.isArray(element.actions)) row.actions = [...element.actions]
    if (level === 'full') {
      out.push(row)
      continue
    }
    row.name = isControlRole(element.role) ? asString(element.name) : redactText(element.name)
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

/** Pull the structured payload out of an MCP tool result. */
function stateOf(result) {
  if (!result || typeof result !== 'object') return {}
  const structured = result.structuredContent
  if (Array.isArray(structured)) return { elements: structured }
  if (structured && typeof structured === 'object') return structured
  for (const value of parsedTextBlocks(result)) {
    if (Array.isArray(value)) return { elements: value }
    return value
  }
  if (
    Array.isArray(result.elements)
    || result.snapshot_id !== undefined
    || result.snapshotId !== undefined
  ) {
    return result
  }
  return {}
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

function imageDimensions(state, buffer) {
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
  return pngSize(buffer) ?? { width: 0, height: 0 }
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

/**
 * Observe one window. Target validation and allow/deny run first through
 * `findWindowTarget`; the driver is only asked for content after that.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} options.lease Verified lease (pass directly; never clone).
 * @param {{ kind: 'window', pid: number|string, windowId: number|string }} options.target
 * @param {'full'|'structure'|'image'|'none'} [options.detail] Defaults to the lease's per-app detail.
 * @param {boolean} [options.screenshot] Screenshot for `full`; `image` always captures.
 * @param {number} [options.maxElements]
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
  screenshot = false,
  maxElements,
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
  if (level === 'none') return snap

  const wantedTree = level !== 'image'
  const wantedImage = level === 'image' || (level === 'full' && screenshot === true)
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
  if (query !== undefined && query !== null && asString(query) !== '') {
    args.query = asString(query)
  }
  if (since !== undefined && since !== null && asString(since) !== '') {
    args.since = asString(since)
  }

  const result = await driver.call('get_window_state', args)
  if (result?.isError) {
    throw new GuiError('TARGET_GONE', 'window state is unavailable')
  }
  const state = stateOf(result)

  if (wantedTree) {
    snap.elements = redactElements(normalizeElements(state.elements, 'uia'), level)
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
  return snap
}

/**
 * A path under the media root for the driver to write its screenshot to. The
 * id stays relative and uses `/`, so `media.resolve` accepts it on every
 * platform and refuses nothing legitimate.
 */
function tempScreenshotPath(media) {
  const name = `display-${randomBytes(6).toString('hex')}.png`
  if (media && typeof media.resolve === 'function') {
    return media.resolve(`.gui-kit-tmp/${name}`)
  }
  return join(tmpdir(), `gui-kit-${name}`)
}

/**
 * Capture the primary display. `get_desktop_state` writes the frame to a
 * temporary file under the media root; this reads it, stores it through media
 * and returns only the path plus dimensions.
 *
 * @param {object} options
 * @param {{ call(tool: string, args?: object): Promise<unknown> }} options.driver
 * @param {object} [options.lease]
 * @param {{ saveImage(buffer: Buffer, options?: object): Promise<{ path: string }>,
 *   resolve(id: string): string }} options.media
 * @param {number} [options.maxDimension]
 * @returns {Promise<{ display: string, width: number, height: number,
 *   image: { path: string, width: number, height: number } }>}
 */
export async function displaySnapshot({ driver, media, maxDimension } = {}) {
  if (!driver || typeof driver.call !== 'function') {
    throw new GuiError('BAD_ARGS', 'displaySnapshot requires a driver')
  }
  if (!media || typeof media.saveImage !== 'function') {
    throw new GuiError('BAD_ARGS', 'displaySnapshot requires media.saveImage')
  }

  const limit = normalizeMaxDimension(maxDimension)
  const tempPath = tempScreenshotPath(media)
  // Keep the transient frame private even before it reaches the media store.
  await mkdir(dirname(tempPath), { recursive: true, mode: 0o700 })

  try {
    const result = await driver.call('get_desktop_state', {
      screenshot_out_file: tempPath,
      max_image_dimension: limit,
    })
    if (result?.isError) {
      throw new GuiError('TARGET_GONE', 'display state is unavailable')
    }
    const state = stateOf(result)

    let buffer = null
    try {
      buffer = await readFile(tempPath)
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
    if (!buffer || buffer.length === 0) {
      buffer = imageBufferOf(result, state)
    }
    if (!buffer || buffer.length === 0) {
      throw new GuiError('CAPTURE_INVALID', 'driver returned no display screenshot')
    }

    const saved = await media.saveImage(buffer, { prefix: 'display', ext: 'png' })
    if (!saved || typeof saved.path !== 'string' || !saved.path) {
      throw new GuiError('CAPTURE_INVALID', 'media store returned no path')
    }
    const { width, height } = imageDimensions(state, buffer)
    const display = asString(state.display) || 'primary'
    return { display, width, height, image: { path: saved.path, width, height } }
  } finally {
    try {
      await unlink(tempPath)
    } catch {
      // The driver may have failed before writing; nothing to clean up.
    }
  }
}
