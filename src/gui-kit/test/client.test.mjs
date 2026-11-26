import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createClient } from '../lib/client.js'
import { createServer } from '../lib/server.js'
import { GuiError } from '../lib/errors.js'

function createFakeService({ mediaPath } = {}) {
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
    verify(secret) {
      return bySecret.get(secret) ?? null
    },
    mediaPath(id) {
      return mediaPath ?? join(tmpdir(), 'gui-kit-client-missing', id)
    },
    async call(name, args, secret) {
      if (!bySecret.has(secret)) throw new GuiError('LEASE_REQUIRED', 'no lease')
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

async function startServer(t, options) {
  const srv = createServer({ service: createFakeService(options), token: 'ctrl', port: 0 })
  await srv.listen()
  t.after(() => srv.close())
  return srv
}

test('client mints a lease and calls through it', async (t) => {
  const srv = await startServer(t)
  const c = createClient({ url: srv.url, token: 'ctrl' })

  await c.createLease({ mode: 'observe' })
  const out = await c.call('targets.list', {})
  assert.deepEqual(out, [])
})

test('client without a lease refuses to call', async (t) => {
  const srv = await startServer(t)
  const c = createClient({ url: srv.url, token: 'ctrl' })

  await assert.rejects(
    () => c.call('targets.list', {}),
    (err) => err instanceof GuiError && err.code === 'LEASE_REQUIRED',
  )
})

test('client surfaces server error codes', async (t) => {
  const srv = await startServer(t)
  const c = createClient({ url: srv.url, token: 'ctrl' })
  await c.createLease({ mode: 'observe' })

  await assert.rejects(
    () => c.call('nope.nope', {}),
    (err) => err instanceof GuiError && err.code === 'UNKNOWN_CAPABILITY' && err.status === 404,
  )
})

test('client exposes health, state, setDriver and mediaUrl', async (t) => {
  const srv = await startServer(t)
  const c = createClient({ url: srv.url, token: 'ctrl' })

  assert.equal((await c.health()).ok, true)
  assert.equal((await c.state()).ok, true)
  assert.deepEqual(await c.setDriver('C:\\tools\\cua-driver.exe'), { ok: true, exe: 'C:\\tools\\cua-driver.exe' })
  assert.equal(c.mediaUrl('2026-01-01/a b.png'), `${srv.url}/media/2026-01-01/a%20b.png`)
})

test('client carries a non-enumerable snapshotId from the envelope', async (t) => {
  const srv = await startServer(t)
  const c = createClient({ url: srv.url, token: 'ctrl' })
  await c.createLease({ mode: 'observe' })

  const out = await c.call('observe.find', { query: 'x' })
  assert.deepEqual(out, [])
  assert.equal(out.snapshotId, 'snap-9')
  assert.equal(JSON.stringify(out), '[]')
})

test('revoking the stored lease clears the client secret', async (t) => {
  const srv = await startServer(t)
  const c = createClient({ url: srv.url, token: 'ctrl' })
  const { lease } = await c.createLease({ mode: 'observe' })

  await c.revokeLease(lease.id)
  await assert.rejects(
    () => c.call('targets.list', {}),
    (err) => err instanceof GuiError && err.code === 'LEASE_REQUIRED',
  )
})

test('client media() fetches bytes with the lease secret', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gui-kit-client-media-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'frame.png')
  writeFileSync(file, 'fake-image-bytes')

  const srv = await startServer(t, { mediaPath: file })
  const c = createClient({ url: srv.url, token: 'ctrl' })

  await assert.rejects(
    () => c.media('2026-01-01/frame.png'),
    (err) => err instanceof GuiError && err.code === 'LEASE_REQUIRED',
  )

  await c.createLease({ mode: 'observe' })
  const out = await c.media('2026-01-01/frame.png')
  assert.equal(out.contentType, 'image/png')
  assert.equal(out.buffer.toString('utf8'), 'fake-image-bytes')
})

test('client reports an unreachable service as GUI_KIT_UNAVAILABLE', async () => {
  const c = createClient({
    url: 'http://127.0.0.1:1',
    token: 'ctrl',
    fetch: async () => {
      throw new Error('connection refused')
    },
  })

  await assert.rejects(
    () => c.createLease({ mode: 'observe' }),
    (err) => err instanceof GuiError
      && err.code === 'GUI_KIT_UNAVAILABLE'
      && err.retryable === true
      && /unreachable/.test(err.message),
  )
})

function abortError() {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

/** A fetch that never settles unless the request signal aborts it. */
function hangingFetch() {
  return (url, init = {}) => new Promise((resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(abortError()))
  })
}

const isTimeout = (err) => err instanceof GuiError
  && err.code === 'GUI_KIT_UNAVAILABLE'
  && /timed out/.test(err.message)
  && err.retryable === true

test('client times out a fetch that never settles', async () => {
  const c = createClient({ url: 'http://gui-kit.test', fetch: hangingFetch(), timeoutMs: 20 })
  await assert.rejects(() => c.health(), isTimeout)
})

test('client times out while reading a slow response body', async () => {
  const slowBody = (url, init = {}) => Promise.resolve({
    ok: true,
    status: 200,
    text: () => new Promise((resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(abortError()))
    }),
  })
  const c = createClient({ url: 'http://gui-kit.test', fetch: slowBody, timeoutMs: 20 })
  await assert.rejects(() => c.state(), isTimeout)
})

test('client times out a hanging media read', async () => {
  const c = createClient({
    url: 'http://gui-kit.test',
    lease: 'secret',
    fetch: hangingFetch(),
    timeoutMs: 20,
  })
  await assert.rejects(() => c.media('2026-01-01/frame.png'), isTimeout)
})

test('per-request timeoutMs overrides the client default', async () => {
  const c = createClient({
    url: 'http://gui-kit.test',
    fetch: hangingFetch(),
    timeoutMs: 5_000,
  })
  const started = Date.now()
  await assert.rejects(() => c.health({ timeoutMs: 20 }), isTimeout)
  assert.ok(Date.now() - started < 1_000, 'did not wait for the 5 s default')
})

test('a completed request clears its abort timer', async () => {
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const created = []
  const cleared = []
  let capture = false

  globalThis.setTimeout = (fn, ms, ...args) => {
    const id = realSetTimeout(fn, ms, ...args)
    if (capture) created.push(id)
    return id
  }
  globalThis.clearTimeout = (id) => {
    if (capture && created.includes(id)) cleared.push(id)
    return realClearTimeout(id)
  }

  try {
    const c = createClient({
      url: 'http://gui-kit.test',
      fetch: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true }),
      }),
      timeoutMs: 30_000,
    })
    capture = true
    assert.equal((await c.health()).ok, true)
  } finally {
    capture = false
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
  }

  assert.equal(created.length, 1)
  assert.deepEqual(cleared, created, 'the abort timer is cleared after the body')
})
