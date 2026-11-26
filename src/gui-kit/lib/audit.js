/**
 * audit.js —— 只追加的审计日志。
 *
 * 路径固定为 `createPaths(root).auditDir/YYYY-MM-DD.jsonl`，默认 root 是
 * `~/.gui-kit`，因此落在 `~/.gui-kit/audit/`。每次 `write` 只追加一行 JSON，
 * 文件权限 0600；多次写入通过 promise 尾链串行化，不会交错出半行。
 *
 * 不记录内容：`text`、`value`（元素值）被整个丢弃，`token`/`secret`/
 * `cookie`/`password` 等键也被丢弃，Buffer/Uint8Array 只留 `[bytes:N]`。
 * 审计写失败只记一次日志，绝不把错误抛回调用方（spec §7.5）。
 */

import { appendFile, chmod, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { createPaths } from './config.js'
import { GuiError } from './errors.js'

// 内容类键：输入正文与元素值一律不落盘。
const CONTENT_KEYS = new Set(['text', 'value'])
// 凭据形态的键：任何层级出现都不落盘。
const SECRET_KEY_PATTERN = /secret|token|password|passwd|cookie|authorization|credential/i
const BLOB_KEYS = new Set(['base64', 'imagebytes'])

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function utcDate(ms) {
  return new Date(ms).toISOString().slice(0, 10)
}

function scrub(key, value, seen) {
  const lower = key.toLowerCase()
  if (CONTENT_KEYS.has(lower) || BLOB_KEYS.has(lower) || SECRET_KEY_PATTERN.test(lower)) {
    return undefined
  }
  return sanitize(value, seen)
}

/**
 * 深拷贝一个审计条目，同时剥掉内容与凭据字段。
 * 非 JSON 值（函数、symbol）变成 undefined；循环引用变成 `[circular]`。
 */
function sanitize(value, seen) {
  if (value === null) return null
  const type = typeof value

  if (type === 'string' || type === 'number' || type === 'boolean') return value
  if (type === 'bigint') return `${value}n`
  if (type === 'undefined' || type === 'function' || type === 'symbol') return undefined
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Uint8Array) return `[bytes:${value.length}]`
  if (type !== 'object') return undefined

  if (seen.has(value)) return '[circular]'
  seen.add(value)

  if (Array.isArray(value)) {
    return value.map((item) => sanitize(item, seen))
  }

  const out = {}
  for (const [key, child] of Object.entries(value)) {
    // SAFETY: scrub returns undefined for dropped or unserializable fields.
    const clean = scrub(key, child, seen)
    if (clean !== undefined) out[key] = clean
  }
  return out
}

/**
 * 创建审计写入器。
 *
 * @param {{
 *   root?: string,
 *   now?: () => number,
 *   log?: (message: string) => void,
 * }} [options]
 *   `root` 是 gui-kit 的根目录（不是 audit 目录本身），默认 `~/.gui-kit`。
 * @returns {{ write(entry: object): Promise<void> }}
 *   `write` 返回一个在本次追加完成后 resolve 的 promise；I/O 失败不会 reject。
 */
export function createAudit({ root, now = Date.now, log = () => {} } = {}) {
  if (root !== undefined && (typeof root !== 'string' || !root.trim())) {
    throw new TypeError('audit root must be a non-empty string')
  }
  if (typeof now !== 'function') throw new TypeError('audit now must be a function')
  if (typeof log !== 'function') throw new TypeError('audit log must be a function')

  const dir = createPaths(root).auditDir
  let tail = Promise.resolve()
  let loggedFailure = false

  function reportOnce(err) {
    if (loggedFailure) return
    loggedFailure = true
    try {
      log(`[gui-kit] audit write failed: ${String(err?.message ?? err).slice(0, 200)}`)
    } catch {
      // A broken logger must not poison the serialization tail.
    }
  }

  function buildLine(entry) {
    const clean = sanitize(entry, new WeakSet())
    const provided = Number(clean.at)
    // The writer owns `at`: an invalid explicit value is treated as absent so
    // the JSON line and the file name never disagree.
    delete clean.at
    let at = provided
    if (!Number.isFinite(at)) at = Number(now())
    if (!Number.isFinite(at)) {
      throw new GuiError('BAD_ARGS', 'audit clock returned a non-finite time')
    }
    return { at, file: join(dir, `${utcDate(at)}.jsonl`), line: `${JSON.stringify({ at, ...clean })}\n` }
  }

  function write(entry) {
    if (!isPlainObject(entry)) {
      throw new GuiError('BAD_ARGS', 'audit entry must be a plain object')
    }

    let built
    try {
      built = buildLine(entry)
    } catch (err) {
      reportOnce(err)
      return Promise.resolve()
    }

    const { file, line } = built
    tail = tail.then(async () => {
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await appendFile(file, line, { encoding: 'utf8', mode: 0o600 })
        // `mode` only applies when the file is created; enforce 0600 on reuse.
        await chmod(file, 0o600)
      } catch (err) {
        reportOnce(err)
      }
    })
    return tail
  }

  return { write }
}
