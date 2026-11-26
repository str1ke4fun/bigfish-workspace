import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createHostCua } from '../lib/host-cua.js'
import { registerLookWindow } from '../lib/look-window.js'

function coded(code) {
  return Object.assign(new Error(code), { code })
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

function rootFor(t) {
  const root = mkdtempSync(join(tmpdir(), 'host-cua-gui-kit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

/**
 * Stand-in for the gui-kit HTTP client. Records the lease specs and mapped
 * calls without opening a socket.
 */
function makeFakeGuiKit({ throwOnCreate = false } = {}) {
  const fake = {
    leaseSpecs: [],
    lastLeaseSpec: null,
    lastCall: null,
    lastDriverExe: '',
    revoked: [],
    leases: [],
    driverState: null,
    state: async () => ({
      ok: true,
      driver: fake.driverState,
      leases: { active: fake.leases.length, total: fake.leases.length },
      claims: 0,
    }),
    async health() { return { ok: true } },
    async createLease(spec) {
      if (throwOnCreate) throw coded('GUI_KIT_UNAVAILABLE')
      fake.lastLeaseSpec = spec
      fake.leaseSpecs.push(spec)
      const lease = {
        id: `lse_${fake.leases.length + 1}`,
        mode: spec.mode,
        expiresAt: Date.now() + spec.ttlMs,
        budget: spec.budget,
      }
      fake.leases.push(lease)
      fake.lastLease = lease
      return { lease, secret: `secret_${lease.id}` }
    },
    async revokeLease(id) {
      fake.revoked.push(id)
      return { ok: true, revoked: true }
    },
    async setDriver(exe) {
      fake.lastDriverExe = exe
      return { ok: true, exe }
    },
    async call(name, args) {
      fake.lastCall = { name, args }
      if (name === 'targets.list') {
        return [{ kind: 'window', pid: 1, windowId: 2, app: 'Code.exe', title: 'x', minimized: false, onScreen: true }]
      }
      if (name === 'observe.snapshot') {
        return {
          snapshotId: 'snap-1',
          captureId: 'cap-1',
          elements: [{ ref: 's1:3', role: 'button', name: 'OK', value: '', frame: { x: 1, y: 2, width: 10, height: 20 } }],
          image: null,
        }
      }
      return { ok: true, delivery: args?.delivery }
    },
  }
  return fake
}

function makeHost(t, fake, { config, root, ...rest } = {}) {
  return createHostCua({
    root: root ?? rootFor(t),
    config: { hostCua: { backend: 'gui-kit', ...(config?.hostCua ?? {}) } },
    createGuiKitClient: () => fake,
    // The embedded path must never be touched by the gui-kit backend.
    createClient: () => { throw new Error('embedded driver client must not be used') },
    spawn: () => { throw new Error('embedded driver must not be spawned') },
    exists: () => false,
    ...rest,
  })
}

function fakeCtx() {
  const defs = new Map()
  return {
    defs,
    ctx: { tools: { register: (def) => { defs.set(def.name, def); return () => {} } } },
  }
}

test('managed mode mints a lease and maps the five tools', async (t) => {
  const fake = makeFakeGuiKit()
  const hc = makeHost(t, fake)

  const started = await hc.setMode({ mode: 'managed', actor: 'workbench' })
  assert.equal(started.ok, true)
  assert.equal(fake.lastLeaseSpec.mode, 'managed')
  assert.equal(fake.lastLeaseSpec.defaultDetail, 'structure')
  assert.equal(fake.lastLeaseSpec.defaultInput, 'deny')
  assert.deepEqual(fake.lastLeaseSpec.budget, { maxActions: 40, maxActionsPer10s: 8, maxTypedChars: 5000 })
  assert.ok(fake.lastLeaseSpec.ttlMs > 0 && fake.lastLeaseSpec.ttlMs <= 15 * 60_000)
  assert.ok(fake.lastLeaseSpec.apps.allow.includes('Code.exe'))
  assert.ok(fake.lastLeaseSpec.apps.deny.includes('Weixin.exe'))

  await hc.call('list_windows', { on_screen_only: false })
  assert.equal(fake.lastCall.name, 'targets.list')
  assert.equal(fake.lastCall.args.onScreen, false)

  const snap = await hc.call('get_window_state', {
    pid: 1, window_id: 2, include_accessibility_tree: true, include_screenshot: false, max_elements: 50,
  })
  assert.equal(fake.lastCall.name, 'observe.snapshot')
  assert.deepEqual(fake.lastCall.args.target, { kind: 'window', pid: 1, windowId: 2 })
  assert.equal(fake.lastCall.args.screenshot, false)
  assert.equal(fake.lastCall.args.maxElements, 50)
  assert.equal(snap.structuredContent.snapshot_id, 'snap-1')
  assert.equal(snap.structuredContent.elements[0].element_token, 's1:3')

  await hc.call('click', { pid: 1, window_id: 2, element_token: 's1:3' })
  assert.equal(fake.lastCall.name, 'act.click')
  assert.deepEqual(fake.lastCall.args.target, { kind: 'window', pid: 1, windowId: 2 })
  assert.equal(fake.lastCall.args.ref, 's1:3')
  assert.equal(fake.lastCall.args.delivery, 'background')

  await hc.call('type_text', { pid: 1, window_id: 2, text: 'hello' })
  assert.equal(fake.lastCall.name, 'act.type')
  assert.equal(fake.lastCall.args.text, 'hello')
  assert.equal(fake.lastCall.args.delivery, 'background')

  await hc.call('press_key', { pid: 1, window_id: 2, key: 'enter', modifiers: ['ctrl'] })
  assert.equal(fake.lastCall.name, 'act.key')
  assert.equal(fake.lastCall.args.key, 'enter')
  assert.deepEqual(fake.lastCall.args.modifiers, ['ctrl'])
  assert.equal(fake.lastCall.args.delivery, 'background')
})

test('explicit foreground delivery is rejected for the v1 tools', async (t) => {
  const fake = makeFakeGuiKit()
  const hc = makeHost(t, fake)
  await hc.setMode({ mode: 'managed', actor: 'workbench' })

  const out = await hc.call('click', {
    pid: 1, window_id: 2, element_token: 's1:3', delivery_mode: 'foreground',
  })
  assert.equal(out.isError, true)
  assert.equal(out.structuredContent.error_code, 'mode_denied')
})

test('off revokes the lease, clears the mode and the cached driver state', async (t) => {
  const fake = makeFakeGuiKit()
  fake.driverState = { connected: true, exe: '/mnt/c/x/cua-driver.exe', version: '0.55.0', pid: 1 }
  const hc = makeHost(t, fake)
  await hc.setMode({ mode: 'managed', actor: 'workbench' })
  const leaseId = fake.lastLease.id
  assert.equal(hc.status().driver?.connected, true)

  await hc.setMode({ mode: 'off', actor: 'workbench' })
  assert.deepEqual(fake.revoked, [leaseId])
  const s = hc.status()
  assert.equal(s.mode, 'off')
  assert.equal(s.driver, null)
})

test('observe mode mints an observe lease without input', async (t) => {
  const fake = makeFakeGuiKit()
  const hc = makeHost(t, fake)

  const out = await hc.setMode({ mode: 'observe', actor: 'workbench' })
  assert.equal(out.ok, true)
  assert.equal(fake.lastLeaseSpec.mode, 'observe')
  assert.equal(fake.lastLeaseSpec.input, undefined)
  assert.equal(fake.lastLeaseSpec.defaultInput, undefined)
  assert.equal(hc.status().mode, 'observe')
})

test('observe -> managed revokes the observe lease before minting managed', async (t) => {
  const fake = makeFakeGuiKit()
  const hc = makeHost(t, fake)
  await hc.setMode({ mode: 'observe', actor: 'workbench' })
  const observeId = fake.lastLease.id

  await hc.setMode({ mode: 'managed', actor: 'workbench' })
  assert.deepEqual(fake.revoked, [observeId])
  assert.equal(fake.lastLeaseSpec.mode, 'managed')
  assert.equal(hc.status().mode, 'managed')
})

test('observe stays authorized when gui-kit is down, so look_window still works', async (t) => {
  const fake = makeFakeGuiKit({ throwOnCreate: true })
  const hc = makeHost(t, fake)

  const out = await hc.setMode({ mode: 'observe', actor: 'workbench' })
  assert.equal(out.ok, true)
  assert.equal(out.status.mode, 'observe')
  assert.equal(out.status.lastError, 'GUI_KIT_UNAVAILABLE')
  assert.equal(hc.status().mode, 'observe')
  assert.equal(hc.authorize('observe').ok, true)
  assert.equal(hc.authorize('managed').ok, false)

  const { ctx, defs } = fakeCtx()
  registerLookWindow(ctx, {
    mode: hc,
    printWindow: {
      list: async () => ({ ok: true, windows: [] }),
      capture: async () => ({ ok: false }),
    },
    root: rootFor(t),
    config: {},
  })
  const r = await defs.get('look_window').execute({}, {})
  assert.equal(r.ok, true)
})

test('managed with gui-kit down fails closed to off', async (t) => {
  const fake = makeFakeGuiKit({ throwOnCreate: true })
  const hc = makeHost(t, fake)

  const out = await hc.setMode({ mode: 'managed', actor: 'workbench' })
  assert.equal(out.ok, false)
  assert.equal(out.code, 'GUI_KIT_UNAVAILABLE')
  assert.equal(hc.status().mode, 'off')
  assert.equal(hc.status().lastError, 'GUI_KIT_UNAVAILABLE')
})

test('a generic connection error is still GUI_KIT_UNAVAILABLE', async (t) => {
  const fake = makeFakeGuiKit()
  fake.createLease = async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:8791') }
  const hc = makeHost(t, fake)

  const out = await hc.setMode({ mode: 'managed', actor: 'workbench' })
  assert.equal(out.code, 'GUI_KIT_UNAVAILABLE')
  assert.equal(hc.status().mode, 'off')
  assert.equal(hc.status().lastError, 'GUI_KIT_UNAVAILABLE')
})

test('off during mint revokes the late lease and leaves the mode off', async (t) => {
  const fake = makeFakeGuiKit()
  let release
  fake.createLease = (spec) => new Promise((resolve) => {
    release = () => {
      fake.lastLeaseSpec = spec
      fake.leases.push({ id: 'lse_race' })
      resolve({ lease: { id: 'lse_race', mode: spec.mode }, secret: 's' })
    }
  })
  const hc = makeHost(t, fake)

  const pending = hc.setMode({ mode: 'managed', actor: 'workbench' })
  assert.equal(typeof release, 'function')
  await hc.setMode({ mode: 'off', actor: 'workbench' })
  release()
  const out = await pending
  assert.equal(out.ok, false)
  assert.equal(out.code, 'MODE_CHANGED')
  assert.deepEqual(fake.revoked, ['lse_race'])
  assert.equal(hc.status().mode, 'off')
})

test('TTL expiry revokes the gui-kit lease', async (t) => {
  let clock = 0
  const fake = makeFakeGuiKit()
  const hc = makeHost(t, fake, {
    now: () => clock,
    config: { hostCua: { ttlMs: 1000 } },
  })
  await hc.setMode({ mode: 'managed', actor: 'workbench' })
  const id = fake.lastLease.id

  clock = 2000
  assert.equal(hc.status().mode, 'off')
  await tick()
  assert.deepEqual(fake.revoked, [id])
})

test('dispose revokes the active lease', async (t) => {
  const fake = makeFakeGuiKit()
  const hc = makeHost(t, fake)
  await hc.setMode({ mode: 'managed', actor: 'workbench' })
  const id = fake.lastLease.id

  hc.dispose()
  await tick()
  assert.deepEqual(fake.revoked, [id])
})

test('LEASE_EXPIRED mid-call fails closed', async (t) => {
  const fake = makeFakeGuiKit()
  const hc = makeHost(t, fake)
  await hc.setMode({ mode: 'managed', actor: 'workbench' })
  fake.call = async () => { throw coded('LEASE_EXPIRED') }

  await assert.rejects(
    () => hc.call('click', { pid: 1, window_id: 2, element_token: 's1:3' }),
    (err) => err.code === 'LEASE_EXPIRED',
  )
  assert.equal(hc.status().mode, 'off')
})

test('a gui-kit outage during a call fails closed', async (t) => {
  const fake = makeFakeGuiKit()
  const hc = makeHost(t, fake)
  await hc.setMode({ mode: 'managed', actor: 'workbench' })
  fake.call = async () => { throw coded('GUI_KIT_UNAVAILABLE') }

  await assert.rejects(
    () => hc.call('click', { pid: 1, window_id: 2, element_token: 's1:3' }),
    (err) => err.code === 'GUI_KIT_UNAVAILABLE',
  )
  assert.equal(hc.status().mode, 'off')
  assert.equal(hc.status().lastError, 'GUI_KIT_UNAVAILABLE')
})

test('status reports the service driver and mirrors action counts', async (t) => {
  const fake = makeFakeGuiKit()
  fake.driverState = { connected: true, exe: '/mnt/c/bigfish/host-cua/0.55.0/cua-driver.exe', version: '0.55.0', pid: 42 }
  const hc = makeHost(t, fake)

  await hc.setMode({ mode: 'managed', actor: 'workbench' })
  const driver = hc.status().driver
  assert.deepEqual(driver, {
    connected: true,
    exe: '/mnt/c/bigfish/host-cua/0.55.0/cua-driver.exe',
    version: '0.55.0',
    pid: 42,
  })

  await hc.call('click', { pid: 1, window_id: 2, element_token: 's1:3' })
  await hc.call('type_text', { pid: 1, window_id: 2, text: 'abcd' })
  const actions = hc.status().actions
  assert.equal(actions.count, 2)
  assert.equal(actions.typedChars, 4)
})

test('status refreshes the service snapshot after the 2s TTL', async (t) => {
  let clock = 0
  const fake = makeFakeGuiKit()
  fake.driverState = { connected: true, exe: '/mnt/c/x/cua-driver.exe', version: '0.55.0', pid: 1 }
  const hc = makeHost(t, fake, { now: () => clock })
  await hc.setMode({ mode: 'managed', actor: 'workbench' })
  assert.equal(hc.status().driver?.connected, true)

  fake.driverState = null
  clock = 2500
  hc.status()
  await tick()
  assert.equal(hc.status().driver, null)
})

test('a status refresh outage sets phase and lastError, and recovery clears them', async (t) => {
  let clock = 0
  const fake = makeFakeGuiKit()
  fake.driverState = { connected: true, exe: '/mnt/c/x/cua-driver.exe', version: '0.55.0', pid: 1 }
  const hc = makeHost(t, fake, { now: () => clock })
  await hc.setMode({ mode: 'managed', actor: 'workbench' })

  fake.state = async () => { throw coded('GUI_KIT_UNAVAILABLE') }
  clock = 2500
  hc.status()
  await tick()
  const duringOutage = hc.status()
  await tick()
  assert.equal(duringOutage.phase, 'error')
  assert.equal(duringOutage.lastError, 'GUI_KIT_UNAVAILABLE')

  fake.state = async () => ({
    ok: true,
    driver: { connected: true, exe: '/mnt/c/x/cua-driver.exe', version: '0.55.0', pid: 2 },
    leases: { active: 1, total: 1 },
    claims: 0,
  })
  clock = 5000
  hc.status()
  await tick()
  const afterRecovery = hc.status()
  assert.equal(afterRecovery.phase, 'on')
  assert.equal(afterRecovery.lastError, '')
  assert.equal(afterRecovery.driver?.pid, 2)
})

test('the lease secret never appears in status', async (t) => {
  const fake = makeFakeGuiKit()
  const hc = makeHost(t, fake)
  await hc.setMode({ mode: 'managed', actor: 'workbench' })
  await hc.call('click', { pid: 1, window_id: 2, element_token: 's1:3' })
  const text = JSON.stringify(hc.status())
  assert.equal(text.includes('secret_'), false)
})

test('refreshRegistration forwards the stable driver exe to gui-kit', async (t) => {
  const root = rootFor(t)
  const fake = makeFakeGuiKit()
  const hc = makeHost(t, fake, { root })

  await hc.refreshRegistration({
    version: '0.55.0',
    exe: 'C:\\Users\\x\\AppData\\Local\\bigfish\\host-cua\\0.55.0\\cua-driver.exe',
  })
  assert.equal(fake.lastDriverExe.endsWith('cua-driver.exe'), true)
  assert.match(fake.lastDriverExe, /^\/mnt\/c\//)
  assert.match(readFileSync(join(root, 'host-cua.json'), 'utf8'), /cua-driver\.exe/)
})

test('refreshRegistration ignores a non-stable path and forwards nothing', async (t) => {
  const fake = makeFakeGuiKit()
  const hc = makeHost(t, fake)
  const ok = await hc.refreshRegistration({
    version: '0.55.0',
    exe: 'C:\\Users\\x\\evil\\cua-driver.exe',
  })
  assert.equal(ok, false)
  assert.equal(fake.lastDriverExe, '')
})
