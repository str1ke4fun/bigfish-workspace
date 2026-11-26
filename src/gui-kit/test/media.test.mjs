import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMedia } from '../lib/media.js'

const HOUR = 3600_000
const PNG = Buffer.from('89504e470d0a1a0a', 'hex')

/** Per-test scratch dir; the test runner removes it afterwards. */
function makeBase(t) {
  const base = mkdtempSync(join(tmpdir(), 'gui-kit-media-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  return base
}

test('saveImage writes a 0600 file under a UTC date dir and resolve returns its path', async (t) => {
  const root = join(makeBase(t), 'media')
  const stamp = Date.UTC(2026, 10, 26, 23, 59, 0) // 2026-11-26 UTC
  const media = createMedia({ root, now: () => stamp })

  const saved = await media.saveImage(PNG, { prefix: 'shot', ext: 'png' })

  assert.match(saved.id, new RegExp(`^2026-11-26/shot-${stamp}-[0-9a-f]{8}\\.png$`))
  assert.equal(saved.bytes, PNG.length)
  assert.equal(saved.path, join(root, '2026-11-26', saved.id.split('/')[1]))
  assert.equal(media.resolve(saved.id), saved.path)
  assert.deepEqual(readFileSync(saved.path), PNG)
  assert.equal(statSync(saved.path).mode & 0o777, 0o600)
})

test('saveImage defaults prefix and ext', async (t) => {
  const media = createMedia({ root: join(makeBase(t), 'media'), now: () => 0 })
  const saved = await media.saveImage(PNG)
  assert.match(saved.id, /^1970-01-01\/img-0-[0-9a-f]{8}\.png$/)
})

test('saveImage floors a fractional clock into the id millisecond field', async (t) => {
  const media = createMedia({ root: join(makeBase(t), 'media'), now: () => 1700000000123.9 })
  const saved = await media.saveImage(PNG, { prefix: 'frac' })
  assert.match(saved.id, /^2023-11-14\/frac-1700000000123-[0-9a-f]{8}\.png$/)
})

test('saveImage sanitizes a traversal-looking prefix', async (t) => {
  const root = join(makeBase(t), 'media')
  const media = createMedia({ root, now: () => 0 })
  const saved = await media.saveImage(PNG, { prefix: '../evil' })
  assert.equal(saved.id.includes('..'), false)
  assert.equal(saved.id.startsWith('1970-01-01/'), true)
  assert.equal(media.resolve(saved.id).startsWith(join(root, '1970-01-01')), true)
})

test('saveImage rejects empty/non-buffer data and an unsafe ext', async (t) => {
  const media = createMedia({ root: join(makeBase(t), 'media') })
  await assert.rejects(() => media.saveImage(Buffer.alloc(0)), (e) => e.code === 'CAPTURE_INVALID')
  await assert.rejects(() => media.saveImage('not a buffer'), (e) => e.code === 'CAPTURE_INVALID')
  await assert.rejects(() => media.saveImage(PNG, { ext: '../png' }), (e) => e.code === 'CAPTURE_INVALID')
})

test('resolve rejects absolute paths and .. traversal', (t) => {
  const root = join(makeBase(t), 'media')
  const media = createMedia({ root })
  const bad = [
    '../x.png',
    '2026-11-26/../../x.png',
    '/etc/passwd',
    '..\\x.png',
    '2026-11-26/..',
    '',
    'a//b.png',
  ]
  for (const id of bad) {
    assert.throws(() => media.resolve(id), (e) => e.code === 'CAPTURE_INVALID', `id=${id}`)
  }

  // A well-formed id need not exist yet; it still resolves under the root.
  const id = '2026-11-26/shot-1-abcdef01.png'
  assert.equal(media.resolve(id), join(root, id))
})

test('sweep removes only files older than the cutoff under the media root', async (t) => {
  const base = makeBase(t)
  const root = join(base, 'media')
  const clock = Date.UTC(2026, 10, 26, 12, 0, 0)
  const media = createMedia({ root, now: () => clock })

  const old = await media.saveImage(Buffer.from('old'), { prefix: 'old' })
  const fresh = await media.saveImage(Buffer.from('fresh'), { prefix: 'fresh' })
  const outside = join(base, 'outside.png')
  writeFileSync(outside, 'outside')

  const oldAt = new Date(clock - 2 * HOUR)
  const freshAt = new Date(clock - 10 * 60 * 1000)
  utimesSync(old.path, oldAt, oldAt)
  utimesSync(fresh.path, freshAt, freshAt)
  utimesSync(outside, oldAt, oldAt)

  const result = await media.sweep(1)
  assert.deepEqual(result, { removed: 1, kept: 1 })
  assert.equal(existsSync(old.path), false)
  assert.equal(existsSync(fresh.path), true)
  assert.equal(existsSync(outside), true)

  // `null` must not collapse to a zero-hour horizon and delete everything.
  await assert.rejects(() => media.sweep(null), (e) => e.code === 'CAPTURE_INVALID')
  assert.equal(existsSync(fresh.path), true)
})

test('sweep skips symlinks under the media root', async (t) => {
  const base = makeBase(t)
  const root = join(base, 'media')
  const clock = Date.UTC(2026, 10, 26, 12, 0, 0)
  const media = createMedia({ root, now: () => clock })

  const fresh = await media.saveImage(Buffer.from('fresh'), { prefix: 'fresh' })
  const freshAt = new Date(clock - 10 * 60 * 1000)
  utimesSync(fresh.path, freshAt, freshAt)

  // A symlink pointing outside the root, with an old target. Following it
  // would either delete the symlink or the outside file; both are forbidden.
  const outside = join(base, 'outside.png')
  writeFileSync(outside, 'outside')
  const oldAt = new Date(clock - 2 * HOUR)
  utimesSync(outside, oldAt, oldAt)
  const link = join(root, 'link.png')
  symlinkSync(outside, link)

  const result = await media.sweep(1)
  assert.deepEqual(result, { removed: 0, kept: 2 })
  assert.equal(existsSync(link), true)
  assert.equal(existsSync(outside), true)
  assert.equal(existsSync(fresh.path), true)
})

test('sweep on a missing root is a no-op and rejects a negative horizon', async (t) => {
  const media = createMedia({ root: join(makeBase(t), 'absent'), now: () => 0 })
  assert.deepEqual(await media.sweep(1), { removed: 0, kept: 0 })
  await assert.rejects(() => media.sweep(-1), (e) => e.code === 'CAPTURE_INVALID')
})
