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
  takeRecordingOwner,
} from '../lib/workspace.js'
import { webSnapshot } from '../lib/web.js'

const ALLOWED = 'https://app.example.com/dashboard'
const NOTEPAD_AUMID = 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App'
const NOTEPAD_PATH = 'C:\\Windows\\System32\\notepad.exe'
const NOTEPAD_WIN = {
  window_id: 66,
  pid: 42,
  app_name: 'notepad.exe',
  title: 'Untitled - Notepad',
  bounds: { x: 0, y: 0, width: 800, height: 600 },
  is_on_screen: true,
  minimized: false,
}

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
  launchResult = null,
  listSequence = null,
  preLaunchWindows = null,
  postLaunchWindows = null,
  setFrame = null,
  prepare = PREPARE,
  state = BROWSER_STATE,
  stateAfterFrame = null,
} = {}) {
  const calls = []
  let listIndex = 0
  let launched = false
  let framed = false
  const driver = {
    calls,
    async call(tool, args = {}) {
      calls.push({ tool, args: clone(args) })
      switch (tool) {
        case 'list_windows': {
          if (Array.isArray(listSequence)) {
            const scripted = listSequence[Math.min(listIndex, listSequence.length - 1)] ?? []
            listIndex += 1
            return { structuredContent: { windows: clone(scripted) } }
          }
          let rows
          if (launched && postLaunchWindows !== null) rows = clone(postLaunchWindows)
          else if (!launched && preLaunchWindows !== null) rows = clone(preLaunchWindows)
          else rows = clone(windows)
          if (typeof args.pid === 'number') {
            rows = rows.filter((row) => Number(row.pid) === args.pid)
          }
          return { structuredContent: { windows: rows } }
        }
        case 'launch_app':
          launched = true
          if (launchResult) return clone(launchResult)
          return {
            structuredContent: {
              pid: launchPid,
              name: args.name,
              active: false,
              windows: clone(launchWindows),
            },
          }
        case 'set_window_frame':
          framed = true
          if (setFrame) return clone(setFrame)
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
        case 'get_browser_state':
          // Driver 0.55.0 refuses browser operations without an explicit session.
          if (!args.session) {
            return {
              isError: true,
              structuredContent: { error_code: 'authorization_host_failed' },
            }
          }
          return tool === 'browser_prepare'
            ? clone(prepare)
            : clone(framed && stateAfterFrame !== null ? stateAfterFrame : state)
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
  const driver = fakeDriver({ preLaunchWindows: [] })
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
  const driver = fakeDriver({ preLaunchWindows: [] })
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

test('launch polls list_windows when no window is reported yet', async () => {
  const driver = fakeDriver({
    preLaunchWindows: [],
    launchWindows: [],
    postLaunchWindows: [CODE],
    launchPid: 42,
  })
  const lease = wsLease()

  const out = await launch({ driver, lease, app: 'Code' })
  assert.equal(targetKey(out.target), 'w:42:55')
  const list = callsOf(driver, 'list_windows').at(-1)
  assert.deepEqual(list.args, { on_screen_only: false })
})

test('launch never claims a pre-existing window even without a launched pid', async () => {
  // The only window matching the app existed before the launch, so it is not
  // the launched window regardless of the pid in the payload.
  const driver = fakeDriver({
    preLaunchWindows: [CODE],
    windows: [CODE],
    launchWindows: [CODE],
    launchPid: 0,
    now: () => 0,
    windowTimeoutMs: 0,
  })
  const lease = wsLease()

  await assert.rejects(
    () => launch({ driver, lease, app: 'Code' }),
    (err) => err.code === 'CAPTURE_INVALID' && /no new Code window/.test(err.message),
  )
  assert.equal(ownsTarget(lease.id, { kind: 'window', pid: 42, windowId: 55 }), false)
  assert.equal(callsOf(driver, 'set_window_frame').length, 0)
})

test('launch finds a new window owned by a pre-existing process, not the launched pid', async () => {
  // Win11 Notepad routes packaged activation into the existing Notepad process:
  // launch reports pid 24328, but the new window belongs to pid 55580.
  const existing = { ...NOTEPAD_WIN, window_id: 1, pid: 55580 }
  const fresh = { ...NOTEPAD_WIN, window_id: 2, pid: 55580 }
  const driver = fakeDriver({
    windows: [existing],
    launchWindows: [],
    launchPid: 24328,
    listSequence: [[existing], [existing, fresh]],
  })
  const notepadLease = { ...wsLease(), apps: { allow: ['notepad.exe'], deny: [] } }

  const out = await launch({
    driver,
    lease: notepadLease,
    app: 'notepad.exe',
    aumid: NOTEPAD_AUMID,
  })
  assert.equal(targetKey(out.target), 'w:55580:2')
})

test('launch prefers the returned pid when several new windows match', async () => {
  const foreignNew = { ...NOTEPAD_WIN, window_id: 3, pid: 55580 }
  const launchedNew = { ...NOTEPAD_WIN, window_id: 4, pid: 24328 }
  const driver = fakeDriver({
    preLaunchWindows: [],
    launchWindows: [foreignNew, launchedNew],
    launchPid: 24328,
  })
  const notepadLease = { ...wsLease(), apps: { allow: ['notepad.exe'], deny: [] } }

  const out = await launch({
    driver,
    lease: notepadLease,
    app: 'notepad.exe',
    aumid: NOTEPAD_AUMID,
  })
  assert.equal(targetKey(out.target), 'w:24328:4')
})

test('launch ignores a new window from a different app', async () => {
  const chrome = { ...CODE, window_id: 77, pid: 777, app_name: 'chrome.exe' }
  const driver = fakeDriver({
    preLaunchWindows: [],
    launchWindows: [],
    listSequence: [[], [chrome]],
    launchPid: 24328,
  })
  const notepadLease = { ...wsLease(), apps: { allow: ['notepad.exe'], deny: [] } }

  await assert.rejects(
    () => launch({
      driver,
      lease: notepadLease,
      app: 'notepad.exe',
      aumid: NOTEPAD_AUMID,
      now: () => 0,
      windowTimeoutMs: 0,
    }),
    (err) => err.code === 'CAPTURE_INVALID'
      && /no new notepad\.exe window/.test(err.message)
      && /pid 24328/.test(err.message),
  )
})

test('a launch timeout is a non-fatal WEB_NOT_READY, not DRIVER_EXIT', async () => {
  const driver = fakeDriver({
    launchResult: { isError: true, structuredContent: { error_code: 'launch_timeout' } },
  })
  await assert.rejects(
    () => launch({ driver, lease: wsLease(), app: 'Code' }),
    (err) => err.code === 'WEB_NOT_READY' && err.code !== 'DRIVER_EXIT',
  )
})

test('revoked and expired leases use the shared id vocabulary', async () => {
  const driver = fakeDriver()
  await assert.rejects(
    () => launch({ driver, lease: wsLease({ revokedReason: 'revoked' }), app: 'Code' }),
    (err) => err.code === 'LEASE_REQUIRED',
  )
  await assert.rejects(
    () => launch({ driver, lease: wsLease({ revokedReason: 'expired' }), app: 'Code' }),
    (err) => err.code === 'LEASE_EXPIRED',
  )
  assert.equal(driver.calls.length, 0)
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

test('launch forwards an AUMID (or bundleId) with app kept as the policy subject', async () => {
  const notepadLease = { ...wsLease(), apps: { allow: ['notepad.exe'], deny: [] } }

  for (const extra of [{ aumid: NOTEPAD_AUMID }, { bundleId: NOTEPAD_AUMID }]) {
    const driver = fakeDriver({ preLaunchWindows: [], launchWindows: [NOTEPAD_WIN] })
    const out = await launch({
      driver,
      lease: notepadLease,
      app: 'notepad.exe',
      minimize: true,
      ...extra,
    })
    assert.equal(out.ok, true)
    assert.deepEqual(callsOf(driver, 'launch_app')[0].args, {
      aumid: NOTEPAD_AUMID,
      start_minimized: true,
    })
  }

  // A bare AUMID has no app for the allow/deny check: fail closed before the driver.
  const deniedDriver = fakeDriver()
  await assert.rejects(
    () => launch({ driver: deniedDriver, lease: notepadLease, aumid: NOTEPAD_AUMID }),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.equal(deniedDriver.calls.length, 0)
})

test('launch forwards path and derives the policy subject from its basename', async () => {
  const driver = fakeDriver({ preLaunchWindows: [], launchWindows: [NOTEPAD_WIN] })
  const out = await launch({
    driver,
    lease: { ...wsLease(), apps: { allow: ['notepad.exe'], deny: [] } },
    path: NOTEPAD_PATH,
  })
  assert.equal(out.ok, true)
  assert.deepEqual(callsOf(driver, 'launch_app')[0].args, { path: NOTEPAD_PATH })

  // The allow/deny check still applies to the derived basename.
  await assert.rejects(
    () => launch({
      driver: fakeDriver(),
      lease: { ...wsLease(), apps: { allow: ['chrome.exe'], deny: [] } },
      path: NOTEPAD_PATH,
    }),
    (err) => err.code === 'APP_NOT_ALLOWED',
  )
})

test('launch polls list_windows for an asynchronously created packaged window', async () => {
  const driver = fakeDriver({
    launchWindows: [],
    launchPid: 42,
    listSequence: [[], [NOTEPAD_WIN]],
  })
  let clock = 0
  const sleep = async (ms) => { clock += ms }

  const out = await launch({
    driver,
    lease: { ...wsLease(), apps: { allow: ['notepad.exe'], deny: [] } },
    app: 'notepad.exe',
    aumid: NOTEPAD_AUMID,
    now: () => clock,
    sleep,
    windowTimeoutMs: 300,
    pollIntervalMs: 100,
  })

  assert.equal(targetKey(out.target), 'w:42:66')
  assert.equal(callsOf(driver, 'list_windows').length, 2)
  assert.deepEqual(callsOf(driver, 'list_windows')[0].args, { on_screen_only: false })
})

test('launch fails with the pid and app when no new window ever appears', async () => {
  const driver = fakeDriver({
    launchWindows: [],
    launchPid: 24328,
    listSequence: [[], []],
  })
  await assert.rejects(
    () => launch({
      driver,
      lease: { ...wsLease(), apps: { allow: ['notepad.exe'], deny: [] } },
      app: 'notepad.exe',
      aumid: NOTEPAD_AUMID,
      now: () => 0,
      windowTimeoutMs: 0,
    }),
    (err) => err.code === 'CAPTURE_INVALID'
      && /pid 24328/.test(err.message)
      && /notepad\.exe/.test(err.message),
  )
  // Pre-launch snapshot + one post-launch poll.
  assert.equal(callsOf(driver, 'list_windows').length, 2)
})

test('launch rejects ambiguous selectors before driver traffic', async () => {
  const driver = fakeDriver()
  const lease = { ...wsLease(), apps: { allow: ['notepad.exe'], deny: [] } }
  await assert.rejects(
    () => launch({
      driver,
      lease,
      app: 'notepad.exe',
      aumid: NOTEPAD_AUMID,
      path: NOTEPAD_PATH,
    }),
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

test('a set_window_frame timeout is non-fatal and not DRIVER_EXIT', async () => {
  const driver = fakeDriver({
    setFrame: { isError: true, structuredContent: { error_code: 'timeout' } },
  })
  await assert.rejects(
    () => place({
      driver,
      lease: wsLease(),
      target: { kind: 'window', pid: 42, windowId: 55 },
      x: 0,
      y: 0,
      width: 800,
      height: 600,
    }),
    (err) => err.code === 'CAPTURE_INVALID' && err.code !== 'DRIVER_EXIT',
  )
})

test('a structured not_found token maps to TARGET_GONE before known codes', async () => {
  const driver = fakeDriver({
    setFrame: { isError: true, structuredContent: { error_code: 'not_found' } },
  })
  await assert.rejects(
    () => place({
      driver,
      lease: wsLease(),
      target: { kind: 'window', pid: 42, windowId: 55 },
      x: 0,
      y: 0,
      width: 800,
      height: 600,
    }),
    (err) => err.code === 'TARGET_GONE' && err.code !== 'NOT_FOUND',
  )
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

test('close rejects malformed targets', async () => {
  const driver = fakeDriver()
  const lease = wsLease()

  for (const target of [null, {}, { kind: 'bogus' }, { kind: 'window' }]) {
    await assert.rejects(
      () => close({ driver, lease, target }),
      (err) => err.code === 'CAPTURE_INVALID',
      JSON.stringify(target),
    )
  }
  assert.equal(driver.calls.length, 0)
})

test('close reports the ownership-only limitation', async () => {
  const driver = fakeDriver({ preLaunchWindows: [] })
  const lease = wsLease()
  const out = await launch({ driver, lease, app: 'Code' })

  assert.deepEqual(await close({ driver, lease, target: out.target }), {
    ok: true,
    closed: false,
    limited: 'window_close_unavailable',
  })
  // A second close has nothing left to release.
  await assert.rejects(
    () => close({ driver, lease, target: out.target }),
    (err) => err.code === 'TARGET_GONE',
  )
})

test('releaseOwned drops every target owned by the lease', async () => {
  const driver = fakeDriver({ preLaunchWindows: [] })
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
  assert.equal(typeof prepare.args.session, 'string')
  assert.ok(prepare.args.session)
  assert.deepEqual(
    { ...prepare.args, session: undefined },
    {
      allow_launch: true,
      profile: { mode: 'isolated_named', name: 'saas' },
      delivery_mode: 'background',
      session: undefined,
    },
  )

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
  assert.deepEqual(await close({ driver, lease, target: out.target }), {
    ok: true,
    closed: false,
    limited: 'tab_close_unavailable',
  })
})

test('openBrowser re-binds after placement remints CDP ids and replaces the registry entry', async () => {
  const reminted = {
    structuredContent: {
      ...BROWSER_STATE.structuredContent,
      target_id: 'T-2',
      tab_id: 'tab-10',
    },
  }
  const driver = fakeDriver({
    windows: [BROWSER_WIN],
    state: BROWSER_STATE,
    stateAfterFrame: reminted,
  })
  const lease = wsLease()

  const out = await openBrowser({
    driver,
    lease,
    mode: 'isolated_named',
    name: 'saas',
    display: 'primary',
  })

  assert.equal(out.targetId, 'T-2')
  assert.equal(out.tabId, 'tab-10')
  assert.equal(targetKey(out.target), 't:T-2:tab-10')
  assert.equal(out.placed, true)

  // Ownership moved from the stale target to the fresh one.
  const stale = { kind: 'tab', browserPid: 4242, targetId: 'T-1', tabId: 'tab-9' }
  assert.equal(ownsTarget(lease.id, stale), false)
  assert.equal(ownsTarget(lease.id, out.target), true)

  // Prepare and the post-placement re-bind use the same driver session.
  const labels = new Set(
    driver.calls
      .filter((call) => call.tool === 'browser_prepare' || call.tool === 'get_browser_state')
      .map((call) => call.args.session),
  )
  assert.equal(labels.size, 1)
  assert.ok([...labels][0])

  // The registry holds the fresh key; a snapshot through the returned target
  // resolves policy (the stale key would be WEB_NOT_READY).
  const snap = await webSnapshot({ driver, lease, target: out.target, detail: 'structure' })
  assert.equal(snap.target.targetId, 'T-2')
  assert.equal(snap.target.tabId, 'tab-10')
  await assert.rejects(
    () => webSnapshot({ driver, lease, target: stale, detail: 'structure' }),
    (err) => err.code === 'WEB_NOT_READY',
  )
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

test('openBrowser unwinds ownership when placement fails', async () => {
  const driver = fakeDriver({
    windows: [BROWSER_WIN],
    setFrame: { isError: true, structuredContent: { error_code: 'target_gone' } },
  })
  const lease = wsLease()
  const tab = { kind: 'tab', browserPid: 4242, targetId: 'T-1', tabId: 'tab-9' }
  const win = { kind: 'window', pid: 4242, windowId: 77 }

  await assert.rejects(
    () => openBrowser({
      driver,
      lease,
      mode: 'isolated_named',
      name: 'saas',
      display: 'primary',
    }),
    (err) => err.code === 'TARGET_GONE',
  )
  assert.equal(ownsTarget(lease.id, tab), false)
  assert.equal(ownsTarget(lease.id, win), false)
})

test('openBrowser unwinds tab ownership when the window cannot be resolved', async () => {
  const driver = fakeDriver({ windows: [] })
  const lease = wsLease()
  const tab = { kind: 'tab', browserPid: 4242, targetId: 'T-1', tabId: 'tab-9' }

  await assert.rejects(
    () => openBrowser({
      driver,
      lease,
      mode: 'isolated_named',
      name: 'saas',
      display: 'primary',
    }),
    (err) => err.code === 'TARGET_GONE',
  )
  assert.equal(ownsTarget(lease.id, tab), false)
})

test('openBrowser keeps pre-existing ownership when a repeat placement fails', async () => {
  const tab = { kind: 'tab', browserPid: 4242, targetId: 'T-1', tabId: 'tab-9' }
  const win = { kind: 'window', pid: 4242, windowId: 77 }
  const lease = wsLease()

  // First call owns the tab and window.
  await openBrowser({
    driver: fakeDriver({ windows: [BROWSER_WIN] }),
    lease,
    mode: 'isolated_named',
    name: 'saas',
    display: 'primary',
  })
  assert.equal(ownsTarget(lease.id, tab), true)
  assert.equal(ownsTarget(lease.id, win), true)

  // A repeat call that fails must not unwind ownership added by the first.
  await assert.rejects(
    () => openBrowser({
      driver: fakeDriver({
        windows: [BROWSER_WIN],
        setFrame: { isError: true, structuredContent: { error_code: 'target_gone' } },
      }),
      lease,
      mode: 'isolated_named',
      name: 'saas',
      display: 'primary',
    }),
    (err) => err.code === 'TARGET_GONE',
  )
  assert.equal(ownsTarget(lease.id, tab), true)
  assert.equal(ownsTarget(lease.id, win), true)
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
  await recordStop({ driver, lease })
})

test('only one lease owns the recording at a time', async (t) => {
  const driver = fakeDriver()
  const first = wsLease()
  const second = wsLease()
  const directory = process.cwd()
  // Clear module state even if an assertion fails mid-test.
  t.after(() => {
    takeRecordingOwner(first.id)
    takeRecordingOwner(second.id)
  })

  await recordStart({ driver, lease: first, directory })
  await assert.rejects(
    () => recordStart({ driver, lease: second, directory }),
    (err) => err.code === 'TARGET_BUSY',
  )
  // The second lease must not be able to stop the first lease's recording.
  await assert.rejects(
    () => recordStop({ driver, lease: second }),
    (err) => err.code === 'TARGET_BUSY',
  )
  assert.equal(callsOf(driver, 'stop_recording').length, 0)

  await recordStop({ driver, lease: first })
  await recordStart({ driver, lease: second, directory })
  await recordStop({ driver, lease: second })
})

test('concurrent recordStart from two leases yields one owner', async () => {
  const driver = fakeDriver()
  const first = wsLease()
  const second = wsLease()
  const directory = process.cwd()

  const results = await Promise.allSettled([
    recordStart({ driver, lease: first, directory }),
    recordStart({ driver, lease: second, directory }),
  ])
  const rejected = results.filter((result) => result.status === 'rejected')
  assert.equal(rejected.length, 1)
  assert.equal(rejected[0].reason.code, 'TARGET_BUSY')

  takeRecordingOwner(first.id)
  takeRecordingOwner(second.id)
})

test('takeRecordingOwner hands the recording back for service cleanup', async () => {
  const driver = fakeDriver()
  const lease = wsLease()
  const directory = process.cwd()

  await recordStart({ driver, lease, directory })
  assert.deepEqual(takeRecordingOwner(lease.id), { leaseId: lease.id, label: '' })
  assert.equal(takeRecordingOwner(lease.id), null)

  // Ownership is released, so a different lease may start now.
  const other = wsLease()
  await recordStart({ driver, lease: other, directory })
  await recordStop({ driver, lease: other })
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
  const driver = fakeDriver({ preLaunchWindows: [] })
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
