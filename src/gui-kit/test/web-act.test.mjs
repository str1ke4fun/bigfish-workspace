import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createCapabilities, isInputCapability } from '../lib/capabilities.js'
import {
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

/** Fresh lease per call so budget/claim state cannot leak between tests. */
function webLease(overrides = {}) {
  return {
    id: 'lse_web_act_test',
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
    lease: webLease(),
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
  assert.deepEqual(callsOf(driver, 'browser_navigate')[0].args, {
    target_id: 'T-1',
    tab_id: 'tab-9',
    url: 'https://app.example.com/next',
  })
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
  assert.deepEqual(callsOf(driver, 'browser_click')[0].args, {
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
  assert.deepEqual(callsOf(driver, 'browser_type')[0].args, {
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
  assert.deepEqual(callsOf(driver, 'browser_select')[0].args, {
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
  assert.deepEqual(callsOf(driver, 'browser_set_input_files')[0].args, {
    target_id: 'T-1',
    tab_id: 'tab-9',
    ref: 'p1:4',
    paths: [file],
  })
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
  assert.deepEqual(callsOf(driver, 'browser_download')[0].args, {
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

  const out = await map.get('web.download')(
    { target: TAB, ref: 'p1:5', directory: dir },
    webLease(),
  )

  assert.deepEqual(out, { ok: true, files: ['report.pdf'] })
  assert.deepEqual(entries, [{
    kind: 'download',
    name: 'web.download',
    leaseId: 'lse_web_act_test',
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
  assert.equal(driver.calls.length, 0)

  const out = await webDialog({ driver, lease: webLease(), target: TAB, action: 'accept' })
  assert.deepEqual(out, { ok: true })
  assert.deepEqual(callsOf(driver, 'browser_dialog')[0].args, {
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
  const png = Buffer.from('fake-png-bytes')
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

  assert.deepEqual(out.image, { path: '/media/web-act.png' })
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
  const png = Buffer.from('image-block-bytes')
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
  assert.deepEqual(out.image, { path: '/media/web-act.png' })
  assert.deepEqual(media.saved[0].buffer, png)
})

test('webSnapshot forwards a tree query and rejects an unknown detail', async () => {
  const driver = fakeDriver()
  await webSnapshot({
    driver,
    lease: webLease(),
    target: TAB,
    detail: 'structure',
    query: 'Sign',
  })
  assert.equal(callsOf(driver, 'get_browser_state')[0].args.query, 'Sign')

  await assert.rejects(
    () => webSnapshot({ driver, lease: webLease(), target: TAB, detail: 'verbose' }),
    (err) => err.code === 'BAD_ARGS',
  )
})

test('a full snapshot does not capture unless screenshot is true', async () => {
  const driver = fakeDriver()
  const out = await webSnapshot({
    driver,
    lease: webLease(),
    target: TAB,
    detail: 'full',
  })
  assert.equal(out.image, null)
  assert.equal(callsOf(driver, 'get_browser_state').length, 1)
})

test('webSnapshot without media for a requested screenshot is BAD_ARGS before the driver', async () => {
  for (const call of [
    { detail: 'image' },
    { detail: 'full', screenshot: true },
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
  assert.deepEqual(callsOf(driver, 'browser_click')[0].args, {
    target_id: 'T-1',
    tab_id: 'tab-9',
    ref: 'p1:1',
  })
})
