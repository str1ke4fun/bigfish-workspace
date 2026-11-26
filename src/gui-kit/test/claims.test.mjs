import test from 'node:test'
import assert from 'node:assert/strict'

import { click, typeText } from '../lib/act.js'
import { createClaims, withTargetLock } from '../lib/claims.js'

// `list_windows` shape from the real driver (see targets.test.mjs).
const CODE_WINDOW = {
  window_id: 5,
  pid: 2,
  app_name: 'Code.exe',
  title: 'claims.test.mjs — gui-kit',
  bounds: { x: 10, y: 20, width: 900, height: 700 },
  is_on_screen: true,
  minimized: false,
}

const TARGET = { kind: 'window', pid: 2, windowId: 5 }
const KEY = 'w:2:5'

function fakeAudit() {
  const entries = []
  return {
    entries,
    write(entry) {
      entries.push(entry)
    },
  }
}

/** Fresh lease per call so budget state cannot leak between tests. */
function lease(overrides = {}) {
  return {
    id: 'lse_claims_test',
    mode: 'managed',
    apps: { allow: ['Code.exe'], deny: [] },
    detail: {},
    defaultDetail: 'structure',
    input: {},
    defaultInput: 'allow',
    budget: { maxActions: 40, maxActionsPer10s: 8, maxTypedChars: 5000 },
    expiresAt: Date.now() + 3_600_000,
    ...overrides,
  }
}

function fakeDriver({ actionThrows } = {}) {
  const calls = []
  const driver = {
    calls,
    async call(tool, args = {}) {
      calls.push({ tool, args })
      if (tool === 'list_windows') {
        return { structuredContent: { windows: [CODE_WINDOW] } }
      }
      if (actionThrows) throw actionThrows
      return { structuredContent: { ok: true, echoed: tool } }
    },
  }
  return driver
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/* --------------------------------------------------------------- ownership */

test('second lease is busy; exclusive preempts', () => {
  const audit = fakeAudit()
  const c = createClaims({ now: () => 1, audit })

  assert.equal(c.acquire('a', 'w:1:2'), true)
  assert.throws(
    () => c.acquire('b', 'w:1:2'),
    (err) => err.code === 'TARGET_BUSY',
  )
  assert.equal(c.owner('w:1:2'), 'a')

  assert.equal(c.acquire('b', 'w:1:2', { exclusive: true }), true)
  assert.equal(c.owner('w:1:2'), 'b')
  assert.deepEqual(audit.entries, [
    { kind: 'claim', key: 'w:1:2', leaseId: 'a', action: 'acquire' },
    { kind: 'claim', key: 'w:1:2', leaseId: 'b', action: 'preempt' },
  ])
})

test('exclusive cannot preempt another exclusive claim', () => {
  const c = createClaims({ now: () => 1 })
  assert.equal(c.acquire('a', 'w:1:2', { exclusive: true }), true)
  assert.throws(
    () => c.acquire('b', 'w:1:2', { exclusive: true }),
    (err) => err.code === 'TARGET_BUSY',
  )
  assert.equal(c.owner('w:1:2'), 'a')
})

test('same lease re-acquire keeps ownership and may upgrade to exclusive', () => {
  const audit = fakeAudit()
  const c = createClaims({ now: () => 1, audit })

  assert.equal(c.acquire('a', 'w:1:2'), true)
  assert.equal(c.acquire('a', 'w:1:2'), true)
  assert.equal(c.acquire('a', 'w:1:2', { exclusive: true }), true)
  assert.equal(c.owner('w:1:2'), 'a')
  assert.equal(audit.entries.length, 1)

  // The upgrade is real: another exclusive lease can no longer take it.
  assert.throws(
    () => c.acquire('b', 'w:1:2', { exclusive: true }),
    (err) => err.code === 'TARGET_BUSY',
  )
})

test('same-lease acquires are refcounted until the last release', () => {
  const audit = fakeAudit()
  const c = createClaims({ now: () => 1, audit })

  c.acquire('a', 'w:1:2', { exclusive: true })
  c.acquire('a', 'w:1:2')

  // One in-flight action finishing does not drop the claim while another
  // same-lease action still holds a reference.
  assert.equal(c.release('a', 'w:1:2'), 1)
  assert.equal(c.owner('w:1:2'), 'a')
  assert.throws(
    () => c.acquire('b', 'w:1:2'),
    (err) => err.code === 'TARGET_BUSY',
  )
  assert.throws(
    () => c.acquire('b', 'w:1:2', { exclusive: true }),
    (err) => err.code === 'TARGET_BUSY',
  )

  // The last reference frees the claim; only then can another lease take it.
  assert.equal(c.release('a', 'w:1:2'), 1)
  assert.equal(c.owner('w:1:2'), null)
  assert.equal(c.acquire('b', 'w:1:2'), true)

  // Only the real acquire/release transitions are audited.
  assert.deepEqual(audit.entries, [
    { kind: 'claim', key: 'w:1:2', leaseId: 'a', action: 'acquire' },
    { kind: 'claim', key: 'w:1:2', leaseId: 'a', action: 'release' },
    { kind: 'claim', key: 'w:1:2', leaseId: 'b', action: 'acquire' },
  ])
})

test('releaseAll frees a refcounted claim regardless of its count', () => {
  const c = createClaims({ now: () => 1 })
  c.acquire('a', 'w:1:2')
  c.acquire('a', 'w:1:2')
  c.acquire('a', 'w:1:2')

  assert.equal(c.releaseAll('a'), 1)
  assert.equal(c.owner('w:1:2'), null)
  assert.equal(c.acquire('b', 'w:1:2'), true)
})

test('owner is null for unknown keys and after release', () => {
  const c = createClaims({ now: () => 1 })
  assert.equal(c.owner('w:9:9'), null)
  c.acquire('a', 'w:9:9')
  assert.equal(c.owner('w:9:9'), 'a')
  c.release('a')
  assert.equal(c.owner('w:9:9'), null)
})

test('list reports key, owner, exclusivity and acquire time', () => {
  let ms = 100
  const c = createClaims({ now: () => ms })
  c.acquire('a', 'w:1:2')
  ms = 200
  c.acquire('b', 't:7:abc:tab-1', { exclusive: true })

  assert.deepEqual(c.list(), [
    { key: 'w:1:2', leaseId: 'a', exclusive: false, since: 100 },
    { key: 't:7:abc:tab-1', leaseId: 'b', exclusive: true, since: 200 },
  ])
})

/* ---------------------------------------------------------------- releasing */

test('release frees only that lease and is idempotent', () => {
  const audit = fakeAudit()
  const c = createClaims({ now: () => 1, audit })

  c.acquire('a', 'w:1:1')
  c.acquire('a', 'w:1:2')
  c.acquire('b', 'w:1:3')

  assert.equal(c.release('a'), 2)
  assert.equal(c.owner('w:1:1'), null)
  assert.equal(c.owner('w:1:2'), null)
  assert.equal(c.owner('w:1:3'), 'b')

  // Idempotent: nothing left to free, nothing audited again.
  const audited = audit.entries.length
  assert.equal(c.release('a'), 0)
  assert.equal(audit.entries.length, audited)
})

test('release with a key frees only that key', () => {
  const c = createClaims({ now: () => 1 })
  c.acquire('a', 'w:1:1')
  c.acquire('a', 'w:1:2')

  assert.equal(c.release('a', 'w:1:1'), 1)
  assert.equal(c.owner('w:1:1'), null)
  assert.equal(c.owner('w:1:2'), 'a')

  // Another lease can never release this claim, even by naming its key.
  assert.equal(c.release('b', 'w:1:2'), 0)
  assert.equal(c.owner('w:1:2'), 'a')
})

test('releaseAll frees every key of one lease only', () => {
  const c = createClaims({ now: () => 1 })
  c.acquire('a', 'w:1:1')
  c.acquire('a', 'w:1:2')
  c.acquire('b', 'w:2:1')

  assert.equal(c.releaseAll('a'), 2)
  assert.deepEqual(c.list(), [{ key: 'w:2:1', leaseId: 'b', exclusive: false, since: 1 }])
  assert.equal(c.releaseAll('a'), 0)
})

/* ---------------------------------------------------------------- arguments */

test('claims reject malformed arguments as BAD_ARGS', () => {
  const c = createClaims({ now: () => 1 })

  for (const [leaseId, key] of [['', 'w:1:2'], ['a', ''], [undefined, 'w:1:2'], ['a', 7]]) {
    assert.throws(
      () => c.acquire(leaseId, key),
      (err) => err.code === 'BAD_ARGS',
      `${String(leaseId)} / ${String(key)}`,
    )
  }
  assert.throws(
    () => c.acquire('a', 'w:1:2', { exclusive: 'yes' }),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.throws(
    () => c.acquire('a', 'w:1:2', null),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.throws(() => c.owner(''), (err) => err.code === 'BAD_ARGS')
  assert.throws(() => c.release(''), (err) => err.code === 'BAD_ARGS')
})

test('a broken audit sink never breaks claims', () => {
  const c = createClaims({
    now: () => 1,
    audit: {
      write() {
        throw new Error('disk full')
      },
    },
  })
  assert.equal(c.acquire('a', 'w:1:2'), true)
  assert.equal(c.release('a'), 1)
})

/* ----------------------------------------------------------- serialization */

test('withTargetLock never overlaps calls on the same key', async () => {
  let active = 0
  let peak = 0
  const order = []

  const run = (tag) => withTargetLock(KEY, async () => {
    active += 1
    peak = Math.max(peak, active)
    order.push(`start:${tag}`)
    await delay(5)
    order.push(`end:${tag}`)
    active -= 1
  })

  await Promise.all([run('a'), run('b'), run('c')])
  assert.equal(peak, 1)
  assert.deepEqual(order, [
    'start:a', 'end:a',
    'start:b', 'end:b',
    'start:c', 'end:c',
  ])
})

test('withTargetLock allows different keys to run concurrently', async () => {
  let active = 0
  let peak = 0

  const run = (key) => withTargetLock(key, async () => {
    active += 1
    peak = Math.max(peak, active)
    await delay(10)
    active -= 1
  })

  await Promise.all([run('w:1:1'), run('w:1:2')])
  assert.equal(peak, 2)
})

test('a failed lock holder does not poison later calls', async () => {
  const first = withTargetLock(KEY, async () => {
    await delay(2)
    throw new Error('boom')
  })
  const second = withTargetLock(KEY, async () => 'after')

  await assert.rejects(first, /boom/)
  assert.equal(await second, 'after')

  // The key's chain is clean again.
  assert.equal(await withTargetLock(KEY, async () => 'fresh'), 'fresh')
})

test('withTargetLock rejects bad arguments', async () => {
  await assert.rejects(
    () => withTargetLock('', async () => {}),
    (err) => err.code === 'BAD_ARGS',
  )
  await assert.rejects(
    () => withTargetLock(KEY, 'not a function'),
    (err) => err.code === 'BAD_ARGS',
  )
})

/* ------------------------------------------------------------ act wiring */

test('act.click with a busy claim rejects TARGET_BUSY before any driver call', async () => {
  const claims = createClaims({ now: () => 1 })
  claims.acquire('other-lease', KEY)

  const driver = fakeDriver()
  await assert.rejects(
    () => click({ driver, lease: lease(), target: TARGET, ref: 's1:2', claims }),
    (err) => err.code === 'TARGET_BUSY',
  )
  assert.equal(driver.calls.length, 0)
  assert.equal(claims.owner(KEY), 'other-lease')
})

test('act acquires before sending and releases after success', async () => {
  const audit = fakeAudit()
  const claims = createClaims({ now: () => 1, audit })
  claims.acquire('other-lease', 'w:9:9')

  const driver = fakeDriver()
  const out = await click({ driver, lease: lease(), target: TARGET, ref: 's1:2', claims })

  assert.equal(out.delivery, 'background')
  assert.equal(claims.owner(KEY), null)
  // A different lease's claim is untouched.
  assert.equal(claims.owner('w:9:9'), 'other-lease')

  const mine = audit.entries.filter((entry) => entry.key === KEY)
  assert.deepEqual(mine, [
    { kind: 'claim', key: KEY, leaseId: 'lse_claims_test', action: 'acquire' },
    { kind: 'claim', key: KEY, leaseId: 'lse_claims_test', action: 'release' },
  ])
})

test('act releases the claim when the driver fails', async () => {
  const claims = createClaims({ now: () => 1 })
  const driver = fakeDriver({ actionThrows: new Error('pipe closed') })

  await assert.rejects(
    () => typeText({ driver, lease: lease(), target: TARGET, text: '你好', claims }),
    (err) => err.code === 'DRIVER_EXIT',
  )
  assert.equal(claims.owner(KEY), null)
})

test('an exclusive lease preempts a non-exclusive claim in act', async () => {
  const audit = fakeAudit()
  const claims = createClaims({ now: () => 1, audit })
  claims.acquire('other-lease', KEY)

  const driver = fakeDriver()
  const out = await click({
    driver,
    lease: lease({ mode: 'exclusive' }),
    target: TARGET,
    ref: 's1:2',
    claims,
  })

  assert.equal(out.delivery, 'background')
  assert.ok(
    audit.entries.some(
      (entry) => entry.key === KEY
        && entry.leaseId === 'lse_claims_test'
        && entry.action === 'preempt',
    ),
  )
  assert.equal(claims.owner(KEY), null)
})

test('act rejects a malformed claims dependency before the driver', async () => {
  const driver = fakeDriver()
  await assert.rejects(
    () => click({ driver, lease: lease(), target: TARGET, ref: 's1:2', claims: {} }),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.equal(driver.calls.length, 0)
})
