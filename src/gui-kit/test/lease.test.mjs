import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPaths } from '../lib/config.js'
import { createAudit } from '../lib/audit.js'
import { createLeaseStore } from '../lib/lease.js'
import { checkBudget, readBudget } from '../lib/policy.js'

/** Per-test scratch dir under the OS temp dir. */
function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'gui-kit-lease-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

/** Captures audit entries without touching the filesystem. */
function fakeAudit() {
  const entries = []
  return {
    entries,
    write(entry) {
      entries.push(entry)
    },
  }
}

test('secret is returned once, expires, and revokes', () => {
  let t = 1000
  const store = createLeaseStore({ now: () => t, audit: fakeAudit() })
  const { lease, secret } = store.create({ actor: 'test', mode: 'managed', ttlMs: 100 })
  assert.equal(lease.secret, undefined)
  assert.equal(store.verify(secret).id, lease.id)
  assert.equal(store.verify('wrong'), null)
  t += 101
  assert.equal(store.verify(secret), null)
  assert.equal(store.get(lease.id).revokedReason, 'expired')
})

test('create fills the spec defaults and keeps the secret out of every public view', () => {
  const store = createLeaseStore({ now: () => 1000 })
  const { lease, secret } = store.create({ actor: '  test  ', mode: 'managed' })

  assert.match(secret, /^[0-9a-f]{64}$/)
  assert.match(lease.id, /^lse_[0-9a-f]+$/)
  assert.equal(lease.secret, undefined)
  assert.equal(lease.hash, undefined)
  assert.equal(lease.actor, 'test')
  assert.equal(lease.mode, 'managed')
  assert.deepEqual(lease.apps, { allow: [], deny: [] })
  assert.deepEqual(lease.web, { origins: [] })
  assert.deepEqual(lease.detail, {})
  assert.equal(lease.defaultDetail, 'structure')
  assert.deepEqual(lease.input, {})
  assert.equal(lease.defaultInput, 'deny')
  assert.equal(lease.ttlMs, 900000)
  assert.deepEqual(lease.budget, {
    maxActions: 40,
    maxActionsPer10s: 8,
    maxTypedChars: 5000,
  })
  // Display capture is deny-by-default; consumers must opt in.
  assert.equal(lease.displayScope, 'none')
  assert.equal(lease.presence, false)
  assert.equal(lease.createdAt, 1000)
  assert.equal(lease.expiresAt, 901000)

  for (const view of [store.list(), store.status()]) {
    const raw = JSON.stringify(view)
    assert.equal(raw.includes(secret), false)
    assert.equal(raw.includes('hash'), false)
    assert.equal(raw.includes('secret'), false)
  }
})

test('ttlDefault is used when spec.ttlMs is absent', () => {
  const store = createLeaseStore({ now: () => 1000, ttlDefault: 50 })
  const { lease } = store.create({})
  assert.equal(lease.mode, 'managed')
  assert.equal(lease.ttlMs, 50)
  assert.equal(lease.expiresAt, 1050)
  // An explicit ttlMs still wins.
  assert.equal(store.create({ ttlMs: 7 }).lease.ttlMs, 7)
  assert.throws(() => createLeaseStore({ ttlDefault: 0 }), TypeError)
})

test('observe leases refuse any input grant with MODE_DENIED and store nothing', () => {
  let audits = 0
  const store = createLeaseStore({ now: () => 1, audit: { write: () => { audits += 1 } } })

  assert.throws(
    () => store.create({ mode: 'observe', input: { 'Code.exe': 'allow' } }),
    (e) => e.code === 'MODE_DENIED',
  )
  assert.throws(
    () => store.create({ mode: 'observe', defaultInput: 'allow' }),
    (e) => e.code === 'MODE_DENIED',
  )
  assert.equal(store.list().length, 0)
  assert.equal(audits, 0)

  // An explicit deny map is legal on an observe lease.
  const { lease } = store.create({ mode: 'observe', input: { 'Code.exe': 'deny' } })
  assert.equal(lease.mode, 'observe')
})

test('create validates the spec with BAD_ARGS before storing anything', () => {
  const store = createLeaseStore({ now: () => 1 })
  const cases = [
    null,
    { mode: 'root' },
    { mode: 'managed', ttlMs: 0 },
    { mode: 'managed', ttlMs: 'soon' },
    { mode: 'managed', actor: 42 },
    { mode: 'managed', apps: { allow: 'Code.exe' } },
    { mode: 'managed', apps: { deny: [1] } },
    { mode: 'managed', web: { origins: 'https://example.com' } },
    { mode: 'managed', web: { origins: [7] } },
    { mode: 'managed', defaultDetail: 'bogus' },
    { mode: 'managed', detail: { 'Code.exe': 'bogus' } },
    { mode: 'managed', defaultInput: 'bogus' },
    { mode: 'managed', input: { 'Code.exe': 'bogus' } },
    { mode: 'managed', budget: { maxActions: 0 } },
    { mode: 'managed', budget: { maxActionsPer10s: -1 } },
    { mode: 'managed', budget: { maxTypedChars: -1 } },
    { mode: 'managed', budget: { maxActions: 1.5 } },
    { mode: 'managed', displayScope: 5 },
    { mode: 'managed', presence: 'yes' },
  ]
  for (const spec of cases) {
    assert.throws(() => store.create(spec), (e) => e.code === 'BAD_ARGS', JSON.stringify(spec))
  }
  assert.equal(store.list().length, 0)
  // An empty spec is valid: mode defaults to managed, input still defaults to deny.
  assert.equal(store.create({}).lease.mode, 'managed')
})

test('revoke is idempotent and keeps the first reason', () => {
  const audit = fakeAudit()
  const store = createLeaseStore({ now: () => 1, audit })
  const { lease, secret } = store.create({ mode: 'managed' })

  assert.equal(store.revoke(lease.id, 'owner'), true)
  assert.equal(store.get(lease.id).revokedReason, 'owner')
  assert.equal(store.verify(secret), null)
  assert.equal(store.revoke(lease.id, 'second'), true)
  assert.equal(store.get(lease.id).revokedReason, 'owner')
  assert.equal(store.revoke('lse_missing', 'x'), false)

  assert.deepEqual(audit.entries.map((e) => e.event), ['lease.create', 'lease.revoke'])
  assert.equal(audit.entries[1].leaseId, lease.id)
  assert.equal(audit.entries[1].reason, 'owner')
})

test('expiry is recorded once on verify and on status sweeps', () => {
  let t = 100
  const audit = fakeAudit()
  const store = createLeaseStore({ now: () => t, audit })
  const a = store.create({ ttlMs: 10 })
  const b = store.create({ ttlMs: 1000 })

  t = 111
  assert.equal(store.verify(a.secret), null)
  assert.equal(store.get(a.lease.id).revokedReason, 'expired')
  assert.equal(store.verify(b.secret).id, b.lease.id)

  // get/verify already marked `a`; status must not emit a second expire entry.
  t = 1200
  const status = store.status()
  assert.equal(status.active, 0)
  assert.equal(status.total, 2)
  assert.ok(status.leases.every((lease) => lease.revokedReason === 'expired'))
  assert.equal(audit.entries.filter((e) => e.event === 'lease.expire').length, 2)
})

test('a failing audit never blocks lease creation or revocation', () => {
  const store = createLeaseStore({
    now: () => 1,
    audit: { write() { throw new Error('audit unavailable') } },
  })
  const { lease, secret } = store.create({})
  assert.equal(store.verify(secret).id, lease.id)
  assert.equal(store.revoke(lease.id, 'owner'), true)
})

test('dispose clears the store and fails closed', () => {
  const store = createLeaseStore({ now: () => 1 })
  const { lease, secret } = store.create({ ttlMs: 60000 })
  assert.equal(store.verify(secret).id, lease.id)

  store.dispose()

  assert.equal(store.verify(secret), null)
  assert.equal(store.get(lease.id), null)
  assert.equal(store.revoke(lease.id, 'late'), false)
  assert.deepEqual(store.list(), [])
  assert.deepEqual(store.status(), { active: 0, total: 0, leases: [] })
  assert.throws(() => store.create({}), (e) => e.code === 'BAD_ARGS')
  // Idempotent.
  store.dispose()
})

test('verify tolerates malformed secrets', () => {
  const store = createLeaseStore({ now: () => 1 })
  store.create({})
  for (const secret of [undefined, null, '', 42, {}, ['a']]) {
    assert.equal(store.verify(secret), null)
  }
})

test('audit appends one 0600 JSON line per call and never records content', async (t) => {
  const root = makeRoot(t)
  const at = Date.UTC(2026, 10, 26, 12, 0, 0)
  const audit = createAudit({ root, now: () => at })

  await audit.write({
    event: 'call',
    name: 'act.type',
    args: { text: 'sk-live-secret', ref: 's1:2' },
    value: 'element-value',
  })
  await audit.write({ event: 'call', name: 'observe.snapshot' })

  const file = join(createPaths(root).auditDir, '2026-11-26.jsonl')
  assert.equal(existsSync(file), true)
  assert.equal(statSync(file).mode & 0o777, 0o600)

  const raw = readFileSync(file, 'utf8')
  const lines = raw.trim().split('\n')
  assert.equal(lines.length, 2)

  const first = JSON.parse(lines[0])
  assert.equal(first.event, 'call')
  assert.equal(first.at, at)
  assert.deepEqual(first.args, { ref: 's1:2' })
  assert.equal('value' in first, false)
  assert.equal(raw.includes('sk-live-secret'), false)
  assert.equal(raw.includes('element-value'), false)
  assert.equal(raw.includes('"text"'), false)

  // The writer adds `at` when the entry has none.
  assert.equal(JSON.parse(lines[1]).at, at)
})

test('audit preserves an explicit at and serializes concurrent writes whole', async (t) => {
  const root = makeRoot(t)
  const clock = Date.UTC(2026, 10, 26, 1, 0, 0)
  const explicit = Date.UTC(2026, 10, 26, 2, 0, 0)
  const audit = createAudit({ root, now: () => clock })

  await audit.write({ event: 'explicit', at: explicit })
  await Promise.all(
    Array.from({ length: 20 }, (_, i) => audit.write({ event: 'seq', i })),
  )

  const dir = createPaths(root).auditDir
  const explicitLine = JSON.parse(readFileSync(join(dir, '2026-11-26.jsonl'), 'utf8').split('\n')[0])
  assert.equal(explicitLine.at, explicit)

  const lines = readFileSync(join(dir, '2026-11-26.jsonl'), 'utf8').trim().split('\n')
  assert.equal(lines.length, 21)
  const seq = lines.slice(1).map((line) => JSON.parse(line).i)
  assert.deepEqual(seq, [...Array(20).keys()])
  assert.equal(statSync(join(dir, '2026-11-26.jsonl')).mode & 0o777, 0o600)
})

test('audit logs the first write failure once and never rejects', async (t) => {
  const root = makeRoot(t)
  // A regular file at the root makes creating <root>/audit fail.
  const blocker = join(root, 'blocked')
  writeFileSync(blocker, 'not a directory')
  const logs = []
  const audit = createAudit({ root: blocker, now: () => 0, log: (msg) => logs.push(msg) })

  await assert.doesNotReject(() => audit.write({ event: 'one' }))
  await assert.doesNotReject(() => audit.write({ event: 'two' }))
  assert.equal(logs.length, 1)
})

test('lease.create and lease.revoke audit entries carry no secret or hash', () => {
  const audit = fakeAudit()
  const store = createLeaseStore({ now: () => 1, audit })
  const { lease, secret } = store.create({ actor: 'test', mode: 'managed' })
  store.revoke(lease.id, 'done')

  assert.deepEqual(audit.entries.map((entry) => entry.event), ['lease.create', 'lease.revoke'])
  const raw = JSON.stringify(audit.entries)
  assert.equal(raw.includes(secret), false)
  assert.equal(raw.includes('hash'), false)
  assert.equal(raw.includes('secret'), false)
  for (const entry of audit.entries) {
    assert.equal(Object.hasOwn(entry, 'secret'), false)
    assert.equal(Object.hasOwn(entry, 'hash'), false)
  }
})

test('mutating a public lease view cannot change store state', () => {
  const store = createLeaseStore({ now: () => 1 })
  const { secret } = store.create({
    mode: 'managed',
    apps: { allow: ['Code.exe'], deny: ['Weixin.exe'] },
    web: { origins: ['https://example.com'] },
    detail: { 'Code.exe': 'full' },
    input: { 'Code.exe': 'allow' },
    ttlMs: 60_000,
  })

  const view = store.verify(secret)
  view.mode = 'exclusive'
  view.apps.allow.push('Evil.exe')
  view.apps.deny.length = 0
  view.web.origins.push('https://evil.example')
  view.detail['Code.exe'] = 'none'
  view.input['Code.exe'] = 'deny'
  view.budget.maxActions = 9999
  view.revokedReason = 'tampered'
  view.expiresAt = 0

  const again = store.verify(secret)
  assert.equal(again.mode, 'managed')
  assert.deepEqual(again.apps, { allow: ['Code.exe'], deny: ['Weixin.exe'] })
  assert.deepEqual(again.web, { origins: ['https://example.com'] })
  assert.equal(again.detail['Code.exe'], 'full')
  assert.equal(again.input['Code.exe'], 'allow')
  assert.equal(again.budget.maxActions, 40)
  assert.equal(again.revokedReason, undefined)
  assert.equal(again.expiresAt, 60_001)

  // list()/status() snapshots are isolated too.
  const listed = store.list()[0]
  listed.apps.allow.length = 0
  listed.detail['Code.exe'] = 'none'
  assert.deepEqual(store.list()[0].apps.allow, ['Code.exe'])
  assert.equal(store.list()[0].detail['Code.exe'], 'full')
})

test('budget counters are shared across snapshots and pruned with the record', () => {
  let t = 1000
  const store = createLeaseStore({ now: () => t, pruneAfterMs: 100 })
  const { lease, secret } = store.create({ ttlMs: 10 })

  const first = store.verify(secret)
  assert.equal(checkBudget(first, 'click', t), true)
  assert.equal(readBudget(first).count, 1)
  // A later snapshot of the same lease sees the same counters.
  assert.equal(readBudget(store.get(lease.id)).count, 1)

  // At expiry the lease is marked, but remains visible during the grace period.
  t = 1110
  assert.equal(store.verify(secret), null)
  assert.equal(store.get(lease.id).revokedReason, 'expired')

  // Past the grace period the record and its counters are gone.
  t = 1211
  assert.deepEqual(store.list(), [])
  assert.equal(store.get(lease.id), null)
  assert.equal(store.status().total, 0)
  // No global by-id budget map survives: a fresh object reusing the id is empty.
  assert.deepEqual(readBudget({ id: lease.id }), { count: 0, typedChars: 0, window: 0 })

  assert.throws(() => createLeaseStore({ pruneAfterMs: -1 }), TypeError)
})

test('audit scrubs image payload keys while keeping a screenshot path', async (t) => {
  const root = makeRoot(t)
  const audit = createAudit({ root, now: () => 0 })
  const blob = 'BASE64BLOB'
  await audit.write({
    event: 'capture',
    image: { path: '/tmp/shot.png', data: blob, png: blob, jpeg: blob },
    data: blob,
    png: blob,
    jpeg: blob,
    jpg: blob,
    gif: blob,
    webp: blob,
    bmp: blob,
    imageBytes: blob,
    base64: blob,
    bytes: Buffer.from(blob),
  })

  const raw = readFileSync(join(createPaths(root).auditDir, '1970-01-01.jsonl'), 'utf8')
  assert.equal(raw.includes(blob), false)
  const line = JSON.parse(raw.trim())
  assert.equal(line.image.path, '/tmp/shot.png')
  assert.equal(line.bytes, `[bytes:${blob.length}]`)
  for (const key of ['data', 'png', 'jpeg', 'jpg', 'gif', 'webp', 'bmp', 'imageBytes', 'base64']) {
    assert.equal(Object.hasOwn(line, key), false, key)
  }
  assert.equal(Object.hasOwn(line.image, 'data'), false)
  assert.equal(Object.hasOwn(line.image, 'png'), false)
})

test('audit accepts only a real finite numeric at and ignores inherited values', async (t) => {
  const root = makeRoot(t)
  const clock = Date.UTC(2026, 10, 26, 12, 0, 0)
  const audit = createAudit({ root, now: () => clock })

  for (const at of [null, '', '1700000000000', [], {}, Number.NaN]) {
    await audit.write({ event: 'bad-at', at })
  }
  const protoEntry = JSON.parse('{"event":"proto","__proto__":{"at":123}}')
  await audit.write(protoEntry)

  const lines = readFileSync(join(createPaths(root).auditDir, '2026-11-26.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))

  assert.equal(lines.length, 7)
  for (const line of lines) assert.equal(line.at, clock)
  assert.equal(Object.hasOwn(lines[6], '__proto__'), false)
  // No prototype pollution leaked into ordinary objects.
  assert.equal({}.at, undefined)
})

test('audit logs build-time and I/O failures separately, once each', async (t) => {
  const root = makeRoot(t)
  const blocker = join(root, 'blocked')
  writeFileSync(blocker, 'not a directory')
  let clock = Number.NaN
  const logs = []
  const audit = createAudit({ root: blocker, now: () => clock, log: (msg) => logs.push(msg) })

  // Build failures (broken clock) are logged once, not per write.
  await audit.write({ event: 'build-1' })
  await audit.write({ event: 'build-2' })
  assert.equal(logs.length, 1)
  assert.match(logs[0], /build/)

  // A later I/O failure has its own budget of one log line.
  clock = 0
  await audit.write({ event: 'io-1' })
  await audit.write({ event: 'io-2' })
  assert.equal(logs.length, 2)
  assert.match(logs[1], /io/)
})
