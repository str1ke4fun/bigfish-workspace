/**
 * policy.js —— 授权策略的纯判定：应用、网页、观察细节、输入与预算。
 *
 * 这些函数不碰 I/O、不碰时钟（`checkBudget` 的“现在”由调用方传入），
 * 供 lease 存储和所有能力模块共用。默认拒绝是这里的底线：
 *   - 空/缺失的 allow 列表不允许任何应用；
 *   - 空/缺失的 origins 列表不允许任何网页；
 *   - 未显式 allow 的输入一律 deny；
 *   - observe 租约无论租约对象怎么构造都不能输入。
 *
 * `checkBudget` 是唯一有状态的函数：预算状态挂在 lease 对象上（lease
 * store 的每个快照共享同一份签发记录的状态），时间只来自参数 `now`，
 * 不受真实时钟影响。未知动作名一律 fail closed（抛 `BAD_ARGS`），
 * 不会因为拼错或未归一化而绕过预算。
 */

import { GuiError } from './errors.js'

/** 观察细节等级（spec §6.2）。 */
export const DETAILS = Object.freeze(['full', 'structure', 'image', 'none'])
/** 输入授权取值（spec §7.1）。 */
export const INPUTS = Object.freeze(['allow', 'deny'])
/** 默认预算（spec §7.3）。 */
export const DEFAULT_BUDGET = Object.freeze({
  maxActions: 40,
  maxActionsPer10s: 8,
  maxTypedChars: 5000,
})

const RATE_WINDOW_MS = 10_000

// 计入输入预算的动作名（spec §7.3），归一成无分隔符的小写形式。
// 先取最后一段，再去掉 `_`/`-`，所以 `act.set_value`、`set_value`、
// `act.setValue`、`web.type`、`type_text` 都能命中。
const BUDGETED_ACTIONS = new Set([
  'click',
  'type',
  'typetext',
  'key',
  'presskey',
  'scroll',
  'drag',
  'menu',
  'invokemenu',
  'setvalue',
  'select',
  'upload',
  'dialog',
])

// 明确不占动作预算的观察/生命周期动作（spec §7.3：观察、截图、帧流不计数）。
// 既不在预算集合、也不在免费集合的名字一律抛 BAD_ARGS（fail closed），
// 避免把拼错或未归一化的输入动作当成“免费观察”放过去。
const FREE_ACTIONS = new Set([
  'list',
  'snapshot',
  'find',
  'verify',
  'diff',
  'start',
  'next',
  'stop',
  'end',
  'prepare',
  'bind',
  'state',
  'browserstate',
  'navigate',
  'download',
  'launch',
  'place',
  'focus',
  'close',
  'browser',
  'session',
  'record',
  'frames',
  'display',
  'observe',
  'targets',
  'workspace',
  'web',
  'health',
  'status',
  'call',
  'media',
  'get',
  'create',
  'revoke',
])

// 预算状态挂在 lease 对象上（store 快照共享记录状态），因此记录被 prune
// 后计数随之不可达，不存在按 id 的全局 Map 泄漏。符号不可枚举，JSON 与
// 展开（spread）都不会暴露或复制它。
const BUDGET_STATE = Symbol('gui-kit.budgetState')
// lease 不可扩展（Object.freeze）时按对象身份兜底；WeakMap 不阻止回收，
// 也不会因 id 复用在租约之间串账。
const fallbackStates = new WeakMap()

/** 进程名归一：trim、去 `.exe`、小写。 */
export function normalizeAppKey(app) {
  return String(app ?? '').trim().replace(/\.exe$/i, '').toLowerCase()
}

function matchesApp(app, list) {
  if (!Array.isArray(list)) return false
  const needle = normalizeAppKey(app)
  if (!needle) return false
  return list.some((entry) => normalizeAppKey(entry) === needle)
}

/**
 * deny 优先于 allow；大小写不敏感；忽略尾部 `.exe`；空/缺失 allow 表示全拒。
 * 存在但不是数组的 `deny` 视为格式错误并 fail closed（全拒），避免
 * `deny` 因写错类型而悄悄失效、让 allow 意外胜出。
 * @param {string} app
 * @param {{ allow?: string[], deny?: string[] } | null} [policy]
 */
export function isAppAllowed(app, policy) {
  const deny = policy?.deny
  const allow = policy?.allow
  if (deny !== undefined && !Array.isArray(deny)) return false
  if (matchesApp(app, deny)) return false
  return matchesApp(app, allow)
}

/** 只接受 http/https 的 URL，并返回规范化 origin；其它协议返回 null。 */
function httpOrigin(value) {
  let url
  try {
    url = new URL(String(value))
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  return url.origin
}

/**
 * 网页 origin 精确匹配（scheme + host + port，默认端口规范化）。
 * 不支持通配符；非 http(s) 的 URL 或条目一律不匹配。
 * @param {string} url
 * @param {string[]} origins
 */
export function isOriginAllowed(url, origins) {
  if (!Array.isArray(origins) || origins.length === 0) return false
  const wanted = httpOrigin(url)
  if (!wanted) return false
  return origins.some((entry) => (
    typeof entry === 'string' && httpOrigin(entry.trim()) === wanted
  ))
}

function detailMapOf(lease) {
  const map = lease?.detail
  return map && typeof map === 'object' && !Array.isArray(map) ? map : {}
}

function inputMapOf(lease) {
  const map = lease?.input
  return map && typeof map === 'object' && !Array.isArray(map) ? map : {}
}

/**
 * 细度等级的收窄格：键是租约授予的等级，值是允许请求的等级。
 *
 * 租约是天花板：调用方只能收窄，不能放宽。`structure` 与 `image` 属于两个
 * 不同的族，跨族（`structure`→`image`、`image`→`structure`）同样算放宽。
 */
const DETAIL_CEILING = Object.freeze({
  full: Object.freeze(['full', 'structure', 'image', 'none']),
  structure: Object.freeze(['structure', 'none']),
  image: Object.freeze(['image', 'none']),
  none: Object.freeze(['none']),
})

/**
 * 把一个请求的细度收窄到授予等级之内。请求缺省时返回授予等级。
 *
 * @param {'full'|'structure'|'image'|'none'} granted 租约授予的等级（天花板）
 * @param {'full'|'structure'|'image'|'none'|undefined|null} requested
 * @returns {'full'|'structure'|'image'|'none'}
 * @throws {GuiError} `BAD_ARGS` 未知等级；`MODE_DENIED` 请求超出天花板
 */
export function narrowDetail(granted, requested) {
  const ceiling = DETAILS.includes(granted) ? granted : 'structure'
  if (requested === undefined || requested === null) return ceiling
  if (typeof requested !== 'string' || !DETAILS.includes(requested)) {
    throw new GuiError('BAD_ARGS', `unknown detail: ${String(requested)}`)
  }
  if (!DETAIL_CEILING[ceiling].includes(requested)) {
    throw new GuiError(
      'MODE_DENIED',
      `detail ${requested} exceeds the lease grant ${ceiling}`,
    )
  }
  return requested
}

/**
 * 解析这个应用实际生效的细度：先取租约授予等级，再按请求收窄。
 * 所有观察面（窗口、网页、浏览器状态、帧流、整屏）共用这一个入口。
 *
 * @param {object | null | undefined} lease
 * @param {string} app
 * @param {'full'|'structure'|'image'|'none'} [requested]
 * @returns {'full'|'structure'|'image'|'none'}
 */
export function effectiveDetail(lease, app, requested) {
  return narrowDetail(resolveDetail(lease, app), requested)
}

/** 这个细度等级是否允许携带像素（截图/帧流）。 */
export function detailAllowsImage(level) {
  return level === 'full' || level === 'image'
}

/**
 * 这个应用能看多少：先查 per-app `detail`，未命中用 `defaultDetail`，
 * 非法值退回 `structure`。
 * @param {object | null | undefined} lease
 * @param {string} app
 * @returns {'full'|'structure'|'image'|'none'}
 */
export function resolveDetail(lease, app) {
  const key = normalizeAppKey(app)
  if (key) {
    for (const [mapKey, value] of Object.entries(detailMapOf(lease))) {
      if (normalizeAppKey(mapKey) === key && DETAILS.includes(value)) return value
    }
  }
  const fallback = lease?.defaultDetail
  return DETAILS.includes(fallback) ? fallback : 'structure'
}

/**
 * 这个应用能不能输入：先查 per-app `input`，未命中用 `defaultInput`，
 * 非法值退回 `deny`。两层纵深防御：
 *   - observe 租约永远 deny（create 已经拒绝 observe 上的 input allow）；
 *   - `detail` 解析为 `none` 的应用永远 deny（spec §6.2：none 只给元数据，
 *     拒绝输入）。
 * @param {object | null | undefined} lease
 * @param {string} app
 * @returns {'allow'|'deny'}
 */
export function resolveInput(lease, app) {
  if (lease?.mode === 'observe') return 'deny'
  if (resolveDetail(lease, app) === 'none') return 'deny'

  const key = normalizeAppKey(app)
  if (key) {
    for (const [mapKey, value] of Object.entries(inputMapOf(lease))) {
      if (normalizeAppKey(mapKey) === key && INPUTS.includes(value)) return value
    }
  }
  const fallback = lease?.defaultInput
  return INPUTS.includes(fallback) ? fallback : 'deny'
}

function budgetOf(lease) {
  const raw = lease?.budget && typeof lease.budget === 'object' ? lease.budget : {}
  const int = (value, fallback, min) => {
    const n = Number(value)
    if (!Number.isFinite(n) || n < min) return fallback
    return Math.floor(n)
  }
  return {
    maxActions: int(raw.maxActions, DEFAULT_BUDGET.maxActions, 1),
    maxActionsPer10s: int(raw.maxActionsPer10s, DEFAULT_BUDGET.maxActionsPer10s, 1),
    maxTypedChars: int(raw.maxTypedChars, DEFAULT_BUDGET.maxTypedChars, 0),
  }
}

/**
 * 把动作名归一成预算匹配用的形式：取 `.` 后最后一段，转小写，并去掉
 * `_`/`-` 分隔符。这样 `act.set_value`、`set_value`、`act.setValue`、
 * `type_text`、`web.type` 分别变成 `setvalue`、`setvalue`、`setvalue`、
 * `typetext`、`type`。
 */
function normalizeAction(kind) {
  const last = String(kind ?? '').trim().toLowerCase().split('.').pop()
  return last.replace(/[_-]+/g, '')
}

/**
 * 把一个动作描述归一成 `{ action, chars, charsKnown }`。
 * `kind` 可以是字符串（`'click'`、`'web.type'`），也可以是对象
 * （`{ kind:'type', text }` 或 `{ kind:'type', chars }`）。`charsKnown`
 * 用来强制 type 动作显式携带字符数，避免字符串形式静默按 0 计费。
 */
function describeKind(kind) {
  if (typeof kind === 'string') {
    return { action: normalizeAction(kind), chars: 0, charsKnown: false }
  }
  if (kind && typeof kind === 'object') {
    const raw = kind.kind ?? kind.action ?? kind.name ?? ''
    let chars = 0
    let charsKnown = false
    if (typeof kind.text === 'string') {
      chars = kind.text.length
      charsKnown = true
    } else if (typeof kind.chars === 'number' && Number.isFinite(kind.chars)) {
      chars = Math.max(0, Math.floor(kind.chars))
      charsKnown = true
    } else if (typeof kind.typedChars === 'number' && Number.isFinite(kind.typedChars)) {
      chars = Math.max(0, Math.floor(kind.typedChars))
      charsKnown = true
    }
    return { action: normalizeAction(raw), chars, charsKnown }
  }
  return { action: '', chars: 0, charsKnown: false }
}

/** 当前预算状态；未消费过则为全零。 */
export function readBudget(lease) {
  if (!lease || typeof lease !== 'object') return { count: 0, typedChars: 0, window: 0 }
  const state = lease[BUDGET_STATE] ?? fallbackStates.get(lease)
  if (!state) return { count: 0, typedChars: 0, window: 0 }
  return { count: state.count, typedChars: state.typedChars, window: state.times.length }
}

/**
 * 把一份共享预算状态挂到 lease 对象上。lease store 用它让同一个租约的
 * 每次快照共享计数；符号不可枚举，JSON 与对象展开都不会暴露或复制它。
 * @param {object} lease
 * @param {{ count: number, typedChars: number, times: number[] }} state
 */
export function attachBudgetState(lease, state) {
  Object.defineProperty(lease, BUDGET_STATE, {
    value: state,
    enumerable: false,
    configurable: true,
  })
  return lease
}

function stateFor(lease) {
  const attached = lease[BUDGET_STATE]
  if (attached && typeof attached === 'object') return attached

  let state = fallbackStates.get(lease)
  if (state) return state

  state = { count: 0, typedChars: 0, times: [] }
  try {
    attachBudgetState(lease, state)
  } catch {
    // Frozen/non-extensible lease: keep counters keyed by object identity.
    fallbackStates.set(lease, state)
  }
  return state
}

/**
 * 输入动作预算检查。观察类动作不计数；超限抛 GuiError。
 *
 * 动作名先归一化（去 `.` 前缀、去 `_`/`-`），因此 `act.set_value`、
 * `set_value`、`setValue`、`type_text` 都在预算内。既不是预算动作、也不是
 * 明确免费动作的名字抛 `BAD_ARGS`（fail closed），不会被当成免费观察。
 *
 * 顺序与 spec 一致：先 10 秒频率（`RATE_LIMITED`），再租约总动作数
 * （`ACTION_BUDGET`），最后累计输入字符（`ACTION_BUDGET`）。被拒绝的调用
 * 不消耗任何额度。type 类动作必须显式给出 `text` 或 `chars`，否则
 * `BAD_ARGS`（字符串形式不再把字符数静默按 0 处理）。
 *
 * @param {{ id: string, budget?: object }} lease
 * @param {string | { kind?: string, action?: string, name?: string, text?: string, chars?: number, typedChars?: number }} kind
 * @param {number} now 调用方注入的时间戳（毫秒）
 * @returns {true}
 * @throws {GuiError} `BAD_ARGS` 参数不可用或未知动作；`RATE_LIMITED` /
 *   `ACTION_BUDGET` 超限
 */
export function checkBudget(lease, kind, now) {
  if (!lease || typeof lease !== 'object' || typeof lease.id !== 'string' || !lease.id) {
    throw new GuiError('BAD_ARGS', 'checkBudget requires a lease with an id')
  }
  const ms = Number(now)
  if (!Number.isFinite(ms)) {
    throw new GuiError('BAD_ARGS', 'checkBudget requires a finite now')
  }

  const { action, chars, charsKnown } = describeKind(kind)
  if (!action) {
    throw new GuiError('BAD_ARGS', 'checkBudget requires an action kind')
  }

  if (FREE_ACTIONS.has(action)) return true

  if (!BUDGETED_ACTIONS.has(action)) {
    throw new GuiError('BAD_ARGS', `unknown action kind: ${action}`)
  }

  const isType = action === 'type' || action === 'typetext'
  if (isType && !charsKnown) {
    throw new GuiError('BAD_ARGS', 'type actions must supply text or chars')
  }

  const budget = budgetOf(lease)
  const state = stateFor(lease)

  state.times = state.times.filter((at) => ms - at < RATE_WINDOW_MS)
  if (state.times.length >= budget.maxActionsPer10s) {
    throw new GuiError('RATE_LIMITED', 'action rate limit exceeded', {
      details: { maxActionsPer10s: budget.maxActionsPer10s },
    })
  }
  if (state.count >= budget.maxActions) {
    throw new GuiError('ACTION_BUDGET', 'action budget exhausted', {
      details: { maxActions: budget.maxActions },
    })
  }

  const typed = isType ? chars : 0
  if (state.typedChars + typed > budget.maxTypedChars) {
    throw new GuiError('ACTION_BUDGET', 'typed character budget exhausted', {
      details: { maxTypedChars: budget.maxTypedChars },
    })
  }

  state.count += 1
  state.typedChars += typed
  state.times.push(ms)
  return true
}
