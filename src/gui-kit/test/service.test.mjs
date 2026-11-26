import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createService } from '../lib/service.js'
import { createCapabilities } from '../lib/capabilities.js'
import { GuiError } from '../lib/errors.js'

const WINDOW = {
  window_id: 'w1',
  pid: 42,
  app_name: 'Code',
  title: 'editor',
  bounds: { x: 0, y: 0, width: 800, height: 600 },
  is_on_screen: true,
}

const TARGET = { kind: 'window', pid: 42, windowId: 'w1' }

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'gui-kit-service-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function fakeDriver({ failStart = false, failCall = null, clickGate = null, onClick = null } = {}) {
  let connected = false
  const calls = []
  const driver = {
    calls,
    async start() {
      if (failStart) throw new GuiError('DRIVER_NOT_FOUND', 'fake driver is missing')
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

  const { lease, secret } = await svc.mintLease({
    actor: 'test',
    mode: 'managed',
    apps: { allow: ['Code'] },
  })
  assert.equal(svc.status().driver.connected, true)

  const out = await svc.call('targets.list', {}, secret)
  assert.ok(Array.isArray(out))
  assert.equal(out.length, 1)
  assert.equal(out[0].kind, 'window')

  assert.equal(svc.revokeLease(lease.id), true)
  assert.equal(svc.status().driver.connected, false)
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

  const { secret } = await svc.mintLease({
    mode: 'managed',
    apps: { allow: ['Code'] },
    input: { Code: 'allow' },
  })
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

  const { lease, secret } = await svc.mintLease({
    mode: 'managed',
    apps: { allow: ['Code'] },
    input: { Code: 'allow' },
  })

  const pending = svc.call('act.click', { target: TARGET, ref: '1' }, secret)
  await started
  assert.equal(svc.status().claims, 1)

  svc.revokeLease(lease.id)
  assert.equal(svc.status().claims, 0)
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

  const { secret } = await svc.mintLease({
    mode: 'managed',
    ttlMs: 15,
    apps: { allow: ['Code'] },
    input: { Code: 'allow' },
  })

  const pending = svc.call('act.click', { target: TARGET, ref: '1' }, secret)
  await started
  await new Promise((resolve) => setTimeout(resolve, 40))

  assert.equal(svc.status().claims, 0)
  assert.equal(svc.status().leases.active, 0)
  assert.equal(svc.status().driver.connected, false)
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

test('createCapabilities registers exactly the core names', () => {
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
    'observe.diff',
    'observe.find',
    'observe.snapshot',
    'observe.verify',
    'targets.list',
  ])
})
