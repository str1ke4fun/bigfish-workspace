import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'

import { createCapabilities, isInputCapability } from '../lib/capabilities.js'
import { DRIVER_TOOLS } from '../lib/driver.js'
import { targetKey } from '../lib/targets.js'
import {
  close,
  focus,
  launch,
  openBrowser,
  ownsTarget,
  place,
  recordStart,
  recordStop,
  releaseOwned,
  sessionEnd,
  sessionStart,
} from '../lib/workspace.js'

const ALLOWED = 'https://app.example.com/dashboard'

const CODE = {
  window_id: 55,
  pid: 42,
  app_name: 'Code',
  title: 'editor',
  bounds: { x: 0, y: 0, width: 800, height: 600 },
  is_on_screen: true,
  minimized: false,
}

const BROWSER_WIN = {
  window_id: 77,
  pid: 4242,
  app_name: 'Chrome',
  title: 'Chrome',
  bounds: { x: -100, y: 50, width: 1280, height: 900 },
  is_on_screen: true,
  minimized: false,
}

const PREPARE = {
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
  },
}

let leaseSeq = 0

/** Fresh lease per call so ownership and budget state cannot leak. */
function wsLease(overrides = {}) {
  leaseSeq += 1
  return {
    id: `lse_ws_${leaseSeq}`,
    mode: 'managed',
    apps: { allow: ['Code', 'Chrome'], deny: [] },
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

function fakeDriver({
  windows = [CODE],
  launchWindows = [CODE],
  launchPid = 42,
  prepare = PREPARE,
  state = BROWSER_STATE,
} = {}) {
  const calls = []
  const driver = {
    calls,
    async call(tool, args = {}) {
      calls.push({ tool, args: clone(args) })
      switch (tool) {
        case 'list_windows': {
          let rows = clone(windows)
          if (typeof args.pid === 'number') {
            rows = rows.filter((row) => Number(row.pid) === args.pid)
          }
          return { structuredContent: { windows: rows } }
        }
        case 'launch_app':
          return {
            structuredContent: {
              pid: launchPid,
              name: args.name,
              active: false,
              windows: clone(launchWindows),
            },
          }
        case 'set_window_frame':
          return { structuredContent: { ok: true, ...clone(args) } }
        case 'bring_to_front':
          return {
            structuredContent: {
              ok: true,
              previous_fg_hwnd: 1,
              now_fg_hwnd: 2,
            },
          }
        case 'browser_prepare':
          return clone(prepare)
        case 'get_browser_state':
          return clone(state)
        case 'start_session':
        case 'end_session':
        case 'start_recording':
        case 'stop_recording':
          return { structuredContent: { ok: true } }
        default:
          throw new Error(`unexpected tool: ${tool}`)
      }
    },
  }
  return driver
}

function callsOf(driver, tool) {
  return driver.calls.filter((call) => call.tool === tool)
}

/* -------------------------------------------------------------------- launch */

test('launch passes minimize/args and returns an owned window target', async () => {
  const driver = fakeDriver()
  const lease = wsLease()

  const out = await launch({
    driver,
    lease,
    app: 'Code',
    args: ['--new-window'],
    minimize: true,
  })

  assert.equal(out.ok, true)
  assert.equal(out.target.kind, 'window')
  assert.equal(targetKey(out.target), 'w:42:55')

  const [call] = callsOf(driver, 'launch_app')
  assert.deepEqual(call.args, {
    name: 'Code',
    additional_arguments: ['--new-window'],
    start_minimized: true,
  })

  assert.equal(ownsTarget(lease.id, out.target), true)
  assert.equal((await close({ driver, lease, target: out.target })).ok, true)
  await assert.rejects(
    () => close({ driver, lease, target: out.target }),
    (err) => err.code === 'TARGET_GONE',
  )
})

test('launch omits start_minimized unless requested and refuses unallowed apps', async () => {
  const driver = fakeDriver()
  const lease = wsLease()
  await launch({ driver, lease, app: 'Code' })

  const [call] = callsOf(driver, 'launch_app')
  assert.equal('start_minimized' in call.args, false)
  assert.equal('additional_arguments' in call.args, false)

  const denied = wsLease({ apps: { allow: ['Chrome'], deny: [] } })
  const before = driver.calls.length
  await assert.rejects(
    () => launch({ driver, lease: denied, app: 'Code' }),
    (err) => err.code === 'APP_NOT_ALLOWED',
  )
  assert.equal(driver.calls.length, before, 'denied launch must not reach the driver')
})

test('launch resolves the window through list_windows when no window is reported yet', async () => {
  const driver = fakeDriver({ windows: [CODE], launchWindows: [], launchPid: 42 })
  const lease = wsLease()

  const out = await launch({ driver, lease, app: 'Code' })
  assert.equal(targetKey(out.target), 'w:42:55')
  const list = callsOf(driver, 'list_windows').at(-1)
  assert.deepEqual(list.args, { pid: 42 })
})

test('launch validates app, args and minimize before driver traffic', async () => {
  const driver = fakeDriver()
  const lease = wsLease()

  await assert.rejects(
    () => launch({ driver, lease, app: '' }),
    (err) => err.code === 'BAD_ARGS',
  )
  await assert.rejects(
    () => launch({ driver, lease, app: 'Code', args: 'nope' }),
    (err) => err.code === 'BAD_ARGS',
  )
  await assert.rejects(
    () => launch({ driver, lease, app: 'Code', args: ['ok', 1] }),
    (err) => err.code === 'BAD_ARGS',
  )
  await assert.rejects(
    () => launch({ driver, lease, app: 'Code', minimize: 'yes' }),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.equal(driver.calls.length, 0)
})

/* --------------------------------------------------------------------- place */

test('place maps primary to 0,0 and calls set_window_frame with desktop coordinates', async () => {
  const driver = fakeDriver()
  const lease = wsLease()
  const target = { kind: 'window', pid: 42, windowId: 55 }

  const out = await place({
    driver,
    lease,
    target,
    display: 'primary',
    width: 800,
    height: 600,
  })

  assert.equal(out.ok, true)
  assert.deepEqual(out.frame, { x: 0, y: 0, width: 800, height: 600 })
  const [call] = callsOf(driver, 'set_window_frame')
  assert.deepEqual(call.args, {
    pid: 42,
    window_id: 55,
    x: 0,
    y: 0,
    width: 800,
    height: 600,
  })
})

test('place accepts negative desktop coordinates for a secondary display', async () => {
  const driver = fakeDriver()
  const lease = wsLease()
  const target = { kind: 'window', pid: 42, windowId: 55 }

  const out = await place({
    driver,
    lease,
    target,
    x: -1920,
    y: 0,
    width: 1920,
    height: 1200,
  })

  assert.equal(out.ok, true)
  const [call] = callsOf(driver, 'set_window_frame')
  assert.equal(call.args.x, -1920)
  assert.equal(call.args.width, 1920)
})

test('place rejects non-integer coordinates, non-positive sizes and unknown displays', async () => {
  const driver = fakeDriver()
  const lease = wsLease()
  const target = { kind: 'window', pid: 42, windowId: 55 }

  const bad = [
    { x: 0.5, y: 0, width: 800, height: 600 },
    { x: 0, y: 1.25, width: 800, height: 600 },
    { x: '0', y: 0, width: 800, height: 600 },
    { x: 0, y: 0, width: 0, height: 600 },
    { x: 0, y: 0, width: 800, height: -1 },
    { x: 0, y: 0, width: 800.5, height: 600 },
    { display: 'secondary', x: 0, y: 0, width: 800, height: 600 },
  ]
  for (const frame of bad) {
    await assert.rejects(
      () => place({ driver, lease, target, ...frame }),
      (err) => err.code === 'BAD_ARGS',
      JSON.stringify(frame),
    )
  }
  assert.equal(driver.calls.length, 0)
})

test('place re-checks the lease app allowlist before moving the window', async () => {
  const driver = fakeDriver()
  const lease = wsLease({ apps: { allow: ['Chrome'], deny: [] } })

  await assert.rejects(
    () => place({
      driver,
      lease,
      target: { kind: 'window', pid: 42, windowId: 55 },
      x: 0,
      y: 0,
      width: 800,
      height: 600,
    }),
    (err) => err.code === 'APP_NOT_ALLOWED',
  )
  assert.equal(callsOf(driver, 'set_window_frame').length, 0)
})

/* --------------------------------------------------------------------- focus */

test('focus is exclusive-only and never touches the driver otherwise', async () => {
  const driver = fakeDriver()
  const lease = wsLease()

  await assert.rejects(
    () => focus({ driver, lease, target: { kind: 'window', pid: 42, windowId: 55 } }),
    (err) => err.code === 'MODE_DENIED',
  )
  assert.equal(driver.calls.length, 0)
})

test('focus activates an exclusive target through bring_to_front', async () => {
  const driver = fakeDriver()
  const lease = wsLease({ mode: 'exclusive' })

  const out = await focus({
    driver,
    lease,
    target: { kind: 'window', pid: 42, windowId: 55 },
  })

  assert.deepEqual(out, { ok: true, focused: true })
  const [bring] = callsOf(driver, 'bring_to_front')
  assert.deepEqual(bring.args, { pid: 42, window_id: 55 })
  // Focus is activation, not a frame move.
  assert.equal(callsOf(driver, 'set_window_frame').length, 0)
})

/* --------------------------------------------------------------------- close */

test('close refuses targets this lease did not launch or bind', async () => {
  const driver = fakeDriver()
  const lease = wsLease()

  await assert.rejects(
    () => close({ driver, lease, target: { kind: 'window', pid: 999, windowId: 1 } }),
    (err) => err.code === 'TARGET_GONE',
  )
  assert.equal(driver.calls.length, 0)
})

test('close rejects a display target instead of treating it as owned', async () => {
  const driver = fakeDriver()
  const lease = wsLease()

  await assert.rejects(
    () => close({ driver, lease, target: { kind: 'display', id: 'primary' } }),
    (err) => err.code === 'CAPTURE_INVALID',
  )
})

test('releaseOwned drops every target owned by the lease', async () => {
  const driver = fakeDriver()
  const lease = wsLease()
  const out = await launch({ driver, lease, app: 'Code' })

  assert.equal(ownsTarget(lease.id, out.target), true)
  assert.equal(releaseOwned(lease.id), true)
  assert.equal(ownsTarget(lease.id, out.target), false)
  await assert.rejects(
    () => close({ driver, lease, target: out.target }),
    (err) => err.code === 'TARGET_GONE',
  )
})

/* --------------------------------------------------------------- openBrowser */

test('openBrowser composes prepareBrowser and place on the chosen display', async () => {
  const driver = fakeDriver({ windows: [BROWSER_WIN] })
  const lease = wsLease()

  const out = await openBrowser({
    driver,
    lease,
    mode: 'isolated_named',
    name: 'saas',
    display: 'primary',
  })

  assert.equal(out.ok, true)
  assert.equal(out.target.kind, 'tab')
  assert.equal(out.browserPid, 4242)
  assert.equal(out.placed, true)

  const [prepare] = callsOf(driver, 'browser_prepare')
  assert.deepEqual(prepare.args, {
    allow_launch: true,
    profile: { mode: 'isolated_named', name: 'saas' },
    delivery_mode: 'background',
  })

  const [frame] = callsOf(driver, 'set_window_frame')
  assert.deepEqual(frame.args, {
    pid: 4242,
    window_id: 77,
    x: 0,
    y: 0,
    width: 1280,
    height: 900,
  })

  // Both the tab and the browser window are owned; either can be closed.
  assert.equal(ownsTarget(lease.id, out.target), true)
  assert.equal((await close({ driver, lease, target: out.target })).ok, true)
})

test('openBrowser without a display prepares the tab but does not move the window', async () => {
  const driver = fakeDriver({ windows: [BROWSER_WIN] })
  const lease = wsLease()

  const out = await openBrowser({ driver, lease, mode: 'isolated_new' })
  assert.equal(out.target.kind, 'tab')
  assert.equal(out.placed, false)
  assert.equal(callsOf(driver, 'set_window_frame').length, 0)
})

test('openBrowser rejects an unknown display before any driver traffic', async () => {
  const driver = fakeDriver({ windows: [BROWSER_WIN] })
  const lease = wsLease()

  await assert.rejects(
    () => openBrowser({
      driver,
      lease,
      mode: 'isolated_new',
      display: 'secondary',
    }),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.equal(driver.calls.length, 0)
})

/* ------------------------------------------------------------- sessions/record */

test('sessions and recording forward to the driver', async () => {
  const driver = fakeDriver()
  const lease = wsLease()
  const recordingDir = process.cwd()

  assert.deepEqual(
    await sessionStart({ driver, lease, label: 'run-1' }),
    { ok: true, session: 'run-1' },
  )
  assert.deepEqual(
    await sessionEnd({ driver, lease, label: 'run-1' }),
    { ok: true, session: 'run-1' },
  )
  assert.deepEqual(
    await recordStart({ driver, lease, directory: recordingDir }),
    { ok: true, directory: recordingDir },
  )
  assert.deepEqual(
    await recordStop({ driver, lease, label: 'run-1' }),
    { ok: true, session: 'run-1' },
  )

  assert.deepEqual(callsOf(driver, 'start_session')[0].args, { session: 'run-1' })
  assert.deepEqual(callsOf(driver, 'end_session')[0].args, { session: 'run-1' })
  assert.deepEqual(callsOf(driver, 'start_recording')[0].args, {
    output_dir: recordingDir,
  })
  assert.deepEqual(callsOf(driver, 'stop_recording')[0].args, { session: 'run-1' })
})

test('recordStart requires an explicit existing absolute directory', async () => {
  const driver = fakeDriver()
  const lease = wsLease()

  // Missing/null/empty/relative/non-string never reach the driver.
  for (const directory of [undefined, null, '', '   ', 'relative/dir', 7]) {
    await assert.rejects(
      () => recordStart({ driver, lease, directory }),
      (err) => err.code === 'BAD_ARGS',
      String(directory),
    )
  }
  await assert.rejects(
    () => recordStart({
      driver,
      lease,
      directory: join(process.cwd(), 'no-such-dir-for-record-test'),
    }),
    (err) => err.code === 'BAD_ARGS',
  )
  // An existing file is not a valid output directory.
  await assert.rejects(
    () => recordStart({
      driver,
      lease,
      directory: join(process.cwd(), 'package.json'),
    }),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.equal(callsOf(driver, 'start_recording').length, 0)
})

test('recordStart accepts a Windows-drive directory and forwards it unchanged', async () => {
  const driver = fakeDriver()
  const lease = wsLease()
  const checked = []
  const expectedHost = process.platform === 'win32'
    ? 'C:\\recordings\\run-1'
    : '/mnt/c/recordings/run-1'

  const out = await recordStart({
    driver,
    lease,
    directory: 'C:\\recordings\\run-1',
    statFile: async (path) => {
      checked.push(path)
      return { isDirectory: () => true }
    },
  })

  // The local existence check uses the host mapping; the driver sees the
  // original Windows path.
  assert.deepEqual(checked, [expectedHost])
  assert.deepEqual(out, { ok: true, directory: 'C:\\recordings\\run-1' })
  assert.deepEqual(callsOf(driver, 'start_recording')[0].args, {
    output_dir: 'C:\\recordings\\run-1',
  })
})

test('session end/record stop without a label end the implicit session', async () => {
  const driver = fakeDriver()
  const lease = wsLease()

  assert.deepEqual(await sessionEnd({ driver, lease }), { ok: true })
  assert.deepEqual(await recordStop({ driver, lease }), { ok: true })
  assert.deepEqual(callsOf(driver, 'end_session')[0].args, {})
  assert.deepEqual(callsOf(driver, 'stop_recording')[0].args, {})
})

test('session label validation happens before driver traffic', async () => {
  const driver = fakeDriver()
  const lease = wsLease()

  await assert.rejects(
    () => sessionStart({ driver, lease, label: '   ' }),
    (err) => err.code === 'BAD_ARGS',
  )
  await assert.rejects(
    () => sessionEnd({ driver, lease, label: 3 }),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.equal(driver.calls.length, 0)
})

/* ---------------------------------------------------------------- registry */

test('workspace/session capability names are registered and classified', async () => {
  const driver = fakeDriver()
  const map = createCapabilities({
    driver,
    media: { saveImage: async () => ({ path: 'x' }) },
    leases: {},
    claims: {},
    now: () => 1,
  })

  const names = [
    'workspace.launch',
    'workspace.place',
    'workspace.focus',
    'workspace.close',
    'workspace.browser',
    'session.start',
    'session.end',
    'record.start',
    'record.stop',
  ]
  for (const name of names) assert.equal(map.has(name), true, name)

  // Every desktop-mutating workspace action is gated as input; sessions and
  // recording are lifecycle operations.
  for (const name of [
    'workspace.launch',
    'workspace.place',
    'workspace.focus',
    'workspace.close',
    'workspace.browser',
  ]) {
    assert.equal(isInputCapability(name), true, name)
  }
  for (const name of ['session.start', 'session.end', 'record.start', 'record.stop']) {
    assert.equal(isInputCapability(name), false, name)
  }

  const lease = wsLease()
  const launched = await map.get('workspace.launch')({
    app: 'Code',
    args: ['--x'],
    minimize: true,
  }, lease)
  assert.equal(launched.ok, true)
  assert.deepEqual(callsOf(driver, 'launch_app')[0].args, {
    name: 'Code',
    additional_arguments: ['--x'],
    start_minimized: true,
  })

  const placed = await map.get('workspace.place')({
    target: launched.target,
    x: -1920,
    y: 0,
    width: 1920,
    height: 1200,
  }, lease)
  assert.equal(placed.ok, true)
  assert.equal(callsOf(driver, 'set_window_frame')[0].args.x, -1920)

  const focusLease = wsLease({ mode: 'exclusive' })
  const focused = await map.get('workspace.focus')({
    target: launched.target,
  }, focusLease)
  assert.deepEqual(focused, { ok: true, focused: true })
  assert.deepEqual(callsOf(driver, 'bring_to_front')[0].args, {
    pid: 42,
    window_id: 55,
  })

  await map.get('session.start')({ label: 's1' }, lease)
  await map.get('session.end')({ label: 's1' }, lease)
  await map.get('record.start')({ output_dir: process.cwd() }, lease)
  await map.get('record.stop')({ label: 's1' }, lease)
  assert.deepEqual(callsOf(driver, 'start_recording')[0].args, {
    output_dir: process.cwd(),
  })

  assert.equal((await map.get('workspace.close')({ target: launched.target }, lease)).ok, true)
})

test('workspace.browser is wired through the registry', async () => {
  const driver = fakeDriver({ windows: [BROWSER_WIN] })
  const map = createCapabilities({
    driver,
    media: { saveImage: async () => ({ path: 'x' }) },
    leases: {},
    claims: {},
    now: () => 1,
  })
  const lease = wsLease()

  const out = await map.get('workspace.browser')({
    mode: 'isolated_new',
    display: 'primary',
  }, lease)

  assert.equal(out.target.kind, 'tab')
  assert.equal(out.placed, true)
  assert.deepEqual(callsOf(driver, 'browser_prepare')[0].args.profile, { mode: 'isolated_new' })
  assert.equal(callsOf(driver, 'set_window_frame').length, 1)
})

test('the recording tools are inside the driver ceiling', () => {
  assert.equal(DRIVER_TOOLS.has('start_recording'), true)
  assert.equal(DRIVER_TOOLS.has('stop_recording'), true)
})
