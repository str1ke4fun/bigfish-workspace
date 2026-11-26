/**
 * client.js —— thin HTTP client for the gui-kit control plane.
 *
 * Holds the lease secret returned by `createLease` and sends it as a Bearer
 * token on capability calls. It does not retry input actions: retry policy
 * belongs to the caller, which knows whether an action is idempotent.
 */

import { GuiError } from './errors.js'

/**
 * @param {{
 *   url: string,
 *   token?: string,
 *   lease?: string | { secret?: string } | { lease?: object, secret?: string },
 *   fetch?: typeof fetch,
 * }} options
 * @returns {{
 *   health(): Promise<object>,
 *   createLease(spec?: object): Promise<{ lease: object, secret: string }>,
 *   revokeLease(id: string): Promise<object>,
 *   setDriver(exe: string): Promise<object>,
 *   state(): Promise<object>,
 *   call(name: string, args?: object): Promise<unknown>,
 *   media(id: string): Promise<{ contentType: string, buffer: Buffer }>,
 *   mediaUrl(id: string): string,
 * }}
 */
export function createClient({ url, token, lease, fetch = globalThis.fetch } = {}) {
  if (typeof url !== 'string' || !url.trim()) throw new TypeError('client requires url')
  if (typeof fetch !== 'function') throw new TypeError('client requires fetch')

  const base = url.replace(/\/+$/, '')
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

  /** Perform one request, map HTTP/GuiError bodies back to GuiError throws. */
  async function request(path, { method = 'GET', body, headers = {} } = {}) {
    const init = { method, headers: { ...headers } }
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }

    let response
    try {
      response = await fetch(`${base}${path}`, init)
    } catch (error) {
      throw new GuiError('GUI_KIT_UNAVAILABLE', `gui-kit is unreachable: ${String(error?.message ?? error).slice(0, 200)}`, {
        retryable: true,
        cause: error,
      })
    }

    const text = await response.text()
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

  async function health() {
    return request('/health')
  }

  async function createLease(spec = {}) {
    const data = await request('/control/leases', {
      method: 'POST',
      headers: controlHeaders(),
      body: spec ?? {},
    })
    if (!data || typeof data !== 'object' || typeof data.secret !== 'string') {
      throw new GuiError('BAD_ARGS', 'lease response did not include a secret')
    }
    currentLease = data.lease ?? null
    secret = data.secret
    return data
  }

  async function revokeLease(id) {
    const data = await request(`/control/leases/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
      headers: controlHeaders(),
    })
    if (currentLease?.id === id) {
      secret = ''
      currentLease = null
    }
    return data
  }

  async function setDriver(exe) {
    return request('/control/config/driver', {
      method: 'POST',
      headers: controlHeaders(),
      body: { exe },
    })
  }

  async function state() {
    return request('/control/state', { headers: controlHeaders() })
  }

  async function call(name, args) {
    if (!secret) throw new GuiError('LEASE_REQUIRED', 'client has no lease secret')
    const data = await request('/call', {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}` },
      body: { name, args: args ?? {} },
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
  async function media(id) {
    if (!secret) throw new GuiError('LEASE_REQUIRED', 'client has no lease secret')
    const encoded = encodeMediaId(id)

    let response
    try {
      response = await fetch(`${base}/media/${encoded}`, {
        headers: { Authorization: `Bearer ${secret}` },
      })
    } catch (error) {
      throw new GuiError('GUI_KIT_UNAVAILABLE', `gui-kit is unreachable: ${String(error?.message ?? error).slice(0, 200)}`, {
        retryable: true,
        cause: error,
      })
    }

    if (!response.ok) {
      const text = await response.text()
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

    return {
      contentType: response.headers.get('content-type') ?? '',
      buffer: Buffer.from(await response.arrayBuffer()),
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
