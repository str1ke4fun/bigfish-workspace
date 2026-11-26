/**
 * gui-kit-client.js —— dsh-fish 侧的 gui-kit 控制面客户端
 *
 * 只做五件事：健康检查、签发租约、撤销租约、转发驱动路径、读服务状态、
 * 以及带租约 secret 的能力调用。零依赖，使用全局 fetch。
 *
 * 边界：
 *   - 控制面（签发/撤销/状态/驱动）带 `X-Control-Token`；
 *   - 能力调用只带 `Authorization: Bearer <lease secret>`；
 *   - 服务不可达映射为 `GUI_KIT_UNAVAILABLE`，保留可重试语义；
 *   - 非 2xx / `{ok:false, code}` 原样转成带 `.code` / `.status` 的错误；
 *   - 租约 secret 只保存在本实例内存里，不上日志、不进状态。
 */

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

/**
 * 创建客户端。
 *
 * @param {{
 *   url: string,
 *   token?: string,
 *   fetch?: typeof fetch,
 * }} options
 * @returns {{
 *   health(): Promise<object>,
 *   createLease(spec?: object): Promise<{ lease: object, secret: string }>,
 *   revokeLease(id: string): Promise<object>,
 *   setDriver(exe: string): Promise<object>,
 *   state(): Promise<object>,
 *   call(name: string, args?: object): Promise<unknown>,
 * }}
 */
export function createGuiKitClient({ url, token = '', fetch = globalThis.fetch } = {}) {
  if (typeof url !== 'string' || !url.trim()) throw new TypeError('gui-kit client requires url')
  if (typeof fetch !== 'function') throw new TypeError('gui-kit client requires fetch')

  const base = url.replace(/\/+$/, '')
  const control = typeof token === 'string' ? token : ''
  let secret = ''

  function controlHeaders() {
    return control ? { 'X-Control-Token': control } : {}
  }

  /** One request; maps transport and wire failures to coded errors. */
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
      throw unavailable(error)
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
      const code = typeof data?.code === 'string' && data.code ? data.code : 'BAD_ARGS'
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
    return { lease: data.lease ?? null, secret: data.secret }
  }

  async function revokeLease(id) {
    const data = await request(`/control/leases/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
      headers: controlHeaders(),
    })
    secret = ''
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
    if (!secret) throw new GuiKitError('LEASE_REQUIRED', 'client has no lease secret')
    const data = await request('/call', {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}` },
      body: { name, args: args ?? {} },
    })
    return data?.result
  }

  return { health, createLease, revokeLease, setDriver, state, call }
}
