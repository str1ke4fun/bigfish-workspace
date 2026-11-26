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
 * `checkBudget` 是唯一有状态的函数：它按 `lease.id` 保存每个租约的
 * 滑动窗口和累计计数。时间只来自参数 `now`，不受真实时钟影响。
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

// 计入输入预算的动作名（spec §7.3）。观察/截图/导航/工作区操作不计数。
// 用最后一段匹配，因此 `act.click`、`web.click`、`click` 等价。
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

// `lease.id` -> `{ count, typedChars, times }`。租约数量少、有 TTL，
// 计数残留不会无界增长到不可接受。
const budgetState = new Map()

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
 * @param {string} app
 * @param {{ allow?: string[], deny?: string[] } | null} [policy]
 */
export function isAppAllowed(app, policy) {
  const deny = policy?.deny
  const allow = policy?.allow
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
 * 非法值退回 `deny`。observe 租约永远 deny（纵深防御；create 已经拒绝
 * observe 上的 input allow）。
 * @param {object | null | undefined} lease
 * @param {string} app
 * @returns {'allow'|'deny'}
 */
export function resolveInput(lease, app) {
  if (lease?.mode === 'observe') return 'deny'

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
 * 把一个动作描述归一成 `{ action, chars }`。
 * `kind` 可以是字符串（`'click'`、`'web.type'`），也可以是对象
 * （`{ kind:'type', text }` 或 `{ kind:'type', chars }`）。
 */
function describeKind(kind) {
  if (typeof kind === 'string') {
    return { action: lastSegment(kind), chars: 0 }
  }
  if (kind && typeof kind === 'object') {
    const raw = kind.kind ?? kind.action ?? kind.name ?? ''
    let chars = 0
    if (typeof kind.text === 'string') chars = kind.text.length
    else if (Number.isFinite(kind.chars)) chars = Math.max(0, Math.floor(kind.chars))
    else if (Number.isFinite(kind.typedChars)) chars = Math.max(0, Math.floor(kind.typedChars))
    return { action: lastSegment(raw), chars }
  }
  return { action: '', chars: 0 }
}

function lastSegment(kind) {
  return String(kind ?? '').trim().toLowerCase().split('.').pop()
}

/**
 * 输入动作预算检查。观察类动作不计数；超限抛 GuiError。
 *
 * 顺序与 spec 一致：先 10 秒频率（`RATE_LIMITED`），再租约总动作数
 * （`ACTION_BUDGET`），最后累计输入字符（`ACTION_BUDGET`）。被拒绝的调用
 * 不消耗任何额度。
 *
 * @param {{ id: string, budget?: object }} lease
 * @param {string | { kind?: string, action?: string, name?: string, text?: string, chars?: number }} kind
 * @param {number} now 调用方注入的时间戳（毫秒）
 * @returns {true}
 * @throws {GuiError} `BAD_ARGS` 参数不可用；`RATE_LIMITED` / `ACTION_BUDGET` 超限
 */
export function checkBudget(lease, kind, now) {
  if (!lease || typeof lease !== 'object' || typeof lease.id !== 'string' || !lease.id) {
    throw new GuiError('BAD_ARGS', 'checkBudget requires a lease with an id')
  }
  const ms = Number(now)
  if (!Number.isFinite(ms)) {
    throw new GuiError('BAD_ARGS', 'checkBudget requires a finite now')
  }

  const { action, chars } = describeKind(kind)
  if (!BUDGETED_ACTIONS.has(action)) return true

  const budget = budgetOf(lease)
  let state = budgetState.get(lease.id)
  if (!state) {
    state = { count: 0, typedChars: 0, times: [] }
    budgetState.set(lease.id, state)
  }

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

  const typed = action === 'type' || action === 'typetext' ? chars : 0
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
