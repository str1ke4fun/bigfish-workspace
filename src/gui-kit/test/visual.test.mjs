import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createService } from '../lib/service.js'
import { createVisualStore } from '../lib/visual.js'

const HIDDEN = '[标题已隐藏]'

function clock(start = 1_000) {
  let value = start
  return {
    now: () => value,
    advance(ms) {
      value += ms
      return value
    },
  }
}

function windowTarget(windowId = 123, pid = 42) {
  return { kind: 'window', pid, windowId }
}

function bounds(x = 0, y = 0, width = 800, height = 600) {
  return { x, y, width, height }
}

test('observe records recent targets and hides titles below full detail', () => {
  const c = clock()
  const store = createVisualStore({ now: c.now })

  store.observe({
    leaseId: 'lse_1',
    target: windowTarget(123),
    app: 'Code.exe',
    title: 'server.mjs',
    bounds: bounds(),
    detail: 'full',
  })
  store.observe({
    leaseId: 'lse_1',
    target: windowTarget(124, 43),
    app: 'notepad.exe',
    title: 'notes.txt',
    bounds: bounds(10, 20, 300, 200),
    detail: 'structure',
  })

  const snap = store.snapshot()
  assert.equal(snap.lastAction, null)
  assert.equal(snap.targets.length, 2)

  const full = snap.targets.find((target) => target.windowId === 123)
  assert.equal(full.app, 'Code.exe')
  assert.equal(full.title, 'server.mjs')
  assert.deepEqual(full.bounds, bounds())
  assert.equal(full.mode, 'observe')
  assert.equal(full.leaseId, 'lse_1')
  assert.equal(full.detail, 'full')
  assert.equal(full.at, c.now())
  assert.equal(full.lastActionAt, 0)

  const redacted = snap.targets.find((target) => target.windowId === 124)
  assert.equal(redacted.title, HIDDEN)
})

test('action records the last action and promotes the target to input', () => {
  const c = clock()
  const store = createVisualStore({ now: c.now })

  store.observe({
    leaseId: 'lse_1',
    target: windowTarget(123),
    app: 'Code.exe',
    title: 'server.mjs',
    bounds: bounds(),
    detail: 'full',
  })
  c.advance(200)
  store.action({
    leaseId: 'lse_1',
    target: windowTarget(123),
    action: 'click',
    point: { x: 640, y: 480, screenX: 640, screenY: 480 },
  })

  const snap = store.snapshot()
  assert.equal(snap.targets.length, 1)
  assert.equal(snap.targets[0].mode, 'input')
  assert.equal(snap.targets[0].claimedBy, 'lse_1')
  assert.equal(snap.targets[0].lastActionAt, c.now())
  assert.deepEqual(snap.lastAction, {
    windowId: 123,
    pid: 42,
    action: 'click',
    x: 640,
    y: 480,
    screenX: 640,
    screenY: 480,
    at: c.now(),
  })
})

test('sweep prunes expired observe, blocked and lastAction entries', () => {
  const c = clock()
  const store = createVisualStore({
    now: c.now,
    ttl: { observe: 30_000, blocked: 15_000, lastAction: 5_000, candidate: 60_000 },
  })

  store.observe({
    leaseId: 'lse_1',
    target: windowTarget(123),
    app: 'Code.exe',
    title: 'server.mjs',
    detail: 'full',
  })
  store.observe({
    leaseId: 'lse_1',
    target: windowTarget(124, 43),
    app: 'notepad.exe',
    mode: 'blocked',
  })
  store.action({ leaseId: 'lse_1', target: windowTarget(125, 44), action: 'click' })

  c.advance(5_001)
  let snap = store.snapshot()
  assert.equal(snap.lastAction, null)
  // The input target is claim-governed, not lastAction-governed.
  assert.ok(snap.targets.some((target) => target.windowId === 125))
  assert.ok(snap.targets.some((target) => target.windowId === 123))

  c.advance(10_000) // 15s: blocked gone
  snap = store.snapshot()
  assert.equal(snap.targets.some((target) => target.windowId === 124), false)
  assert.ok(snap.targets.some((target) => target.windowId === 123))

  c.advance(15_000) // 30s: observe gone
  snap = store.snapshot()
  assert.equal(snap.targets.some((target) => target.windowId === 123), false)
  // Still claim-governed input remains.
  assert.ok(snap.targets.some((target) => target.windowId === 125))
})

test('input targets survive observe refreshes and disappear when the lease ends', () => {
  const c = clock()
  const store = createVisualStore({ now: c.now })

  store.action({ leaseId: 'lse_1', target: windowTarget(123), action: 'click' })
  store.observe({
    leaseId: 'lse_1',
    target: windowTarget(123),
    app: 'Code.exe',
    title: 'server.mjs',
    detail: 'full',
    mode: 'observe',
  })
  store.observe({
    leaseId: 'lse_2',
    target: windowTarget(124, 43),
    app: 'notepad.exe',
    detail: 'full',
  })
  // A different lease observing the claimed window must not downgrade the
  // stronger input border.
  store.observe({
    leaseId: 'lse_2',
    target: windowTarget(123),
    app: 'Code.exe',
    title: 'server.mjs',
    detail: 'full',
    mode: 'observe',
  })

  let snap = store.snapshot()
  assert.equal(snap.targets.find((target) => target.windowId === 123).mode, 'input')
  assert.equal(snap.targets.find((target) => target.windowId === 123).leaseId, 'lse_1')
  assert.equal(snap.targets.find((target) => target.windowId === 124).mode, 'observe')

  store.forgetLease('lse_1')
  snap = store.snapshot()
  assert.equal(snap.targets.some((target) => target.windowId === 123), false)
  assert.ok(snap.targets.some((target) => target.windowId === 124))
  assert.equal(snap.lastAction, null)
})

test('candidates keep status, hide denied titles and dismiss by window id', () => {
  const c = clock()
  const store = createVisualStore({
    now: c.now,
    ttl: { candidate: 60_000, observe: 30_000, blocked: 15_000, lastAction: 5_000 },
  })

  store.candidate({
    leaseId: 'lse_1',
    target: windowTarget(789, 790),
    app: 'notepad.exe',
    title: 'secret.txt',
    bounds: bounds(),
    display: '\\\\.\\DISPLAY1',
    status: 'denied',
    reason: 'not_in_allowlist',
    detail: 'full',
    input: 'deny',
  })
  store.candidate({
    leaseId: 'lse_1',
    target: windowTarget(790, 791),
    app: 'Code.exe',
    title: 'server.mjs',
    bounds: bounds(1, 2, 300, 200),
    display: '\\\\.\\DISPLAY2',
    status: 'allowed',
    reason: '',
    detail: 'full',
    input: 'allow',
  })

  const snap = store.snapshot()
  assert.equal(snap.candidates.length, 2)
  const denied = snap.candidates.find((candidate) => candidate.windowId === 789)
  assert.equal(denied.status, 'denied')
  assert.equal(denied.reason, 'not_in_allowlist')
  assert.equal(denied.title, HIDDEN)
  assert.equal(denied.app, 'notepad.exe')
  assert.equal(denied.claimed, false)
  const allowed = snap.candidates.find((candidate) => candidate.windowId === 790)
  assert.equal(allowed.status, 'allowed')
  assert.equal(allowed.title, 'server.mjs')

  // A display filter drops known entries on another display.
  assert.deepEqual(
    store.snapshot({ display: '\\\\.\\DISPLAY1' }).candidates.map((c) => c.windowId),
    [789],
  )

  assert.equal(store.dismiss(789), 1)
  assert.equal(store.snapshot().candidates.length, 1)

  c.advance(60_001)
  assert.equal(store.snapshot().candidates.length, 0)
})

test('sweep with a claimed key set drops unclaimed input targets', () => {
  const store = createVisualStore({ now: () => 1_000 })
  store.action({ leaseId: 'lse_1', target: windowTarget(123), action: 'click' })

  store.sweep({ claimedKeys: new Set() })
  assert.equal(store.snapshot().targets.length, 0)

  store.action({ leaseId: 'lse_1', target: windowTarget(124, 43), action: 'click' })
  store.sweep({ claimedKeys: new Set(['w:43:124']) })
  assert.equal(store.snapshot().targets.length, 1)
})

test('service wires observe/act into visual and drops entries on lease end', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gui-kit-visual-service-'))
  const driver = fakeDriver()
  const service = createService({ root, config: { port: 0 }, driverFactory: () => driver })
  t.after(() => {
    service.dispose()
    rmSync(root, { recursive: true, force: true })
  })

  const { lease, secret } = await service.mintLease({
    mode: 'managed',
    apps: { allow: ['Code'] },
    input: { Code: 'allow' },
    defaultDetail: 'full',
  })

  await service.call(
    'observe.snapshot',
    { target: { kind: 'window', pid: 42, windowId: 'w1' }, screenshot: false },
    secret,
  )
  let snapshot = service.visual()
  assert.equal(snapshot.targets.length, 1)
  assert.equal(snapshot.targets[0].app, 'Code')
  assert.equal(snapshot.targets[0].title, 'editor')
  assert.equal(snapshot.targets[0].mode, 'observe')
  assert.equal(snapshot.leases.length, 1)
  assert.equal(snapshot.leases[0].id, lease.id)

  await service.call(
    'act.click',
    { target: { kind: 'window', pid: 42, windowId: 'w1' }, ref: 'node-1' },
    secret,
  )
  snapshot = service.visual()
  assert.equal(snapshot.targets[0].mode, 'input')
  assert.equal(snapshot.lastAction.action, 'click')
  assert.equal(snapshot.lastAction.windowId, 'w1')
  assert.equal(snapshot.lastAction.at > 0, true)

  service.revokeLease(lease.id)
  snapshot = service.visual()
  assert.deepEqual(snapshot.targets, [])
  assert.equal(snapshot.lastAction, null)
  assert.deepEqual(snapshot.leases, [])
})

function fakeDriver() {
  let connected = false
  const window = {
    window_id: 'w1',
    pid: 42,
    app_name: 'Code',
    title: 'editor',
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    is_on_screen: true,
    minimized: false,
  }
  return {
    async start() {
      connected = true
      return this.status()
    },
    async call(tool) {
      switch (tool) {
        case 'list_windows':
          return { structuredContent: { windows: [window] } }
        case 'get_window_state':
          return {
            structuredContent: { elements: [], snapshot_id: 'snap-1', display: 'primary' },
          }
        case 'click':
          return { structuredContent: { ok: true } }
        default:
          return { structuredContent: { ok: true } }
      }
    },
    status() {
      return { connected, exe: 'fake.exe', version: '1', pid: connected ? 1 : 0 }
    },
    dispose() {
      connected = false
    },
  }
}
