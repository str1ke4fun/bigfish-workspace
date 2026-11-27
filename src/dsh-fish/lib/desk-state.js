/**
 * desk-state.js —— DeskState 快照（按需，不注入）
 *
 * 设计（docs/superpowers/specs/2026-11-27-desk-profiles-design.md §4.2/§4.3）：
 * `desk_state` 由 LLM 主动调用，把宿主 CUA 状态、gui-kit 视觉快照、显示器与
 * 屏幕陪伴压成一份短状态。这里是纯函数：不碰 I/O、不读时钟，只投影调用方
 * 已经拿到的字段。
 *
 * 几个约定：
 *   - `visual` 是 gui-kit `/control/visual` 的快照；缺失时给空数组，不伪造。
 *   - 托管屏由 `hostCua.display.id` 决定，匹配不到就回退主屏，再没有就 null。
 *   - 窗口/目标属于托管屏的判据是「窗口矩形与屏幕 bounds 的交集 ≥ 窗口面积
 *     的 50%」；没有屏幕时无法建立托管关系，`managed:false`。
 *   - 标题按 detail 与 deny 列表脱敏；已由 gui-kit 脱敏过的 `[标题已隐藏]`
 *     原样保留，不二次包裹。
 *   - 候选的 denied 标题由 gui-kit 负责隐藏；这里只兜底成同一个字面量。
 *
 * 这个文件同时导出 `maskTitle` / `isInsideDisplay` 给 desk-targets 复用，
 * 避免两处各写一套脱敏和 50% 规则。
 */

import { normalizeAppKey } from './host-cua-detail.js'

export const HIDDEN_TITLE = '[标题已隐藏]'

/** detail 只到「应用名」级别的窗口不暴露标题。 */
export const HIDDEN_DETAILS = Object.freeze(['structure', 'none', 'app'])

export const WINDOW_LIMIT = 8

export function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function finiteOr(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

export function cloneBounds(raw) {
  if (!raw || typeof raw !== 'object') return null
  const x = Number(raw.x)
  const y = Number(raw.y)
  const width = Number(raw.width)
  const height = Number(raw.height)
  if (![x, y, width, height].every((n) => Number.isFinite(n))) return null
  return { x, y, width, height }
}

function normalizeAppList(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const item of list) {
    const app = typeof item === 'string' ? item : asObject(item)?.app
    const text = String(app ?? '').trim()
    if (text) out.push(text)
  }
  return out
}

/** 把显式 input 配置（`{ 'Code.exe': 'allow' }`）归一成 app key → allow/deny。 */
function normalizeInputMap(map) {
  const source = asObject(map)
  const out = {}
  if (!source) return out
  for (const [name, value] of Object.entries(source)) {
    const key = normalizeAppKey(name)
    const input = String(value ?? '')
    if (key && (input === 'allow' || input === 'deny')) out[key] = input
  }
  return out
}

/**
 * 解析应用策略。兼容两种现状：
 *   - DeskSession 形态：`apps: { allow:[], deny:[] }`；
 *   - 现有 host-cua status：`apps` 是应用条目列表（字符串或
 *     `{app,detail,input}`），拒绝列表在顶层 `deny`。
 *
 * `inputs` 是大小写不敏感的 app→allow/deny 表：先取 `apps[].input`，再由
 * 显式 `hostCua.input` 覆盖。allow 列表本身不做准入判断——那属于 desk 工具；
 * 这里只回答「这个应用的输入档位」和「是否被 deny」。
 */
export function appPolicy(hostCua) {
  const source = asObject(hostCua) ?? {}
  const apps = source.apps
  let allow = []
  let deny = []
  const inputs = {}
  if (Array.isArray(apps)) {
    allow = normalizeAppList(apps)
    for (const item of apps) {
      const entry = asObject(item)
      if (!entry) continue
      const key = normalizeAppKey(entry.app)
      const input = String(entry.input ?? '')
      if (key && (input === 'allow' || input === 'deny')) inputs[key] = input
    }
  } else if (asObject(apps)) {
    allow = normalizeAppList(apps.allow)
    deny = normalizeAppList(apps.deny)
  }
  deny = [...deny, ...normalizeAppList(source.deny)]
  const seen = new Set()
  deny = deny.filter((app) => {
    const key = normalizeAppKey(app)
    if (!key || seen.has(key)) return false
    seen.add(key)
    return true
  })
  Object.assign(inputs, normalizeInputMap(source.input))
  return { allow, deny, inputs }
}

function isDeniedApp(app, policy) {
  const key = normalizeAppKey(app)
  if (!key) return false
  const deny = Array.isArray(policy?.deny) ? policy.deny : []
  return deny.some((entry) => normalizeAppKey(entry) === key)
}

/**
 * 解析应用的输入档位。优先级：显式 input 表 → deny 列表 → 默认 deny。
 * 默认值必须是 deny：漏配或快照缺字段时不能把输入权限放大成 allow。
 */
export function inputForApp(app, policy) {
  const key = normalizeAppKey(app)
  if (!key) return 'deny'
  const mapped = policy?.inputs?.[key]
  if (mapped === 'allow' || mapped === 'deny') return mapped
  if (isDeniedApp(app, policy)) return 'deny'
  return 'deny'
}

/**
 * 共享的标题脱敏：detail 到 `structure`/`none`/`app`，或应用在 deny 列表中时
 * 隐藏。`structure` 与 gui-kit 自己的隐藏集合一致，防止缺字段的快照漏标题。
 * 已经等于 `[标题已隐藏]` 的输入原样返回。
 */
export function maskTitle(title, { detail, app, policy } = {}) {
  const text = String(title ?? '')
  if (text === HIDDEN_TITLE) return text
  if (HIDDEN_DETAILS.includes(String(detail ?? ''))) return HIDDEN_TITLE
  if (isDeniedApp(app, policy)) return HIDDEN_TITLE
  return text
}

function intersectionArea(left, right) {
  const x = Math.max(left.x, right.x)
  const y = Math.max(left.y, right.y)
  const rightEdge = Math.min(left.x + left.width, right.x + right.width)
  const bottomEdge = Math.min(left.y + left.height, right.y + right.height)
  if (rightEdge <= x || bottomEdge <= y) return 0
  return (rightEdge - x) * (bottomEdge - y)
}

/** 窗口矩形是否至少有 50% 面积落在屏幕 bounds 内。 */
export function isInsideDisplay(bounds, display) {
  const rect = cloneBounds(bounds)
  const screen = cloneBounds(display?.bounds ?? display)
  if (!rect || !screen) return false
  const area = rect.width * rect.height
  if (!(area > 0)) return false
  return intersectionArea(rect, screen) / area >= 0.5
}

function resolveDisplay(hostCua, displays) {
  const list = (Array.isArray(displays) ? displays : []).filter((item) => asObject(item))
  const wanted = hostCua?.display
  const id = typeof wanted === 'string' ? wanted : String(wanted?.id ?? '').trim()
  if (id) {
    const matched = list.find((item) => String(item.id ?? '') === id)
    if (matched) return matched
  }
  return list.find((item) => item.primary === true) ?? null
}

function projectDisplay(entry) {
  if (!entry) return null
  return {
    id: String(entry.id ?? ''),
    name: String(entry.name ?? entry.id ?? ''),
    bounds: cloneBounds(entry.bounds),
  }
}

function stampOf(target) {
  return Math.max(finiteOr(target?.at, 0), finiteOr(target?.lastActionAt, 0))
}

function projectWindow(target, managed, policy) {
  const detail = String(target.detail ?? 'structure')
  const app = String(target.app ?? '')
  return {
    windowId: target.windowId ?? null,
    pid: target.pid ?? null,
    app,
    title: maskTitle(target.title, { detail, app, policy }),
    bounds: cloneBounds(target.bounds),
    minimized: Boolean(target.minimized),
    onScreen: Boolean(target.onScreen),
    managed,
    claimedBy: target.claimedBy ?? null,
    taskId: target.taskId ?? null,
    detail,
    input: inputForApp(app, policy),
  }
}

function projectFrontmost(hostCua, targetRows, policy) {
  const frontmost = asObject(hostCua?.frontmost)
  if (frontmost) {
    const hasId = frontmost.windowId !== undefined && frontmost.windowId !== null
    const source = hasId
      ? targetRows.find((row) => String(row.raw.windowId) === String(frontmost.windowId))?.raw
      : null
    const app = String(frontmost.app ?? source?.app ?? '')
    const detail = String(frontmost.detail ?? source?.detail ?? 'structure')
    const title = maskTitle(frontmost.title ?? source?.title, { detail, app, policy })
    if (hasId || app) {
      return {
        windowId: frontmost.windowId ?? source?.windowId ?? null,
        pid: frontmost.pid ?? source?.pid ?? null,
        app,
        title,
      }
    }
  }

  const first = targetRows.find((row) => row.raw.onScreen === true && row.raw.minimized !== true)
  if (!first) return null
  const projected = projectWindow(first.raw, first.managed, policy)
  return {
    windowId: projected.windowId,
    pid: projected.pid,
    app: projected.app,
    title: projected.title,
  }
}

function projectCandidate(candidate, policy) {
  const status = String(candidate.status ?? '')
  const detail = String(candidate.detail ?? 'structure')
  const app = String(candidate.app ?? '')
  const title = status === 'denied'
    ? HIDDEN_TITLE
    : maskTitle(candidate.title, { detail, app, policy })
  return {
    windowId: candidate.windowId ?? null,
    pid: candidate.pid ?? null,
    app,
    title,
    bounds: cloneBounds(candidate.bounds),
    display: candidate.display ?? null,
    status,
    reason: String(candidate.reason ?? ''),
    detail,
    input: candidate.input === undefined || candidate.input === null
      ? inputForApp(app, policy)
      : String(candidate.input),
    claimed: Boolean(candidate.claimed),
    firstSeen: finiteOr(candidate.firstSeen, 0),
    lastSeen: finiteOr(candidate.lastSeen, 0),
  }
}

function projectScreen(screen) {
  const source = asObject(screen)
  if (!source) return null
  return {
    on: source.on === true,
    mode: String(source.mode ?? ''),
    lastFrameAt: finiteOr(source.lastFrameAt, 0),
    lastError: String(source.lastError ?? ''),
  }
}

/**
 * 构造 §4.2 DeskState。
 *
 * @param {{
 *   hostCua?: object | null,
 *   visual?: object | null,
 *   displays?: object[] | null,
 *   screen?: object | null,
 *   tasks?: object[] | null,
 * }} [input]
 */
export function buildDeskState(input = {}) {
  const args = asObject(input) ?? {}
  const hostCua = asObject(args.hostCua) ?? {}
  const visual = asObject(args.visual) ?? {}
  const displays = Array.isArray(args.displays) ? args.displays : []
  const policy = appPolicy(hostCua)

  const displayEntry = resolveDisplay(hostCua, displays)
  const display = projectDisplay(displayEntry)

  const rawTargets = (Array.isArray(visual.targets) ? visual.targets : []).filter((item) => asObject(item))
  const targetRows = rawTargets
    .map((raw) => ({
      raw,
      managed: displayEntry ? isInsideDisplay(raw.bounds, displayEntry) : false,
    }))
    .filter((row) => (displayEntry ? row.managed : true))
    .sort((left, right) => stampOf(right.raw) - stampOf(left.raw))

  const windows = targetRows
    .slice(0, WINDOW_LIMIT)
    .map((row) => projectWindow(row.raw, row.managed, policy))

  const rawCandidates = (Array.isArray(visual.candidates) ? visual.candidates : [])
    .filter((item) => asObject(item))
  const candidates = rawCandidates.map((item) => projectCandidate(item, policy))

  const managed = typeof hostCua.managed === 'boolean'
    ? hostCua.managed
    : hostCua.mode === 'managed'

  const leaseSource = asObject(hostCua.lease)
  const remainingMs = Math.max(0, finiteOr(leaseSource?.remainingMs ?? hostCua.remainingMs, 0))

  const sessionSource = asObject(hostCua.session)
  const session = sessionSource
    ? { id: String(sessionSource.id ?? ''), title: String(sessionSource.title ?? '') }
    : null

  return {
    ok: true,
    profile: typeof hostCua.profile === 'string' && hostCua.profile ? hostCua.profile : null,
    managed,
    backend: typeof hostCua.backend === 'string' && hostCua.backend ? hostCua.backend : null,
    session,
    lease: { remainingMs },
    display,
    frontmost: projectFrontmost(hostCua, targetRows, policy),
    windows,
    candidates,
    tasks: Array.isArray(args.tasks) ? args.tasks : [],
    pilot: hostCua.pilot ?? null,
    screen: projectScreen(args.screen),
    wake: hostCua.wake ?? null,
  }
}
