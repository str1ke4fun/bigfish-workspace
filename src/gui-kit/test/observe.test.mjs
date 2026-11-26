import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { assertCapture, clearCaptures } from '../lib/captures.js'
import {
  displaySnapshot,
  normalizeElements,
  redactElements,
  snapshot,
} from '../lib/observe.js'

// `list_windows` shape from the real driver (see targets.test.mjs).
const CODE_WINDOW = {
  window_id: 5,
  pid: 2,
  app_name: 'Code.exe',
  title: 'observe.js — gui-kit',
  bounds: { x: 10, y: 20, width: 900, height: 700 },
  is_on_screen: true,
  minimized: false,
}
const WEIXIN_WINDOW = {
  window_id: 2,
  pid: 1,
  app_name: 'Weixin.exe',
  title: '微信',
  bounds: { x: 0, y: 0, width: 800, height: 600 },
  is_on_screen: true,
  minimized: false,
}

// `tree_format:'elements'` shape from the real driver. The first row is body
// text (4 chars) so structure redaction has something to hide; the second is a
// control whose name must survive; the third carries a secret value.
const ELEMENTS = [
  {
    element_token: 's1:1',
    role: 'text',
    label: '晚间天气',
    value: '',
    frame: { x: 1, y: 2, width: 30, height: 40 },
    actions: [],
    parent_index: -1,
  },
  {
    element_token: 's1:2',
    role: 'button',
    label: '保存',
    value: '',
    frame: { x: 5, y: 6, width: 70, height: 20 },
    actions: ['invoke'],
    parent_index: -1,
  },
  {
    element_token: 's1:3',
    role: 'edit',
    label: '输入',
    value: '秘密内容',
    frame: { x: 9, y: 10, width: 110, height: 24 },
    actions: ['setValue'],
    enabled: true,
    focused: true,
    password: true,
    parent_index: -1,
  },
]

const MANAGED_LEASE = {
  id: 'lse_test',
  mode: 'managed',
  apps: { allow: ['Code.exe'], deny: [] },
  detail: {},
  defaultDetail: 'structure',
  input: {},
  defaultInput: 'deny',
  budget: { maxActions: 40, maxActionsPer10s: 8, maxTypedChars: 5000 },
  displayScope: 'any',
}

/** Same lease with an image-capable detail ceiling (needed to request full/image). */
const FULL_LEASE = { ...MANAGED_LEASE, defaultDetail: 'full' }

/** Display capture also needs an image-capable detail grant. */
const DISPLAY_LEASE = { ...MANAGED_LEASE, defaultDetail: 'image' }

function target(window = CODE_WINDOW) {
  return { kind: 'window', pid: window.pid, windowId: window.window_id }
}

/** A buffer carrying a real PNG signature and IHDR dimensions. */
function pngFixture(width, height) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const length = Buffer.alloc(4)
  length.writeUInt32BE(13, 0)
  const type = Buffer.from('IHDR', 'ascii')
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  return Buffer.concat([signature, length, type, header])
}

/**
 * Driver double: answers list_windows, get_window_state and get_desktop_state.
 * Desktop capture is inline (an image content block), never a file, matching
 * what the Windows driver must return to a WSL-hosted service.
 */
function fakeDriver({
  windows = [CODE_WINDOW, WEIXIN_WINDOW],
  elements = ELEMENTS,
  state = {},
  image = null,
  desktop = {},
  windowResult,
  windowThrows = null,
  desktopResult,
  desktopThrows = null,
} = {}) {
  const calls = []
  return {
    calls,
    async call(tool, args = {}) {
      calls.push({ tool, args })
      if (tool === 'list_windows') {
        const visible = args.on_screen_only ? windows.filter((w) => w.is_on_screen) : windows
        return { structuredContent: { windows: visible } }
      }
      if (tool === 'get_window_state') {
        if (windowThrows) throw windowThrows
        if (windowResult !== undefined) return windowResult
        const content = image
          ? [{ type: 'image', data: image.toString('base64') }]
          : []
        return {
          content,
          structuredContent: { snapshot_id: 's1', elements, ...state },
        }
      }
      if (tool === 'get_desktop_state') {
        if (desktopThrows) throw desktopThrows
        if (desktopResult !== undefined) return desktopResult
        const buffer = desktop.image ?? pngFixture(2560, 1600)
        return {
          content: [{ type: 'image', data: buffer.toString('base64') }],
          structuredContent: { display: 'primary', ...(desktop.state ?? {}) },
        }
      }
      throw new Error(`unexpected tool: ${tool}`)
    },
  }
}

/** Media double: writes saves under `root` and records each buffer. */
function fakeMedia(root) {
  const saves = []
  return {
    saves,
    async saveImage(buffer, options = {}) {
      const prefix = options.prefix ?? 'img'
      const path = join(root, `${prefix}-${saves.length}.png`)
      await writeFile(path, buffer)
      const record = { buffer, options, path }
      saves.push(record)
      return { id: `${prefix}-${saves.length}.png`, path, bytes: buffer.length }
    },
    async sweep() {
      return { removed: 0, kept: 0 }
    },
  }
}

async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'gui-kit-observe-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('structure redacts labels and values but keeps tokens', async (t) => {
  const root = await tempRoot(t)
  const driver = fakeDriver()
  const media = fakeMedia(root)

  const snap = await snapshot({
    driver,
    lease: MANAGED_LEASE,
    target: target(),
    detail: 'structure',
    media,
  })

  assert.equal(snap.elements[0].name, '[text:4]')
  assert.equal(snap.elements[0].value, '')
  assert.ok(snap.elements[0].ref)
  assert.equal(snap.image, null)
  assert.equal(media.saves.length, 0)

  // Control-role names survive; every value is redacted.
  assert.equal(snap.elements[1].name, '保存')
  assert.equal(snap.elements[2].name, '[text:2]')
  assert.equal(snap.elements[2].value, '[text:4]')

  // Window titles are content too: structure hides them.
  assert.equal(snap.title, '[标题已隐藏]')
  assert.equal(snap.app, 'Code.exe')
  assert.deepEqual(snap.target, { kind: 'window', pid: 2, windowId: 5 })
  assert.equal(snap.source, 'uia')

  const stateCall = driver.calls.find((call) => call.tool === 'get_window_state')
  assert.equal(stateCall.args.include_accessibility_tree, true)
  assert.equal(stateCall.args.include_screenshot, false)
  assert.equal(stateCall.args.tree_format, 'elements')
})

test('structure ignores a caller screenshot request', async (t) => {
  const root = await tempRoot(t)
  const media = fakeMedia(root)
  const driver = fakeDriver({ image: pngFixture(1280, 800) })

  const snap = await snapshot({
    driver,
    lease: MANAGED_LEASE,
    target: target(),
    detail: 'structure',
    screenshot: true,
    media,
  })

  assert.equal(snap.image, null)
  assert.equal(media.saves.length, 0)
  const stateCall = driver.calls.find((call) => call.tool === 'get_window_state')
  assert.equal(stateCall.args.include_screenshot, false)
  assert.equal(stateCall.args.max_image_dimension, undefined)
})

test('full keeps names/values and captures a screenshot by default', async (t) => {
  const root = await tempRoot(t)
  const media = fakeMedia(root)
  // The driver reports native pixels; the saved PNG is the downscaled truth.
  const png = pngFixture(1280, 800)
  const driver = fakeDriver({
    image: png,
    state: {
      capture_id: 'c1',
      screenshot_width: 1920,
      screenshot_height: 1080,
    },
  })

  const snap = await snapshot({
    driver,
    lease: FULL_LEASE,
    target: target(),
    detail: 'full',
    media,
  })

  assert.equal(snap.elements[0].name, '晚间天气')
  assert.equal(snap.elements[2].value, '秘密内容')
  assert.equal(snap.elements[2].password, true)
  assert.equal(snap.title, 'observe.js — gui-kit')
  assert.equal(snap.captureId, 'c1')
  assert.equal(snap.image.path, media.saves[0].path)
  // Actual saved image pixels win over the driver's native size.
  assert.equal(snap.image.width, 1280)
  assert.equal(snap.image.height, 800)

  const stateCall = driver.calls.find((call) => call.tool === 'get_window_state')
  assert.equal(stateCall.args.include_screenshot, true)
  assert.equal(stateCall.args.max_image_dimension, 1280)
})

test('top-level capture metadata is merged into the structured snapshot', async (t) => {
  const root = await tempRoot(t)
  const media = fakeMedia(root)
  const png = pngFixture(250, 458)
  // Exact 0.55.0 split: elements/snapshot_id in structuredContent, capture and
  // screenshot metadata on the bare tool result.
  const driver = fakeDriver({
    windowResult: {
      structuredContent: { snapshot_id: 's1', elements: ELEMENTS },
      capture_id: 'c1',
      screenshot_width: 250,
      screenshot_height: 458,
      screenshot_mime_type: 'image/png',
      screenshot_png_b64: png.toString('base64'),
    },
  })

  const snap = await snapshot({
    driver,
    lease: FULL_LEASE,
    target: target(),
    detail: 'full',
    media,
  })

  assert.equal(snap.snapshotId, 's1')
  assert.equal(snap.captureId, 'c1')
  assert.deepEqual(snap.image, { path: media.saves[0].path, width: 250, height: 458 })
  // The structured block stays authoritative for elements.
  assert.equal(snap.elements[0].name, '晚间天气')
  assert.deepEqual(media.saves[0].buffer, png)
})

test('full screenshot:false is an explicit opt-out', async (t) => {
  const root = await tempRoot(t)
  const driver = fakeDriver({ image: pngFixture(1280, 800) })
  const snap = await snapshot({
    driver,
    lease: FULL_LEASE,
    target: target(),
    detail: 'full',
    screenshot: false,
    media: fakeMedia(root),
  })

  assert.equal(snap.image, null)
  const stateCall = driver.calls.find((call) => call.tool === 'get_window_state')
  assert.equal(stateCall.args.include_screenshot, false)
  assert.equal(stateCall.args.max_image_dimension, undefined)
})

test('none returns metadata only and never asks for the window state', async () => {
  const driver = fakeDriver()
  const snap = await snapshot({
    driver,
    lease: MANAGED_LEASE,
    target: target(),
    detail: 'none',
  })

  assert.deepEqual(snap.elements, [])
  assert.equal(snap.image, null)
  assert.equal(snap.snapshotId, '')
  assert.equal(snap.captureId, '')
  assert.equal(snap.title, '[标题已隐藏]')
  assert.equal(snap.app, 'Code.exe')
  // Metadata still needs list_windows (target validation), but not the tree.
  assert.ok(driver.calls.some((call) => call.tool === 'list_windows'))
  assert.equal(driver.calls.filter((call) => call.tool === 'get_window_state').length, 0)
})

test('detail comes from the lease when the caller omits it', async () => {
  const lease = {
    ...MANAGED_LEASE,
    detail: { code: 'full' },
    defaultDetail: 'structure',
  }
  const driver = fakeDriver()
  const snap = await snapshot({
    driver,
    lease,
    target: target(),
    screenshot: false,
  })
  assert.equal(snap.elements[0].name, '晚间天气')
  assert.equal(snap.title, 'observe.js — gui-kit')
})

test('an app outside the lease allow list throws APP_NOT_ALLOWED before capture', async () => {
  const driver = fakeDriver()
  await assert.rejects(
    () => snapshot({
      driver,
      lease: MANAGED_LEASE,
      target: target(WEIXIN_WINDOW),
      detail: 'structure',
    }),
    (err) => err.code === 'APP_NOT_ALLOWED',
  )
  assert.equal(driver.calls.filter((call) => call.tool === 'get_window_state').length, 0)

  // deny wins over allow, even when the same app is named in both.
  const deniedLease = {
    ...MANAGED_LEASE,
    apps: { allow: ['Code.exe'], deny: ['Code.exe'] },
  }
  await assert.rejects(
    () => snapshot({ driver: fakeDriver(), lease: deniedLease, target: target(), detail: 'full' }),
    (err) => err.code === 'APP_NOT_ALLOWED',
  )
})

test('image detail captures no tree and saves the screenshot through media', async (t) => {
  const root = await tempRoot(t)
  const media = fakeMedia(root)
  const png = pngFixture(1280, 800)
  const driver = fakeDriver({
    image: png,
    state: { capture_id: 'c1', screenshot_width: 1920, screenshot_height: 1080 },
  })

  const snap = await snapshot({
    driver,
    lease: FULL_LEASE,
    target: target(),
    detail: 'image',
    media,
  })

  assert.deepEqual(snap.elements, [])
  assert.equal(snap.image.width, 1280)
  assert.equal(snap.image.height, 800)
  assert.equal(snap.image.path, media.saves[0].path)
  assert.equal(snap.captureId, 'c1')
  assert.deepEqual(media.saves[0].buffer, png)

  const stateCall = driver.calls.find((call) => call.tool === 'get_window_state')
  assert.equal(stateCall.args.include_accessibility_tree, false)
  assert.equal(stateCall.args.include_screenshot, true)
})

test('snapshot forwards maxElements/query/since at full and filters query below full', async (t) => {
  const root = await tempRoot(t)

  // `full` may forward the driver-side query (it sees verbatim names anyway).
  const fullDriver = fakeDriver()
  await snapshot({
    driver: fullDriver,
    lease: FULL_LEASE,
    target: target(),
    detail: 'full',
    maxElements: 50,
    query: 'save',
    since: 's0',
    media: fakeMedia(root),
  })
  const fullCall = fullDriver.calls.find((entry) => entry.tool === 'get_window_state')
  assert.equal(fullCall.args.max_elements, 50)
  assert.equal(fullCall.args.query, 'save')
  assert.equal(fullCall.args.since, 's0')

  // Below `full` a driver query would be a substring oracle over redacted body
  // text: never forward it; filter the redacted rows client-side instead.
  const structureDriver = fakeDriver()
  const structure = await snapshot({
    driver: structureDriver,
    lease: MANAGED_LEASE,
    target: target(),
    detail: 'structure',
    query: '保存',
  })
  const structureCall = structureDriver.calls.find((entry) => entry.tool === 'get_window_state')
  assert.equal('query' in structureCall.args, false)
  assert.deepEqual(structure.elements.map((element) => element.name), ['保存'])

  await assert.rejects(
    () => snapshot({
      driver: fakeDriver(),
      lease: MANAGED_LEASE,
      target: target(),
      detail: 'everything',
      media: fakeMedia(root),
    }),
    (err) => err.code === 'BAD_ARGS',
  )
})

test('detail only narrows: a caller cannot widen the lease grant', async (t) => {
  const root = await tempRoot(t)
  const media = fakeMedia(root)

  const cases = [
    [MANAGED_LEASE, 'full'],
    [MANAGED_LEASE, 'image'],
    [{ ...MANAGED_LEASE, defaultDetail: 'image' }, 'structure'],
    [{ ...MANAGED_LEASE, defaultDetail: 'image' }, 'full'],
    [{ ...MANAGED_LEASE, defaultDetail: 'none' }, 'structure'],
    [{ ...MANAGED_LEASE, defaultDetail: 'none' }, 'image'],
  ]
  for (const [lease, detail] of cases) {
    const driver = fakeDriver()
    await assert.rejects(
      () => snapshot({ driver, lease, target: target(), detail, media }),
      (err) => err.code === 'MODE_DENIED',
      `${lease.defaultDetail} → ${detail}`,
    )
    assert.equal(
      driver.calls.filter((call) => call.tool === 'get_window_state').length,
      0,
      'widening is refused before any capture',
    )
  }

  // Narrowing within the grant is allowed.
  const narrowed = await snapshot({
    driver: fakeDriver(),
    lease: FULL_LEASE,
    target: target(),
    detail: 'structure',
  })
  assert.equal(narrowed.elements[0].name, '[text:4]')
})

test('a snapshot with an image registers its capture for coordinate actions', async (t) => {
  clearCaptures()
  const root = await tempRoot(t)
  const driver = fakeDriver({
    image: pngFixture(100, 50),
    state: { capture_id: 'cap-observed' },
  })
  const lease = FULL_LEASE
  const snap = await snapshot({
    driver,
    lease,
    target: target(),
    detail: 'full',
    media: fakeMedia(root),
  })
  assert.equal(snap.captureId, 'cap-observed')
  assert.doesNotThrow(() => assertCapture({
    lease,
    target: target(),
    captureId: snap.captureId,
    points: [{ x: 99, y: 49 }],
  }))
  assert.throws(
    () => assertCapture({
      lease: { ...lease, id: 'lse_other' },
      target: target(),
      captureId: snap.captureId,
      points: [{ x: 1, y: 1 }],
    }),
    (err) => err.code === 'CAPTURE_INVALID',
  )
  assert.throws(
    () => assertCapture({
      lease,
      target: target(),
      captureId: snap.captureId,
      points: [{ x: 100, y: 0 }],
    }),
    (err) => err.code === 'CAPTURE_INVALID',
  )
})

test('driver errors map by content, and display never claims TARGET_GONE', async (t) => {
  const root = await tempRoot(t)
  const windowDriver = (result) => fakeDriver({ windowResult: result })

  await assert.rejects(
    () => snapshot({
      driver: windowDriver({
        isError: true,
        structuredContent: { error_code: 'background_unavailable' },
      }),
      lease: MANAGED_LEASE,
      target: target(),
      detail: 'structure',
    }),
    (err) => err.code === 'BACKGROUND_UNAVAILABLE',
  )
  await assert.rejects(
    () => snapshot({
      driver: windowDriver({ isError: true, structuredContent: { error_code: 'window_not_found' } }),
      lease: MANAGED_LEASE,
      target: target(),
      detail: 'structure',
    }),
    (err) => err.code === 'TARGET_GONE',
  )
  await assert.rejects(
    () => snapshot({
      driver: windowDriver({ isError: true, structuredContent: { error_code: 'bad_args' } }),
      lease: MANAGED_LEASE,
      target: target(),
      detail: 'structure',
    }),
    (err) => err.code === 'BAD_ARGS',
  )

  // A raw transport failure is DRIVER_EXIT and retryable.
  await assert.rejects(
    () => snapshot({
      driver: fakeDriver({ windowThrows: new Error('pipe closed') }),
      lease: MANAGED_LEASE,
      target: target(),
      detail: 'structure',
    }),
    (err) => err.code === 'DRIVER_EXIT' && err.retryable === true,
  )

  // Even a `window_not_found` payload from desktop capture stays a capture
  // failure: there is no window to be gone.
  await assert.rejects(
    () => displaySnapshot({
      driver: fakeDriver({
        desktopResult: {
          isError: true,
          structuredContent: { error_code: 'window_not_found' },
        },
      }),
      lease: DISPLAY_LEASE,
      media: fakeMedia(root),
    }),
    (err) => err.code === 'CAPTURE_INVALID',
  )
})

test('stateOf picks the text block that carries the payload', async () => {
  const driver = fakeDriver({
    windowResult: {
      content: [
        { type: 'text', text: JSON.stringify({ note: 'diagnostic' }) },
        {
          type: 'text',
          text: JSON.stringify({
            snapshot_id: 's2',
            elements: [{
              element_token: 's2:1',
              role: 'button',
              label: '继续',
              value: '',
              frame: null,
              actions: ['invoke'],
            }],
          }),
        },
      ],
    },
  })

  const snap = await snapshot({
    driver,
    lease: MANAGED_LEASE,
    target: target(),
    detail: 'structure',
  })
  assert.equal(snap.snapshotId, 's2')
  assert.equal(snap.elements.length, 1)
  assert.equal(snap.elements[0].name, '继续')
})

test('displaySnapshot captures inline and reports the saved PNG pixels', async (t) => {
  const root = await tempRoot(t)
  const media = fakeMedia(root)
  const png = pngFixture(2560, 1600)
  const driver = fakeDriver({
    desktop: {
      image: png,
      // Native pixels differ from the downscaled frame: the PNG must win.
      state: { display: 'primary', width: 3000, height: 2000 },
    },
  })

  const out = await displaySnapshot({
    driver,
    lease: DISPLAY_LEASE,
    media,
    maxDimension: 1280,
  })

  assert.equal(out.display, 'primary')
  assert.equal(out.width, 2560)
  assert.equal(out.height, 1600)
  assert.equal(out.image.path, media.saves[0].path)
  assert.deepEqual(media.saves[0].buffer, png)

  const call = driver.calls.find((entry) => entry.tool === 'get_desktop_state')
  assert.equal(call.args.max_image_dimension, 1280)
  // Inline capture: no path the Windows driver cannot write.
  assert.equal(call.args.screenshot_out_file, undefined)
})

test('displaySnapshot is denied unless displayScope permits the display', async (t) => {
  const root = await tempRoot(t)
  const { displayScope, ...withoutScope } = MANAGED_LEASE
  for (const lease of [{ ...MANAGED_LEASE, displayScope: 'none' }, withoutScope]) {
    const driver = fakeDriver()
    await assert.rejects(
      () => displaySnapshot({ driver, lease, media: fakeMedia(root) }),
      (err) => err.code === 'MODE_DENIED',
    )
    assert.equal(driver.calls.filter((call) => call.tool === 'get_desktop_state').length, 0)
  }

  const media = fakeMedia(root)
  const out = await displaySnapshot({
    driver: fakeDriver(),
    lease: { ...DISPLAY_LEASE, displayScope: 'primary' },
    media,
  })
  assert.equal(out.display, 'primary')
})

test('display capture also requires an image-capable detail grant', async (t) => {
  const root = await tempRoot(t)
  const driver = fakeDriver()
  await assert.rejects(
    () => displaySnapshot({
      driver,
      lease: { ...MANAGED_LEASE, displayScope: 'primary' },
      media: fakeMedia(root),
    }),
    (err) => err.code === 'MODE_DENIED',
  )
  assert.equal(driver.calls.filter((call) => call.tool === 'get_desktop_state').length, 0)
})

test('normalizeElements maps driver fields and preserves optional state', () => {
  const [element] = normalizeElements([{
    element_token: 's9:4',
    role: 'edit',
    label: '搜索',
    value: 'hi',
    actions: ['setValue'],
    frame: { x: 1, y: 2, width: 3, height: 4 },
    enabled: false,
    focused: true,
    password: true,
    parent_index: 7,
  }])

  assert.deepEqual(element, {
    ref: 's9:4',
    role: 'edit',
    name: '搜索',
    value: 'hi',
    actions: ['setValue'],
    frame: { x: 1, y: 2, width: 3, height: 4 },
    enabled: false,
    focused: true,
    password: true,
  })

  // CDP snapshots already carry `ref`; it wins over a stray token.
  assert.equal(
    normalizeElements([{ ref: 'p1:0', element_token: 'legacy', label: 'x' }], 'cdp')[0].ref,
    'p1:0',
  )
  // An empty `name` must not hide a usable `label`.
  assert.equal(
    normalizeElements([{ element_token: 's9:5', name: '', label: '保存' }])[0].name,
    '保存',
  )
  // Junk entries are dropped rather than turned into half-elements.
  assert.deepEqual(normalizeElements([null, 'x', 42]), [])
  assert.deepEqual(normalizeElements(undefined), [])
})

test('redactElements is pure, allowlists structure fields and is reusable by web snapshots', () => {
  const input = [
    { ref: 'a', role: 'button', name: '保存', value: '' },
    {
      ref: 'b',
      role: 'text',
      name: '正文',
      value: '秘密',
      text: 'raw',
      href: 'https://example.com/private',
      placeholder: 'secret?',
    },
    { ref: 'c', role: 'edit', name: '输入', value: '' },
    { ref: 'd', role: 'list', name: '私密列表', value: '' },
  ]

  const structure = redactElements(input, 'structure')
  assert.equal(structure[0].name, '保存')
  assert.equal(structure[1].name, '[text:2]')
  assert.equal(structure[1].value, '[text:2]')
  assert.equal(structure[2].name, '[text:2]')
  assert.equal(structure[2].value, '')
  // Narrow control set: a list's name is not structural.
  assert.equal(structure[3].name, '[text:4]')
  // Unknown content-bearing fields never pass through `structure`.
  assert.equal('text' in structure[1], false)
  assert.equal('href' in structure[1], false)
  assert.equal('placeholder' in structure[1], false)
  // Not the same objects: callers cannot mutate the cached snapshot.
  assert.notStrictEqual(structure[0], input[0])

  const full = redactElements(input, 'full')
  assert.equal(full[1].name, '正文')
  assert.equal(full[1].value, '秘密')
  assert.equal(full[1].href, 'https://example.com/private')

  assert.deepEqual(redactElements(input, 'none'), [])
  assert.deepEqual(redactElements(input, 'image'), [])
  assert.deepEqual(redactElements(null, 'structure'), [])
})
