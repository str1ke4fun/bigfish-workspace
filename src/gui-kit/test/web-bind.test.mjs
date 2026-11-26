import test from 'node:test'
import assert from 'node:assert/strict'

import { createCapabilities, isInputCapability } from '../lib/capabilities.js'
import { bindBrowser, browserState, prepareBrowser } from '../lib/web.js'
import { targetKey } from '../lib/targets.js'

const ALLOWED = 'https://app.example.com/dashboard?tab=1'

const PREPARE_STATE = {
  structuredContent: {
    browser_pid: 4242,
    window_id: 77,
    target_id: 'T-1',
    tab_id: 'tab-9',
    url: 'https://app.example.com/',
  },
}

const BROWSER_STATE = {
  structuredContent: {
    browser_pid: 4242,
    target_id: 'T-1',
    tab_id: 'tab-9',
    url: ALLOWED,
    title: 'Dashboard',
    // Must never leave the process.
    cookies: [{ name: 'sid', value: 'secret-cookie' }],
    localStorage: { token: 'secret-token' },
    profile: { dir: 'C:/profiles/saas' },
  },
}

/** Fresh lease per call so budget/claim state cannot leak between tests. */
function webLease(overrides = {}) {
  return {
    id: 'lse_web_test',
    mode: 'managed',
    apps: { allow: ['chrome'], deny: [] },
    web: { origins: ['https://app.example.com'] },
    detail: {},
    defaultDetail: 'structure',
    input: {},
    defaultInput: 'allow',
    budget: { maxActions: 40, maxActionsPer10s: 8, maxTypedChars: 5000 },
    ...overrides,
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function fakeDriver({ prepare = PREPARE_STATE, state = BROWSER_STATE, media } = {}) {
  const calls = []
  const driver = {
    calls,
    media,
    async call(tool, args = {}) {
      calls.push({ tool, args })
      if (tool === 'browser_prepare') {
        return typeof prepare === 'function' ? prepare(tool, args) : clone(prepare)
      }
      if (tool === 'get_browser_state') {
        return typeof state === 'function' ? state(tool, args) : clone(state)
      }
      throw new Error(`unexpected tool: ${tool}`)
    },
  }
  return driver
}

function errorResult(code) {
  return {
    isError: true,
    structuredContent: { error_code: code },
    content: [{ type: 'text', text: `driver failure: ${code} cookie=secret-cookie` }],
  }
}

function callsOf(driver, tool) {
  return driver.calls.filter((call) => call.tool === tool)
}

/* ------------------------------------------------------------------ prepare */

test('isolated_named launches and returns a tab target', async () => {
  const driver = fakeDriver()
  const r = await prepareBrowser({
    driver,
    lease: webLease(),
    mode: 'isolated_named',
    name: 'saas',
    allowLaunch: true,
  })

  assert.equal(r.target.kind, 'tab')
  assert.equal(r.browserPid, 4242)
  assert.equal(r.targetId, 'T-1')
  assert.equal(r.tabId, 'tab-9')
  assert.equal(targetKey(r.target), 't:4242:T-1:tab-9')

  const [prepare] = callsOf(driver, 'browser_prepare')
  assert.deepEqual(prepare.args, {
    allow_launch: true,
    profile: { mode: 'isolated_named', name: 'saas' },
    delivery_mode: 'background',
  })
  const [state] = callsOf(driver, 'get_browser_state')
  assert.deepEqual(state.args, { target_id: 'T-1', tab_id: 'tab-9' })
})

test('isolated_new omits the name and defaults allow_launch to false', async () => {
  const driver = fakeDriver()
  const r = await prepareBrowser({ driver, lease: webLease(), mode: 'isolated_new' })
  assert.equal(r.target.kind, 'tab')
  const [prepare] = callsOf(driver, 'browser_prepare')
  assert.deepEqual(prepare.args.profile, { mode: 'isolated_new' })
  assert.equal(prepare.args.allow_launch, false)
})

test('invalid profile modes and missing names are BAD_ARGS before driver traffic', async () => {
  const driver = fakeDriver()
  await assert.rejects(
    () => prepareBrowser({ driver, lease: webLease(), mode: 'shared', allowLaunch: true }),
    (err) => err.code === 'BAD_ARGS',
  )
  await assert.rejects(
    () => prepareBrowser({ driver, lease: webLease(), mode: 'isolated_named', allowLaunch: true }),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.equal(driver.calls.length, 0)
})

test('a tab origin outside lease.web.origins is ORIGIN_NOT_ALLOWED', async () => {
  const driver = fakeDriver({
    state: {
      structuredContent: {
        target_id: 'T-1',
        tab_id: 'tab-9',
        url: 'https://evil.example/steal',
      },
    },
  })
  await assert.rejects(
    () => prepareBrowser({ driver, lease: webLease(), mode: 'isolated_new', allowLaunch: true }),
    (err) => err.code === 'ORIGIN_NOT_ALLOWED',
  )
})

test('a missing or invalid tab URL fails closed as ORIGIN_NOT_ALLOWED', async () => {
  for (const url of [undefined, '', 'not a url', 'about:blank']) {
    const driver = fakeDriver({
      state: { structuredContent: { target_id: 'T-1', tab_id: 'tab-9', url } },
    })
    await assert.rejects(
      () => prepareBrowser({ driver, lease: webLease(), mode: 'isolated_new', allowLaunch: true }),
      (err) => err.code === 'ORIGIN_NOT_ALLOWED',
      `url=${String(url)}`,
    )
  }
})

test('a lease with no web origins never reaches the driver', async () => {
  const driver = fakeDriver()
  await assert.rejects(
    () => prepareBrowser({
      driver,
      lease: webLease({ web: { origins: [] } }),
      mode: 'isolated_new',
      allowLaunch: true,
    }),
    (err) => err.code === 'ORIGIN_NOT_ALLOWED',
  )
  assert.equal(driver.calls.length, 0)
})

/* --------------------------------------------------------------------- bind */

test('existing-profile bind uses pid/window_id and mints ids from the state', async () => {
  const driver = fakeDriver({
    prepare: { structuredContent: { browser_pid: 555, window_id: 20 } },
    state: {
      structuredContent: {
        browser_pid: 555,
        target_id: 'T-2',
        tab_id: 'tab-3',
        url: ALLOWED,
        title: 'Existing',
      },
    },
  })

  const r = await bindBrowser({ driver, lease: webLease(), pid: 555, windowId: 20 })
  assert.equal(r.target.kind, 'tab')
  assert.equal(r.browserPid, 555)
  assert.equal(r.targetId, 'T-2')
  assert.equal(r.tabId, 'tab-3')
  assert.equal(targetKey(r.target), 't:555:T-2:tab-3')

  const [prepare] = callsOf(driver, 'browser_prepare')
  assert.deepEqual(prepare.args, {
    pid: 555,
    window_id: 20,
    strategy: { kind: 'existing_profile' },
    allow_launch: false,
    delivery_mode: 'background',
  })
  const [state] = callsOf(driver, 'get_browser_state')
  assert.deepEqual(state.args, { pid: 555, window_id: 20 })
})

test('existing-profile bind without the driver grant passes WEB_BIND_FAILED through', async () => {
  const driver = fakeDriver({ prepare: errorResult('web_bind_failed') })
  await assert.rejects(
    () => bindBrowser({ driver, lease: webLease(), pid: 555, windowId: 20 }),
    (err) => {
      assert.equal(err.code, 'WEB_BIND_FAILED')
      assert.equal(String(err.message).includes('secret-cookie'), false)
      return true
    },
  )
  assert.equal(callsOf(driver, 'get_browser_state').length, 0)
})

test('background_unavailable is passed through unchanged', async () => {
  const driver = fakeDriver({ prepare: errorResult('background_unavailable') })
  await assert.rejects(
    () => prepareBrowser({ driver, lease: webLease(), mode: 'isolated_new', allowLaunch: true }),
    (err) => err.code === 'BACKGROUND_UNAVAILABLE',
  )
})

test('a transport failure is a retryable DRIVER_EXIT', async () => {
  const driver = fakeDriver({
    prepare: () => {
      throw new Error('socket closed')
    },
  })
  await assert.rejects(
    () => prepareBrowser({ driver, lease: webLease(), mode: 'isolated_new', allowLaunch: true }),
    (err) => err.code === 'DRIVER_EXIT' && err.retryable === true,
  )
})

test('bind requires pid and windowId before calling the driver', async () => {
  const driver = fakeDriver()
  await assert.rejects(
    () => bindBrowser({ driver, lease: webLease(), pid: 0, windowId: 20 }),
    (err) => err.code === 'BAD_ARGS',
  )
  await assert.rejects(
    () => bindBrowser({ driver, lease: webLease(), pid: 555 }),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.equal(driver.calls.length, 0)
})

/* -------------------------------------------------------------------- state */

const TAB = { kind: 'tab', browserPid: 4242, targetId: 'T-1', tabId: 'tab-9' }

test('web state reads the tab by target_id/tab_id and never returns profile data', async () => {
  const driver = fakeDriver()
  const out = await browserState({ driver, lease: webLease(), target: TAB })

  assert.deepEqual(out, { url: ALLOWED, title: 'Dashboard' })
  const [state] = callsOf(driver, 'get_browser_state')
  assert.deepEqual(state.args, { target_id: 'T-1', tab_id: 'tab-9' })

  const text = JSON.stringify(out)
  assert.equal(text.includes('secret-cookie'), false)
  assert.equal(text.includes('secret-token'), false)
  assert.equal(text.includes('profiles/saas'), false)
})

test('web state refuses a disallowed origin from the fresh state', async () => {
  const driver = fakeDriver({
    state: {
      structuredContent: {
        target_id: 'T-1',
        tab_id: 'tab-9',
        url: 'https://evil.example/redirected',
      },
    },
  })
  await assert.rejects(
    () => browserState({ driver, lease: webLease(), target: TAB }),
    (err) => err.code === 'ORIGIN_NOT_ALLOWED',
  )
})

test('screenshot is requested only when asked and is stored through media', async () => {
  const saved = []
  const media = {
    async saveImage(buffer, options) {
      saved.push({ buffer, options })
      return { path: '/media/web-shot.png', id: 'web-shot.png' }
    },
  }
  const png = Buffer.from('fake-png-bytes')
  const driver = fakeDriver({
    state: {
      structuredContent: {
        target_id: 'T-1',
        tab_id: 'tab-9',
        url: ALLOWED,
        title: 'Dashboard',
        screenshot_base64: png.toString('base64'),
      },
    },
  })

  const out = await browserState({ driver, lease: webLease(), target: TAB, screenshot: true, media })
  assert.deepEqual(out.image, { path: '/media/web-shot.png' })
  assert.equal(saved.length, 1)
  assert.deepEqual(saved[0].buffer, png)
  assert.equal(saved[0].options.ext, 'png')
  const [state] = callsOf(driver, 'get_browser_state')
  assert.equal(state.args.include_screenshot, true)

  const plain = fakeDriver()
  await browserState({ driver: plain, lease: webLease(), target: TAB })
  const [noShot] = callsOf(plain, 'get_browser_state')
  assert.equal('include_screenshot' in noShot.args, false)
})

test('web state requires a complete tab target', async () => {
  const driver = fakeDriver()
  await assert.rejects(
    () => browserState({ driver, lease: webLease(), target: { kind: 'window', pid: 1, windowId: 2 } }),
    (err) => err.code === 'CAPTURE_INVALID',
  )
  await assert.rejects(
    () => browserState({ driver, lease: webLease(), target: { kind: 'tab', browserPid: 1, targetId: 'T' } }),
    (err) => err.code === 'CAPTURE_INVALID',
  )
  assert.equal(driver.calls.length, 0)
})

/* -------------------------------------------------------------- capabilities */

test('capability registry exposes web.prepare/bind/state as non-input', async () => {
  const driver = fakeDriver()
  const map = createCapabilities({
    driver,
    media: { saveImage: async () => ({ path: 'x' }) },
    leases: {},
    claims: {},
    now: Date.now,
  })

  for (const name of ['web.prepare', 'web.bind', 'web.state']) {
    assert.equal(map.has(name), true, name)
    assert.equal(isInputCapability(name), false, name)
  }

  const r = await map.get('web.prepare')(
    { mode: 'isolated_named', name: 'saas', allowLaunch: true },
    webLease(),
  )
  assert.equal(r.target.kind, 'tab')
  const [prepare] = callsOf(driver, 'browser_prepare')
  assert.equal(prepare.args.profile.mode, 'isolated_named')
  assert.equal(prepare.args.allow_launch, true)
})
