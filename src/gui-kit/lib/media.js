/**
 * media.js —— on-disk store for screenshots and frames.
 *
 * Files live under the configured media root as
 * `<UTC date>/<prefix>-<ms>-<8 hex>.<ext>`, are created mode 0600, and are
 * addressed by the same relative id. `resolve()` refuses absolute paths and
 * `..` traversal so a caller can never turn an id into a path outside the
 * media root.
 */

import { chmod, lstat, mkdir, readdir, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path'
import { randomBytes } from 'node:crypto'

import { GuiError } from './errors.js'

const HOUR_MS = 3600_000
const DEFAULT_PREFIX = 'img'
const DEFAULT_EXT = 'png'
const DEFAULT_RETENTION_HOURS = 24

function invalid(message) {
  throw new GuiError('CAPTURE_INVALID', message)
}

function utcDate(ms) {
  return new Date(ms).toISOString().slice(0, 10)
}

/** Keep filename components alphanumeric so ids stay predictable and safe. */
function safePrefix(prefix) {
  if (typeof prefix !== 'string' || !prefix.trim()) return DEFAULT_PREFIX
  const cleaned = prefix
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || DEFAULT_PREFIX
}

function safeExt(ext) {
  if (ext === undefined || ext === null || ext === '') return DEFAULT_EXT
  if (typeof ext !== 'string') invalid('image extension must be a string')
  const cleaned = ext.trim().replace(/^\.+/, '').toLowerCase()
  if (!/^[a-z0-9]{1,10}$/.test(cleaned)) invalid(`unsafe image extension: ${String(ext)}`)
  return cleaned
}

/**
 * Create the media store.
 *
 * @param {{ root: string, now?: () => number }} options
 *   `root` is the media directory itself (e.g. `createPaths(root).mediaDir`).
 * @returns {{
 *   saveImage(buffer: Buffer|Uint8Array, options?: { prefix?: string, ext?: string }):
 *     Promise<{ id: string, path: string, bytes: number }>,
 *   resolve(id: string): string,
 *   sweep(hours?: number): Promise<{ removed: number, kept: number }>,
 * }}
 */
export function createMedia({ root, now = Date.now } = {}) {
  if (typeof root !== 'string' || !root.trim()) {
    throw new TypeError('media root is required')
  }
  const rootAbs = resolvePath(root)
  const clock = typeof now === 'function' ? now : Date.now

  /** Resolve an id to an absolute path, refusing anything outside the root. */
  function resolveId(id) {
    if (typeof id !== 'string' || !id) invalid('media id is required')
    if (id.includes('\0') || id.includes('\\')) invalid(`unsafe media id: ${id}`)
    if (isAbsolute(id)) invalid(`absolute media id is not allowed: ${id}`)

    const parts = id.split('/')
    if (parts.some((part) => part === '' || part === '.' || part === '..')) {
      invalid(`media id escapes the media root: ${id}`)
    }

    const full = join(rootAbs, ...parts)
    const rel = relative(rootAbs, full)
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      invalid(`media id escapes the media root: ${id}`)
    }
    return full
  }

  /**
   * Write one image and return its id, absolute path and size.
   * @param {Buffer|Uint8Array} buffer
   * @param {{ prefix?: string, ext?: string }} [options]
   */
  async function saveImage(buffer, { prefix, ext } = {}) {
    const buf = Buffer.isBuffer(buffer)
      ? buffer
      : buffer instanceof Uint8Array
        ? Buffer.from(buffer)
        : null
    if (!buf || buf.length === 0) invalid('image buffer is empty')

    const rawStamp = Number(clock())
    if (!Number.isFinite(rawStamp)) invalid('media clock returned a non-finite time')
    // The id contract is `<ms>`; floor so a fractional clock cannot leak dots
    // into the filename.
    const stamp = Math.floor(rawStamp)

    const date = utcDate(stamp)
    const id = `${date}/${safePrefix(prefix)}-${stamp}-${randomBytes(4).toString('hex')}.${safeExt(ext)}`
    const path = resolveId(id)

    await mkdir(join(rootAbs, date), { recursive: true, mode: 0o700 })
    // 'wx' never clobbers an existing capture; random 8-hex suffixes keep
    // collisions effectively impossible within one millisecond.
    await writeFile(path, buf, { flag: 'wx', mode: 0o600 })
    await chmod(path, 0o600)
    return { id, path, bytes: buf.length }
  }

  /**
   * Delete files under the media root whose mtime is older than the horizon.
   * Symlinks are never followed or removed, so nothing outside the root can be
   * touched even if one appears there.
   * @param {number} [hours]
   */
  async function sweep(hours = DEFAULT_RETENTION_HOURS) {
    // `null` would otherwise become 0 via Number() and delete every capture;
    // only a real number (or the omitted default) is accepted.
    if (typeof hours !== 'number' || !Number.isFinite(hours) || hours < 0) {
      invalid('retention hours must be a non-negative number')
    }
    const horizon = hours
    const cutoff = Number(clock()) - horizon * HOUR_MS
    let removed = 0
    let kept = 0

    async function walk(dir) {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return
        throw err
      }

      for (const entry of entries) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) {
          await walk(path)
          continue
        }
        if (!entry.isFile()) {
          kept += 1
          continue
        }

        let stat
        try {
          stat = await lstat(path)
        } catch {
          kept += 1
          continue
        }
        if (!stat.isFile()) {
          kept += 1
        } else if (stat.mtimeMs < cutoff) {
          try {
            await unlink(path)
            removed += 1
          } catch {
            kept += 1
          }
        } else {
          kept += 1
        }
      }
    }

    await walk(rootAbs)
    return { removed, kept }
  }

  return { saveImage, resolve: resolveId, sweep }
}
