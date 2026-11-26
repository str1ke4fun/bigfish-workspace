/**
 * frames.js —— timed window frame streams for continuous observation (spec §6.5).
 *
 * A stream polls `get_window_state` for one already-authorized window at 1–2
 * fps, writes every screenshot through the media store and keeps a bounded ring
 * buffer. It is the shared primitive for game loops and visual evidence: the
 * scenario layer calls `next({ sinceSeq })` in its own loop, so v1 never needs
 * SSE or an open push channel.
 *
 * Boundaries:
 *   - a frame carries no raw image bytes and no accessibility tree; only
 *     `{ seq, at, image: { path, width, height } }` leaves the process;
 *   - capture requests always pass `include_accessibility_tree:false`;
 *   - the lease allow/deny check happens in `capabilities.js` before `start`,
 *     and every capture re-resolves nothing on its own — the stream is bound to
 *     the target identity it was started with;
 *   - a failed capture is recorded as `lastError` and never tears the interval
 *     down, so a transient driver failure does not end the stream;
 *   - every stream records its owning lease so the service can stop that
 *     lease's streams on revoke/expiry, and `dispose` stops everything before
 *     the driver goes away.
 */

import { randomBytes } from 'node:crypto'

import { GuiError } from './errors.js'
import { targetKey } from './targets.js'

const DEFAULT_FPS = 1
const ALLOWED_FPS = new Set([1, 2])
const RING_SIZE = 20
const DEFAULT_MAX_DIMENSION = 1280

function newFramesId() {
  return `fr_${randomBytes(8).toString('hex')}`
}

function normalizeFps(value) {
  if (value === undefined || value === null) return DEFAULT_FPS
  if (!ALLOWED_FPS.has(value)) {
    throw new GuiError('BAD_ARGS', 'fps must be 1 or 2')
  }
  return value
}

function normalizeMaxDimension(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_DIMENSION
  const num = Number(value)
  if (!Number.isFinite(num) || num <= 0) {
    throw new GuiError('BAD_ARGS', 'maxDimension must be a positive number')
  }
  return Math.floor(num)
}

function toInt(value) {
  const num = Number(value)
  return Number.isFinite(num) ? Math.round(num) : 0
}

function decodeBase64(data) {
  if (typeof data !== 'string' || data === '') return null
  const buffer = Buffer.from(data, 'base64')
  return buffer.length > 0 ? buffer : null
}

/** The structured payload for a driver result, with text-block fallback. */
function stateOf(result) {
  if (!result || typeof result !== 'object') return {}
  const structured = result.structuredContent
  if (structured && typeof structured === 'object') return structured

  const content = Array.isArray(result.content) ? result.content : []
  for (const block of content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    try {
      const parsed = JSON.parse(block.text)
      if (parsed && typeof parsed === 'object') return parsed
    } catch {
      // Plain diagnostic text: nothing to extract.
    }
  }
  return result
}

/** Image bytes from an image content block or an inline structured field. */
function imageBufferOf(result, state) {
  const content = Array.isArray(result?.content) ? result.content : []
  for (const block of content) {
    if (block?.type !== 'image' || typeof block.data !== 'string') continue
    const buffer = decodeBase64(block.data)
    if (buffer) return buffer
  }
  return decodeBase64(state.image_base64)
    ?? decodeBase64(state.screenshot_base64)
    ?? decodeBase64(state.image?.data)
    ?? decodeBase64(state.screenshot?.data)
}

/** Dimensions from a PNG header; null when the buffer is not PNG. */
function pngSize(buffer) {
  if (!buffer || buffer.length < 24) return null
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  for (let index = 0; index < signature.length; index += 1) {
    if (buffer[index] !== signature[index]) return null
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

/**
 * Dimensions of the saved image. The PNG header wins because the driver may
 * report native pixels while `max_image_dimension` downscaled the capture.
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

function errorCodeOf(result) {
  const state = stateOf(result)
  for (const value of [state.error_code, state.errorCode, state.code, state.error]) {
    if (typeof value === 'string' && value.trim()) return value.trim().toLowerCase()
  }
  return ''
}

/** Translate a driver `isError` result into a coded capture failure. */
function captureFailure(result) {
  const code = errorCodeOf(result)
  return new GuiError('CAPTURE_INVALID', `driver frame capture failed${code ? `: ${code}` : ''}`)
}

/** A thrown value never escapes the interval; normalize it to a coded error. */
function toCaptureError(error) {
  if (error instanceof GuiError) return error
  return new GuiError(
    'CAPTURE_INVALID',
    `frame capture failed: ${String(error?.message ?? error)}`,
    { cause: error },
  )
}

function frameCopy(frame) {
  return { seq: frame.seq, at: frame.at, image: { ...frame.image } }
}

function framesIdOf(value) {
  return value && typeof value === 'object' ? value.framesId : value
}

/**
 * Create the frame-stream manager.
 *
 * @param {{
 *   driver: { call(tool: string, args?: object): Promise<unknown> },
 *   media: { saveImage(buffer: Buffer, options?: object): Promise<{ path: string }> },
 *   now?: () => number,
 *   setInterval?: (fn: () => void, ms: number) => unknown,
 *   clearInterval?: (id: unknown) => void,
 * }} deps
 * @returns {{
 *   start(options: { target: object, fps?: 1|2, maxDimension?: number,
 *     leaseId?: string }): { framesId: string },
 *   next(options: { framesId: string, sinceSeq?: number }): Promise<object>,
 *   stop(framesId: string | { framesId: string }): { ok: true, stopped: boolean },
 *   stopAllForLease(leaseId: string): { ok: true, stopped: number },
 *   list(): object[],
 *   dispose(): void,
 * }}
 */
export function createFrames({
  driver,
  media,
  now = Date.now,
  setInterval: setIntervalFn,
  clearInterval: clearIntervalFn,
} = {}) {
  const clock = typeof now === 'function' ? now : Date.now
  const startTimer = typeof setIntervalFn === 'function' ? setIntervalFn : globalThis.setInterval
  const stopTimer = typeof clearIntervalFn === 'function' ? clearIntervalFn : globalThis.clearInterval

  /** @type {Map<string, object>} live streams keyed by frames id. */
  const streams = new Map()

  /** Capture one frame; failures are recorded and never reject the chain. */
  async function captureOnce(stream) {
    if (stream.stopped) return
    try {
      const result = await driver.call('get_window_state', {
        pid: stream.target.pid,
        window_id: stream.target.windowId,
        include_accessibility_tree: false,
        include_screenshot: true,
        max_image_dimension: stream.maxDimension,
      })
      if (stream.stopped) return
      if (result?.isError) throw captureFailure(result)

      const state = stateOf(result)
      const buffer = imageBufferOf(result, state)
      if (!buffer) throw new GuiError('CAPTURE_INVALID', 'driver returned no screenshot')

      const saved = await media.saveImage(buffer, { prefix: 'frame', ext: 'png' })
      if (!saved || typeof saved.path !== 'string' || !saved.path) {
        throw new GuiError('CAPTURE_INVALID', 'media store returned no path')
      }
      // `stop` may have run while the driver/media call was in flight: never
      // append a frame to a stream the caller already forgot.
      if (stream.stopped) return

      const { width, height } = imageDimensions(state, buffer)
      stream.seq += 1
      stream.frames.push({
        seq: stream.seq,
        at: clock(),
        image: { path: saved.path, width, height },
      })
      if (stream.frames.length > RING_SIZE) {
        stream.frames.splice(0, stream.frames.length - RING_SIZE)
      }
      stream.lastError = null
    } catch (error) {
      stream.lastError = toCaptureError(error)
    }
  }

  /** Queue one capture behind any in-flight capture for the same stream. */
  function schedule(stream) {
    if (stream.stopped) return
    const run = () => captureOnce(stream)
    stream.pending = (stream.pending ?? Promise.resolve()).then(run, run)
  }

  function stopStream(stream) {
    if (stream.stopped) return
    stream.stopped = true
    if (stream.timer !== null) {
      stopTimer(stream.timer)
      stream.timer = null
    }
  }

  function start({ target, fps, maxDimension, leaseId } = {}) {
    if (!driver || typeof driver.call !== 'function') {
      throw new GuiError('BAD_ARGS', 'frames.start requires a driver')
    }
    if (!media || typeof media.saveImage !== 'function') {
      throw new GuiError('BAD_ARGS', 'frames.start requires media.saveImage')
    }
    if (!target || typeof target !== 'object' || target.kind !== 'window') {
      throw new GuiError('CAPTURE_INVALID', 'frames.start requires a window target')
    }
    // Validates pid/windowId and rejects a malformed window identity.
    targetKey(target)

    const intervalFps = normalizeFps(fps)
    const limit = normalizeMaxDimension(maxDimension)
    const framesId = newFramesId()

    const stream = {
      id: framesId,
      target: { kind: 'window', pid: target.pid, windowId: target.windowId },
      leaseId: leaseId === undefined || leaseId === null ? null : String(leaseId),
      fps: intervalFps,
      maxDimension: limit,
      seq: 0,
      frames: [],
      lastError: null,
      pending: null,
      stopped: false,
      timer: null,
    }
    stream.timer = startTimer(() => schedule(stream), Math.round(1000 / intervalFps))
    // An abandoned stream must not keep the process alive on its own; the
    // service's listening socket is the real lifetime owner.
    if (stream.timer && typeof stream.timer.unref === 'function') stream.timer.unref()
    streams.set(framesId, stream)
    return { framesId }
  }

  async function next({ framesId, sinceSeq } = {}) {
    const stream = streams.get(framesId)
    if (!stream) throw new GuiError('WATCH_NOT_FOUND', 'no such frame stream')

    // Deterministic with injected timers and correct with real ones: answer
    // only after the captures already queued for this stream have settled.
    if (stream.pending) await stream.pending

    const frames = stream.frames
    if (sinceSeq === undefined || sinceSeq === null) {
      if (frames.length === 0) throw new GuiError('NO_NEW_FRAME', 'no frame captured yet')
      return frameCopy(frames[frames.length - 1])
    }

    const cursor = Number(sinceSeq)
    if (!Number.isFinite(cursor)) {
      throw new GuiError('BAD_ARGS', 'sinceSeq must be a number')
    }
    for (let index = frames.length - 1; index >= 0; index -= 1) {
      if (frames[index].seq > cursor) return frameCopy(frames[index])
    }
    throw new GuiError('NO_NEW_FRAME', 'no frame newer than sinceSeq')
  }

  function stop(value) {
    const framesId = framesIdOf(value)
    const stream = streams.get(framesId)
    if (!stream) return { ok: true, stopped: false }
    stopStream(stream)
    streams.delete(framesId)
    return { ok: true, stopped: true }
  }

  /**
   * Stop every stream owned by one lease. Idempotent: an unknown/absent lease
   * id and a repeated call are no-ops. Called by the service on revoke/expiry
   * so a stream can never outlive the authorization that started it.
   */
  function stopAllForLease(leaseId) {
    if (leaseId === undefined || leaseId === null) return { ok: true, stopped: 0 }
    const owner = String(leaseId)
    let stopped = 0
    for (const [framesId, stream] of streams) {
      if (stream.leaseId !== owner) continue
      stopStream(stream)
      streams.delete(framesId)
      stopped += 1
    }
    return { ok: true, stopped }
  }

  function dispose() {
    for (const stream of streams.values()) stopStream(stream)
    streams.clear()
  }

  /**
   * Content-free view of the live streams (diagnostics and tests): no image
   * bytes, only ids, ownership, ring bounds and the last error code.
   */
  function list() {
    return [...streams.values()].map((stream) => ({
      framesId: stream.id,
      leaseId: stream.leaseId,
      target: { ...stream.target },
      fps: stream.fps,
      maxDimension: stream.maxDimension,
      seq: stream.seq,
      buffered: stream.frames.length,
      oldestSeq: stream.frames.length > 0 ? stream.frames[0].seq : null,
      latestSeq: stream.frames.length > 0 ? stream.frames[stream.frames.length - 1].seq : null,
      pending: Boolean(stream.pending),
      lastError: stream.lastError
        ? { code: stream.lastError.code ?? 'CAPTURE_INVALID', message: stream.lastError.message }
        : null,
    }))
  }

  return { start, next, stop, stopAllForLease, list, dispose }
}
