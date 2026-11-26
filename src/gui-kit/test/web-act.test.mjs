import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createCapabilities, isInputCapability } from '../lib/capabilities.js'
import { createClaims } from '../lib/claims.js'
import {
  rememberWebTarget,
  webClick,
  webDialog,
  webDownload,
  webNavigate,
  webSelect,
  webSnapshot,
  webType,
  webUpload,
} from '../lib/web.js'

const ALLOWED = 'https://app.example.com/page'
const TAB = { kind: 'tab', browserPid: 4242, targetId: 'T-1', tabId: 'tab-9' }

const CDP_ELEMENTS = [
  { ref: 'p1:0', role: 'text', name: 'Welcome home', value: '' },
  { ref: 'p1:1', role: 'button', name: 'Sign in', value: '', actions: ['invoke'] },
]

let leaseSequence = 0

/**
 * Fresh lease per call so budget/claim/ref state cannot leak between tests.
 *
 * These tests drive the module directly, so they must register the tab the
 * way `prepareBrowser`/`bindBrowser` would: policy is read from the
 * server-side binding, never from caller `target.app`.
 */
function webLease(overrides = {}) {
  leaseSequence += 1
  const lease = {
    id: `lse_web_act_${leaseSequence}`,
    mode: 'managed',
    apps: { allow: ['chrome'], deny: [] },
    web: { origins: ['https://app.example.com'] },
    detail: {},
    // Most snapshot tests request `full`/`image`; grant them by default.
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

function browserState({ url = ALLOWED, title = 'Page', elements = CDP_ELEMENTS, extra = {} } = {}) {
  return {
    structuredContent: {
      target_id: 'T-1',
      tab_id: 'tab-9',
      url,
      title,
      snapshot_id: 'p1',
      elements: clone(elements),
      // Must never leave the process.
      cookies: [{ name: 'sid', value: 'secret-cookie' }],
      localStorage: { token: 'secret-token' },
      profile: { dir: 'C:/profiles/saas' },
      ...extra,
    },
  }
}

function fakeDriver({ state = browserState(), results = {} } = {}) {
  const calls = []
  return {
    calls,
    async call(tool, args = {}) {
      calls.push({ tool, args })
      // Driver 0.55.0 refuses browser operations without an explicit session.
      if ((tool === 'get_browser_state' || tool.startsWith('browser_')) && !args.session) {
        return {
          isError: true,
          structuredContent: { error_code: 'authorization_host_failed' },
        }
      }
      if (tool === 'get_browser_state') {
        return typeof state === 'function' ? state(tool, args) : clone(state)
      }
      if (Object.hasOwn(results, tool)) {
        const result = results[tool]
        return typeof result === 'function' ? result(tool, args) : clone(result)
      }
      if (
        tool === 'browser_navigate'
        || tool === 'browser_click'
        || tool === 'browser_type'
        || tool === 'browser_select'
        || tool === 'browser_set_input_files'
        || tool === 'browser_download'
        || tool === 'browser_dialog'
      ) {
        return { structuredContent: { ok: true } }
      }
      throw new Error(`unexpected tool: ${tool}`)
    },
  }
}

function callsOf(driver, tool) {
  return driver.calls.filter((call) => call.tool === tool)
}

/** Assert browser args minus the session, and that a session is present. */
function assertSessionArgs(actual, expected) {
  assert.equal(typeof actual.session, 'string')
  assert.ok(actual.session, 'browser calls must carry a session')
  const { session, ...rest } = actual
  assert.deepEqual(rest, expected)
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error('waitFor timed out')
}

function tempMedia() {
  const saved = []
  return {
    saved,
    async saveImage(buffer, options) {
      saved.push({ buffer, options })
      return { path: '/media/web-act.png' }
    },
  }
}

/** A 24-byte PNG header with real dimensions (enough for imageDimensions). */
function pngBuffer(width, height) {
  const buffer = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0)
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  return buffer
}

/* ---------------------------------------------------------------- navigate */

test('navigation outside origins is refused before calling the driver', async () => {
  const driver = fakeDriver()
  await assert.rejects(
    () => webNavigate({ driver, lease: webLease(), target: TAB, url: 'https://evil.example/' }),
    (err) => err.code === 'ORIGIN_NOT_ALLOWED',
  )
  assert.equal(driver.calls.length, 0)
})

test('navigation rejects non-http(s), malformed and userinfo-bearing URLs before the driver', async () => {
  const driver = fakeDriver()
  const urls = [
    '',
    'not a url',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:secret@app.example.com/steal',
  ]
  for (const url of urls) {
    await assert.rejects(
      () => webNavigate({ driver, lease: webLease(), target: TAB, url }),
      (err) => err.code === 'BAD_ARGS',
      `url=${JSON.stringify(url)}`,
    )
  }
  assert.equal(driver.calls.length, 0)
})

test('navigation re-checks the live origin, then navigates and returns the new URL/title', async () => {
  let reads = 0
  const driver = fakeDriver({
    state: () => {
      reads += 1
      return reads === 1
        ? browserState()
        : browserState({ url: 'https://app.example.com/next', title: 'Next' })
    },
  })

  const out = await webNavigate({
    driver,
    lease: webLease({ defaultDetail: 'full' }),
    target: TAB,
    url: 'https://app.example.com/next',
  })

  assert.deepEqual(out, {
    target: TAB,
    url: 'https://app.example.com/next',
    title: 'Next',
  })
  assert.deepEqual(driver.calls.map((call) => call.tool), [
    'get_browser_state',
    'browser_navigate',
    'get_browser_state',
  ])
  assertSessionArgs(callsOf(driver, 'browser_navigate')[0].args, {
    target_id: 'T-1',
    tab_id: 'tab-9',
    url: 'https://app.example.com/next',
  })
})

test('navigation can start from the browser-owned initial page', async () => {
  let reads = 0
  const driver = fakeDriver({
    state: () => {
      reads += 1
      return reads === 1
        ? browserState({ url: 'about:blank', title: 'New Tab' })
        : browserState({ url: ALLOWED, title: 'Page' })
    },
  })

  const out = await webNavigate({
    driver,
    lease: webLease({ defaultDetail: 'full' }),
    target: TAB,
    url: ALLOWED,
  })

  assert.equal(out.url, ALLOWED)
  assert.deepEqual(driver.calls.map((call) => call.tool), [
    'get_browser_state',
    'browser_navigate',
    'get_browser_state',
  ])
})

test('navigation from a disallowed http page still fails at preflight', async () => {
  const driver = fakeDriver({ state: browserState({ url: 'https://evil.example/' }) })
  await assert.rejects(
    () => webNavigate({ driver, lease: webLease(), target: TAB, url: ALLOWED }),
    (err) => err.code === 'ORIGIN_NOT_ALLOWED',
  )
  assert.deepEqual(driver.calls.map((call) => call.tool), ['get_browser_state'])
})

test('navigation hides the title and query/fragment at structure', async () => {
  let reads = 0
  const driver = fakeDriver({
    state: () => {
      reads += 1
      return reads === 1
        ? browserState()
        : browserState({ url: 'https://app.example.com/next?token=1#frag', title: 'Secret' })
    },
  })

  const out = await webNavigate({
    driver,
    lease: webLease({ defaultDetail: 'structure' }),
    target: TAB,
    url: 'https://app.example.com/next',
  })
  assert.equal(out.url, 'https://app.example.com')
  assert.equal(out.title, '[标题已隐藏]')
})

test('navigation refuses a post-navigation origin outside the allowlist', async () => {
  let reads = 0
  const driver = fakeDriver({
    state: () => {
      reads += 1
      return reads === 1
        ? browserState()
        : browserState({ url: 'https://evil.example/redirected' })
    },
  })

  await assert.rejects(
    () => webNavigate({
      driver,
      lease: webLease(),
      target: TAB,
      url: 'https://app.example.com/next',
    }),
    (err) => err.code === 'ORIGIN_NOT_ALLOWED',
  )
})

test('a redirect to a disallowed origin is refused on the next call', async () => {
  let reads = 0
  const driver = fakeDriver({
    state: () => {
      reads += 1
      // navigate preflight + post-state are allowed; later reads see the redirect.
      return reads <= 2
        ? browserState()
        : browserState({ url: 'https://evil.example/redirected' })
    },
  })

  await webNavigate({
    driver,
    lease: webLease(),
    target: TAB,
    url: 'https://app.example.com/next',
  })
  await assert.rejects(
    () => webClick({ driver, lease: webLease(), target: TAB, ref: 'p1:1' }),
    (err) => err.code === 'ORIGIN_NOT_ALLOWED',
  )
  assert.equal(callsOf(driver, 'browser_click').length, 0)
})

/* ------------------------------------------------------------------- click */

test('webClick requires a ref before any driver traffic', async () => {
  const driver = fakeDriver()
  await assert.rejects(
    () => webClick({ driver, lease: webLease(), target: TAB }),
    (err) => err.code === 'BAD_ARGS',
  )
  await assert.rejects(
    () => webClick({ driver, lease: webLease(), target: TAB, ref: '   ' }),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.equal(driver.calls.length, 0)
})

test('webClick re-checks origin, then clicks the semantic ref', async () => {
  const driver = fakeDriver()
  const out = await webClick({ driver, lease: webLease(), target: TAB, ref: 'p1:1' })

  assert.deepEqual(out, { ok: true })
  assert.deepEqual(driver.calls.map((call) => call.tool), [
    'get_browser_state',
    'browser_click',
  ])
  assertSessionArgs(callsOf(driver, 'browser_click')[0].args, {
    target_id: 'T-1',
    tab_id: 'tab-9',
    ref: 'p1:1',
  })
})

test('webClick refuses a disallowed live origin before clicking', async () => {
  const driver = fakeDriver({
    state: () => browserState({ url: 'https://evil.example/' }),
  })
  await assert.rejects(
    () => webClick({ driver, lease: webLease(), target: TAB, ref: 'p1:1' }),
    (err) => err.code === 'ORIGIN_NOT_ALLOWED',
  )
  assert.equal(callsOf(driver, 'browser_click').length, 0)
})

test('an observe lease cannot drive web input directly', async () => {
  const driver = fakeDriver()
  await assert.rejects(
    () => webClick({
      driver,
      lease: webLease({ mode: 'observe' }),
      target: TAB,
      ref: 'p1:1',
    }),
    (err) => err.code === 'MODE_DENIED',
  )
  assert.equal(driver.calls.length, 0)
})

test('web input honors defaultInput/per-app input and detail policy', async () => {
  const APP_TAB = { ...TAB, app: 'chrome' }

  const deniedDriver = fakeDriver()
  await assert.rejects(
    () => webClick({
      driver: deniedDriver,
      lease: webLease({ defaultInput: 'deny' }),
      target: TAB,
      ref: 'p1:1',
    }),
    (err) => err.code === 'INPUT_DENIED',
  )
  assert.equal(deniedDriver.calls.length, 0)

  await assert.rejects(
    () => webType({
      driver: deniedDriver,
      lease: webLease({ defaultInput: 'allow', input: { chrome: 'deny' } }),
      target: APP_TAB,
      ref: 'p1:2',
      text: 'hello',
    }),
    (err) => err.code === 'INPUT_DENIED',
  )
  assert.equal(deniedDriver.calls.length, 0)

  // detail 'none' wins over input policy.
  await assert.rejects(
    () => webClick({
      driver: deniedDriver,
      lease: webLease({ defaultDetail: 'none', defaultInput: 'deny' }),
      target: TAB,
      ref: 'p1:1',
    }),
    (err) => err.code === 'DETAIL_NONE',
  )
  await assert.rejects(
    () => webClick({
      driver: deniedDriver,
      lease: webLease({ defaultDetail: 'full', detail: { chrome: 'none' } }),
      target: APP_TAB,
      ref: 'p1:1',
    }),
    (err) => err.code === 'DETAIL_NONE',
  )
  await assert.rejects(
    () => webType({
      driver: deniedDriver,
      lease: webLease({ defaultDetail: 'none' }),
      target: TAB,
      ref: 'p1:2',
      text: 'hello',
    }),
    (err) => err.code === 'DETAIL_NONE',
  )
  assert.equal(deniedDriver.calls.length, 0)

  // Explicit per-app allow overrides a deny-by-default lease.
  const allowedDriver = fakeDriver()
  const out = await webClick({
    driver: allowedDriver,
    lease: webLease({ defaultInput: 'deny', input: { chrome: 'allow' } }),
    target: APP_TAB,
    ref: 'p1:1',
  })
  assert.deepEqual(out, { ok: true })
  assert.equal(callsOf(allowedDriver, 'browser_click').length, 1)
})

test('a ref from before a navigation is TARGET_GONE', async () => {
  const driver = fakeDriver()
  const lease = webLease()
  await webSnapshot({ driver, lease, target: TAB, detail: 'structure' })
  await webNavigate({
    driver,
    lease,
    target: TAB,
    url: 'https://app.example.com/next',
  })
  await assert.rejects(
    () => webClick({ driver, lease, target: TAB, ref: 'p1:1' }),
    (err) => err.code === 'TARGET_GONE',
  )
  assert.equal(callsOf(driver, 'browser_click').length, 0)
})

/* -------------------------------------------------------------------- type */

test('webType refuses credential-shaped text before any driver traffic', async () => {
  const driver = fakeDriver()
  await assert.rejects(
    () => webType({
      driver,
      lease: webLease(),
      target: TAB,
      ref: 'p1:2',
      text: 'sk-abcdefghijklmnop',
    }),
    (err) => err.code === 'INPUT_DENIED',
  )
  assert.equal(driver.calls.length, 0)
})

test('webType charges the typed-character budget before the driver', async () => {
  const driver = fakeDriver()
  await assert.rejects(
    () => webType({
      driver,
      lease: webLease({ budget: { maxActions: 10, maxActionsPer10s: 8, maxTypedChars: 2 } }),
      target: TAB,
      ref: 'p1:2',
      text: 'hello',
    }),
    (err) => err.code === 'ACTION_BUDGET',
  )
  assert.equal(driver.calls.length, 0)
})

test('webType forwards text and replace', async () => {
  const driver = fakeDriver()
  const out = await webType({
    driver,
    lease: webLease(),
    target: TAB,
    ref: 'p1:2',
    text: 'hello',
    replace: true,
  })

  assert.deepEqual(out, { ok: true })
  assertSessionArgs(callsOf(driver, 'browser_type')[0].args, {
    target_id: 'T-1',
    tab_id: 'tab-9',
    ref: 'p1:2',
    text: 'hello',
    replace: true,
  })
})

/* ------------------------------------------------------------------ select */

test('webSelect forwards the option value', async () => {
  const driver = fakeDriver()
  const out = await webSelect({
    driver,
    lease: webLease(),
    target: TAB,
    ref: 'p1:3',
    value: 'weekly',
  })

  assert.deepEqual(out, { ok: true })
  assertSessionArgs(callsOf(driver, 'browser_select')[0].args, {
    target_id: 'T-1',
    tab_id: 'tab-9',
    ref: 'p1:3',
    value: 'weekly',
  })
})

/* ------------------------------------------------------------------ upload */

test('webUpload rejects relative, missing and non-file paths before the driver', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gui-kit-web-upload-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const subdir = join(dir, 'nested')
  await mkdir(subdir)

  const driver = fakeDriver()
  const bad = [
    'relative.txt',
    join(dir, 'missing.txt'),
    subdir,
    '',
    [join(dir, 'x')],
  ]
  for (const paths of bad) {
    await assert.rejects(
      () => webUpload({ driver, lease: webLease(), target: TAB, ref: 'p1:4', paths }),
      (err) => err.code === 'BAD_ARGS',
      `paths=${JSON.stringify(paths)}`,
    )
  }
  assert.equal(driver.calls.length, 0)
})

test('webUpload forwards absolute existing file paths', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gui-kit-web-upload-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'note.txt')
  await writeFile(file, 'hello')

  const driver = fakeDriver()
  const out = await webUpload({
    driver,
    lease: webLease(),
    target: TAB,
    ref: 'p1:4',
    paths: [file],
  })

  assert.deepEqual(out, { ok: true })
  assertSessionArgs(callsOf(driver, 'browser_set_input_files')[0].args, {
    target_id: 'T-1',
    tab_id: 'tab-9',
    ref: 'p1:4',
    paths: [file],
  })
})

test('webUpload maps Windows drive paths for host existence checks', async () => {
  const seen = []
  const driver = fakeDriver()
  const out = await webUpload({
    driver,
    lease: webLease(),
    target: TAB,
    ref: 'p1:4',
    paths: ['C:\\Users\\me\\note.txt'],
    statFile: async (path) => {
      seen.push(path)
      return { isFile: () => true }
    },
  })
  assert.deepEqual(out, { ok: true })
  assert.deepEqual(seen, ['/mnt/c/Users/me/note.txt'])
  assert.deepEqual(
    callsOf(driver, 'browser_set_input_files')[0].args.paths,
    ['C:\\Users\\me\\note.txt'],
  )

  // An injected mapper/stat is honoured and the original path still goes out.
  const mapped = []
  const mappedDriver = fakeDriver()
  await webUpload({
    driver: mappedDriver,
    lease: webLease(),
    target: TAB,
    ref: 'p1:4',
    paths: ['D:\\work\\x.pdf'],
    hostPath: (path) => {
      mapped.push(path)
      return '/virtual/x.pdf'
    },
    statFile: async (path) => ({ isFile: () => path === '/virtual/x.pdf' }),
  })
  assert.deepEqual(mapped, ['D:\\work\\x.pdf'])
  assert.deepEqual(
    callsOf(mappedDriver, 'browser_set_input_files')[0].args.paths,
    ['D:\\work\\x.pdf'],
  )
})

test('an over-budget upload checks the budget before any filesystem stat', async () => {
  const lease = webLease({ budget: { maxActions: 1, maxActionsPer10s: 8, maxTypedChars: 50 } })
  const driver = fakeDriver()
  await webClick({ driver, lease, target: TAB, ref: 'p1:1', now: () => 1_000 })

  let stats = 0
  await assert.rejects(
    () => webUpload({
      driver,
      lease,
      target: TAB,
      ref: 'p1:4',
      paths: ['/virtual/note.txt'],
      now: () => 20_000,
      statFile: async () => {
        stats += 1
        return { isFile: () => true }
      },
    }),
    (err) => err.code === 'ACTION_BUDGET',
  )
  assert.equal(stats, 0)
})

/* ---------------------------------------------------------------- download */

test('webDownload requires an absolute, existing directory', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gui-kit-web-download-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'file.txt')
  await writeFile(file, 'hello')

  const driver = fakeDriver()
  for (const directory of ['relative', join(dir, 'missing'), file, '']) {
    await assert.rejects(
      () => webDownload({ driver, lease: webLease(), target: TAB, ref: 'p1:5', directory }),
      (err) => err.code === 'BAD_ARGS',
      `directory=${JSON.stringify(directory)}`,
    )
  }
  assert.equal(driver.calls.length, 0)
})

test('webDownload forwards the directory and returns only file names', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gui-kit-web-download-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const downloaded = join(dir, 'report.pdf')

  const driver = fakeDriver({
    results: {
      browser_download: {
        structuredContent: {
          ok: true,
          files: [{ path: downloaded, contents: 'secret-file-contents' }],
          filename: downloaded,
          contents: 'secret-file-contents',
        },
      },
    },
  })

  const out = await webDownload({
    driver,
    lease: webLease(),
    target: TAB,
    ref: 'p1:5',
    directory: dir,
  })

  assert.deepEqual(out, { ok: true, files: ['report.pdf'] })
  const text = JSON.stringify(out)
  assert.equal(text.includes(dir), false)
  assert.equal(text.includes('secret-file-contents'), false)
  assertSessionArgs(callsOf(driver, 'browser_download')[0].args, {
    target_id: 'T-1',
    tab_id: 'tab-9',
    ref: 'p1:5',
    directory: dir,
  })
})

test('the web.download capability audits file names but never contents', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gui-kit-web-download-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const downloaded = join(dir, 'report.pdf')
  const entries = []
  const driver = fakeDriver({
    results: {
      browser_download: {
        structuredContent: {
          ok: true,
          files: [{ path: downloaded, contents: 'secret-file-contents' }],
        },
      },
    },
  })
  const map = createCapabilities({
    driver,
    media: { saveImage: async () => ({ path: 'x' }) },
    leases: {},
    claims: {},
    now: () => 1,
    audit: {
      write(entry) {
        entries.push(entry)
      },
    },
  })

  const lease = webLease()
  const out = await map.get('web.download')(
    { target: TAB, ref: 'p1:5', directory: dir },
    lease,
  )

  assert.deepEqual(out, { ok: true, files: ['report.pdf'] })
  assert.deepEqual(entries, [{
    kind: 'download',
    name: 'web.download',
    leaseId: lease.id,
    files: ['report.pdf'],
  }])
  assert.equal(JSON.stringify(entries).includes('secret-file-contents'), false)
  assert.equal(JSON.stringify(entries).includes(dir), false)
})

/* ------------------------------------------------------------------ dialog */

test('webDialog requires an action and forwards it', async () => {
  const driver = fakeDriver()
  await assert.rejects(
    () => webDialog({ driver, lease: webLease(), target: TAB, action: '  ' }),
    (err) => err.code === 'BAD_ARGS',
  )
  for (const action of ['ignore', 'confirm', 'ACCEPT-EVERYTHING']) {
    await assert.rejects(
      () => webDialog({ driver, lease: webLease(), target: TAB, action }),
      (err) => err.code === 'BAD_ARGS',
      action,
    )
  }
  assert.equal(driver.calls.length, 0)

  const out = await webDialog({ driver, lease: webLease(), target: TAB, action: 'accept' })
  assert.deepEqual(out, { ok: true })
  assertSessionArgs(callsOf(driver, 'browser_dialog')[0].args, {
    target_id: 'T-1',
    tab_id: 'tab-9',
    action: 'accept',
  })
})

/* ---------------------------------------------------------------- snapshot */

test('webSnapshot maps CDP semantic refs and never returns profile data', async () => {
  const driver = fakeDriver()
  const out = await webSnapshot({
    driver,
    lease: webLease(),
    target: TAB,
    detail: 'full',
    screenshot: false,
  })

  assert.equal(out.url, ALLOWED)
  assert.equal(out.title, 'Page')
  assert.deepEqual(out.elements, [
    {
      ref: 'p1:0',
      role: 'text',
      name: 'Welcome home',
      value: '',
      actions: [],
      frame: null,
    },
    {
      ref: 'p1:1',
      role: 'button',
      name: 'Sign in',
      value: '',
      actions: ['invoke'],
      frame: null,
    },
  ])

  const text = JSON.stringify(out)
  assert.equal(text.includes('secret-cookie'), false)
  assert.equal(text.includes('secret-token'), false)
  assert.equal(text.includes('profiles/saas'), false)
})

test('webSnapshot maps 0.55.0 snapshot refs[] onto elements', async () => {
  const driver = fakeDriver({
    state: () => ({
      structuredContent: {
        mode: 'snapshot',
        status: 'ok',
        target_id: 'T-1',
        tab_id: 'tab-9',
        url: ALLOWED,
        snapshot_id: 'p1',
        // Exact 0.55.0 shape: refs rows use `node`/`label`, not role/name.
        refs: [{ ref: 'p1:0', node: 'input', label: 'name=q id=q', frame: 'main' }],
        truncated: false,
      },
    }),
  })
  const out = await webSnapshot({
    driver,
    lease: webLease(),
    target: TAB,
    detail: 'full',
    screenshot: false,
  })
  assert.equal(out.elements.length, 1)
  assert.equal(out.elements[0].ref, 'p1:0')
  assert.equal(out.elements[0].role, 'input')
  assert.equal(out.elements[0].name, 'name=q id=q')
})

test('webSnapshot detail structure redacts body text but keeps control names', async () => {
  const driver = fakeDriver()
  const out = await webSnapshot({
    driver,
    lease: webLease(),
    target: TAB,
    detail: 'structure',
  })

  const [text, button] = out.elements
  assert.equal(text.role, 'text')
  assert.equal(text.name, '[text:12]')
  assert.equal(button.role, 'button')
  assert.equal(button.name, 'Sign in')
})

test('webSnapshot structure hides the title and drops query/fragment from the URL', async () => {
  const driver = fakeDriver({
    state: () => browserState({
      url: 'https://app.example.com/page?token=secret#frag',
      title: 'Secret page',
    }),
  })
  const out = await webSnapshot({ driver, lease: webLease(), target: TAB, detail: 'structure' })
  assert.equal(out.url, 'https://app.example.com')
  assert.equal(out.title, '[标题已隐藏]')
})

test('webSnapshot detail none reads no page state at all', async () => {
  const driver = fakeDriver()
  const out = await webSnapshot({
    driver,
    lease: webLease(),
    target: TAB,
    detail: 'none',
  })

  assert.equal(driver.calls.length, 0)
  assert.equal(out.detail, 'none')
  assert.deepEqual(out.elements, [])
  assert.equal(out.url, '')
})

test('webSnapshot screenshot uses include_screenshot in a second read and stores via media', async () => {
  const png = pngBuffer(640, 480)
  const driver = fakeDriver({
    state: () => browserState({ extra: { screenshot_base64: png.toString('base64') } }),
  })
  const media = tempMedia()

  const out = await webSnapshot({
    driver,
    lease: webLease({ defaultDetail: 'full' }),
    target: TAB,
    detail: 'image',
    media,
  })

  assert.deepEqual(out.image, { path: '/media/web-act.png', width: 640, height: 480 })
  assert.deepEqual(out.elements, [])
  assert.equal(media.saved.length, 1)
  assert.deepEqual(media.saved[0].buffer, png)
  assert.equal(media.saved[0].options.ext, 'png')

  const stateCalls = callsOf(driver, 'get_browser_state')
  assert.equal(stateCalls.length, 2)
  assert.equal('include_screenshot' in stateCalls[0].args, false)
  assert.equal(stateCalls[1].args.include_screenshot, true)
})

test('webSnapshot accepts an inline image block from the driver', async () => {
  const png = pngBuffer(10, 20)
  let reads = 0
  const driver = fakeDriver({
    state: () => {
      reads += 1
      if (reads === 1) return browserState()
      return {
        structuredContent: { target_id: 'T-1', tab_id: 'tab-9', url: ALLOWED, title: 'Page' },
        content: [{ type: 'image', data: png.toString('base64') }],
      }
    },
  })
  const media = tempMedia()

  const out = await webSnapshot({
    driver,
    lease: webLease(),
    target: TAB,
    detail: 'image',
    media,
  })
  assert.deepEqual(out.image, { path: '/media/web-act.png', width: 10, height: 20 })
  assert.deepEqual(media.saved[0].buffer, png)
})

test('webSnapshot forwards a tree query only at full and filters below full', async () => {
  // `full` may forward the driver query.
  const fullDriver = fakeDriver()
  await webSnapshot({
    driver: fullDriver,
    lease: webLease(),
    target: TAB,
    detail: 'full',
    screenshot: false,
    query: 'Sign',
  })
  assert.equal(callsOf(fullDriver, 'get_browser_state')[0].args.query, 'Sign')

  // Below `full` the driver query would be a substring oracle over redacted
  // body text: never forward it; filter the redacted rows client-side.
  const structureDriver = fakeDriver()
  const out = await webSnapshot({
    driver: structureDriver,
    lease: webLease(),
    target: TAB,
    detail: 'structure',
    query: 'Sign',
  })
  assert.equal('query' in callsOf(structureDriver, 'get_browser_state')[0].args, false)
  assert.deepEqual(out.elements.map((element) => element.name), ['Sign in'])
  assert.deepEqual(out.elements.map((element) => element.name).includes('[text:12]'), false)

  await assert.rejects(
    () => webSnapshot({ driver: fakeDriver(), lease: webLease(), target: TAB, detail: 'verbose' }),
    (err) => err.code === 'BAD_ARGS',
  )
})

test('detail only narrows: web snapshot cannot widen the lease grant', async () => {
  const cases = [
    ['structure', 'full'],
    ['structure', 'image'],
    ['image', 'structure'],
    ['image', 'full'],
    ['none', 'structure'],
    ['none', 'image'],
  ]
  for (const [grant, requested] of cases) {
    const driver = fakeDriver()
    const media = tempMedia()
    await assert.rejects(
      () => webSnapshot({
        driver,
        lease: webLease({ defaultDetail: grant }),
        target: TAB,
        detail: requested,
        screenshot: false,
        media,
      }),
      (err) => err.code === 'MODE_DENIED',
      `${grant} → ${requested}`,
    )
    assert.equal(driver.calls.length, 0, 'widening is refused before any driver traffic')
  }
})

test('web policy comes from the bound tab app, not a spoofed target.app', async () => {
  const driver = fakeDriver()
  const lease = webLease({
    defaultInput: 'deny',
    input: { chrome: 'allow' },
    detail: { evil: 'none' },
    defaultDetail: 'full',
  })
  // The server bound this tab under a denied app. The caller sends `app: chrome`
  // on the target, which must be ignored.
  rememberWebTarget(lease, TAB, 'evil')
  const spoofed = { ...TAB, app: 'chrome' }
  await assert.rejects(
    () => webClick({ driver, lease, target: spoofed, ref: 'p1:1' }),
    (err) => err.code === 'DETAIL_NONE',
  )
  assert.equal(driver.calls.length, 0)

  // Unknown tabs fail closed even when the caller names an allowed app.
  const unknown = { kind: 'tab', browserPid: 4242, targetId: 'T-9', tabId: 'tab-unknown', app: 'chrome' }
  await assert.rejects(
    () => webClick({ driver, lease, target: unknown, ref: 'p1:1' }),
    (err) => err.code === 'WEB_NOT_READY',
  )
  assert.equal(driver.calls.length, 0)
})

test('full captures by default and screenshot:false opts out', async () => {
  const png = pngBuffer(100, 50)
  const driver = fakeDriver({
    state: () => browserState({ extra: { screenshot_base64: png.toString('base64') } }),
  })
  const media = tempMedia()
  const out = await webSnapshot({ driver, lease: webLease(), target: TAB, detail: 'full', media })
  assert.deepEqual(out.image, { path: '/media/web-act.png', width: 100, height: 50 })

  const plain = fakeDriver()
  const skipped = await webSnapshot({
    driver: plain,
    lease: webLease(),
    target: TAB,
    detail: 'full',
    screenshot: false,
  })
  assert.equal(skipped.image, null)
  assert.equal(callsOf(plain, 'get_browser_state').length, 1)
})

test('structure/none cannot request a screenshot; screenshot without media is BAD_ARGS', async () => {
  for (const call of [
    { detail: 'image' },
    { detail: 'full' },
    { detail: 'full', screenshot: true },
    { detail: 'structure', screenshot: true },
    { detail: 'none', screenshot: true },
  ]) {
    const driver = fakeDriver()
    await assert.rejects(
      () => webSnapshot({ driver, lease: webLease(), target: TAB, ...call }),
      (err) => err.code === 'BAD_ARGS',
      JSON.stringify(call),
    )
    assert.equal(driver.calls.length, 0)
  }
})

test('webSnapshot with no screenshot bytes is CAPTURE_INVALID', async () => {
  const driver = fakeDriver()
  const media = tempMedia()
  await assert.rejects(
    () => webSnapshot({ driver, lease: webLease(), target: TAB, detail: 'image', media }),
    (err) => err.code === 'CAPTURE_INVALID',
  )
})

test('webSnapshot refuses a disallowed live origin', async () => {
  const driver = fakeDriver({
    state: () => browserState({ url: 'https://evil.example/' }),
  })
  await assert.rejects(
    () => webSnapshot({ driver, lease: webLease(), target: TAB, detail: 'structure' }),
    (err) => err.code === 'ORIGIN_NOT_ALLOWED',
  )
})

/* ----------------------------------------------------------- error mapping */

test('driver background_unavailable is preserved without leaking driver text', async () => {
  const driver = fakeDriver({
    results: {
      browser_click: {
        isError: true,
        structuredContent: { error_code: 'background_unavailable' },
        content: [{ type: 'text', text: 'background_unavailable cookie=secret-cookie' }],
      },
    },
  })

  await assert.rejects(
    () => webClick({ driver, lease: webLease(), target: TAB, ref: 'p1:1' }),
    (err) => {
      assert.equal(err.code, 'BACKGROUND_UNAVAILABLE')
      assert.equal(String(err.message).includes('secret-cookie'), false)
      return true
    },
  )
})

test('an unrecognized action failure stays non-fatal instead of invalidating leases', async () => {
  const driver = fakeDriver({
    results: {
      browser_click: {
        isError: true,
        structuredContent: { error_code: 'not_interactable' },
      },
    },
  })
  await assert.rejects(
    () => webClick({ driver, lease: webLease(), target: TAB, ref: 'p1:1' }),
    (err) => err.code === 'CAPTURE_INVALID' && err.code !== 'DRIVER_EXIT',
  )
})

test('a transport failure during a web action is a retryable DRIVER_EXIT', async () => {
  const driver = fakeDriver({
    results: {
      browser_click: () => {
        throw new Error('socket closed')
      },
    },
  })
  await assert.rejects(
    () => webClick({ driver, lease: webLease(), target: TAB, ref: 'p1:1' }),
    (err) => err.code === 'DRIVER_EXIT' && err.retryable === true,
  )
})

/* --------------------------------------------------------------- budget */

test('web input actions consume the lease action budget before driver traffic', async () => {
  const lease = webLease({ budget: { maxActions: 1, maxActionsPer10s: 8, maxTypedChars: 50 } })
  const driver = fakeDriver()

  await webClick({ driver, lease, target: TAB, ref: 'p1:1', now: () => 1_000 })
  const callsAfterFirst = driver.calls.length
  await assert.rejects(
    () => webClick({ driver, lease, target: TAB, ref: 'p1:1', now: () => 20_000 }),
    (err) => err.code === 'ACTION_BUDGET',
  )
  assert.equal(driver.calls.length, callsAfterFirst)
})

test('web input claims produce TARGET_BUSY for another lease and release after', async () => {
  const claims = createClaims({ now: () => 1 })
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let entered = false
  const driver = fakeDriver({
    state: async () => {
      if (!entered) {
        entered = true
        await gate
      }
      return browserState()
    },
  })

  const first = webClick({
    driver,
    claims,
    lease: webLease({ id: 'lse_first' }),
    target: TAB,
    ref: 'p1:1',
  })
  await waitFor(() => entered)
  assert.equal(claims.owner('t:T-1:tab-9'), 'lse_first')

  await assert.rejects(
    () => webClick({
      driver,
      claims,
      lease: webLease({ id: 'lse_second' }),
      target: TAB,
      ref: 'p1:1',
    }),
    (err) => err.code === 'TARGET_BUSY',
  )

  release()
  await first
  assert.equal(claims.owner('t:T-1:tab-9'), null)
})

test('same targetId/tabId with a different browserPid shares one claim key', async () => {
  const claims = createClaims({ now: () => 2 })
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let entered = false
  const driver = fakeDriver({
    state: async () => {
      if (!entered) {
        entered = true
        await gate
      }
      return browserState()
    },
  })
  const otherPid = { ...TAB, browserPid: 999 }

  const first = webClick({
    driver,
    claims,
    lease: webLease({ id: 'lse_first' }),
    target: TAB,
    ref: 'p1:1',
  })
  await waitFor(() => entered)
  assert.equal(claims.owner('t:T-1:tab-9'), 'lse_first')

  await assert.rejects(
    () => webClick({
      driver,
      claims,
      lease: webLease({ id: 'lse_second' }),
      target: otherPid,
      ref: 'p1:1',
    }),
    (err) => err.code === 'TARGET_BUSY',
  )

  release()
  await first
})

/* ------------------------------------------------------------- capabilities */

test('capability registry exposes web observation and action names', () => {
  const map = createCapabilities({
    driver: fakeDriver(),
    media: { saveImage: async () => ({ path: 'x' }) },
    leases: {},
    claims: {},
    now: Date.now,
  })

  const names = [
    'web.snapshot',
    'web.navigate',
    'web.click',
    'web.type',
    'web.select',
    'web.upload',
    'web.download',
    'web.dialog',
  ]
  for (const name of names) assert.equal(map.has(name), true, name)

  for (const name of ['web.click', 'web.type', 'web.select', 'web.upload', 'web.dialog']) {
    assert.equal(isInputCapability(name), true, name)
  }
  for (const name of ['web.snapshot', 'web.navigate', 'web.download']) {
    assert.equal(isInputCapability(name), false, name)
  }
})

test('web.click through the registry locks the target and forwards the ref', async () => {
  const driver = fakeDriver()
  const map = createCapabilities({
    driver,
    media: { saveImage: async () => ({ path: 'x' }) },
    leases: {},
    claims: {},
    now: () => 1,
  })

  const out = await map.get('web.click')({ target: TAB, ref: 'p1:1' }, webLease())
  assert.deepEqual(out, { ok: true })
  assertSessionArgs(callsOf(driver, 'browser_click')[0].args, {
    target_id: 'T-1',
    tab_id: 'tab-9',
    ref: 'p1:1',
  })
})

test('every browser operation uses the binding session', async () => {
  const driver = fakeDriver()
  const lease = webLease()
  const statFile = async () => ({
    isFile: () => true,
    isDirectory: () => true,
  })

  // A fresh snapshot gives click/type/select/download a current ref space.
  await webSnapshot({ driver, lease, target: TAB, detail: 'full', screenshot: false })
  await webNavigate({ driver, lease, target: TAB, url: ALLOWED })
  await webSnapshot({ driver, lease, target: TAB, detail: 'full', screenshot: false })
  await webClick({ driver, lease, target: TAB, ref: 'p1:1' })
  await webType({ driver, lease, target: TAB, ref: 'p1:2', text: 'hello' })
  await webSelect({ driver, lease, target: TAB, ref: 'p1:3', value: 'weekly' })
  await webUpload({
    driver,
    lease,
    target: TAB,
    ref: 'p1:4',
    paths: ['/virtual/note.txt'],
    statFile,
  })
  await webDownload({
    driver,
    lease,
    target: TAB,
    ref: 'p1:5',
    directory: '/virtual/downloads',
    statFile,
  })
  await webDialog({ driver, lease, target: TAB, action: 'accept' })

  const browserCalls = driver.calls.filter(
    (call) => call.tool === 'get_browser_state' || call.tool.startsWith('browser_'),
  )
  assert.ok(browserCalls.length > 0)
  for (const call of browserCalls) {
    assert.equal(typeof call.args.session, 'string', call.tool)
    assert.ok(call.args.session, call.tool)
  }
  const labels = new Set(browserCalls.map((call) => call.args.session))
  assert.equal(labels.size, 1, 'every operation reuses the binding session')

  const tools = new Set(driver.calls.map((call) => call.tool))
  for (const tool of [
    'browser_navigate',
    'browser_click',
    'browser_type',
    'browser_select',
    'browser_set_input_files',
    'browser_download',
    'browser_dialog',
  ]) {
    assert.equal(tools.has(tool), true, tool)
  }
})
