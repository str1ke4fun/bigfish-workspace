import test from 'node:test'
import assert from 'node:assert/strict'

import {
  findWindowTarget,
  listWindowTargets,
  normalizeWindow,
  targetKey,
} from '../lib/targets.js'

// The real driver reports windows in this shape (brief: `list_windows`).
// pid 1 / window_id 2 is deliberately the denied app so `findWindowTarget`
// below cannot accidentally succeed.
const WINDOWS = [
  {
    window_id: 2,
    pid: 1,
    app_name: 'Weixin.exe',
    title: '微信',
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    is_on_screen: true,
    minimized: false,
  },
  {
    window_id: 5,
    pid: 2,
    app_name: 'Code.exe',
    title: 'targets.js — gui-kit',
    bounds: { x: -1281, y: 936, width: 1154, height: 617 },
    is_on_screen: true,
    minimized: false,
  },
  {
    // Same pid as window 9 but a different window: resolution must key on
    // windowId, not pid alone. It is listed first so a pid-only match would
    // return the wrong window.
    window_id: 11,
    pid: 3,
    app_name: 'chrome.exe',
    title: 'Chrome — other window',
    bounds: { x: 100, y: 100, width: 640, height: 480 },
    is_on_screen: false,
    minimized: true,
  },
  {
    window_id: 9,
    pid: 3,
    app_name: 'chrome.exe',
    title: 'Docs',
    bounds: { x: 10, y: 20, width: 900, height: 700 },
    is_on_screen: false,
    minimized: true,
  },
]

/** Minimal driver double: records calls and answers `list_windows` only. */
function fakeDriver(windows = WINDOWS) {
  const calls = []
  return {
    calls,
    async call(tool, args) {
      calls.push({ tool, args })
      if (tool !== 'list_windows') throw new Error(`unexpected tool: ${tool}`)
      const visible = args?.on_screen_only
        ? windows.filter((win) => win.is_on_screen)
        : windows
      return {
        content: [{ type: 'text', text: JSON.stringify({ windows: visible }) }],
        structuredContent: { windows: visible },
      }
    },
  }
}

test('filters windows by allow/deny and normalizes bounds', async () => {
  const list = await listWindowTargets(fakeDriver(), { allow: ['Code.exe'], deny: ['Weixin.exe'] })
  assert.deepEqual(list.map((t) => t.app), ['Code.exe'])
  assert.deepEqual(list[0].bounds, { x: -1281, y: 936, width: 1154, height: 617 })
  await assert.rejects(
    () => findWindowTarget(
      fakeDriver(),
      { kind: 'window', pid: 1, windowId: 2 },
      { allow: ['Code.exe'] },
    ),
    (e) => e.code === 'APP_NOT_ALLOWED',
  )
})

test('targetKey is stable for all three target shapes', () => {
  assert.equal(targetKey({ kind: 'window', pid: 2, windowId: 5 }), 'w:2:5')
  assert.equal(
    targetKey({ kind: 'tab', browserPid: 10, targetId: 'T1', tabId: 'tab-7' }),
    't:10:T1:tab-7',
  )
  assert.equal(targetKey({ kind: 'display', id: 'primary' }), 'd:primary')
  assert.equal(targetKey({ kind: 'window', pid: 2, windowId: 5 }), targetKey({ kind: 'window', pid: 2, windowId: 5 }))
  assert.throws(() => targetKey({ kind: 'nope' }), (e) => e.code === 'CAPTURE_INVALID')
  // Missing ids must not leak `undefined` into a key.
  assert.throws(() => targetKey({ kind: 'window', pid: 1 }), (e) => e.code === 'CAPTURE_INVALID')
  assert.throws(() => targetKey({ kind: 'window', windowId: 1 }), (e) => e.code === 'CAPTURE_INVALID')
  assert.throws(() => targetKey({ kind: 'tab', browserPid: 1, targetId: 'T1' }), (e) => e.code === 'CAPTURE_INVALID')
  assert.throws(() => targetKey({ kind: 'display' }), (e) => e.code === 'CAPTURE_INVALID')
})

test('normalizeWindow maps driver fields and defaults missing ones', () => {
  assert.deepEqual(normalizeWindow(WINDOWS[1]), {
    kind: 'window',
    pid: 2,
    windowId: 5,
    app: 'Code.exe',
    title: 'targets.js — gui-kit',
    bounds: { x: -1281, y: 936, width: 1154, height: 617 },
    minimized: false,
    onScreen: true,
  })

  const bare = normalizeWindow({ window_id: 'w7', pid: '8' })
  assert.equal(bare.pid, 8)
  assert.equal(bare.windowId, 'w7')
  assert.equal(bare.app, '')
  assert.equal(bare.title, '')
  assert.deepEqual(bare.bounds, { x: 0, y: 0, width: 0, height: 0 })
  assert.equal(bare.minimized, false)
  assert.equal(bare.onScreen, false)
})

test('allow/deny is case-insensitive, ignores .exe, and deny wins', async () => {
  // An extension-less allow entry still matches the .exe app name.
  const byShortName = await listWindowTargets(fakeDriver(), { allow: ['code'] })
  assert.deepEqual(byShortName.map((t) => t.app), ['Code.exe'])

  // deny beats allow even when the spellings differ in case/extension.
  const denied = await listWindowTargets(fakeDriver(), { allow: ['CODE.EXE'], deny: ['code'] })
  assert.deepEqual(denied, [])

  // No allow list means default deny: a deny-only list allows nothing.
  const denyOnly = await listWindowTargets(fakeDriver(), { deny: ['Weixin.exe'] })
  assert.deepEqual(denyOnly, [])
  assert.deepEqual(await listWindowTargets(fakeDriver(), {}), [])
})

test('listWindowTargets filters by app substring and forwards the on-screen flag', async () => {
  const forApp = fakeDriver()
  const chrome = await listWindowTargets(forApp, { allow: ['chrome.exe'], app: 'CHROM' })
  assert.deepEqual(chrome.map((t) => t.windowId), [11, 9])
  assert.deepEqual(forApp.calls[0], { tool: 'list_windows', args: { on_screen_only: false } })

  const forScreen = fakeDriver()
  const onScreen = await listWindowTargets(forScreen, {
    allow: ['chrome.exe', 'Code.exe', 'Weixin.exe'],
    onScreen: true,
  })
  assert.deepEqual(onScreen.map((t) => t.app), ['Weixin.exe', 'Code.exe'])
  assert.deepEqual(forScreen.calls[0], { tool: 'list_windows', args: { on_screen_only: true } })
})

test('findWindowTarget re-lists including off-screen windows and matches pid + windowId', async () => {
  const driver = fakeDriver()
  const found = await findWindowTarget(
    driver,
    { kind: 'window', pid: 3, windowId: 9 },
    { allow: ['chrome.exe'] },
  )
  assert.deepEqual(found, {
    kind: 'window',
    pid: 3,
    windowId: 9,
    app: 'chrome.exe',
    title: 'Docs',
    bounds: { x: 10, y: 20, width: 900, height: 700 },
    minimized: true,
    onScreen: false,
  })
  // pid 3 also owns window 11, which is listed first: this proves the match
  // includes windowId rather than stopping at the first pid hit.
  assert.equal(found.windowId, 9)
  assert.deepEqual(driver.calls[0], { tool: 'list_windows', args: { on_screen_only: false } })

  // The driver may report ids as strings while a target holds numbers.
  const loose = await findWindowTarget(
    fakeDriver(),
    { kind: 'window', pid: '3', windowId: '9' },
    { allow: ['chrome'] },
  )
  assert.equal(loose.app, 'chrome.exe')
})

test('findWindowTarget throws TARGET_GONE and rejects malformed/non-window targets', async () => {
  await assert.rejects(
    () => findWindowTarget(
      fakeDriver(),
      { kind: 'window', pid: 404, windowId: 404 },
      { allow: ['Code.exe'] },
    ),
    (e) => e.code === 'TARGET_GONE',
  )
  // The pid exists, but this windowId does not: still TARGET_GONE.
  await assert.rejects(
    () => findWindowTarget(
      fakeDriver(),
      { kind: 'window', pid: 3, windowId: 999 },
      { allow: ['chrome.exe'] },
    ),
    (e) => e.code === 'TARGET_GONE',
  )
  await assert.rejects(
    () => findWindowTarget(fakeDriver(), { kind: 'display', id: 'primary' }, { allow: ['Code.exe'] }),
    (e) => e.code === 'CAPTURE_INVALID',
  )

  const untouched = fakeDriver()
  await assert.rejects(
    () => findWindowTarget(untouched, { kind: 'window', pid: 3 }, { allow: ['chrome.exe'] }),
    (e) => e.code === 'CAPTURE_INVALID',
  )
  await assert.rejects(
    () => findWindowTarget(untouched, { kind: 'window', windowId: 9 }, { allow: ['chrome.exe'] }),
    (e) => e.code === 'CAPTURE_INVALID',
  )
  // Malformed targets are rejected before the driver is asked to re-list.
  assert.equal(untouched.calls.length, 0)
})

test('listWindowTargets accepts array, plain, and text-only driver results', async () => {
  const arrayDriver = { call: async () => WINDOWS }
  assert.equal((await listWindowTargets(arrayDriver, { allow: ['code'] })).length, 1)

  const plainDriver = { call: async () => ({ windows: WINDOWS }) }
  assert.equal((await listWindowTargets(plainDriver, { allow: ['code'] })).length, 1)

  const textDriver = {
    call: async () => ({ content: [{ type: 'text', text: JSON.stringify({ windows: WINDOWS }) }] }),
  }
  assert.equal((await listWindowTargets(textDriver, { allow: ['code'] })).length, 1)

  const emptyDriver = { call: async () => ({ structuredContent: {} }) }
  assert.deepEqual(await listWindowTargets(emptyDriver, { allow: ['code'] }), [])
})
