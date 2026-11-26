import test from 'node:test'
import assert from 'node:assert/strict'

import { createCapabilities, isInputCapability } from '../lib/capabilities.js'
import {
  bindBrowser,
  browserState,
  prepareBrowser,
  rememberWebTarget,
  webSnapshot,
} from '../lib/web.js'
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

/** Driver 0.55.0 shapes, captured from the real MCP driver. */
const PREPARE_055 = {
  structuredContent: {
    status: 'ok',
    prepared: true,
    action: 'launched_isolated_browser',
    prepared_pid: 4888,
    endpoint_ownership: { owned: true },
    lifecycle: { attached: true },
    side_effects: { launched: true },
  },
}

const BOUND_TAB = { kind: 'tab', browserPid: 4888, targetId: 'bt-1', tabId: 'tab-1' }

const BIND_055 = {
  structuredContent: {
    mode: 'bind',
    status: 'ok',
    target_id: 'bt-1',
    // The real bind probe was about:blank; use an allowed page here because
    // `bindBrowser` deliberately refuses the browser-owned initial page.
    tabs: [{ tab_id: 'tab-1', active: true, title: 'Dashboard', url: ALLOWED }],
    native_title: 'Dashboard - Google Chrome',
    binding_quality: 'exact',
    binding_route: 'native_cdp_window',
    mutation_allowed: true,
  },
}

const SNAPSHOT_055 = {
  structuredContent: {
    mode: 'snapshot',
    status: 'ok',
    target_id: 'bt-1',
    tab_id: 'tab-1',
    url: 'https://app.example.com/dashboard?tab=1',
    snapshot_id: 'p1',
    refs: [],
    truncated: false,
  },
}

const CHROME_055 = {
  pid: 4888,
  window_id: 73564,
  app_name: 'chrome.exe',
  title: 'about:blank - Google Chrome',
  bounds: { x: 0, y: 0, width: 1280, height: 900 },
  is_on_screen: true,
  minimized: false,
}

/**
 * Fresh lease per call so budget/claim state cannot leak between tests. Direct
 * `browserState` calls need the tab bound by this lease, just as the service
 * would have bound it before returning the target to a caller.
 */
function webLease(overrides = {}) {
  const lease = {
    id: 'lse_web_test',
    mode: 'managed',
    apps: { allow: ['chrome'], deny: [] },
    web: { origins: ['https://app.example.com'] },
    detail: {},
    // `web.state` screenshot/title tests need an image-capable grant.
    defaultDetail: 'full',
    input: {},
    defaultInput: 'allow',
    budget: { maxActions: 40, maxActionsPer10s: 8, maxTypedChars: 5000 },
    ...overrides,
  }
  rememberWebTarget(lease, TAB, 'chrome')
  return lease
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function fakeDriver({
  prepare = PREPARE_STATE,
  state = BROWSER_STATE,
  windows = [],
  media,
} = {}) {
  const calls = []
  const driver = {
    calls,
    media,
    async call(tool, args = {}) {
      calls.push({ tool, args })
      if (tool === 'list_windows') {
        return { structuredContent: { windows: clone(windows) } }
      }
      // Driver 0.55.0 refuses browser operations without an explicit session.
      if (!args.session) {
        return {
          isError: true,
          structuredContent: { error_code: 'authorization_host_failed' },
        }
      }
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

/** Assert the browser args minus the session, and that the session is set. */
function assertSessionArgs(actual, expected) {
  assert.equal(typeof actual.session, 'string')
  assert.ok(actual.session, 'browser calls must carry a session')
  const { session, ...rest } = actual
  assert.deepEqual(rest, expected)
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
  assert.equal(targetKey(r.target), 't:T-1:tab-9')

  const [prepare] = callsOf(driver, 'browser_prepare')
  assertSessionArgs(prepare.args, {
    allow_launch: true,
    profile: { mode: 'isolated_named', name: 'saas' },
    delivery_mode: 'background',
  })
  const [state] = callsOf(driver, 'get_browser_state')
  assertSessionArgs(state.args, { target_id: 'T-1', tab_id: 'tab-9' })
  // Prepare and its first state read share one driver session.
  assert.equal(prepare.args.session, state.args.session)
})

test('isolated_new omits the name and defaults allow_launch to false', async () => {
  const driver = fakeDriver()
  const r = await prepareBrowser({ driver, lease: webLease(), mode: 'isolated_new' })
  assert.equal(r.target.kind, 'tab')
  const [prepare] = callsOf(driver, 'browser_prepare')
  assert.deepEqual(prepare.args.profile, { mode: 'isolated_new' })
  assert.equal(prepare.args.allow_launch, false)
})

test('prepare captures the browser app for lease input policy', async () => {
  const driver = fakeDriver({
    windows: [
      { pid: 1, app_name: 'Other.exe' },
      { pid: 4242, app_name: 'Chrome.exe' },
    ],
  })
  const r = await prepareBrowser({
    driver,
    lease: webLease(),
    mode: 'isolated_named',
    name: 'saas',
    allowLaunch: true,
  })
  assert.equal(r.target.app, 'Chrome.exe')

  // When list_windows has no matching row, the state payload is the fallback.
  const fallback = fakeDriver({
    windows: [],
    state: {
      structuredContent: {
        ...BROWSER_STATE.structuredContent,
        app_name: 'Edge.exe',
      },
    },
  })
  const f = await prepareBrowser({
    driver: fallback,
    lease: webLease(),
    mode: 'isolated_named',
    name: 'saas',
    allowLaunch: true,
  })
  assert.equal(f.target.app, 'Edge.exe')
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

test('profile names are safe single path components', async () => {
  const bad = [
    '../x',
    '../../etc',
    '/absolute',
    '\\absolute',
    'C:\\Users\\me\\Profile',
    '.hidden',
    'a..b',
    'trailing.',
    'a b',
    'a/b',
    'a\\b',
    '-leading-dash',
    'a'.repeat(65),
  ]
  const driver = fakeDriver()
  for (const name of bad) {
    await assert.rejects(
      () => prepareBrowser({
        driver,
        lease: webLease(),
        mode: 'isolated_named',
        name,
        allowLaunch: true,
      }),
      (err) => err.code === 'BAD_ARGS',
      `name=${JSON.stringify(name)}`,
    )
  }
  await assert.rejects(
    () => prepareBrowser({
      driver,
      lease: webLease(),
      mode: 'isolated_new',
      name: 'ignored',
      allowLaunch: true,
    }),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.equal(driver.calls.length, 0)
})

test('a prepare result without tab ids falls back to bind-mode state', async () => {
  const driver = fakeDriver({
    prepare: { structuredContent: { browser_pid: 9, window_id: 88 } },
    state: (tool, args) => {
      assert.equal(typeof args.session, 'string')
      assert.ok(args.session)
      assert.deepEqual(
        { pid: args.pid, window_id: args.window_id },
        { pid: 9, window_id: 88 },
      )
      return {
        structuredContent: {
          browser_pid: 9,
          target_id: 'T-9',
          tab_id: 'tab-88',
          url: ALLOWED,
        },
      }
    },
  })
  const r = await prepareBrowser({ driver, lease: webLease(), mode: 'isolated_new', allowLaunch: true })
  assert.deepEqual(r.target, { kind: 'tab', browserPid: 9, targetId: 'T-9', tabId: 'tab-88' })
  assertSessionArgs(callsOf(driver, 'get_browser_state')[0].args, { pid: 9, window_id: 88 })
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

test('isolated prepare accepts a browser-owned initial page', async () => {
  for (const url of [undefined, '', 'about:blank', 'chrome://newtab']) {
    const driver = fakeDriver({
      state: { structuredContent: { target_id: 'T-1', tab_id: 'tab-9', url } },
    })
    const r = await prepareBrowser({ driver, lease: webLease(), mode: 'isolated_new', allowLaunch: true })
    assert.equal(r.targetId, 'T-1', `url=${String(url)}`)
  }
})

test('a non-initial malformed tab URL fails closed as ORIGIN_NOT_ALLOWED', async () => {
  for (const url of ['not a url', 'about:config', 'file:///etc/passwd']) {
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
  assert.equal(targetKey(r.target), 't:T-2:tab-3')

  const [prepare] = callsOf(driver, 'browser_prepare')
  assertSessionArgs(prepare.args, {
    pid: 555,
    window_id: 20,
    strategy: { kind: 'existing_profile' },
    allow_launch: false,
    delivery_mode: 'background',
  })
  const [state] = callsOf(driver, 'get_browser_state')
  assertSessionArgs(state.args, { pid: 555, window_id: 20 })
  assert.equal(prepare.args.session, state.args.session)
})

test('bind refuses an origin outside the lease allowlist', async () => {
  const driver = fakeDriver({
    prepare: { structuredContent: { browser_pid: 555, window_id: 20 } },
    state: {
      structuredContent: {
        browser_pid: 555,
        target_id: 'T-2',
        tab_id: 'tab-3',
        url: 'https://evil.example/',
      },
    },
  })
  await assert.rejects(
    () => bindBrowser({ driver, lease: webLease(), pid: 555, windowId: 20 }),
    (err) => err.code === 'ORIGIN_NOT_ALLOWED',
  )
})

test('existing-profile bind still refuses a browser-owned initial page', async () => {
  for (const url of ['about:blank', 'chrome://newtab', '']) {
    const driver = fakeDriver({
      prepare: { structuredContent: { browser_pid: 555, window_id: 20 } },
      state: {
        structuredContent: {
          browser_pid: 555,
          target_id: 'T-2',
          tab_id: 'tab-3',
          url,
        },
      },
    })
    await assert.rejects(
      () => bindBrowser({ driver, lease: webLease(), pid: 555, windowId: 20 }),
      (err) => err.code === 'ORIGIN_NOT_ALLOWED',
      `url=${JSON.stringify(url)}`,
    )
  }
})

test('bind refuses a driver-reported browser pid different from the caller pid', async () => {
  const driver = fakeDriver({
    prepare: { structuredContent: { browser_pid: 999, window_id: 20 } },
    state: {
      structuredContent: {
        browser_pid: 999,
        target_id: 'T-2',
        tab_id: 'tab-3',
        url: ALLOWED,
      },
    },
  })
  await assert.rejects(
    () => bindBrowser({ driver, lease: webLease(), pid: 555, windowId: 20 }),
    (err) => err.code === 'WEB_BIND_FAILED',
  )
})

test('windowId must be a string or finite number', async () => {
  const driver = fakeDriver()
  for (const windowId of [true, {}, [], Number.NaN]) {
    await assert.rejects(
      () => bindBrowser({ driver, lease: webLease(), pid: 555, windowId }),
      (err) => err.code === 'BAD_ARGS',
      `windowId=${String(windowId)}`,
    )
  }
  assert.equal(driver.calls.length, 0)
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

test('verbose free-text driver errors do not become lease-invalidating DRIVER_EXIT', async () => {
  const driver = fakeDriver({
    prepare: {
      isError: true,
      content: [{ type: 'text', text: 'transport timeout: socket closed by peer' }],
    },
  })
  await assert.rejects(
    () => prepareBrowser({ driver, lease: webLease(), mode: 'isolated_new', allowLaunch: true }),
    (err) => err.code === 'WEB_BIND_FAILED' && err.code !== 'DRIVER_EXIT',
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
  assertSessionArgs(state.args, { target_id: 'T-1', tab_id: 'tab-9' })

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

test('web state refuses a state payload for a different tab', async () => {
  const driver = fakeDriver({
    state: {
      structuredContent: {
        target_id: 'T-1',
        tab_id: 'tab-other',
        url: ALLOWED,
      },
    },
  })
  await assert.rejects(
    () => browserState({ driver, lease: webLease(), target: TAB }),
    (err) => err.code === 'TARGET_GONE',
  )
})

test('web state strips credentials from the returned URL', async () => {
  const driver = fakeDriver({
    state: {
      structuredContent: {
        target_id: 'T-1',
        tab_id: 'tab-9',
        url: 'https://user:secret@app.example.com/dashboard',
        title: 'Dashboard',
      },
    },
  })
  const out = await browserState({ driver, lease: webLease(), target: TAB })
  assert.equal(out.url, 'https://app.example.com/dashboard')
  assert.equal(out.url.includes('secret'), false)
})

test('screenshot state is fetched only after the origin check and stored through media', async () => {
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
  assert.deepEqual(out, {
    url: ALLOWED,
    title: 'Dashboard',
    image: { path: '/media/web-shot.png' },
  })
  assert.equal(saved.length, 1)
  assert.deepEqual(saved[0].buffer, png)
  assert.equal(saved[0].options.ext, 'png')

  const stateCalls = callsOf(driver, 'get_browser_state')
  assert.equal(stateCalls.length, 2)
  assert.equal('include_screenshot' in stateCalls[0].args, false)
  assert.equal(stateCalls[1].args.include_screenshot, true)

  const plain = fakeDriver()
  await browserState({ driver: plain, lease: webLease(), target: TAB })
  const [noShot] = callsOf(plain, 'get_browser_state')
  assert.equal('include_screenshot' in noShot.args, false)
})

test('a requested screenshot without a media store is BAD_ARGS before driver traffic', async () => {
  const driver = fakeDriver()
  await assert.rejects(
    () => browserState({ driver, lease: webLease(), target: TAB, screenshot: true }),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.equal(driver.calls.length, 0)
})

test('a screenshot request that returns no bytes is CAPTURE_INVALID', async () => {
  const driver = fakeDriver()
  const media = { saveImage: async () => ({ path: '/media/x.png' }) }
  await assert.rejects(
    () => browserState({ driver, lease: webLease(), target: TAB, screenshot: true, media }),
    (err) => err.code === 'CAPTURE_INVALID',
  )
  assert.equal(callsOf(driver, 'get_browser_state').length, 2)
})

test('a screenshot state that moved to a disallowed origin is never stored', async () => {
  const saved = []
  const media = {
    async saveImage() {
      saved.push(true)
      return { path: '/media/x.png' }
    },
  }
  const png = Buffer.from('fake-png-bytes')
  let stateCalls = 0
  const driver = fakeDriver({
    state: () => {
      stateCalls += 1
      return {
        structuredContent: {
          target_id: 'T-1',
          tab_id: 'tab-9',
          url: stateCalls === 1 ? ALLOWED : 'https://evil.example/',
          screenshot_base64: png.toString('base64'),
        },
      }
    },
  })
  await assert.rejects(
    () => browserState({ driver, lease: webLease(), target: TAB, screenshot: true, media }),
    (err) => err.code === 'ORIGIN_NOT_ALLOWED',
  )
  assert.equal(saved.length, 0)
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

test('web.state obeys detail: structure/none hide content and deny pixels', async () => {
  const driver = fakeDriver()
  const structure = await browserState({
    driver,
    lease: webLease({ defaultDetail: 'structure' }),
    target: TAB,
  })
  assert.equal(structure.url, 'https://app.example.com')
  assert.equal(structure.title, '[标题已隐藏]')

  const none = await browserState({
    driver,
    lease: webLease({ defaultDetail: 'none' }),
    target: TAB,
  })
  assert.equal(none.url, '')
  assert.equal(none.title, '[标题已隐藏]')
  assert.equal(callsOf(driver, 'get_browser_state').length, 2, 'none reads metadata only once per call')

  await assert.rejects(
    () => browserState({
      driver,
      lease: webLease({ defaultDetail: 'structure' }),
      target: TAB,
      screenshot: true,
      media: { saveImage: async () => ({ path: 'x' }) },
    }),
    (err) => err.code === 'MODE_DENIED',
  )
})

test('web.state policy uses the bound tab app, not a spoofed target.app', async () => {
  const driver = fakeDriver()
  const lease = webLease({
    defaultDetail: 'structure',
    detail: { chrome: 'full', evil: 'structure' },
  })
  rememberWebTarget(lease, TAB, 'evil')
  const spoofed = { ...TAB, app: 'chrome' }
  const out = await browserState({ driver, lease, target: spoofed })
  // If caller `app` were trusted, chrome→full would expose the title. The
  // bound app (evil→structure) wins, so the title stays hidden.
  assert.equal(out.title, '[标题已隐藏]')
  assert.equal(out.url, 'https://app.example.com')
})

test('0.55.0 prepare uses prepared_pid and resolves the window through list_windows', async () => {
  const driver = fakeDriver({
    prepare: PREPARE_055,
    windows: [CHROME_055],
    state: (tool, args) => {
      // Bind mode is keyed by pid/window; snapshot mode by target/tab.
      if (args.window_id !== undefined) return BIND_055
      return SNAPSHOT_055
    },
  })

  const r = await prepareBrowser({
    driver,
    lease: webLease(),
    mode: 'isolated_new',
    allowLaunch: true,
  })

  assert.equal(r.browserPid, 4888)
  assert.equal(r.targetId, 'bt-1', 'target_id comes from the bind state')
  assert.equal(r.tabId, 'tab-1', 'tab_id comes from tabs[active]')
  assert.equal(targetKey(r.target), 't:bt-1:tab-1')
  const bind = callsOf(driver, 'get_browser_state').find((call) => call.args.window_id !== undefined)
  assertSessionArgs(bind.args, { pid: 4888, window_id: 73564 })
  // browser_prepare and the follow-up state read share the session.
  assert.equal(callsOf(driver, 'browser_prepare')[0].args.session, bind.args.session)
})

test('0.55.0 bind reads target/tab ids from tabs[] and keeps the tab title', async () => {
  const driver = fakeDriver({
    prepare: { structuredContent: { status: 'ok' } },
    windows: [CHROME_055],
    state: BIND_055,
  })
  const lease = webLease()
  const r = await bindBrowser({ driver, lease, pid: 4888, windowId: 73564 })

  assert.equal(r.browserPid, 4888)
  assert.equal(r.targetId, 'bt-1')
  assert.equal(r.tabId, 'tab-1')
  const labels = new Set(
    driver.calls
      .filter((call) => call.tool === 'browser_prepare' || call.tool === 'get_browser_state')
      .map((call) => call.args.session),
  )
  assert.equal(labels.size, 1)
  assert.ok([...labels][0], 'bind uses one explicit driver session')

  // Snapshot mode has no title; the bind-time tab title is carried instead.
  const state = await browserState({
    driver: fakeDriver({ windows: [CHROME_055], state: SNAPSHOT_055 }),
    lease,
    target: r.target,
  })
  assert.equal(state.title, 'Dashboard', 'bind-time tab title fills the missing snapshot title')
  assert.equal(state.url, ALLOWED)
})

test('webSnapshot without a driver title falls back to the bound tab title', async () => {
  const driver = fakeDriver({ windows: [CHROME_055], state: SNAPSHOT_055 })
  const lease = webLease()
  rememberWebTarget(lease, BOUND_TAB, 'chrome', 'Bound page title')

  const snap = await webSnapshot({
    driver,
    lease,
    target: BOUND_TAB,
    detail: 'full',
    screenshot: false,
  })
  assert.equal(snap.title, 'Bound page title')
  assert.equal(snap.url, ALLOWED)
})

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

  const bindDriver = fakeDriver({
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
  const bindMap = createCapabilities({
    driver: bindDriver,
    media: { saveImage: async () => ({ path: 'x' }) },
    leases: {},
    claims: {},
    now: Date.now,
  })

  // snake_case window_id forwards to the bind tool call unchanged.
  const bound = await bindMap.get('web.bind')(
    { pid: 555, window_id: 20 },
    webLease(),
  )
  assert.equal(bound.targetId, 'T-2')
  assertSessionArgs(callsOf(bindDriver, 'browser_prepare')[0].args, {
    pid: 555,
    window_id: 20,
    strategy: { kind: 'existing_profile' },
    allow_launch: false,
    delivery_mode: 'background',
  })

  const bindTarget = { kind: 'tab', browserPid: 555, targetId: 'T-2', tabId: 'tab-3' }
  const state = await bindMap.get('web.state')({ target: bindTarget }, webLease())
  assert.equal(state.url, ALLOWED)
  assertSessionArgs(
    callsOf(bindDriver, 'get_browser_state').at(-1).args,
    { target_id: 'T-2', tab_id: 'tab-3' },
  )
  // prepare + state + app discovery, then one explicit web.state read.
  assert.equal(bindDriver.calls.length, 4)

  // Conflicting aliases are a client bug, not a preference.
  await assert.rejects(
    () => bindMap.get('web.bind')(
      { pid: 555, windowId: 20, window_id: 21 },
      webLease(),
    ),
    (err) => err.code === 'BAD_ARGS',
  )
  await assert.rejects(
    () => map.get('web.prepare')(
      { mode: 'isolated_new', allowLaunch: true, allow_launch: false },
      webLease(),
    ),
    (err) => err.code === 'BAD_ARGS',
  )
  // prepare + state + app discovery, then one explicit web.state read.
  assert.equal(bindDriver.calls.length, 4)
})
