import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createService } from '../lib/service.js'
import { createCapabilities } from '../lib/capabilities.js'
import { createPaths } from '../lib/config.js'
import { GuiError } from '../lib/errors.js'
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

const MANAGED = {
  mode: 'managed',
  apps: { allow: ['Code'] },
  input: { Code: 'allow' },
}

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'gui-kit-service-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function fakeDriver({
  failStart = false,
  failCall = null,
  clickGate = null,
  onClick = null,
  startGate = null,
  launchResult = null,
  frameResult = null,
} = {}) {
  let connected = false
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
          return { structuredContent: { windows: [WINDOW] } }
        case 'launch_app':
          if (launchResult) return launchResult
          return {
            structuredContent: {
              pid: WINDOW.pid,
              name: args.name,
              active: false,
              windows: [WINDOW],
            },
          }
        case 'set_window_frame':
          if (frameResult) return frameResult
          return { structuredContent: { ok: true } }
        case 'get_window_state':
          return {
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
    'targets.list',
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
