import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createServer } from '../lib/server.js'
import { createService } from '../lib/service.js'
import { GuiError } from '../lib/errors.js'

function createFakeService() {
  const bySecret = new Map()
  let seq = 0
  return {
    driverExe: '',
    async mintLease(spec = {}) {
      seq += 1
      const secret = `secret-${seq}`
      const lease = { id: `lse_${seq}`, mode: spec.mode ?? 'managed' }
      bySecret.set(secret, lease)
      return { lease, secret }
    },
    revokeLease(id) {
      for (const [secret, lease] of bySecret) {
        if (lease.id === id) bySecret.delete(secret)
      }
      return true
    },
    setDriver(exe) {
      this.driverExe = exe
      return { exe }
    },
    status() {
      return {
        ok: true,
        port: 0,
        driver: null,
        leases: { active: bySecret.size, total: bySecret.size },
        claims: 0,
      }
    },
    visual() {
      return { targets: [], lastAction: null, candidates: [], leases: [] }
    },
    verify(secret) {
      return bySecret.get(secret) ?? null
    },
    mediaPath(id) {
      return join(tmpdir(), 'gui-kit-server-missing', id)
    },
    async call(name, args, secret) {
      if (!bySecret.has(secret)) {
        throw new GuiError('LEASE_REQUIRED', 'no lease')
      }
      if (name === 'targets.list') return []
      if (name === 'observe.find') {
        const tagged = []
        Object.defineProperty(tagged, 'snapshotId', { value: 'snap-9', enumerable: false })
        return tagged
      }
      throw new GuiError('UNKNOWN_CAPABILITY', `unknown capability: ${String(name)}`)
    },
  }
}

async function startServer(t, service = createFakeService()) {
  const srv = createServer({ service, token: 'ctrl', port: 0 })
  await srv.listen()
  t.after(() => srv.close())
  return { srv, service }
}

function post({ headers = {}, body } = {}) {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
  }
}

test('control token is required to mint a lease; call needs the lease secret', async (t) => {
  const { srv } = await startServer(t)

  const no = await fetch(`${srv.url}/control/leases`, post({ body: '{}' }))
  assert.equal(no.status, 403)
  assert.equal((await no.json()).code, 'CONTROL_DENIED')

  const mint = await fetch(
    `${srv.url}/control/leases`,
    post({ headers: { 'X-Control-Token': 'ctrl' }, body: JSON.stringify({ mode: 'observe' }) }),
  )
  assert.equal(mint.status, 200)
  const { lease, secret } = await mint.json()
  assert.equal(lease.mode, 'observe')

  const bad = await fetch(
    `${srv.url}/call`,
    post({ body: JSON.stringify({ name: 'targets.list', args: {} }) }),
  )
  assert.equal(bad.status, 401)

  const good = await fetch(
    `${srv.url}/call`,
    post({
      headers: { Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ name: 'targets.list', args: {} }),
    }),
  )
  assert.equal(good.status, 200)
  assert.deepEqual(await good.json(), { ok: true, result: [] })
})

test('health is unauthenticated; state requires the control token', async (t) => {
  const { srv } = await startServer(t)

  const health = await fetch(`${srv.url}/health`)
  assert.equal(health.status, 200)
  assert.equal((await health.json()).ok, true)

  const denied = await fetch(`${srv.url}/control/state`)
  assert.equal(denied.status, 403)
  assert.equal((await denied.json()).code, 'CONTROL_DENIED')

  const state = await fetch(`${srv.url}/control/state`, { headers: { 'X-Control-Token': 'ctrl' } })
  assert.equal(state.status, 200)
  assert.equal((await state.json()).ok, true)
})

test('visual requires the control token and returns the store shape', async (t) => {
  const { srv } = await startServer(t)

  const denied = await fetch(`${srv.url}/control/visual`)
  assert.equal(denied.status, 403)
  assert.equal((await denied.json()).code, 'CONTROL_DENIED')

  const response = await fetch(`${srv.url}/control/visual`, {
    headers: { 'X-Control-Token': 'ctrl' },
  })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), {
    ok: true,
    targets: [],
    lastAction: null,
    candidates: [],
    leases: [],
  })
})

test('a lease secret does not authorize the control plane', async (t) => {
  const { srv } = await startServer(t)

  const mint = await fetch(
    `${srv.url}/control/leases`,
    post({ headers: { 'X-Control-Token': 'ctrl' }, body: JSON.stringify({ mode: 'observe' }) }),
  )
  const { secret } = await mint.json()

  const spoofed = await fetch(
    `${srv.url}/control/leases`,
    post({
      headers: { Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ mode: 'exclusive' }),
    }),
  )
  assert.equal(spoofed.status, 403)
  assert.equal((await spoofed.json()).code, 'CONTROL_DENIED')

  const wrong = await fetch(
    `${srv.url}/control/leases`,
    post({ headers: { 'X-Control-Token': 'wrong' }, body: '{}' }),
  )
  assert.equal(wrong.status, 403)
})

test('unknown routes report NOT_FOUND', async (t) => {
  const { srv } = await startServer(t)
  const response = await fetch(`${srv.url}/nope`)
  assert.equal(response.status, 404)
  assert.equal((await response.json()).code, 'NOT_FOUND')
})

test('revoke returns 200 and the next call is 401', async (t) => {
  const { srv } = await startServer(t)

  const mint = await fetch(
    `${srv.url}/control/leases`,
    post({ headers: { 'X-Control-Token': 'ctrl' }, body: JSON.stringify({ mode: 'managed' }) }),
  )
  const { lease, secret } = await mint.json()

  const revoke = await fetch(
    `${srv.url}/control/leases/${encodeURIComponent(lease.id)}/revoke`,
    post({ headers: { 'X-Control-Token': 'ctrl' }, body: '{}' }),
  )
  assert.equal(revoke.status, 200)
  assert.deepEqual(await revoke.json(), { ok: true, revoked: true })

  const after = await fetch(
    `${srv.url}/call`,
    post({
      headers: { Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ name: 'targets.list', args: {} }),
    }),
  )
  assert.equal(after.status, 401)
})

test('unknown capability is 404 and malformed JSON is 400', async (t) => {
  const { srv } = await startServer(t)

  const mint = await fetch(
    `${srv.url}/control/leases`,
    post({ headers: { 'X-Control-Token': 'ctrl' }, body: JSON.stringify({ mode: 'managed' }) }),
  )
  const { secret } = await mint.json()

  const unknown = await fetch(
    `${srv.url}/call`,
    post({
      headers: { Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ name: 'nope.nope', args: {} }),
    }),
  )
  assert.equal(unknown.status, 404)
  assert.equal((await unknown.json()).code, 'UNKNOWN_CAPABILITY')

  const malformed = await fetch(
    `${srv.url}/call`,
    post({ headers: { Authorization: `Bearer ${secret}` }, body: '{' }),
  )
  assert.equal(malformed.status, 400)
  assert.equal((await malformed.json()).code, 'BAD_ARGS')
})

test('request bodies are limited to 1 MB', async (t) => {
  const { srv } = await startServer(t)

  const mint = await fetch(
    `${srv.url}/control/leases`,
    post({ headers: { 'X-Control-Token': 'ctrl' }, body: JSON.stringify({ mode: 'managed' }) }),
  )
  const { secret } = await mint.json()

  const huge = JSON.stringify({ name: 'targets.list', args: { pad: 'x'.repeat(1024 * 1024 + 32) } })
  const response = await fetch(
    `${srv.url}/call`,
    post({ headers: { Authorization: `Bearer ${secret}` }, body: huge }),
  )
  assert.equal(response.status, 413)
  assert.equal((await response.json()).code, 'BAD_ARGS')
})

test('media requires a lease and reports a missing id as 404', async (t) => {
  const { srv } = await startServer(t)

  const denied = await fetch(`${srv.url}/media/2026-01-01/x.png`)
  assert.equal(denied.status, 401)

  const mint = await fetch(
    `${srv.url}/control/leases`,
    post({ headers: { 'X-Control-Token': 'ctrl' }, body: JSON.stringify({ mode: 'observe' }) }),
  )
  const { secret } = await mint.json()

  const missing = await fetch(`${srv.url}/media/2026-01-01/x.png`, {
    headers: { Authorization: `Bearer ${secret}` },
  })
  assert.equal(missing.status, 404)
})

test('the control plane forwards the driver path', async (t) => {
  const { srv, service } = await startServer(t)

  const ok = await fetch(
    `${srv.url}/control/config/driver`,
    post({
      headers: { 'X-Control-Token': 'ctrl' },
      body: JSON.stringify({ exe: 'C:\\tools\\cua-driver.exe' }),
    }),
  )
  assert.equal(ok.status, 200)
  assert.equal(service.driverExe, 'C:\\tools\\cua-driver.exe')
})

test('the real service rejects a driver path without .exe', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gui-kit-server-driver-'))
  const service = createService({ root, config: { port: 0 } })
  const srv = createServer({ service, token: 'ctrl', port: 0 })
  await srv.listen()
  t.after(async () => {
    await srv.close()
    service.dispose()
    rmSync(root, { recursive: true, force: true })
  })

  const bad = await fetch(
    `${srv.url}/control/config/driver`,
    post({
      headers: { 'X-Control-Token': 'ctrl' },
      body: JSON.stringify({ exe: 'cua-driver' }),
    }),
  )
  assert.equal(bad.status, 400)
  assert.equal((await bad.json()).code, 'BAD_ARGS')

  const empty = await fetch(
    `${srv.url}/control/config/driver`,
    post({ headers: { 'X-Control-Token': 'ctrl' }, body: JSON.stringify({ exe: '' }) }),
  )
  assert.equal(empty.status, 400)

  const ok = await fetch(
    `${srv.url}/control/config/driver`,
    post({
      headers: { 'X-Control-Token': 'ctrl' },
      body: JSON.stringify({ exe: 'C:\\tools\\cua-driver.exe' }),
    }),
  )
  assert.equal(ok.status, 200)
  assert.equal(service.status().driver, null)
})

test('a non-enumerable snapshotId is copied into the wire envelope', async (t) => {
  const { srv } = await startServer(t)

  const mint = await fetch(
    `${srv.url}/control/leases`,
    post({ headers: { 'X-Control-Token': 'ctrl' }, body: JSON.stringify({ mode: 'observe' }) }),
  )
  const { secret } = await mint.json()

  const response = await fetch(
    `${srv.url}/call`,
    post({
      headers: { Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ name: 'observe.find', args: { query: 'x' } }),
    }),
  )
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(body.result, [])
  assert.equal(body.snapshotId, 'snap-9')
})

function stubDriver() {
  let connected = false
  return {
    async start() {
      connected = true
      return this.status()
    },
    async call() {
      return { structuredContent: { windows: [] } }
    },
    status() {
      return { connected, exe: 'fake.exe', version: '1', pid: connected ? 1 : 0 }
    },
    dispose() {
      connected = false
    },
  }
}

async function startRealServer(t, { driverFactory } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gui-kit-server-real-'))
  const service = createService({
    root,
    config: { port: 0 },
    driverFactory: driverFactory ?? (() => stubDriver()),
  })
  const srv = createServer({ service, token: 'ctrl', port: 0 })
  await srv.listen()
  t.after(async () => {
    await srv.close()
    service.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  return { srv, service }
}

async function mintVia(srv, spec = { mode: 'observe' }) {
  const response = await fetch(
    `${srv.url}/control/leases`,
    post({ headers: { 'X-Control-Token': 'ctrl' }, body: JSON.stringify(spec) }),
  )
  assert.equal(response.status, 200)
  return response.json()
}

function blockedActionDriver() {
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
      if (tool === 'list_windows') {
        return { structuredContent: { windows: [window] } }
      }
      if (tool === 'click') {
        throw new GuiError('WINDOW_MINIMIZED', 'window is minimized')
      }
      return { structuredContent: { ok: true } }
    },
    status() {
      return { connected, exe: 'fake.exe', version: '1', pid: connected ? 1 : 0 }
    },
    dispose() {
      connected = false
    },
  }
}

test('real /control/visual returns the content-light store shape', async (t) => {
  const { srv } = await startRealServer(t)

  const denied = await fetch(`${srv.url}/control/visual`)
  assert.equal(denied.status, 403)

  const response = await fetch(`${srv.url}/control/visual`, {
    headers: { 'X-Control-Token': 'ctrl' },
  })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), {
    ok: true,
    targets: [],
    lastAction: null,
    candidates: [],
    display: null,
    leases: [],
  })

  await mintVia(srv)
  const withLease = await fetch(`${srv.url}/control/visual`, {
    headers: { 'X-Control-Token': 'ctrl' },
  })
  const body = await withLease.json()
  assert.equal(body.leases.length, 1)
  assert.equal(body.leases[0].mode, 'observe')
  assert.equal(typeof body.leases[0].remainingMs, 'number')
  assert.equal('secret' in body.leases[0], false)
})

test('a blocked action writes a short-lived blocked target into /control/visual', async (t) => {
  const { srv } = await startRealServer(t, { driverFactory: () => blockedActionDriver() })
  const { secret } = await mintVia(srv, {
    mode: 'managed',
    apps: { allow: ['Code'] },
    input: { Code: 'allow' },
    defaultDetail: 'full',
  })

  const failed = await fetch(
    `${srv.url}/call`,
    post({
      headers: { Authorization: `Bearer ${secret}` },
      body: JSON.stringify({
        name: 'act.click',
        args: { target: { kind: 'window', pid: 42, windowId: 'w1' }, ref: 'node-1' },
      }),
    }),
  )
  assert.equal(failed.status, 409)
  assert.equal((await failed.json()).code, 'WINDOW_MINIMIZED')

  const response = await fetch(`${srv.url}/control/visual`, {
    headers: { 'X-Control-Token': 'ctrl' },
  })
  const body = await response.json()
  const blocked = body.targets.find((target) => target.windowId === 'w1')
  assert.ok(blocked)
  assert.equal(blocked.mode, 'blocked')
  assert.equal(blocked.title, '[标题已隐藏]')
})

test('status reports the bound port, not the configured one', async (t) => {
  const { srv } = await startRealServer(t)
  await mintVia(srv)

  const actualPort = Number(new URL(srv.url).port)
  assert.ok(actualPort > 0)

  const response = await fetch(`${srv.url}/control/state`, {
    headers: { 'X-Control-Token': 'ctrl' },
  })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.port, actualPort)
  assert.equal(body.leases.active, 1)
})

test('media traversal is refused through HTTP', async (t) => {
  const { srv } = await startRealServer(t)
  const { secret } = await mintVia(srv)

  const traversal = await fetch(`${srv.url}/media/%2e%2e%2Fetc%2Fpasswd`, {
    headers: { Authorization: `Bearer ${secret}` },
  })
  assert.equal(traversal.status, 400)
  assert.equal((await traversal.json()).code, 'CAPTURE_INVALID')
})
