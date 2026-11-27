/**
 * desk-targets.js —— 把模糊选择器解析成一个具体窗口目标
 *
 * 设计（docs/superpowers/specs/2026-11-27-desk-profiles-design.md §4.3/§10）：
 * 解析顺序 `target.windowId`（可带 pid）→ `app`（大小写不敏感精确）→
 * `title`（大小写不敏感子串）→ `frontmost`。可选的 `display` 用与
 * DeskState 相同的「交集 ≥50%」规则过滤候选。
 *
 * 只做选择，不做策略：应用白名单/输入权限由后续 desk 工具拦截，这里不接收
 * `apps` 参数。纯函数，任何畸形输入都返回错误码而不是抛异常。
 */

import { isInsideDisplay, maskTitle } from './desk-state.js'

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function hasText(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function sameId(left, right) {
  if (left === null || left === undefined || right === null || right === undefined) return false
  return String(left) === String(right)
}

function cloneBounds(raw) {
  if (!raw || typeof raw !== 'object') return null
  const x = Number(raw.x)
  const y = Number(raw.y)
  const width = Number(raw.width)
  const height = Number(raw.height)
  if (![x, y, width, height].every((n) => Number.isFinite(n))) return null
  return { x, y, width, height }
}

/** 取显式 windowId；也接受直接传数字/字符串的宽松写法。 */
function explicitWindowId(target) {
  if (typeof target === 'number' || typeof target === 'string') {
    return String(target).trim() === '' ? undefined : target
  }
  const object = asObject(target)
  if (object && object.windowId !== undefined && object.windowId !== null) return object.windowId
  return undefined
}

function explicitPid(target) {
  const object = asObject(target)
  if (!object || object.pid === undefined || object.pid === null) return undefined
  return object.pid
}

function windowPool(visual, display) {
  const targets = (Array.isArray(visual?.targets) ? visual.targets : []).filter((item) => asObject(item))
  if (!asObject(display) || !asObject(display?.bounds)) return targets
  return targets.filter((target) => isInsideDisplay(target.bounds, display))
}

function toChoice(window) {
  return {
    windowId: window.windowId ?? null,
    pid: window.pid ?? null,
    app: String(window.app ?? ''),
    title: maskTitle(window.title, { detail: window.detail, app: window.app }),
    bounds: cloneBounds(window.bounds),
  }
}

function pick(matches, matchedBy) {
  if (matches.length === 0) return { code: 'TARGET_GONE' }
  if (matches.length === 1) return { target: { ...matches[0], matchedBy } }
  return { code: 'TARGET_AMBIGUOUS', choices: matches.slice(0, 8).map(toChoice) }
}

function resolve(options) {
  const visual = options.visual
  const pool = windowPool(visual, options.display)

  const windowId = explicitWindowId(options.target)
  if (windowId !== undefined) {
    const pid = explicitPid(options.target)
    const matches = pool.filter((window) => {
      if (!sameId(window.windowId, windowId)) return false
      if (pid === undefined) return true
      return sameId(window.pid, pid)
    })
    return pick(matches, 'windowId')
  }

  if (hasText(options.app)) {
    const wanted = options.app.trim().toLowerCase()
    const matches = pool.filter((window) => String(window.app ?? '').trim().toLowerCase() === wanted)
    return pick(matches, 'app')
  }

  if (hasText(options.title)) {
    const wanted = options.title.trim().toLowerCase()
    const matches = pool.filter((window) => String(window.title ?? '').toLowerCase().includes(wanted))
    return pick(matches, 'title')
  }

  const frontmost = asObject(options.frontmost)
  if (frontmost) {
    const fmId = frontmost.windowId
    if (fmId === undefined || fmId === null) return { code: 'TARGET_GONE' }
    const matched = pool.find((window) => sameId(window.windowId, fmId))
    // 视觉快照里没有该窗口时，hostCua 给的前台对象本身就是可用目标。
    return { target: { ...(matched ?? frontmost), matchedBy: 'frontmost' } }
  }

  return { code: 'TARGET_REQUIRED' }
}

/**
 * 解析一个窗口目标。
 *
 * @param {{
 *   visual?: object | null,
 *   target?: { windowId?: number|string, pid?: number|string } | number | string | null,
 *   app?: string,
 *   title?: string,
 *   frontmost?: object | null,
 *   display?: object | null,
 * }} [options]
 * @returns {{ target: object } | { code: string, choices?: object[] }}
 */
export function resolveTarget(options) {
  if (!asObject(options)) return { code: 'TARGET_REQUIRED' }
  try {
    return resolve(options)
  } catch {
    return { code: 'TARGET_GONE' }
  }
}
