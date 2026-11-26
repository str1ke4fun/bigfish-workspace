import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createHostCua } from '../lib/host-cua.js'

function coded(code) {
  return Object.assign(new Error(code), { code })
}

/**
 * Stand-in for the gui-kit HTTP client. Records the lease specs and mapped
 * calls without opening a socket.
 */
function makeFakeGuiKit({ throwOnCreate = false, throwOnCall = null } = {}) {
  const fake = {
    leaseSpecs: [],
    lastLeaseSpec: null,
    lastCall: null,
    lastDriverExe: '',
    revoked: [],
    leases: [],
    driverState: null,
    actions: null,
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
    async state() {
      return {
        ok: true,
        driver: fake.driverState,
        leases: { active: fake.leases.length, total: fake.leases.length },
        claims: 0,
        ...(fake.actions ? { actions: fake.actions } : {}),
      }
    },
    async call(name, args) {
      fake.lastCall = { name, args }
      if (throwOnCall) throw coded(throwOnCall)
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

function makeHost(fake, extra = {}) {
  return createHostCua({
    root: '/tmp/host-cua-gui-kit-test',
    config: { hostCua: { backend: 'gui-kit' } },
    createGuiKitClient: () => fake,
    // The embedded path must never be touched by the gui-kit backend.
    createClient: () => { throw new Error('embedded driver client must not be used') },
    spawn: () => { throw new Error('embedded driver must not be spawned') },
    exists: () => false,
    ...extra,
  })
}

test('managed mode mints a lease and maps the five tools', async () => {
  const fake = makeFakeGuiKit()
  const hc = makeHost(fake)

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

test('off revokes the lease and clears the mode', async () => {
  const fake = makeFakeGuiKit()
  const hc = makeHost(fake)
  await hc.setMode({ mode: 'managed', actor: 'workbench' })
  const leaseId = fake.lastLease.id

  await hc.setMode({ mode: 'off', actor: 'workbench' })
  assert.deepEqual(fake.revoked, [leaseId])
  assert.equal(hc.status().mode, 'off')
})

test('observe mode mints an observe lease without input', async () => {
  const fake = makeFakeGuiKit()
  const hc = makeHost(fake)

  await hc.setMode({ mode: 'observe', actor: 'workbench' })
  assert.equal(fake.lastLeaseSpec.mode, 'observe')
  assert.equal(fake.lastLeaseSpec.input, undefined)
  assert.equal(fake.lastLeaseSpec.defaultInput, undefined)
  assert.equal(hc.status().mode, 'observe')
})

test('observe -> managed revokes the observe lease before minting managed', async () => {
  const fake = makeFakeGuiKit()
  const hc = makeHost(fake)
  await hc.setMode({ mode: 'observe', actor: 'workbench' })
  const observeId = fake.lastLease.id

  await hc.setMode({ mode: 'managed', actor: 'workbench' })
  assert.deepEqual(fake.revoked, [observeId])
  assert.equal(fake.lastLeaseSpec.mode, 'managed')
  assert.equal(hc.status().mode, 'managed')
})

test('an unreachable gui-kit fails closed with GUI_KIT_UNAVAILABLE', async () => {
  const fake = makeFakeGuiKit({ throwOnCreate: true })
  const hc = makeHost(fake)

  const out = await hc.setMode({ mode: 'managed', actor: 'workbench' })
  assert.equal(out.ok, false)
  assert.equal(out.code, 'GUI_KIT_UNAVAILABLE')
  assert.equal(hc.status().mode, 'off')
  assert.equal(hc.status().lastError, 'GUI_KIT_UNAVAILABLE')
})

test('a generic connection error is still GUI_KIT_UNAVAILABLE', async () => {
  const fake = makeFakeGuiKit()
  fake.createLease = async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:8791') }
  const hc = makeHost(fake)

  const out = await hc.setMode({ mode: 'managed', actor: 'workbench' })
  assert.equal(out.code, 'GUI_KIT_UNAVAILABLE')
  assert.equal(hc.status().mode, 'off')
  assert.equal(hc.status().lastError, 'GUI_KIT_UNAVAILABLE')
})

test('a gui-kit outage during a call fails closed', async () => {
  const fake = makeFakeGuiKit()
  const hc = makeHost(fake)
  await hc.setMode({ mode: 'managed', actor: 'workbench' })
  fake.call = async () => { throw coded('GUI_KIT_UNAVAILABLE') }

  await assert.rejects(
    () => hc.call('click', { pid: 1, window_id: 2, element_token: 's1:3' }),
    (err) => err.code === 'GUI_KIT_UNAVAILABLE',
  )
  assert.equal(hc.status().mode, 'off')
  assert.equal(hc.status().lastError, 'GUI_KIT_UNAVAILABLE')
})

test('status reports the service driver and mirrors action counts', async () => {
  const fake = makeFakeGuiKit()
  fake.driverState = { connected: true, exe: '/mnt/c/bigfish/host-cua/0.55.0/cua-driver.exe', version: '0.55.0', pid: 42 }
  const hc = makeHost(fake)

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

test('the lease secret never appears in status', async () => {
  const fake = makeFakeGuiKit()
  const hc = makeHost(fake)
  await hc.setMode({ mode: 'managed', actor: 'workbench' })
  await hc.call('click', { pid: 1, window_id: 2, element_token: 's1:3' })
  const text = JSON.stringify(hc.status())
  assert.equal(text.includes('secret_'), false)
})

test('refreshRegistration forwards the stable driver exe to gui-kit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'host-cua-gui-kit-reg-'))
  try {
    const fake = makeFakeGuiKit()
    const hc = makeHost(fake, { root })

    await hc.refreshRegistration({
      version: '0.55.0',
      exe: 'C:\\Users\\x\\AppData\\Local\\bigfish\\host-cua\\0.55.0\\cua-driver.exe',
    })
    assert.equal(fake.lastDriverExe.endsWith('cua-driver.exe'), true)
    assert.match(fake.lastDriverExe, /^\/mnt\/c\//)
    assert.match(await readFile(join(root, 'host-cua.json'), 'utf8'), /cua-driver\.exe/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('refreshRegistration ignores a non-stable path and forwards nothing', async () => {
  const fake = makeFakeGuiKit()
  const hc = makeHost(fake)
  const ok = await hc.refreshRegistration({
    version: '0.55.0',
    exe: 'C:\\Users\\x\\evil\\cua-driver.exe',
  })
  assert.equal(ok, false)
  assert.equal(fake.lastDriverExe, '')
})
