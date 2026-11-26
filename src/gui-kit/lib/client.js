/**
 * client.js —— thin HTTP client for the gui-kit control plane.
 *
 * Holds the lease secret returned by `createLease` and sends it as a Bearer
 * token on capability calls. It does not retry input actions: retry policy
 * belongs to the caller, which knows whether an action is idempotent.
 */

import { GuiError } from './errors.js'

/** Default request budget; a stuck control call must not hang a caller. */
export const DEFAULT_CLIENT_TIMEOUT_MS = 30_000

function positiveMs(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function timedOut(cause) {
  return new GuiError('GUI_KIT_UNAVAILABLE', 'gui-kit request timed out', {
    retryable: true,
    cause,
  })
}

function unreachable(cause) {
  return new GuiError(
    'GUI_KIT_UNAVAILABLE',
    `gui-kit is unreachable: ${String(cause?.message ?? cause).slice(0, 200)}`,
    { retryable: true, cause },
  )
}

/**
 * @param {{
 *   url: string,
 *   token?: string,
 *   lease?: string | { secret?: string } | { lease?: object, secret?: string },
 *   fetch?: typeof fetch,
 *   timeoutMs?: number,
 * }} options `timeoutMs` defaults to 30 s and bounds the whole request,
 *   including reading the response body. Every method accepts an optional
 *   `{ timeoutMs }` override.
 * @returns {{
 *   health(options?: { timeoutMs?: number }): Promise<object>,
 *   createLease(spec?: object, options?: { timeoutMs?: number }): Promise<{ lease: object, secret: string }>,
 *   revokeLease(id: string, options?: { timeoutMs?: number }): Promise<object>,
 *   setDriver(exe: string, options?: { timeoutMs?: number }): Promise<object>,
 *   state(options?: { timeoutMs?: number }): Promise<object>,
 *   call(name: string, args?: object, options?: { timeoutMs?: number }): Promise<unknown>,
 *   media(id: string, options?: { timeoutMs?: number }): Promise<{ contentType: string, buffer: Buffer }>,
 *   mediaUrl(id: string): string,
 * }}
 */
export function createClient({
  url,
  token,
  lease,
  fetch = globalThis.fetch,
  timeoutMs = DEFAULT_CLIENT_TIMEOUT_MS,
} = {}) {
  if (typeof url !== 'string' || !url.trim()) throw new TypeError('client requires url')
  if (typeof fetch !== 'function') throw new TypeError('client requires fetch')

  const base = url.replace(/\/+$/, '')
  const defaultTimeoutMs = positiveMs(timeoutMs, DEFAULT_CLIENT_TIMEOUT_MS)
  let secret = ''
  let currentLease = null

  if (typeof lease === 'string') {
    secret = lease
  } else if (lease && typeof lease === 'object') {
    currentLease = lease.lease ?? lease
    if (typeof lease.secret === 'string') secret = lease.secret
    else if (typeof lease.lease?.secret === 'string') secret = lease.lease.secret
  }

  function controlHeaders() {
    return token ? { 'X-Control-Token': token } : {}
  }

  /** Encode each media-id segment while keeping its `/` separators. */
  function encodeMediaId(id) {
    return String(id ?? '')
      .split('/')
      .map((part) => encodeURIComponent(part))
      .join('/')
  }

  /**
   * Perform one request, map HTTP/GuiError bodies back to GuiError throws.
   *
   * The abort timer stays armed until the body has been fully read: a driver
   * that sends headers and stalls cannot keep the caller forever.
   */
  async function request(path, {
    method = 'GET',
    body,
    headers = {},
    timeoutMs: requestTimeout,
  } = {}) {
    const init = { method, headers: { ...headers } }
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }

    const controller = new AbortController()
    const ms = positiveMs(requestTimeout, defaultTimeoutMs)
    const timer = setTimeout(() => controller.abort(), ms)
    if (typeof timer?.unref === 'function') timer.unref()
    init.signal = controller.signal

    let response
    let text
    try {
      try {
        response = await fetch(`${base}${path}`, init)
      } catch (error) {
        throw controller.signal.aborted ? timedOut(error) : unreachable(error)
      }
      try {
        // The timer must cover the body, not just the headers.
        text = await response.text()
      } catch (error) {
        throw controller.signal.aborted ? timedOut(error) : unreachable(error)
      }
    } finally {
      clearTimeout(timer)
    }

    let data = null
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        data = null
      }
    }

    if (!response.ok || data?.ok === false) {
      const error = data?.code
        ? new GuiError(data.code, data.message || data.code, {
          retryable: data.retryable,
          details: data.details,
        })
        : new GuiError('BAD_ARGS', `HTTP ${response.status}`)
      error.status = response.status
      throw error
    }
    return data
  }

  async function health(options = {}) {
    return request('/health', { timeoutMs: options.timeoutMs })
  }

  async function createLease(spec = {}, options = {}) {
    const data = await request('/control/leases', {
      method: 'POST',
      headers: controlHeaders(),
      body: spec ?? {},
      timeoutMs: options.timeoutMs,
    })
    if (!data || typeof data !== 'object' || typeof data.secret !== 'string') {
      throw new GuiError('BAD_ARGS', 'lease response did not include a secret')
    }
    currentLease = data.lease ?? null
    secret = data.secret
    return data
  }

  async function revokeLease(id, options = {}) {
    const data = await request(`/control/leases/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
      headers: controlHeaders(),
      timeoutMs: options.timeoutMs,
    })
    if (currentLease?.id === id) {
      secret = ''
      currentLease = null
    }
    return data
  }

  async function setDriver(exe, options = {}) {
    return request('/control/config/driver', {
      method: 'POST',
      headers: controlHeaders(),
      body: { exe },
      timeoutMs: options.timeoutMs,
    })
  }

  async function state(options = {}) {
    return request('/control/state', {
      headers: controlHeaders(),
      timeoutMs: options.timeoutMs,
    })
  }

  async function call(name, args, options = {}) {
    if (!secret) throw new GuiError('LEASE_REQUIRED', 'client has no lease secret')
    const data = await request('/call', {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}` },
      body: { name, args: args ?? {} },
      timeoutMs: options.timeoutMs,
    })
    const result = data?.result
    // Preserve observe.find/verify's hidden staleness marker for in-process
    // callers; it stays non-enumerable so JSON output is unchanged.
    if (data?.snapshotId && result !== null && typeof result === 'object') {
      try {
        Object.defineProperty(result, 'snapshotId', {
          value: data.snapshotId,
          enumerable: false,
          configurable: true,
        })
      } catch {
        // A frozen result cannot carry the marker; the envelope value is lost.
      }
    }
    return result
  }

  /**
   * Fetch a captured media file with the lease secret. Returns the bytes and
   * the server-declared content type; throwing keeps the wire error code.
   * @param {string} id Media id as returned by observe/display.
   */
  async function media(id, options = {}) {
    if (!secret) throw new GuiError('LEASE_REQUIRED', 'client has no lease secret')
    const encoded = encodeMediaId(id)

    const controller = new AbortController()
    const ms = positiveMs(options.timeoutMs, defaultTimeoutMs)
    const timer = setTimeout(() => controller.abort(), ms)
    if (typeof timer?.unref === 'function') timer.unref()

    try {
      let response
      try {
        response = await fetch(`${base}/media/${encoded}`, {
          headers: { Authorization: `Bearer ${secret}` },
          signal: controller.signal,
        })
      } catch (error) {
        throw controller.signal.aborted ? timedOut(error) : unreachable(error)
      }

      if (!response.ok) {
        let text = ''
        try {
          text = await response.text()
        } catch (error) {
          throw controller.signal.aborted ? timedOut(error) : unreachable(error)
        }
        let data = null
        try {
          data = text ? JSON.parse(text) : null
        } catch {
          data = null
        }
        const error = data?.code
          ? new GuiError(data.code, data.message || data.code, { retryable: data.retryable })
          : new GuiError('BAD_ARGS', `HTTP ${response.status}`)
        error.status = response.status
        throw error
      }

      let buffer
      try {
        // The timer covers the body read, not just the headers.
        buffer = Buffer.from(await response.arrayBuffer())
      } catch (error) {
        throw controller.signal.aborted ? timedOut(error) : unreachable(error)
      }
      return {
        contentType: response.headers.get('content-type') ?? '',
        buffer,
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /** `mediaUrl` needs the lease secret; use `media(id)` to fetch it. */
  function mediaUrl(id) {
    return `${base}/media/${encodeMediaId(id)}`
  }

  return {
    health,
    createLease,
    revokeLease,
    setDriver,
    state,
    call,
    media,
    mediaUrl,
  }
}
