import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createService } from '../lib/service.js'
import { createCapabilities, isObserveForbiddenCapability } from '../lib/capabilities.js'
import { createClaims } from '../lib/claims.js'
import { createPaths } from '../lib/config.js'
import { createVisualStore } from '../lib/visual.js'
import { GuiError } from '../lib/errors.js'
import { createFrames } from '../lib/frames.js'
import { rememberWebTarget } from '../lib/web.js'
import { ownsTarget, releaseOwned } from '../lib/workspace.js'

const WINDOW = {
  window_id: 'w1',
  pid: 42,
  app_name: 'Code',
  title: 'editor',
  bounds: { x: 0, y: 0, width: 800, height: 600 },
  is_on_screen: true,
}

const TARGET = { kind: 'window', pid: 42, windowId: 'w1' }
// Launch creates a *new* window; identity is the pre/post diff, not the pid.
const LAUNCHED_WINDOW = { ...WINDOW, window_id: 'w2' }

const MANAGED = {
  mode: 'managed',
  apps: { allow: ['Code'] },
  input: { Code: 'allow' },
  // Frame-stream tests need an image-capable detail grant.
  defaultDetail: 'image',
}

/** A buffer carrying a real PNG signature and IHDR dimensions. */
function pngFixture(width = 640, height = 480) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const length = Buffer.alloc(4)
  length.writeUInt32BE(13, 0)
  const type = Buffer.from('IHDR', 'ascii')
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  return Buffer.concat([signature, length, type, header])
}

const FRAME_PNG = pngFixture(640, 480)

/** Injected timer double for real frame managers in service tests. */
function frameTimers() {
  const intervals = new Map()
  let nextId = 1
  return {
    get size() {
      return intervals.size
    },
    setInterval(fn, ms) {
      const id = nextId
      nextId += 1
      intervals.set(id, { fn, ms })
      return id
    },
    clearInterval(id) {
      intervals.delete(id)
    },
    tick() {
      for (const timer of [...intervals.values()]) timer.fn()
    },
  }
}

/** Build a real frame manager over the service's driver/media, fake timers. */
function frameManagerFactory(timers, holder) {
  return ({ driver, media, now }) => {
    holder.frames = createFrames({
      driver,
      media,
      now,
      setInterval: timers.setInterval,
      clearInterval: timers.clearInterval,
    })
    return holder.frames
  }
}

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'gui-kit-service-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/** Poll until `predicate()` is truthy (bounded, for async fs work). */
async function until(predicate, timeoutMs = 2000) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function fakeDriver({
  failStart = false,
  failCall = null,
  clickGate = null,
  onClick = null,
  startGate = null,
  launchResult = null,
  frameResult = null,
  listGate = null,
  onList = null,
} = {}) {
  let connected = false
  let launched = false
  const calls = []
  const driver = {
    calls,
    disposed: 0,
    async start() {
      if (failStart) throw new GuiError('DRIVER_NOT_FOUND', 'fake driver is missing')
      if (startGate) await startGate
      connected = true
      return driver.status()
    },
    async call(tool, args = {}) {
      calls.push({ tool, args })
      if (failCall && failCall(tool, args)) {
        throw new GuiError('DRIVER_EXIT', 'fake driver exited')
      }
      switch (tool) {
        case 'list_windows':
          if (onList) onList()
          if (listGate) await listGate
          return {
            structuredContent: {
              windows: launched ? [WINDOW, LAUNCHED_WINDOW] : [WINDOW],
            },
          }
        case 'launch_app':
          launched = true
          if (launchResult) return launchResult
          return {
            structuredContent: {
              pid: WINDOW.pid,
              name: args.name,
              active: false,
              windows: [LAUNCHED_WINDOW],
            },
          }
        case 'set_window_frame':
          if (frameResult) return frameResult
          return { structuredContent: { ok: true } }
        case 'get_window_state':
          return {
            content: args.include_screenshot
              ? [{ type: 'image', data: FRAME_PNG.toString('base64') }]
              : [],
            structuredContent: {
              elements: [],
              snapshot_id: 'snap-1',
              display: 'primary',
            },
          }
        case 'click':
          if (onClick) onClick()
          if (clickGate) await clickGate
          return { structuredContent: { ok: true } }
        default:
          return { structuredContent: { ok: true } }
      }
    },
    status() {
      return {
        connected,
        exe: 'fake-driver.exe',
        version: '9.9',
        pid: connected ? 123 : 0,
      }
    },
    dispose() {
      connected = false
      driver.disposed += 1
    },
  }
  return driver
}

test('managed lease starts the driver; revoke stops it', async (t) => {
  const root = tempRoot(t)
  const driver = fakeDriver()
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => driver,
  })
  t.after(() => svc.dispose())

  await svc.start()
  assert.equal(svc.status().driver, null)

  const { lease, secret } = await svc.mintLease({ actor: 'test', ...MANAGED })
  assert.equal(svc.status().driver.connected, true)

  const out = await svc.call('targets.list', {}, secret)
  assert.ok(Array.isArray(out))
  assert.equal(out.length, 1)
  assert.equal(out[0].kind, 'window')

  assert.equal(svc.revokeLease(lease.id), true)
  assert.equal(svc.status().driver, null)
  assert.equal(svc.status().leases.active, 0)
})

test('an observe lease cannot call input capabilities', async (t) => {
  const root = tempRoot(t)
  const driver = fakeDriver()
  const svc = createService({ root, config: { port: 0 }, driverFactory: () => driver })
  t.after(() => svc.dispose())

  const { secret } = await svc.mintLease({ mode: 'observe', apps: { allow: ['Code'] } })
  assert.equal(svc.status().driver.connected, true)

  await assert.rejects(
    () => svc.call('act.click', { target: TARGET, ref: '1' }, secret),
    (err) => err instanceof GuiError && err.code === 'MODE_DENIED',
  )
  // The mode gate fires before any driver traffic.
  assert.deepEqual(driver.calls, [])
})

test('an observe lease cannot call mutating capabilities', async (t) => {
  const root = tempRoot(t)
  const driver = fakeDriver()
  const svc = createService({ root, config: { port: 0 }, driverFactory: () => driver })
  t.after(() => svc.dispose())

  const { secret } = await svc.mintLease({
    mode: 'observe',
    apps: { allow: ['Code'] },
    web: { origins: ['https://app.example.com'] },
    displayScope: 'any',
  })

  const mutations = [
    'web.prepare',
    'web.navigate',
    'web.upload',
    'web.download',
    'web.dialog',
    'workspace.launch',
    'workspace.place',
    'workspace.focus',
    'workspace.browser',
    'record.start',
  ]
  for (const name of mutations) {
    await assert.rejects(
      () => svc.call(name, { target: TARGET }, secret),
      (err) => err instanceof GuiError && err.code === 'MODE_DENIED',
      name,
    )
  }
  assert.deepEqual(driver.calls, [], 'denial happens before any driver traffic')

  // Bind and read-only observation stay legal names under observe.
  for (const name of ['web.bind', 'web.state', 'web.snapshot', 'targets.list', 'observe.snapshot']) {
    assert.equal(isObserveForbiddenCapability(name), false, name)
  }
})

test('targets.list hides window titles below full detail', async (t) => {
  const root = tempRoot(t)
  const driver = fakeDriver()
  const svc = createService({ root, config: { port: 0 }, driverFactory: () => driver })
  t.after(() => svc.dispose())

  const structure = await svc.mintLease({
    mode: 'managed',
    apps: { allow: ['Code'] },
    defaultDetail: 'structure',
  })
  const hidden = await svc.call('targets.list', {}, structure.secret)
  assert.equal(hidden[0].title, '[标题已隐藏]')

  const full = await svc.mintLease({
    mode: 'managed',
    apps: { allow: ['Code'] },
    defaultDetail: 'full',
  })
  const shown = await svc.call('targets.list', {}, full.secret)
  assert.equal(shown[0].title, 'editor')
})

test('call with an unknown secret rejects LEASE_REQUIRED', async (t) => {
  const root = tempRoot(t)
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => fakeDriver(),
  })
  t.after(() => svc.dispose())

  await assert.rejects(
    () => svc.call('targets.list', {}, 'not-a-secret'),
    (err) => err instanceof GuiError && err.code === 'LEASE_REQUIRED',
  )
})

test('a driver that fails to start revokes the lease and leaves no driver', async (t) => {
  const root = tempRoot(t)
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => fakeDriver({ failStart: true }),
  })
  t.after(() => svc.dispose())

  await assert.rejects(
    () => svc.mintLease({ mode: 'managed' }),
    (err) => err instanceof GuiError && err.code === 'DRIVER_NOT_FOUND',
  )
  assert.equal(svc.status().leases.active, 0)
  assert.equal(svc.status().driver, null)
})

test('a driver failure during a call invalidates leases and clears the driver', async (t) => {
  const root = tempRoot(t)
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => fakeDriver({ failCall: (tool) => tool === 'click' }),
  })
  t.after(() => svc.dispose())

  const { secret } = await svc.mintLease(MANAGED)
  assert.equal(svc.status().leases.active, 1)

  await assert.rejects(
    () => svc.call('act.click', { target: TARGET, ref: '1' }, secret),
    (err) => err instanceof GuiError && err.code === 'DRIVER_EXIT',
  )
  assert.equal(svc.status().leases.active, 0)
  assert.equal(svc.status().driver, null)
})

test('revoking a lease releases its in-flight claims', async (t) => {
  const root = tempRoot(t)
  let releaseClick
  let clickStarted
  const started = new Promise((resolve) => { clickStarted = resolve })
  const gate = new Promise((resolve) => { releaseClick = resolve })
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => fakeDriver({ clickGate: gate, onClick: clickStarted }),
  })
  t.after(() => svc.dispose())

  const { lease, secret } = await svc.mintLease(MANAGED)

  const pending = svc.call('act.click', { target: TARGET, ref: '1' }, secret)
  await started
  assert.equal(svc.status().claims, 1)

  svc.revokeLease(lease.id)
  assert.equal(svc.status().claims, 0)
  assert.equal(svc.status().driver, null)
  releaseClick()
  await pending
})

test('lease expiry releases claims and stops the driver', async (t) => {
  const root = tempRoot(t)
  let releaseClick
  let clickStarted
  const started = new Promise((resolve) => { clickStarted = resolve })
  const gate = new Promise((resolve) => { releaseClick = resolve })
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => fakeDriver({ clickGate: gate, onClick: clickStarted }),
  })
  t.after(() => svc.dispose())

  const { secret } = await svc.mintLease({ ...MANAGED, ttlMs: 15 })

  const pending = svc.call('act.click', { target: TARGET, ref: '1' }, secret)
  await started
  await new Promise((resolve) => setTimeout(resolve, 40))

  assert.equal(svc.status().claims, 0)
  assert.equal(svc.status().leases.active, 0)
  assert.equal(svc.status().driver, null)
  releaseClick()
  await pending
})

test('targets.claim serializes input across leases and lease end frees it', async (t) => {
  const root = tempRoot(t)
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => fakeDriver(),
  })
  t.after(() => svc.dispose())

  const first = await svc.mintLease(MANAGED)
  const second = await svc.mintLease(MANAGED)

  const claimed = await svc.call('targets.claim', { target: TARGET, mode: 'input' }, first.secret)
  assert.equal(claimed.ok, true)
  assert.equal(claimed.claim.key, 'w:42:w1')
  assert.equal(claimed.claim.mode, 'input')
  assert.equal(claimed.claim.leaseId, first.lease.id)

  // A persistent claim is visible before any action: an input border.
  const visual = svc.visual()
  assert.equal(visual.targets.length, 1)
  assert.equal(visual.targets[0].mode, 'input')
  assert.equal(visual.targets[0].claimedBy, first.lease.id)

  await assert.rejects(
    () => svc.call('targets.claim', { target: TARGET, mode: 'input' }, second.secret),
    (err) => err instanceof GuiError && err.code === 'TARGET_BUSY',
  )

  // Revoking the owner releases the persistent claim on lease end.
  svc.revokeLease(first.lease.id)
  assert.equal(svc.status().claims, 0)
  const retaken = await svc.call(
    'targets.claim',
    { target: TARGET, mode: 'input' },
    second.secret,
  )
  assert.equal(retaken.claim.leaseId, second.lease.id)
})

test('targets.release frees a persistent claim and its input border', async (t) => {
  const root = tempRoot(t)
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => fakeDriver(),
  })
  t.after(() => svc.dispose())

  const { secret } = await svc.mintLease(MANAGED)
  await svc.call('targets.claim', { target: TARGET, mode: 'input' }, secret)
  assert.equal(svc.status().claims, 1)

  assert.deepEqual(await svc.call('targets.release', { target: TARGET }, secret), { ok: true })
  assert.equal(svc.status().claims, 0)
  assert.equal(svc.visual().targets.length, 0)

  // Releasing again is idempotent.
  assert.deepEqual(await svc.call('targets.release', { target: TARGET }, secret), { ok: true })
})

test('observe claims coexist; input claims require input:allow', async (t) => {
  const root = tempRoot(t)
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => fakeDriver(),
  })
  t.after(() => svc.dispose())

  const observer = await svc.mintLease({
    mode: 'managed',
    apps: { allow: ['Code'] },
    input: { Code: 'deny' },
  })
  const observed = await svc.call(
    'targets.claim',
    { target: TARGET, mode: 'observe' },
    observer.secret,
  )
  assert.equal(observed.claim.mode, 'observe')

  // The same lease cannot take input, but an observe claim does not stop a
  // lease that is allowed to input.
  await assert.rejects(
    () => svc.call('targets.claim', { target: TARGET, mode: 'input' }, observer.secret),
    (err) => err instanceof GuiError && err.code === 'INPUT_DENIED',
  )
  const owner = await svc.mintLease(MANAGED)
  await svc.call('targets.claim', { target: TARGET, mode: 'input' }, owner.secret)
  assert.equal(svc.status().claims, 2)

  // Releasing the observer's claim leaves the input claim alone.
  await svc.call('targets.release', { target: TARGET }, observer.secret)
  assert.equal(svc.status().claims, 1)

  await assert.rejects(
    () => svc.call('targets.claim', { target: TARGET, mode: 'weird' }, owner.secret),
    (err) => err instanceof GuiError && err.code === 'BAD_ARGS',
  )
})

test('targets.claim reports TARGET_GONE for a vanished window', async (t) => {
  const root = tempRoot(t)
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => fakeDriver(),
  })
  t.after(() => svc.dispose())

  const { secret } = await svc.mintLease(MANAGED)
  await assert.rejects(
    () => svc.call(
      'targets.claim',
      { target: { kind: 'window', pid: 42, windowId: 'gone' }, mode: 'input' },
      secret,
    ),
    (err) => err instanceof GuiError && err.code === 'TARGET_GONE',
  )
})

test('targets.dismiss is lease-scoped and reports missing candidates', async () => {
  const visual = createVisualStore({ now: () => 1_000 })
  visual.candidate({
    leaseId: 'lse_desk',
    target: { kind: 'window', pid: 7, windowId: 99 },
    app: 'notepad.exe',
    title: 'notes.txt',
    status: 'allowed',
  })
  const claims = createClaims({ now: () => 1_000 })
  const caps = createCapabilities({
    driver: fakeDriver(),
    claims,
    visual,
    now: () => 1_000,
  })
  const lease = { id: 'lse_desk', mode: 'managed', apps: { allow: ['Code'] } }
  const foreign = { id: 'lse_other', mode: 'managed', apps: { allow: ['Code'] } }

  // Another lease cannot dismiss this candidate.
  await assert.rejects(
    () => caps.get('targets.dismiss')({ windowId: 99 }, foreign),
    (err) => err instanceof GuiError && err.code === 'CANDIDATE_NOT_FOUND',
  )
  assert.equal(visual.snapshot().candidates.length, 1)

  const out = await caps.get('targets.dismiss')({ windowId: 99 }, lease)
  assert.deepEqual(out, { ok: true, dismissed: 1 })
  assert.equal(visual.snapshot().candidates.length, 0)
  assert.deepEqual(claims.list(), [])

  // Unknown/foreign candidates are CANDIDATE_NOT_FOUND (design §10).
  await assert.rejects(
    () => caps.get('targets.dismiss')({ window_id: 99 }, lease),
    (err) => err instanceof GuiError && err.code === 'CANDIDATE_NOT_FOUND',
  )
  await assert.rejects(
    () => caps.get('targets.dismiss')({}, lease),
    (err) => err instanceof GuiError && err.code === 'BAD_ARGS',
  )
})

test('an observe lease cannot dismiss candidates', async (t) => {
  const root = tempRoot(t)
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => fakeDriver(),
  })
  t.after(() => svc.dispose())

  const { secret } = await svc.mintLease({ mode: 'observe', apps: { allow: ['Code'] } })
  await assert.rejects(
    () => svc.call('targets.dismiss', { windowId: 99 }, secret),
    (err) => err instanceof GuiError && err.code === 'MODE_DENIED',
  )
})

test('a throwing visual store cannot fail a persistent claim', async () => {
  const claims = createClaims({ now: () => 1_000 })
  const caps = createCapabilities({
    driver: fakeDriver(),
    claims,
    visual: {
      observe() {
        throw new Error('visual disk full')
      },
    },
    now: () => 1_000,
  })
  const lease = {
    id: 'lse_desk',
    mode: 'managed',
    apps: { allow: ['Code'] },
    input: { Code: 'allow' },
  }

  const out = await caps.get('targets.claim')({ target: TARGET, mode: 'input' }, lease)
  assert.equal(out.ok, true)
  assert.equal(claims.owner('w:42:w1'), 'lse_desk')
})

test('a foreign blocked write cannot downgrade a persistent input border', async (t) => {
  const root = tempRoot(t)
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => fakeDriver(),
  })
  t.after(() => svc.dispose())

  const owner = await svc.mintLease(MANAGED)
  const other = await svc.mintLease(MANAGED)
  await svc.call('targets.claim', { target: TARGET, mode: 'input' }, owner.secret)

  // The other lease's action fails TARGET_BUSY and records a blocked border.
  await assert.rejects(
    () => svc.call('act.click', { target: TARGET, ref: '1' }, other.secret),
    (err) => err instanceof GuiError && err.code === 'TARGET_BUSY',
  )

  const target = svc.visual().targets.find((entry) => entry.windowId === 'w1')
  assert.equal(target.mode, 'input')
  assert.equal(target.claimedBy, owner.lease.id)
})

test('an observe claim cannot keep a stale input border alive', async (t) => {
  const root = tempRoot(t)
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => fakeDriver(),
  })
  t.after(() => svc.dispose())

  const { secret } = await svc.mintLease(MANAGED)
  // Create an input visual entry via a persistent claim, then release the
  // claim while an observe claim keeps the same key listed.
  await svc.call('targets.claim', { target: TARGET, mode: 'input' }, secret)
  await svc.call('targets.release', { target: TARGET }, secret)
  await svc.call('targets.claim', { target: TARGET, mode: 'observe' }, secret)

  assert.equal(svc.status().claims, 1)
  // service.visual() must build claimedKeys from input claims only.
  assert.equal(svc.visual().targets.length, 0)
})

test('observe claim release drops its border before the TTL', async (t) => {
  const root = tempRoot(t)
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => fakeDriver(),
  })
  t.after(() => svc.dispose())

  const { secret } = await svc.mintLease(MANAGED)
  await svc.call('targets.claim', { target: TARGET, mode: 'observe' }, secret)
  const observed = svc.visual().targets.find((entry) => entry.windowId === 'w1')
  assert.equal(observed.mode, 'observe')

  await svc.call('targets.release', { target: TARGET }, secret)
  assert.equal(svc.status().claims, 0)
  assert.equal(svc.visual().targets.length, 0)
})

test('lease expiry releases a persistent claim', async (t) => {
  const root = tempRoot(t)
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => fakeDriver(),
  })
  t.after(() => svc.dispose())

  const { secret } = await svc.mintLease({ ...MANAGED, ttlMs: 15 })
  await svc.call('targets.claim', { target: TARGET, mode: 'input' }, secret)
  assert.equal(svc.status().claims, 1)

  await new Promise((resolve) => setTimeout(resolve, 40))
  // Listing leases sweeps expiry and runs the end hook.
  assert.equal(svc.visual().leases.length, 0)
  assert.equal(svc.status().claims, 0)
})

test('a lease revoked while targets.claim resolves cannot orphan a claim', async (t) => {
  const root = tempRoot(t)
  let releaseList
  let listStarted
  const started = new Promise((resolve) => { listStarted = resolve })
  const gate = new Promise((resolve) => { releaseList = resolve })
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => fakeDriver({ listGate: gate, onList: listStarted }),
  })
  t.after(() => svc.dispose())

  const victim = await svc.mintLease(MANAGED)
  const survivor = await svc.mintLease(MANAGED)

  const pending = svc.call('targets.claim', { target: TARGET, mode: 'input' }, victim.secret)
  await started
  svc.revokeLease(victim.lease.id)
  releaseList()

  await assert.rejects(
    () => pending,
    (err) => err instanceof GuiError
      && (err.code === 'LEASE_REQUIRED' || err.code === 'LEASE_EXPIRED'),
  )
  assert.equal(svc.status().claims, 0)

  // The target is not permanently blocked for the live lease.
  const claimed = await svc.call(
    'targets.claim',
    { target: TARGET, mode: 'input' },
    survivor.secret,
  )
  assert.equal(claimed.claim.leaseId, survivor.lease.id)
})

test('setDriver validates the executable path and stores it', async (t) => {
  const root = tempRoot(t)
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => fakeDriver(),
  })
  t.after(() => svc.dispose())

  assert.throws(() => svc.setDriver(''), (err) => err.code === 'BAD_ARGS')
  assert.throws(() => svc.setDriver('cua-driver'), (err) => err.code === 'BAD_ARGS')
  assert.throws(
    () => svc.setDriver('C:\\tools\\cua-driver.txt'),
    (err) => err.code === 'BAD_ARGS',
  )

  const out = svc.setDriver('C:\\tools\\cua-driver.exe')
  assert.equal(out.exe, 'C:\\tools\\cua-driver.exe')
})

test('setDriver does not mutate the caller config object', async (t) => {
  const root = tempRoot(t)
  const config = { port: 0, driver: { exe: 'C:\\old\\cua-driver.exe' } }
  const svc = createService({ root, config, driverFactory: () => fakeDriver() })
  t.after(() => svc.dispose())

  svc.setDriver('C:\\new\\cua-driver.exe')
  assert.equal(config.driver.exe, 'C:\\old\\cua-driver.exe')
})

test('createCapabilities registers exactly the registered names', () => {
  const map = createCapabilities({
    driver: fakeDriver(),
    media: { saveImage: async () => ({ path: 'x' }) },
    leases: {},
    claims: {},
    now: Date.now,
  })
  assert.deepEqual([...map.keys()].sort(), [
    'act.click',
    'act.drag',
    'act.key',
    'act.menu',
    'act.scroll',
    'act.set_value',
    'act.type',
    'display.snapshot',
    'frames.next',
    'frames.start',
    'frames.stop',
    'observe.diff',
    'observe.find',
    'observe.snapshot',
    'observe.verify',
    'record.start',
    'record.stop',
    'session.end',
    'session.start',
    'targets.claim',
    'targets.dismiss',
    'targets.list',
    'targets.release',
    'web.bind',
    'web.click',
    'web.dialog',
    'web.download',
    'web.navigate',
    'web.prepare',
    'web.select',
    'web.snapshot',
    'web.state',
    'web.type',
    'web.upload',
    'workspace.browser',
    'workspace.close',
    'workspace.focus',
    'workspace.launch',
    'workspace.place',
  ])
})

test('revoking a lease releases its workspace ownership', async (t) => {
  const root = tempRoot(t)
  const driver = fakeDriver()
  const svc = createService({ root, config: { port: 0 }, driverFactory: () => driver })
  t.after(() => svc.dispose())

  const { lease, secret } = await svc.mintLease(MANAGED)
  const out = await svc.call('workspace.launch', { app: 'Code' }, secret)
  assert.equal(ownsTarget(lease.id, out.target), true)

  assert.equal(svc.revokeLease(lease.id), true)
  assert.equal(ownsTarget(lease.id, out.target), false)
  assert.equal(releaseOwned(lease.id), false)
})

test('disposing the service releases workspace ownership', async (t) => {
  const root = tempRoot(t)
  const driver = fakeDriver()
  const svc = createService({ root, config: { port: 0 }, driverFactory: () => driver })
  t.after(() => svc.dispose())

  const { lease, secret } = await svc.mintLease(MANAGED)
  const out = await svc.call('workspace.launch', { app: 'Code' }, secret)
  assert.equal(ownsTarget(lease.id, out.target), true)

  svc.dispose()
  assert.equal(ownsTarget(lease.id, out.target), false)
})

test('lease end and dispose end the browser sessions owned by the lease', async (t) => {
  const root = tempRoot(t)
  const driver = fakeDriver()
  const svc = createService({ root, config: { port: 0 }, driverFactory: () => driver })
  t.after(() => svc.dispose())

  const first = await svc.mintLease(MANAGED)
  rememberWebTarget(
    first.lease,
    { kind: 'tab', browserPid: 42, targetId: 'T-end', tabId: 'tab-end' },
    'Code',
    '',
    'web-end-session',
  )
  assert.equal(svc.revokeLease(first.lease.id), true)
  assert.equal(
    driver.calls.some(
      (call) => call.tool === 'end_session' && call.args.session === 'web-end-session',
    ),
    true,
    'revoking a lease ends its browser session',
  )

  const second = await svc.mintLease(MANAGED)
  rememberWebTarget(
    second.lease,
    { kind: 'tab', browserPid: 42, targetId: 'T-dispose', tabId: 'tab-dispose' },
    'Code',
    '',
    'web-dispose-session',
  )
  svc.dispose()
  assert.equal(
    driver.calls.some(
      (call) => call.tool === 'end_session' && call.args.session === 'web-dispose-session',
    ),
    true,
    'disposing the service ends its browser sessions',
  )
})

test('a workspace launch timeout does not invalidate leases', async (t) => {
  const root = tempRoot(t)
  const driver = fakeDriver({
    launchResult: { isError: true, structuredContent: { error_code: 'launch_timeout' } },
  })
  const svc = createService({ root, config: { port: 0 }, driverFactory: () => driver })
  t.after(() => svc.dispose())

  const { secret } = await svc.mintLease(MANAGED)
  await assert.rejects(
    () => svc.call('workspace.launch', { app: 'Code' }, secret),
    (err) => err instanceof GuiError && err.code === 'WEB_NOT_READY',
  )
  assert.equal(svc.status().leases.active, 1)
  assert.equal(svc.status().driver.connected, true)
})

test('a set_window_frame timeout does not invalidate leases', async (t) => {
  const root = tempRoot(t)
  const driver = fakeDriver({
    frameResult: { isError: true, structuredContent: { error_code: 'timeout' } },
  })
  const svc = createService({ root, config: { port: 0 }, driverFactory: () => driver })
  t.after(() => svc.dispose())

  const { secret } = await svc.mintLease(MANAGED)
  const out = await svc.call('workspace.launch', { app: 'Code' }, secret)
  await assert.rejects(
    () => svc.call('workspace.place', {
      target: out.target,
      x: 0,
      y: 0,
      width: 800,
      height: 600,
    }, secret),
    (err) => err instanceof GuiError && err.code === 'CAPTURE_INVALID',
  )
  assert.equal(svc.status().leases.active, 1)
  assert.equal(svc.status().driver.connected, true)
})

test('revoking a lease stops the recording it owns', async (t) => {
  const root = tempRoot(t)
  const driver = fakeDriver()
  const svc = createService({ root, config: { port: 0 }, driverFactory: () => driver })
  t.after(() => svc.dispose())

  const { lease, secret } = await svc.mintLease(MANAGED)
  await svc.call('record.start', { directory: process.cwd() }, secret)

  assert.equal(svc.revokeLease(lease.id), true)
  assert.equal(driver.calls.some((call) => call.tool === 'stop_recording'), true)
})

test('expiry releases workspace ownership and stops the recording', async (t) => {
  const root = tempRoot(t)
  let clock = 1000
  const driver = fakeDriver()
  const svc = createService({
    root,
    config: { port: 0 },
    now: () => clock,
    driverFactory: () => driver,
  })
  t.after(() => svc.dispose())

  const { lease, secret } = await svc.mintLease({ ...MANAGED, ttlMs: 1000 })
  const out = await svc.call('workspace.launch', { app: 'Code' }, secret)
  await svc.call('record.start', { directory: process.cwd() }, secret)
  assert.equal(ownsTarget(lease.id, out.target), true)

  clock += 1001
  svc.status()
  assert.equal(ownsTarget(lease.id, out.target), false)
  assert.equal(driver.calls.some((call) => call.tool === 'stop_recording'), true)
})

test('two simultaneous first leases share one driver start', async (t) => {
  const root = tempRoot(t)
  let releaseStart
  const startGate = new Promise((resolve) => { releaseStart = resolve })
  const drivers = []
  const factory = () => {
    const driver = fakeDriver({ startGate })
    drivers.push(driver)
    return driver
  }
  const svc = createService({ root, config: { port: 0 }, driverFactory: factory })
  t.after(() => svc.dispose())

  const first = svc.mintLease(MANAGED)
  const second = svc.mintLease(MANAGED)
  await tick()
  assert.equal(drivers.length, 1, 'single-flight must create one child')

  releaseStart()
  await Promise.all([first, second])
  assert.equal(drivers.length, 1)
  assert.equal(svc.status().driver.connected, true)
  assert.equal(svc.status().leases.active, 2)
  assert.equal(drivers[0].disposed, 0)
})

test('revoke during a driver start leaves no running child', async (t) => {
  const root = tempRoot(t)
  let releaseStart
  const startGate = new Promise((resolve) => { releaseStart = resolve })
  const driver = fakeDriver({ startGate })
  const svc = createService({ root, config: { port: 0 }, driverFactory: () => driver })
  t.after(() => svc.dispose())

  const pending = svc.mintLease(MANAGED)
  assert.ok(pending.lease?.id, 'mintLease exposes the public lease while starting')
  svc.revokeLease(pending.lease.id)
  releaseStart()

  await assert.rejects(pending, (err) => err instanceof GuiError && err.code === 'LEASE_REQUIRED')
  assert.equal(svc.status().leases.active, 0)
  assert.equal(svc.status().driver, null)
  assert.equal(driver.disposed, 1)
})

test('dispose during a driver start leaves no running child', async (t) => {
  const root = tempRoot(t)
  let releaseStart
  const startGate = new Promise((resolve) => { releaseStart = resolve })
  const driver = fakeDriver({ startGate })
  const svc = createService({ root, config: { port: 0 }, driverFactory: () => driver })

  const pending = svc.mintLease(MANAGED)
  svc.dispose()
  releaseStart()

  await assert.rejects(pending, (err) => err instanceof GuiError && err.code === 'DRIVER_EXIT')
  assert.equal(driver.disposed, 1)
})

test('lease expiry during a driver start installs no driver', async (t) => {
  const root = tempRoot(t)
  let releaseStart
  const startGate = new Promise((resolve) => { releaseStart = resolve })
  const driver = fakeDriver({ startGate })
  const svc = createService({ root, config: { port: 0 }, driverFactory: () => driver })
  t.after(() => svc.dispose())

  const pending = svc.mintLease({ ...MANAGED, ttlMs: 10 })
  await new Promise((resolve) => setTimeout(resolve, 30))
  releaseStart()

  await assert.rejects(pending, (err) => err instanceof GuiError && err.code === 'LEASE_EXPIRED')
  assert.equal(svc.status().driver, null)
  assert.equal(driver.disposed, 1)
})

test('two leases share one driver and release it only after the last', async (t) => {
  const root = tempRoot(t)
  const driver = fakeDriver()
  const svc = createService({ root, config: { port: 0 }, driverFactory: () => driver })
  t.after(() => svc.dispose())

  const first = await svc.mintLease(MANAGED)
  const second = await svc.mintLease(MANAGED)
  assert.equal(driver.disposed, 0)

  svc.revokeLease(first.lease.id)
  assert.equal(svc.status().driver.connected, true)
  assert.equal(driver.disposed, 0)

  svc.revokeLease(second.lease.id)
  assert.equal(svc.status().driver, null)
  assert.equal(driver.disposed, 1)
})

test('a queued action whose lease is revoked never reaches the driver', async (t) => {
  const root = tempRoot(t)
  let releaseClick
  let clickStarted
  const started = new Promise((resolve) => { clickStarted = resolve })
  const gate = new Promise((resolve) => { releaseClick = resolve })
  const driver = fakeDriver({ clickGate: gate, onClick: clickStarted })
  const svc = createService({ root, config: { port: 0 }, driverFactory: () => driver })
  t.after(() => svc.dispose())

  const owner = await svc.mintLease(MANAGED)
  const waiter = await svc.mintLease(MANAGED)

  const running = svc.call('act.click', { target: TARGET, ref: '1' }, owner.secret)
  await started

  // The second call queues on the same target lock synchronously.
  const queued = svc.call('act.click', { target: TARGET, ref: '2' }, waiter.secret)
  const callsBeforeRevoke = driver.calls.length
  svc.revokeLease(waiter.lease.id)

  releaseClick()
  await running
  await assert.rejects(
    queued,
    (err) => err instanceof GuiError && err.code === 'LEASE_REQUIRED',
  )
  assert.equal(driver.calls.length, callsBeforeRevoke, 'queued action must not call the driver')
  assert.equal(svc.status().leases.active, 1)
})

test('a child exit invalidates leases immediately through onExit', async (t) => {
  const root = tempRoot(t)
  let exitHook = null
  let connected = false
  const driver = {
    disposed: 0,
    async start() {
      connected = true
      return driver.status()
    },
    async call() {
      return { structuredContent: { windows: [WINDOW] } }
    },
    status() {
      return { connected, exe: 'fake.exe', version: '1', pid: connected ? 7 : 0 }
    },
    dispose() {
      connected = false
      driver.disposed += 1
    },
    exit(error) {
      connected = false
      exitHook?.(error)
    },
  }
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: ({ onExit }) => {
      exitHook = onExit
      return driver
    },
  })
  t.after(() => svc.dispose())

  const { secret } = await svc.mintLease(MANAGED)
  assert.equal(svc.status().leases.active, 1)

  driver.exit(new Error('child crashed'))
  assert.equal(svc.status().leases.active, 0, 'exit must invalidate leases without another call')
  assert.equal(svc.status().driver, null)

  await assert.rejects(
    () => svc.call('targets.list', {}, secret),
    (err) => err instanceof GuiError && err.code === 'LEASE_REQUIRED',
  )
})

test('revoking a lease stops its frame streams and leaves no timer', async (t) => {
  const root = tempRoot(t)
  const driver = fakeDriver()
  const timers = frameTimers()
  const holder = {}
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => driver,
    framesFactory: frameManagerFactory(timers, holder),
  })
  t.after(() => svc.dispose())

  const { lease, secret } = await svc.mintLease(MANAGED)
  const { framesId } = await svc.call('frames.start', { target: TARGET }, secret)
  assert.equal(timers.size, 1)
  assert.equal(svc.status().frames, 1)

  timers.tick()
  assert.equal((await svc.call('frames.next', { framesId }, secret)).seq, 1)
  const captures = driver.calls.filter((call) => call.tool === 'get_window_state').length
  assert.equal(captures, 1)

  svc.revokeLease(lease.id)
  assert.equal(timers.size, 0, 'revoke must clear the lease\'s interval')
  assert.equal(holder.frames.list().length, 0)
  assert.equal(svc.status().frames, 0)

  // The lease is gone and the stream is forgotten: no further capture.
  await assert.rejects(
    () => svc.call('frames.next', { framesId }, secret),
    (err) => err.code === 'LEASE_REQUIRED',
  )
  timers.tick()
  assert.equal(
    driver.calls.filter((call) => call.tool === 'get_window_state').length,
    captures,
  )
})

test('lease expiry stops frame streams', async (t) => {
  const root = tempRoot(t)
  let clock = 1000
  const driver = fakeDriver()
  const timers = frameTimers()
  const holder = {}
  const svc = createService({
    root,
    config: { port: 0 },
    now: () => clock,
    driverFactory: () => driver,
    framesFactory: frameManagerFactory(timers, holder),
  })
  t.after(() => svc.dispose())

  const { secret } = await svc.mintLease({ ...MANAGED, ttlMs: 1000 })
  await svc.call('frames.start', { target: TARGET }, secret)
  assert.equal(timers.size, 1)

  clock += 1001
  svc.status()
  assert.equal(timers.size, 0)
  assert.equal(holder.frames.list().length, 0)
  assert.equal(svc.status().frames, 0)
  timers.tick()
  assert.equal(driver.calls.filter((call) => call.tool === 'get_window_state').length, 0)
})

test('a driver failure disposes frame streams before the driver goes away', async (t) => {
  const root = tempRoot(t)
  let failList = false
  const driver = fakeDriver({ failCall: () => failList })
  const timers = frameTimers()
  const holder = {}
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => driver,
    framesFactory: frameManagerFactory(timers, holder),
  })
  t.after(() => svc.dispose())

  const { secret } = await svc.mintLease(MANAGED)
  await svc.call('frames.start', { target: TARGET }, secret)
  assert.equal(timers.size, 1)
  const captures = driver.calls.filter((call) => call.tool === 'get_window_state').length

  failList = true
  await assert.rejects(
    () => svc.call('targets.list', {}, secret),
    (err) => err.code === 'DRIVER_EXIT',
  )
  assert.equal(timers.size, 0)
  assert.equal(holder.frames.list().length, 0)
  assert.equal(svc.status().frames, 0)
  timers.tick()
  assert.equal(
    driver.calls.filter((call) => call.tool === 'get_window_state').length,
    captures,
  )
})

test('setDriver and service dispose clear frame streams', async (t) => {
  const root = tempRoot(t)
  const timers = frameTimers()
  const holder = {}
  const svc = createService({
    root,
    config: { port: 0 },
    driverFactory: () => fakeDriver(),
    framesFactory: frameManagerFactory(timers, holder),
  })
  const { secret } = await svc.mintLease(MANAGED)
  await svc.call('frames.start', { target: TARGET }, secret)
  assert.equal(timers.size, 1)
  const first = holder.frames

  svc.setDriver('C:\\new\\cua-driver.exe')
  assert.equal(timers.size, 0)
  assert.equal(first.list().length, 0)
  await assert.rejects(() => first.next({ framesId: 'fr_gone' }), (e) => e.code === 'WATCH_NOT_FOUND')

  // A second driver instance owns a fresh manager; service dispose clears it.
  const second = await svc.mintLease(MANAGED)
  await svc.call('frames.start', { target: TARGET }, second.secret)
  assert.equal(timers.size, 1)
  svc.dispose()
  assert.equal(timers.size, 0)
  assert.equal(holder.frames.list().length, 0)
  assert.equal(svc.status().frames, 0)
  timers.tick()
})

test('media retention sweeps on start and on the sweep timer, then stops', async (t) => {
  const root = tempRoot(t)
  const timers = frameTimers()
  const svc = createService({
    root,
    config: { port: 0, media: { retentionHours: 24 } },
    driverFactory: () => fakeDriver(),
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    mediaSweepIntervalMs: 60_000,
  })
  t.after(() => svc.dispose())

  const mediaDir = createPaths(root).mediaDir
  mkdirSync(mediaDir, { recursive: true })
  const oldPath = join(mediaDir, 'old.png')
  const currentPath = join(mediaDir, 'current.png')
  writeFileSync(oldPath, 'old')
  writeFileSync(currentPath, 'current')
  const twoDaysAgo = (Date.now() - 48 * 3600_000) / 1000
  utimesSync(oldPath, twoDaysAgo, twoDaysAgo)

  await svc.start()
  assert.equal(timers.size, 1, 'start schedules one sweep timer')
  await until(() => !existsSync(oldPath))
  assert.equal(existsSync(currentPath), true, 'fresh media is kept')

  // The low-frequency timer sweeps again.
  const stalePath = join(mediaDir, 'stale.png')
  writeFileSync(stalePath, 'stale')
  utimesSync(stalePath, twoDaysAgo, twoDaysAgo)
  timers.tick()
  await until(() => !existsSync(stalePath))

  svc.dispose()
  assert.equal(timers.size, 0, 'dispose clears the sweep timer')
})

test('every call writes one content-free audit entry', async (t) => {
  const root = tempRoot(t)
  const driver = fakeDriver()
  const svc = createService({ root, config: { port: 0 }, driverFactory: () => driver })
  t.after(() => svc.dispose())

  const { secret } = await svc.mintLease(MANAGED)
  const typed = 'super-secret-typed-text'
  await svc.call('act.type', { target: TARGET, text: typed }, secret)
  await new Promise((resolve) => setTimeout(resolve, 30))

  const dir = createPaths(root).auditDir
  assert.ok(existsSync(dir), 'audit directory is written')
  const lines = readdirSync(dir)
    .map((name) => readFileSync(join(dir, name), 'utf8'))
    .join('')

  assert.match(lines, /"kind":"call"/)
  assert.match(lines, /"name":"act\.type"/)
  assert.match(lines, /"target":"w:42:w1"/)
  assert.ok(!lines.includes(typed), 'typed text must never reach the audit log')
  assert.ok(!lines.includes(secret), 'lease secrets must never reach the audit log')
  assert.ok(!JSON.stringify(svc.status()).includes(secret))
})
