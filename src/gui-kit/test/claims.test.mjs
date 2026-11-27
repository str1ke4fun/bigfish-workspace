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
const LEASE_ID = 'lse_claims_test'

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
    id: LEASE_ID,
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

/**
 * Driver whose first action call hangs until `finishFirst()` is called, so a
 * test can freeze one act call mid-driver. `firstStarted` resolves when that
 * call has been entered.
 */
function gatedDriver() {
  const calls = []
  let actionCount = 0
  let markFirstStarted
  const firstStarted = new Promise((resolve) => {
    markFirstStarted = resolve
  })
  let resolveFirst
  const firstAction = new Promise((resolve) => {
    resolveFirst = resolve
  })

  const driver = {
    calls,
    async call(tool, args = {}) {
      calls.push({ tool, args })
      if (tool === 'list_windows') {
        return { structuredContent: { windows: [CODE_WINDOW] } }
      }
      actionCount += 1
      if (actionCount === 1) {
        markFirstStarted()
        return firstAction
      }
      return { structuredContent: { ok: true, echoed: tool } }
    },
  }

  return {
    driver,
    calls,
    firstStarted,
    finishFirst(value = { structuredContent: { ok: true } }) {
      resolveFirst(value)
    },
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/* --------------------------------------------------------------- ownership */

test('second lease is busy; exclusive preempts', () => {
  const audit = fakeAudit()
  const c = createClaims({ now: () => 1, audit })

  const first = c.acquire('a', 'w:1:2')
  assert.equal(first.leaseId, 'a')
  assert.equal(first.key, 'w:1:2')
  assert.ok(Number.isSafeInteger(first.epoch) && first.epoch > 0)

  assert.throws(
    () => c.acquire('b', 'w:1:2'),
    (err) => err.code === 'TARGET_BUSY',
  )
  assert.equal(c.owner('w:1:2'), 'a')

  const preempted = c.acquire('b', 'w:1:2', { exclusive: true })
  assert.ok(preempted.epoch > first.epoch)
  assert.equal(c.owner('w:1:2'), 'b')
  assert.deepEqual(audit.entries, [
    { kind: 'claim', key: 'w:1:2', leaseId: 'a', action: 'acquire' },
    { kind: 'claim', key: 'w:1:2', leaseId: 'a', action: 'release' },
    {
      kind: 'claim',
      key: 'w:1:2',
      leaseId: 'b',
      previousLeaseId: 'a',
      action: 'preempt',
    },
  ])
})

test('exclusive cannot preempt another exclusive claim', () => {
  const c = createClaims({ now: () => 1 })
  assert.ok(c.acquire('a', 'w:1:2', { exclusive: true }))
  assert.throws(
    () => c.acquire('b', 'w:1:2', { exclusive: true }),
    (err) => err.code === 'TARGET_BUSY',
  )
  assert.equal(c.owner('w:1:2'), 'a')
})

test('same lease re-acquire keeps ownership and may upgrade to exclusive', () => {
  const audit = fakeAudit()
  const c = createClaims({ now: () => 1, audit })

  const first = c.acquire('a', 'w:1:2')
  const second = c.acquire('a', 'w:1:2')
  assert.equal(first.epoch, second.epoch)
  assert.ok(c.acquire('a', 'w:1:2', { exclusive: true }))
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

  const first = c.acquire('a', 'w:1:2', { exclusive: true })
  const second = c.acquire('a', 'w:1:2')
  assert.equal(first.epoch, second.epoch)

  // One in-flight action finishing does not drop the claim while another
  // same-lease action still holds a reference.
  assert.equal(c.release(first), 1)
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
  assert.equal(c.release(second), 1)
  assert.equal(c.owner('w:1:2'), null)
  assert.ok(c.acquire('b', 'w:1:2'))

  // Only the real acquire/release transitions are audited.
  assert.deepEqual(audit.entries, [
    { kind: 'claim', key: 'w:1:2', leaseId: 'a', action: 'acquire' },
    { kind: 'claim', key: 'w:1:2', leaseId: 'a', action: 'release' },
    { kind: 'claim', key: 'w:1:2', leaseId: 'b', action: 'acquire' },
  ])
})

test('stale release after preemption cannot free a newly acquired claim', () => {
  const c = createClaims({ now: () => 1 })

  // A action1 holds the target.
  const a1 = c.acquire('a', 'w:1:2')
  // B preempts it, then finishes and releases.
  const b = c.acquire('b', 'w:1:2', { exclusive: true })
  assert.equal(c.release(b), 1)
  assert.equal(c.owner('w:1:2'), null)

  // A action2 acquires a brand-new claim (new epoch).
  const a2 = c.acquire('a', 'w:1:2')
  assert.ok(a2.epoch > a1.epoch)

  // A action1's late finally must be a no-op, not delete A action2's claim.
  assert.equal(c.release(a1), 0)
  assert.equal(c.owner('w:1:2'), 'a')

  // And another lease stays busy while A action2 is still driving.
  assert.throws(
    () => c.acquire('c', 'w:1:2'),
    (err) => err.code === 'TARGET_BUSY',
  )

  // The live token still releases normally.
  assert.equal(c.release(a2), 1)
  assert.equal(c.owner('w:1:2'), null)
  assert.ok(c.acquire('c', 'w:1:2'))
})

test('releaseAll frees a refcounted claim regardless of its count', () => {
  const c = createClaims({ now: () => 1 })
  const first = c.acquire('a', 'w:1:2')
  c.acquire('a', 'w:1:2')
  c.acquire('a', 'w:1:2')

  assert.equal(c.releaseAll('a'), 1)
  assert.equal(c.owner('w:1:2'), null)
  assert.ok(c.acquire('b', 'w:1:2'))

  // An old token is stale after releaseAll + re-acquire.
  assert.equal(c.release(first), 0)
  assert.equal(c.owner('w:1:2'), 'b')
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

/* --------------------------------------------------------- persistent claims */

test('persistent input claim is idempotent and lists its mode', () => {
  const audit = fakeAudit()
  const c = createClaims({ now: () => 1, audit })

  const first = c.claim({ leaseId: 'a', target: TARGET, mode: 'input' })
  const second = c.claim({ leaseId: 'a', target: TARGET, mode: 'input' })

  assert.equal(first.ok, true)
  assert.equal(first.claim.key, KEY)
  assert.equal(first.claim.mode, 'input')
  assert.equal(first.claim.leaseId, 'a')
  assert.equal(second.claim.key, KEY)
  // Repeating the same claim is a no-op, not another reference.
  assert.deepEqual(c.list(), [
    { key: KEY, leaseId: 'a', exclusive: false, since: 1, mode: 'input' },
  ])
  assert.equal(c.owner(KEY), 'a')
  assert.equal(audit.entries.length, 1)
})

test('a foreign input claim is TARGET_BUSY; release frees it idempotently', () => {
  const c = createClaims({ now: () => 1 })
  c.claim({ leaseId: 'a', target: TARGET, mode: 'input' })

  assert.throws(
    () => c.claim({ leaseId: 'b', target: TARGET, mode: 'input' }),
    (err) => err.code === 'TARGET_BUSY',
  )
  assert.equal(c.owner(KEY), 'a')

  assert.deepEqual(c.release({ leaseId: 'a', target: TARGET }), { ok: true })
  assert.equal(c.owner(KEY), null)
  // Idempotent: releasing again is still ok.
  assert.deepEqual(c.release({ leaseId: 'a', target: TARGET }), { ok: true })
  assert.ok(c.claim({ leaseId: 'b', target: TARGET, mode: 'input' }))
})

test('observe claims coexist with each other and never block input', () => {
  const c = createClaims({ now: () => 1 })

  c.claim({ leaseId: 'a', target: TARGET, mode: 'observe' })
  c.claim({ leaseId: 'b', target: TARGET, mode: 'observe' })
  // Advisory claims do not own the target.
  assert.equal(c.owner(KEY), null)

  c.claim({ leaseId: 'c', target: TARGET, mode: 'input' })
  assert.equal(c.owner(KEY), 'c')

  // Input ownership does not prevent another lease from observing.
  c.claim({ leaseId: 'd', target: TARGET, mode: 'observe' })

  const modes = c.list()
  assert.equal(modes.filter((entry) => entry.mode === 'input').length, 1)
  assert.deepEqual(
    modes
      .filter((entry) => entry.mode === 'observe')
      .map((entry) => entry.leaseId)
      .sort(),
    ['a', 'b', 'd'],
  )
})

test('a persistent input claim blocks foreign actions but not the owner', () => {
  const c = createClaims({ now: () => 1 })
  c.claim({ leaseId: 'a', target: TARGET, mode: 'input' })

  assert.throws(() => c.acquire('b', KEY), (err) => err.code === 'TARGET_BUSY')
  assert.throws(
    () => c.acquire('b', KEY, { exclusive: true }),
    (err) => err.code === 'TARGET_BUSY',
  )

  // The owning lease can still drive the target; ending that action does not
  // drop the persistent claim.
  const token = c.acquire('a', KEY)
  assert.equal(c.release(token), 1)
  assert.equal(c.owner(KEY), 'a')

  // Only an explicit persistent release frees it.
  c.release({ leaseId: 'a', target: TARGET })
  assert.equal(c.owner(KEY), null)
  assert.ok(c.acquire('b', KEY))
})

test('releaseAll releases persistent and observe claims for one lease only', () => {
  const c = createClaims({ now: () => 1 })
  const other = { kind: 'window', pid: 2, windowId: 6 }

  c.claim({ leaseId: 'a', target: TARGET, mode: 'input' })
  c.claim({ leaseId: 'a', target: other, mode: 'observe' })
  c.claim({ leaseId: 'b', target: TARGET, mode: 'observe' })

  assert.equal(c.releaseAll('a'), 2)
  assert.equal(c.owner(KEY), null)
  assert.deepEqual(c.list(), [
    { key: KEY, leaseId: 'b', mode: 'observe', since: 1 },
  ])
  assert.equal(c.releaseAll('a'), 0)
})

test('persistent claim and release validate their arguments', () => {
  const c = createClaims({ now: () => 1 })
  c.claim({ leaseId: 'a', target: TARGET, mode: 'input' })

  // A foreign lease cannot release someone else's claim.
  assert.deepEqual(c.release({ leaseId: 'b', target: TARGET }), { ok: true })
  assert.equal(c.owner(KEY), 'a')

  for (const args of [
    undefined,
    null,
    {},
    { leaseId: 'a' },
    { leaseId: '', target: TARGET },
    { leaseId: 'a', target: null },
    { leaseId: 'a', target: { kind: 'nope' } },
  ]) {
    assert.throws(() => c.claim(args), (err) => err.code === 'BAD_ARGS')
  }
  assert.throws(
    () => c.claim({ leaseId: 'a', target: TARGET, mode: 'weird' }),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.throws(
    () => c.release({ leaseId: 'a', target: { kind: 'nope' } }),
    (err) => err.code === 'BAD_ARGS',
  )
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

test('release by token frees only that acquisition and rejects foreign tokens', () => {
  const c = createClaims({ now: () => 1 })
  const first = c.acquire('a', 'w:1:1')
  const second = c.acquire('a', 'w:1:2')

  assert.equal(c.release(first), 1)
  assert.equal(c.owner('w:1:1'), null)
  assert.equal(c.owner('w:1:2'), 'a')

  // Another lease can never release this claim, even with a matching epoch.
  assert.equal(c.release({ leaseId: 'b', key: second.key, epoch: second.epoch }), 0)
  assert.equal(c.owner('w:1:2'), 'a')

  // The legacy key form still works for administration (but is not
  // stale-safe because it carries no epoch).
  assert.equal(c.release('a', 'w:1:2'), 1)
  assert.equal(c.owner('w:1:2'), null)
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

  // Tokens are validated: missing/blank fields and a bad epoch are rejected.
  assert.throws(
    () => c.release({ leaseId: 'a', key: 'w:1:2' }),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.throws(
    () => c.release({ leaseId: 'a', key: '', epoch: 1 }),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.throws(
    () => c.release({ leaseId: 'a', key: 'w:1:2', epoch: 0 }),
    (err) => err.code === 'BAD_ARGS',
  )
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
  assert.ok(c.acquire('a', 'w:1:2'))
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
    { kind: 'claim', key: KEY, leaseId: LEASE_ID, action: 'acquire' },
    { kind: 'claim', key: KEY, leaseId: LEASE_ID, action: 'release' },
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
  const preempt = audit.entries.find(
    (entry) => entry.key === KEY && entry.action === 'preempt',
  )
  assert.equal(preempt.leaseId, LEASE_ID)
  assert.equal(preempt.previousLeaseId, 'other-lease')
  // The evicted owner's claim also gets a release entry.
  assert.ok(
    audit.entries.some(
      (entry) => entry.key === KEY
        && entry.leaseId === 'other-lease'
        && entry.action === 'release',
    ),
  )
  assert.equal(claims.owner(KEY), null)
})

test('two same-lease actions keep the claim until both finallys run', async () => {
  const claims = createClaims({ now: () => 1 })
  const gate = gatedDriver()

  // action1 parks inside the driver.
  const first = click({
    driver: gate.driver,
    lease: lease(),
    target: TARGET,
    ref: 's1:2',
    claims,
  })
  await gate.firstStarted
  assert.equal(claims.owner(KEY), LEASE_ID)

  // action2 runs to completion while action1 is still in flight.
  const second = click({
    driver: gate.driver,
    lease: lease(),
    target: TARGET,
    ref: 's1:2',
    claims,
  })
  await second
  assert.equal(claims.owner(KEY), LEASE_ID)

  // Another lease must stay busy until action1's finally runs.
  await assert.rejects(
    () => click({
      driver: fakeDriver(),
      lease: lease({ id: 'lse_other' }),
      target: TARGET,
      ref: 's1:2',
      claims,
    }),
    (err) => err.code === 'TARGET_BUSY',
  )

  gate.finishFirst()
  await first
  assert.equal(claims.owner(KEY), null)
  assert.equal(gate.calls.filter((call) => call.tool === 'click').length, 2)
})

test('act rejects a malformed claims dependency before the driver', async () => {
  const driver = fakeDriver()
  await assert.rejects(
    () => click({ driver, lease: lease(), target: TARGET, ref: 's1:2', claims: {} }),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.equal(driver.calls.length, 0)
})
