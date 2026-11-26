/**
 * targets.js —— target identity, window normalization and allow/deny filtering.
 *
 * `list_windows` is the only window source in v1. Window titles and app names
 * are opaque data from the host: they are compared as strings and never
 * interpreted as instructions.
 *
 * Allow-list semantics follow the spec (§7.1): deny wins over allow, matching
 * is case-insensitive, a trailing `.exe` is ignored, and an empty/missing
 * allow list means nothing is allowed (default deny).
 */

import { GuiError } from './errors.js'

/** Strip case and a trailing `.exe` so `Code.exe` matches `code`. */
function normalizeAppName(value) {
  return String(value ?? '').trim().toLowerCase().replace(/\.exe$/, '')
}

function matchesApp(app, list) {
  if (!Array.isArray(list)) return false
  const needle = normalizeAppName(app)
  if (!needle) return false
  return list.some((entry) => normalizeAppName(entry) === needle)
}

/**
 * Deny wins over allow; a missing allow list denies everything.
 * @param {string} app
 * @param {{ allow?: string[], deny?: string[] }} [policy]
 */
function appAllowed(app, { allow, deny } = {}) {
  if (matchesApp(app, deny)) return false
  return matchesApp(app, allow)
}

function isMissingPart(value) {
  return value === undefined || value === null || value === ''
}

function requiredPart(value, field) {
  if (isMissingPart(value)) {
    throw new GuiError('CAPTURE_INVALID', `target is missing ${field}`)
  }
  return value
}

function toInt(value) {
  const num = Number(value)
  return Number.isFinite(num) ? Math.round(num) : 0
}

function normalizeBounds(raw) {
  return {
    x: toInt(raw?.x),
    y: toInt(raw?.y),
    width: Math.max(0, toInt(raw?.width)),
    height: Math.max(0, toInt(raw?.height)),
  }
}

/**
 * Give a target a stable wire identity.
 *
 * Tabs are keyed by `targetId:tabId` only. The browser pid is caller-supplied
 * metadata and must not be able to split one tab into two lock/claim identities.
 *
 * @param {{kind:'window',pid:number,windowId:number|string}
 *   | {kind:'tab',browserPid:number,targetId:string,tabId:string}
 *   | {kind:'display',id:string}} target
 * @returns {string} `w:<pid>:<windowId>`, `t:<targetId>:<tabId>` or `d:<id>`
 */
export function targetKey(target) {
  if (!target || typeof target !== 'object') {
    throw new GuiError('CAPTURE_INVALID', 'target is required')
  }
  switch (target.kind) {
    case 'window':
      return `w:${requiredPart(target.pid, 'pid')}:${requiredPart(target.windowId, 'windowId')}`
    case 'tab':
      return `t:${requiredPart(target.targetId, 'targetId')}:${requiredPart(target.tabId, 'tabId')}`
    case 'display':
      return `d:${requiredPart(target.id, 'id')}`
    default:
      throw new GuiError('CAPTURE_INVALID', `unknown target kind: ${String(target.kind)}`)
  }
}

/**
 * Map a raw `list_windows` entry to the internal window target shape.
 * @param {object} raw Driver window: `{ window_id, pid, app_name, title, bounds, is_on_screen, minimized }`
 */
export function normalizeWindow(raw = {}) {
  const win = raw ?? {}
  return {
    kind: 'window',
    pid: toInt(win.pid),
    windowId: win.window_id ?? win.windowId ?? win.id ?? '',
    app: String(win.app_name ?? win.app ?? ''),
    title: String(win.title ?? win.window_title ?? ''),
    bounds: normalizeBounds(win.bounds ?? win.frame),
    minimized: Boolean(win.minimized),
    onScreen: Boolean(win.is_on_screen ?? win.on_screen ?? win.onScreen),
  }
}

/**
 * Pull the window list out of an MCP tool result. The driver normally returns
 * `structuredContent.windows`; older/fake transports may return a bare array,
 * a `{ windows }` object, or a JSON text block.
 * @param {unknown} result
 * @returns {object[]}
 */
function windowsFromResult(result) {
  if (Array.isArray(result)) return result
  if (!result || typeof result !== 'object') return []

  const structured = result.structuredContent
  if (Array.isArray(structured)) return structured
  if (Array.isArray(structured?.windows)) return structured.windows
  if (Array.isArray(result.windows)) return result.windows

  const content = Array.isArray(result.content) ? result.content : []
  for (const block of content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    try {
      const parsed = JSON.parse(block.text)
      if (Array.isArray(parsed)) return parsed
      if (Array.isArray(parsed?.windows)) return parsed.windows
    } catch {
      // Not JSON (plain diagnostic text): nothing to extract.
    }
  }
  return []
}

/**
 * List allowed windows, newest listing from the driver each call.
 *
 * @param {{ call(tool:string, args?:object):Promise<unknown> }} driver
 * @param {{ allow?: string[], deny?: string[], app?: string, onScreen?: boolean }} [options]
 *   `app` is a case-insensitive substring filter; `onScreen` forwards as
 *   `on_screen_only`.
 * @returns {Promise<object[]>} normalized window targets
 */
export async function listWindowTargets(driver, { allow, deny, app, onScreen } = {}) {
  const result = await driver.call('list_windows', { on_screen_only: Boolean(onScreen) })
  const needle = typeof app === 'string' ? app.trim().toLowerCase() : ''
  const targets = []
  for (const raw of windowsFromResult(result)) {
    const target = normalizeWindow(raw)
    if (!appAllowed(target.app, { allow, deny })) continue
    if (needle && !target.app.toLowerCase().includes(needle)) continue
    targets.push(target)
  }
  return targets
}

/**
 * Re-list windows and resolve one exact `pid + windowId`.
 *
 * Off-screen/minimized windows are included so an already bound target stays
 * actionable. The window must also pass the allow/deny policy.
 *
 * @param {{ call(tool:string, args?:object):Promise<unknown> }} driver
 * @param {{kind:string,pid:number|string,windowId:number|string}} target
 * @param {{ allow?: string[], deny?: string[] }} [policy]
 * @returns {Promise<object>} normalized window target
 * @throws {GuiError} `CAPTURE_INVALID` for a non-window target,
 *   `TARGET_GONE` when no window matches, `APP_NOT_ALLOWED` when denied.
 */
export async function findWindowTarget(driver, target, { allow, deny } = {}) {
  if (!target || target.kind !== 'window') {
    throw new GuiError('CAPTURE_INVALID', 'findWindowTarget requires a window target')
  }
  if (isMissingPart(target.pid) || isMissingPart(target.windowId)) {
    throw new GuiError('CAPTURE_INVALID', 'window target requires both pid and windowId')
  }

  const result = await driver.call('list_windows', { on_screen_only: false })
  const wantedPid = String(target.pid)
  const wantedId = String(target.windowId)
  const raw = windowsFromResult(result).find((win) => {
    const windowId = win?.window_id ?? win?.windowId ?? win?.id
    return String(win?.pid) === wantedPid && String(windowId) === wantedId
  })

  if (!raw) throw new GuiError('TARGET_GONE', 'target window is gone')
  const normalized = normalizeWindow(raw)
  if (!appAllowed(normalized.app, { allow, deny })) {
    throw new GuiError('APP_NOT_ALLOWED', `app not allowed: ${normalized.app}`)
  }
  return normalized
}
