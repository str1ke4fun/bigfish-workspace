import test from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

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
}

function target(window = CODE_WINDOW) {
  return { kind: 'window', pid: window.pid, windowId: window.window_id }
}

/**
 * Driver double: answers list_windows, get_window_state and get_desktop_state.
 * `get_desktop_state` writes the supplied buffer to `screenshot_out_file`, as
 * the real driver does.
 */
function fakeDriver({
  windows = [CODE_WINDOW, WEIXIN_WINDOW],
  elements = ELEMENTS,
  state = {},
  image = null,
  desktop = {},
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
        const content = image
          ? [{ type: 'image', data: image.toString('base64') }]
          : []
        return {
          content,
          structuredContent: { snapshot_id: 's1', elements, ...state },
        }
      }
      if (tool === 'get_desktop_state') {
        const buffer = desktop.image ?? Buffer.from('display-png')
        if (args.screenshot_out_file) await writeFile(args.screenshot_out_file, buffer)
        return {
          structuredContent: {
            display: 'primary',
            width: 2560,
            height: 1600,
            ...desktop.state,
          },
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
    resolve(id) {
      return join(root, id)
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

test('full keeps names and values; screenshot is opt-in', async (t) => {
  const root = await tempRoot(t)
  const driver = fakeDriver()
  const snap = await snapshot({
    driver,
    lease: MANAGED_LEASE,
    target: target(),
    detail: 'full',
    screenshot: false,
    media: fakeMedia(root),
  })

  assert.equal(snap.elements[0].name, '晚间天气')
  assert.equal(snap.elements[2].value, '秘密内容')
  assert.equal(snap.elements[2].password, true)
  assert.equal(snap.image, null)
  assert.equal(snap.title, 'observe.js — gui-kit')

  const stateCall = driver.calls.find((call) => call.tool === 'get_window_state')
  assert.equal(stateCall.args.include_screenshot, false)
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
  const png = Buffer.from('fake-png-bytes')
  const driver = fakeDriver({
    image: png,
    state: { capture_id: 'c1', screenshot_width: 1280, screenshot_height: 800 },
  })

  const snap = await snapshot({
    driver,
    lease: MANAGED_LEASE,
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

test('full with screenshot:true keeps the tree and also saves the image', async (t) => {
  const root = await tempRoot(t)
  const media = fakeMedia(root)
  const png = Buffer.from('full-png-bytes')
  const driver = fakeDriver({ image: png })

  const snap = await snapshot({
    driver,
    lease: MANAGED_LEASE,
    target: target(),
    detail: 'full',
    screenshot: true,
    media,
  })

  assert.equal(snap.elements[0].name, '晚间天气')
  assert.equal(snap.image.path, media.saves[0].path)
  const stateCall = driver.calls.find((call) => call.tool === 'get_window_state')
  assert.equal(stateCall.args.include_screenshot, true)
})

test('snapshot forwards maxElements, query and since; rejects an unknown detail', async (t) => {
  const root = await tempRoot(t)
  const driver = fakeDriver()
  await snapshot({
    driver,
    lease: MANAGED_LEASE,
    target: target(),
    detail: 'structure',
    maxElements: 50,
    query: 'save',
    since: 's0',
    media: fakeMedia(root),
  })
  const call = driver.calls.find((entry) => entry.tool === 'get_window_state')
  assert.equal(call.args.max_elements, 50)
  assert.equal(call.args.query, 'save')
  assert.equal(call.args.since, 's0')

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

test('displaySnapshot saves a single primary-screen image and reports its size', async (t) => {
  const root = await tempRoot(t)
  const media = fakeMedia(root)
  const png = Buffer.from('primary-display-png')
  const driver = fakeDriver({ desktop: { image: png } })

  const out = await displaySnapshot({
    driver,
    lease: MANAGED_LEASE,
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
  assert.ok(call.args.screenshot_out_file)
  // The temporary file is read and then removed.
  await assert.rejects(() => access(call.args.screenshot_out_file), { code: 'ENOENT' })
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
  // Junk entries are dropped rather than turned into half-elements.
  assert.deepEqual(normalizeElements([null, 'x', 42]), [])
  assert.deepEqual(normalizeElements(undefined), [])
})

test('redactElements is pure and reusable by web snapshots', () => {
  const input = [
    { ref: 'a', role: 'button', name: '保存', value: '' },
    { ref: 'b', role: 'text', name: '正文', value: '秘密' },
    { ref: 'c', role: 'edit', name: '输入', value: '' },
  ]

  const structure = redactElements(input, 'structure')
  assert.equal(structure[0].name, '保存')
  assert.equal(structure[1].name, '[text:2]')
  assert.equal(structure[1].value, '[text:2]')
  assert.equal(structure[2].name, '[text:2]')
  assert.equal(structure[2].value, '')
  // Not the same objects: callers cannot mutate the cached snapshot.
  assert.notStrictEqual(structure[0], input[0])

  const full = redactElements(input, 'full')
  assert.equal(full[1].name, '正文')
  assert.equal(full[1].value, '秘密')

  assert.deepEqual(redactElements(input, 'none'), [])
  assert.deepEqual(redactElements(input, 'image'), [])
  assert.deepEqual(redactElements(null, 'structure'), [])
})
