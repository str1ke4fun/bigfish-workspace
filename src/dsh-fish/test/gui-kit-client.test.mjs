import test from 'node:test'
import assert from 'node:assert/strict'

import { createGuiKitClient } from '../lib/gui-kit-client.js'

/**
 * Minimal fetch double: records every request and answers with a JSON body.
 * The handler returns `{ status, body }`; `body` is serialized like the real
 * control plane does.
 */
function fakeFetch(handler) {
  const calls = []
  const fetch = async (url, init = {}) => {
    calls.push({ url, init })
    const { status = 200, body } = await handler(url, init)
    return {
      ok: status >= 200 && status < 300,
      status,
      async text() {
        return body === undefined ? '' : JSON.stringify(body)
      },
    }
  }
  fetch.calls = calls
  return fetch
}

test('createLease uses the control token and call uses the lease secret', async () => {
  const seen = []
  const fetch = fakeFetch((url, init) => {
    if (url.endsWith('/control/leases')) {
      seen.push(init)
      assert.equal(init.method, 'POST')
      assert.deepEqual(JSON.parse(init.body), { mode: 'managed' })
      return { body: { lease: { id: 'lse_1', mode: 'managed' }, secret: 's3cret' } }
    }
    if (url.endsWith('/call')) {
      seen.push(init)
      assert.equal(init.headers.Authorization, 'Bearer s3cret')
      assert.deepEqual(JSON.parse(init.body), { name: 'targets.list', args: { onScreen: false } })
      return { body: { ok: true, result: [{ windowId: 2 }] } }
    }
    throw new Error(`unexpected url ${url}`)
  })

  const client = createGuiKitClient({ url: 'http://127.0.0.1:8791/', token: 'ctrl', fetch })
  const created = await client.createLease({ mode: 'managed' })
  assert.equal(created.lease.id, 'lse_1')
  assert.equal(seen[0].headers['X-Control-Token'], 'ctrl')

  const result = await client.call('targets.list', { onScreen: false })
  assert.deepEqual(result, [{ windowId: 2 }])
})

test('call without a lease is LEASE_REQUIRED', async () => {
  const client = createGuiKitClient({
    url: 'http://127.0.0.1:8791',
    token: 'ctrl',
    fetch: fakeFetch(() => ({ body: { ok: true, result: null } })),
  })
  await assert.rejects(
    () => client.call('targets.list', {}),
    (err) => err.code === 'LEASE_REQUIRED',
  )
})

test('non-2xx { code } becomes a coded error and keeps the status', async () => {
  const client = createGuiKitClient({
    url: 'http://127.0.0.1:8791',
    token: 'ctrl',
    fetch: fakeFetch(() => ({
      status: 403,
      body: { ok: false, code: 'INPUT_DENIED', message: 'not allowed', retryable: false },
    })),
  })
  await assert.rejects(
    () => client.createLease({ mode: 'observe' }),
    (err) => err.code === 'INPUT_DENIED' && err.status === 403 && err.message === 'not allowed',
  )
})

test('a non-2xx response without JSON is INTERNAL, not BAD_ARGS', async () => {
  const client = createGuiKitClient({
    url: 'http://127.0.0.1:8791',
    token: 'ctrl',
    fetch: fakeFetch(() => ({ status: 502, body: undefined })),
  })
  await assert.rejects(
    () => client.state(),
    (err) => err.code === 'INTERNAL' && err.status === 502,
  )
})

test('an unreachable service is GUI_KIT_UNAVAILABLE and retryable', async () => {
  const client = createGuiKitClient({
    url: 'http://127.0.0.1:1',
    token: 'ctrl',
    fetch: async () => { throw new Error('connection refused') },
  })
  await assert.rejects(
    () => client.state(),
    (err) => err.code === 'GUI_KIT_UNAVAILABLE' && err.retryable === true,
  )
})

test('request timeouts are retryable GUI_KIT_UNAVAILABLE', async () => {
  const fetch = (url, init = {}) => new Promise((resolve, reject) => {
    init.signal?.addEventListener('abort', () => {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    })
  })
  const client = createGuiKitClient({ url: 'http://x', token: 'ctrl', fetch, timeoutMs: 15 })
  await assert.rejects(
    () => client.state(),
    (err) => err.code === 'GUI_KIT_UNAVAILABLE' && err.retryable === true,
  )
})

test('call honors the caller timeout instead of the client default', async () => {
  const fetch = (url, init = {}) => {
    if (url.endsWith('/control/leases')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        async text() { return JSON.stringify({ lease: { id: 'l1' }, secret: 's' }) },
      })
    }
    return new Promise((resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      })
    })
  }
  const client = createGuiKitClient({ url: 'http://x', token: 'ctrl', fetch, timeoutMs: 5000 })
  await client.createLease({})
  await assert.rejects(
    () => client.call('targets.list', {}, { timeoutMs: 10 }),
    (err) => err.code === 'GUI_KIT_UNAVAILABLE' && err.retryable === true,
  )
})

test('health, state and setDriver target the control plane', async () => {
  const urls = []
  const fetch = fakeFetch((url, init) => {
    urls.push({ url, init })
    if (url.endsWith('/health')) return { body: { ok: true } }
    if (url.endsWith('/control/state')) return { body: { ok: true, driver: null } }
    if (url.endsWith('/control/config/driver')) {
      assert.deepEqual(JSON.parse(init.body), { exe: '/mnt/c/tools/cua-driver.exe' })
      return { body: { ok: true, exe: '/mnt/c/tools/cua-driver.exe' } }
    }
    throw new Error(`unexpected url ${url}`)
  })
  const client = createGuiKitClient({ url: 'http://127.0.0.1:8791', token: 'ctrl', fetch })

  assert.equal((await client.health()).ok, true)
  assert.equal((await client.state()).ok, true)
  const out = await client.setDriver('/mnt/c/tools/cua-driver.exe')
  assert.equal(out.exe, '/mnt/c/tools/cua-driver.exe')
  assert.equal(urls[1].init.headers['X-Control-Token'], 'ctrl')
  assert.equal(urls[2].init.headers['X-Control-Token'], 'ctrl')
})

test('revokeLease posts the lease id back to the control plane', async () => {
  const fetch = fakeFetch((url, init) => {
    if (url.endsWith('/control/leases')) {
      return { body: { lease: { id: 'lse_9', mode: 'managed' }, secret: 's9' } }
    }
    if (url.endsWith('/control/leases/lse_9/revoke')) {
      assert.equal(init.method, 'POST')
      return { body: { ok: true, revoked: true } }
    }
    throw new Error(`unexpected url ${url}`)
  })
  const client = createGuiKitClient({ url: 'http://127.0.0.1:8791', token: 'ctrl', fetch })
  await client.createLease({ mode: 'managed' })
  const out = await client.revokeLease('lse_9')
  assert.equal(out.revoked, true)
})

test('a failed revoke still drops the lease secret', async () => {
  const fetch = fakeFetch((url) => {
    if (url.endsWith('/control/leases')) {
      return { body: { lease: { id: 'lse_1' }, secret: 's1' } }
    }
    if (url.endsWith('/revoke')) {
      return { status: 500, body: { ok: false, code: 'INTERNAL' } }
    }
    if (url.endsWith('/call')) return { body: { ok: true, result: 'ok' } }
    throw new Error(`unexpected url ${url}`)
  })
  const client = createGuiKitClient({ url: 'http://127.0.0.1:8791', token: 'ctrl', fetch })
  await client.createLease({})
  await assert.rejects(() => client.revokeLease('lse_1'), (err) => err.code === 'INTERNAL')
  await assert.rejects(
    () => client.call('targets.list', {}),
    (err) => err.code === 'LEASE_REQUIRED',
  )
})
