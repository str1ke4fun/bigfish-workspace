/**
 * gui-kit-client.js —— dsh-fish 侧的 gui-kit 控制面客户端
 *
 * 只做五件事：健康检查、签发租约、撤销租约、转发驱动路径、读服务状态、
 * 以及带租约 secret 的能力调用。零依赖，使用全局 fetch。
 *
 * 边界：
 *   - 控制面（签发/撤销/状态/驱动）带 `X-Control-Token`；
 *   - 能力调用只带 `Authorization: Bearer <lease secret>`；
 *   - 每个请求都有超时（默认 30 秒，调用方可覆盖），中止按可重试的
 *     `GUI_KIT_UNAVAILABLE` 处理；
 *   - 服务不可达映射为 `GUI_KIT_UNAVAILABLE`，保留可重试语义；
 *   - 非 2xx / `{ok:false, code}` 原样转成带 `.code` / `.status` 的错误；
 *     没有 JSON 错误的非 2xx 是 `INTERNAL`，不伪装成参数错误；
 *   - 租约 secret 只保存在本实例内存里，撤销时无论成败都清掉。
 */

/** 默认请求超时：够慢驱动启动，又不让 off/dispose 无限挂着。 */
export const DEFAULT_TIMEOUT_MS = 30_000

export class GuiKitError extends Error {
  /**
   * @param {string} code
   * @param {string} [message]
   * @param {{ retryable?: boolean, status?: number, details?: object, cause?: unknown }} [extra]
   */
  constructor(code, message, extra = {}) {
    super(message || code, extra.cause === undefined ? undefined : { cause: extra.cause })
    this.name = 'GuiKitError'
    this.code = code
    this.retryable = extra.retryable === true
    this.details = extra.details ?? {}
    if (extra.status !== undefined) this.status = extra.status
  }
}

function unavailable(error) {
  return new GuiKitError(
    'GUI_KIT_UNAVAILABLE',
    `gui-kit is unreachable: ${String(error?.message ?? error).slice(0, 200)}`,
    { retryable: true, cause: error },
  )
}

function timeoutOf(error, ms) {
  return new GuiKitError(
    'GUI_KIT_UNAVAILABLE',
    `gui-kit request timed out after ${ms}ms`,
    { retryable: true, cause: error },
  )
}

function positiveMs(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

/**
 * 创建客户端。
 *
 * @param {{
 *   url: string,
 *   token?: string,
 *   fetch?: typeof fetch,
 *   timeoutMs?: number,
 * }} options
 * @returns {{
 *   health(): Promise<object>,
 *   createLease(spec?: object): Promise<{ lease: object, secret: string }>,
 *   revokeLease(id: string, options?: { timeoutMs?: number }): Promise<object>,
 *   setDriver(exe: string): Promise<object>,
 *   state(): Promise<object>,
 *   visual(): Promise<object>,
 *   call(name: string, args?: object, options?: { timeoutMs?: number }): Promise<unknown>,
 * }}
 */
export function createGuiKitClient({
  url,
  token = '',
  fetch = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (typeof url !== 'string' || !url.trim()) throw new TypeError('gui-kit client requires url')
  if (typeof fetch !== 'function') throw new TypeError('gui-kit client requires fetch')

  const base = url.replace(/\/+$/, '')
  const control = typeof token === 'string' ? token : ''
  const defaultTimeoutMs = positiveMs(timeoutMs, DEFAULT_TIMEOUT_MS)
  let secret = ''
  let currentLeaseId = ''

  function controlHeaders() {
    return control ? { 'X-Control-Token': control } : {}
  }

  /** One request; maps transport, timeout and wire failures to coded errors. */
  async function request(path, { method = 'GET', body, headers = {}, timeoutMs: requestTimeout } = {}) {
    const init = { method, headers: { ...headers } }
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }

    const ms = positiveMs(requestTimeout, defaultTimeoutMs)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), ms)
    if (typeof timer?.unref === 'function') timer.unref()
    init.signal = controller.signal

    let response
    try {
      response = await fetch(`${base}${path}`, init)
    } catch (error) {
      if (controller.signal.aborted) throw timeoutOf(error, ms)
      throw unavailable(error)
    } finally {
      clearTimeout(timer)
    }

    let data = null
    if (typeof response.text === 'function') {
      let text = ''
      try {
        text = await response.text()
      } catch {
        text = ''
      }
      if (text) {
        try {
          data = JSON.parse(text)
        } catch {
          data = null
        }
      }
    } else if (typeof response.json === 'function') {
      try {
        data = await response.json()
      } catch {
        data = null
      }
    }

    if (!response.ok || data?.ok === false) {
      const hasCode = typeof data?.code === 'string' && data.code
      const code = hasCode ? data.code : 'INTERNAL'
      throw new GuiKitError(
        code,
        data?.message || `HTTP ${response.status}`,
        {
          status: response.status,
          retryable: data?.retryable === true,
          details: data?.details,
        },
      )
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
    if (!data || typeof data !== 'object' || typeof data.secret !== 'string' || !data.secret) {
      throw new GuiKitError('BAD_ARGS', 'lease response did not include a secret')
    }
    secret = data.secret
    currentLeaseId = typeof data.lease?.id === 'string' ? data.lease.id : ''
    return { lease: data.lease ?? null, secret: data.secret }
  }

  async function revokeLease(id, { timeoutMs: revokeTimeout } = {}) {
    try {
      return await request(`/control/leases/${encodeURIComponent(id)}/revoke`, {
        method: 'POST',
        headers: controlHeaders(),
        timeoutMs: revokeTimeout,
      })
    } finally {
      // 就算撤销失败也不能继续拿旧 secret 发能力调用；撤销别的租约时
      // 不能误清当前这个。
      if (!currentLeaseId || currentLeaseId === id) {
        secret = ''
        currentLeaseId = ''
      }
    }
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

  /**
   * 只读视觉快照（`GET /control/visual`）：targets/candidates/lastAction/
   * leases。带控制 token，不需要租约——工作台和桌宠都要在托管前画状态。
   */
  async function visual() {
    return request('/control/visual', { headers: controlHeaders() })
  }

  async function call(name, args, { timeoutMs: callTimeout } = {}) {
    if (!secret) throw new GuiKitError('LEASE_REQUIRED', 'client has no lease secret')
    const data = await request('/call', {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}` },
      body: { name, args: args ?? {} },
      timeoutMs: callTimeout,
    })
    return data?.result
  }

  return { health, createLease, revokeLease, setDriver, state, visual, call }
}
