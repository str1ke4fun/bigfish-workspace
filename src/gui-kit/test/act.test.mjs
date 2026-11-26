import test from 'node:test'
import assert from 'node:assert/strict'

import {
  click,
  drag,
  invokeMenu,
  pressKey,
  scroll,
  setValue,
  typeText,
} from '../lib/act.js'
import { rememberCapture } from '../lib/captures.js'
import { GuiError } from '../lib/errors.js'

// `list_windows` shape from the real driver (see targets.test.mjs).
const CODE_WINDOW = {
  window_id: 5,
  pid: 2,
  app_name: 'Code.exe',
  title: 'act.js — gui-kit',
  bounds: { x: 10, y: 20, width: 900, height: 700 },
  is_on_screen: true,
  minimized: false,
}

const TARGET = { kind: 'window', pid: 2, windowId: 5 }

function fakeDriver({ windows = [CODE_WINDOW], supports, actionResult, actionThrows } = {}) {
  const calls = []
  const driver = {
    calls,
    async call(tool, args = {}) {
      calls.push({ tool, args })
      if (tool === 'list_windows') {
        return { structuredContent: { windows } }
      }
      if (actionThrows) throw actionThrows
      if (actionResult !== undefined) {
        return typeof actionResult === 'function' ? actionResult(tool, args) : actionResult
      }
      return { structuredContent: { ok: true, echoed: tool } }
    },
  }
  if (supports) driver.supports = supports
  return driver
}

/**
 * Coordinate actions need a capture the lease actually owns. These tests use a
 * fixed target/lease pair; seed the captures they reference at 100×100.
 */
for (const captureId of ['cap-1', 'cap-2', 'cap-9']) {
  rememberCapture({
    captureId,
    leaseId: 'lse_act_test',
    target: TARGET,
    width: 100,
    height: 100,
  })
}

/** Fresh lease per call so budget state cannot leak between tests. */
function lease(overrides = {}) {
  return {
    id: 'lse_act_test',
    mode: 'managed',
    apps: { allow: ['Code.exe'], deny: [] },
    detail: {},
    defaultDetail: 'structure',
    input: {},
    defaultInput: 'allow',
    budget: { maxActions: 40, maxActionsPer10s: 8, maxTypedChars: 5000 },
    expiresAt: Date.now() + 3_600_000,
    ...overrides,
  }
}

function actionCalls(driver) {
  return driver.calls.filter((call) => call.tool !== 'list_windows')
}

/* ------------------------------------------------------------------ delivery */

test('defaults to background and refuses foreground outside exclusive', async () => {
  const driver = fakeDriver()

  const ok = await click({ driver, lease: lease(), target: TARGET, ref: 's1:2' })
  assert.equal(ok.ok, true)
  assert.equal(ok.delivery, 'background')
  assert.deepEqual(actionCalls(driver)[0], {
    tool: 'click',
    args: { pid: 2, window_id: 5, element_token: 's1:2', delivery_mode: 'background' },
  })

  await assert.rejects(
    () => click({
      driver,
      lease: lease(),
      target: TARGET,
      x: 1,
      y: 2,
      delivery: 'foreground',
    }),
    (err) => err.code === 'MODE_DENIED',
  )
  // Delivery is checked before coordinate validation, so no driver traffic.
  assert.equal(actionCalls(driver).length, 1)
})

test('foreground is allowed only on exclusive leases', async () => {
  const driver = fakeDriver()
  const out = await click({
    driver,
    lease: lease({ mode: 'exclusive' }),
    target: TARGET,
    ref: 's1:2',
    delivery: 'foreground',
  })
  assert.equal(out.delivery, 'foreground')
  assert.equal(actionCalls(driver)[0].args.delivery_mode, 'foreground')

  await assert.rejects(
    () => click({
      driver,
      lease: lease({ mode: 'observe', input: {}, defaultInput: 'deny' }),
      target: TARGET,
      ref: 's1:2',
      delivery: 'foreground',
    }),
    (err) => err.code === 'MODE_DENIED',
  )
})

test('unknown delivery is BAD_ARGS', async () => {
  const driver = fakeDriver()
  await assert.rejects(
    () => click({ driver, lease: lease(), target: TARGET, ref: 's1:2', delivery: 'sideways' }),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.equal(driver.calls.length, 0)
})

/* -------------------------------------------------------------------- click */

test('x/y clicks require captureId and cannot be mixed with ref', async () => {
  const driver = fakeDriver()

  await assert.rejects(
    () => click({ driver, lease: lease(), target: TARGET, x: 1, y: 2 }),
    (err) => err.code === 'CAPTURE_REQUIRED',
  )
  await assert.rejects(
    () => click({ driver, lease: lease(), target: TARGET, ref: 's1:2', x: 1, y: 2, captureId: 'c1' }),
    (err) => err.code === 'BAD_ARGS',
  )
  await assert.rejects(
    () => click({ driver, lease: lease(), target: TARGET, x: 1 }),
    (err) => err.code === 'BAD_ARGS',
  )
  await assert.rejects(
    () => click({ driver, lease: lease(), target: TARGET }),
    (err) => err.code === 'BAD_ARGS',
  )
  assert.equal(driver.calls.length, 0)

  const out = await click({
    driver,
    lease: lease(),
    target: TARGET,
    x: 12,
    y: 34,
    captureId: 'cap-1',
    button: 'left',
    count: 2,
  })
  assert.equal(out.delivery, 'background')
  assert.deepEqual(actionCalls(driver)[0].args, {
    pid: 2,
    window_id: 5,
    x: 12,
    y: 34,
    capture_id: 'cap-1',
    button: 'left',
    count: 2,
    delivery_mode: 'background',
  })

  // An empty ref is treated as absent, so coordinates are still usable.
  const fallback = await click({
    driver,
    lease: lease(),
    target: TARGET,
    ref: '',
    x: 3,
    y: 4,
    captureId: 'cap-2',
  })
  assert.equal(fallback.delivery, 'background')
  assert.deepEqual(actionCalls(driver)[1].args, {
    pid: 2,
    window_id: 5,
    x: 3,
    y: 4,
    capture_id: 'cap-2',
    delivery_mode: 'background',
  })
})

test('coordinate actions require a known capture owned by the same lease and target', async () => {
  const driver = fakeDriver()
  const owner = lease()
  rememberCapture({
    captureId: 'cap-owned',
    leaseId: owner.id,
    target: TARGET,
    width: 50,
    height: 40,
  })

  // Unknown capture id.
  await assert.rejects(
    () => click({ driver, lease: owner, target: TARGET, x: 1, y: 1, captureId: 'cap-missing' }),
    (err) => err.code === 'CAPTURE_INVALID',
  )
  // Known capture, but owned by another lease.
  await assert.rejects(
    () => click({
      driver,
      lease: lease({ id: 'lse_act_foreign' }),
      target: TARGET,
      x: 1,
      y: 1,
      captureId: 'cap-owned',
    }),
    (err) => err.code === 'CAPTURE_INVALID',
  )
  // Known capture, but recorded for another window target.
  const otherTarget = { kind: 'window', pid: 2, windowId: 99 }
  const multiDriver = fakeDriver({
    windows: [CODE_WINDOW, { ...CODE_WINDOW, window_id: 99 }],
  })
  await assert.rejects(
    () => click({
      driver: multiDriver,
      lease: owner,
      target: otherTarget,
      x: 1,
      y: 1,
      captureId: 'cap-owned',
    }),
    (err) => err.code === 'CAPTURE_INVALID',
  )
  // Known/owned, but outside the image bounds.
  for (const point of [{ x: 50, y: 10 }, { x: 10, y: 40 }, { x: -1, y: 0 }]) {
    await assert.rejects(
      () => click({ driver, lease: owner, target: TARGET, ...point, captureId: 'cap-owned' }),
      (err) => err.code === 'CAPTURE_INVALID',
    )
  }
  assert.equal(actionCalls(driver).length, 0, 'invalid captures never reach the driver')

  const ok = await click({ driver, lease: owner, target: TARGET, x: 49, y: 39, captureId: 'cap-owned' })
  assert.equal(ok.ok, true)

  // Drag has no ref form: a capture is mandatory, and both points are bounded.
  await assert.rejects(
    () => drag({ driver, lease: owner, target: TARGET, from: { x: 1, y: 1 }, to: { x: 2, y: 2 } }),
    (err) => err.code === 'CAPTURE_REQUIRED',
  )
  await assert.rejects(
    () => drag({
      driver,
      lease: owner,
      target: TARGET,
      from: { x: 1, y: 1 },
      to: { x: 2, y: 40 },
      captureId: 'cap-owned',
    }),
    (err) => err.code === 'CAPTURE_INVALID',
  )
})

/* ----------------------------------------------------------- input/detail */

test('input deny throws INPUT_DENIED and detail none throws DETAIL_NONE', async () => {
  const driver = fakeDriver()

  await assert.rejects(
    () => click({ driver, lease: lease({ defaultInput: 'deny' }), target: TARGET, ref: 's1:2' }),
    (err) => err.code === 'INPUT_DENIED',
  )
  await assert.rejects(
    () => click({
      driver,
      lease: lease({ defaultDetail: 'none' }),
      target: TARGET,
      ref: 's1:2',
    }),
    (err) => err.code === 'DETAIL_NONE',
  )
  // detail none wins over the input gate.
  await assert.rejects(
    () => typeText({
      driver,
      lease: lease({ defaultDetail: 'none', defaultInput: 'deny' }),
      target: TARGET,
      text: '你好',
    }),
    (err) => err.code === 'DETAIL_NONE',
  )
  assert.equal(actionCalls(driver).length, 0)
})

/* --------------------------------------------------------------------- type */

test('typeText rejects credential shapes but allows code and Chinese', async () => {
  const driver = fakeDriver()

  for (const text of [
    'sk-0123456789abcdef',
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123',
    'password: hunter2',
    'cookie=abc123456',
    '密码：123456',
    'a'.repeat(40),
  ]) {
    await assert.rejects(
      () => typeText({ driver, lease: lease(), target: TARGET, ref: 's1:3', text }),
      (err) => err.code === 'INPUT_DENIED',
      `应拦截：${text}`,
    )
  }
  assert.equal(actionCalls(driver).length, 0)

  for (const text of [
    '你好，世界',
    'const total = a + b',
    'function greet(name) { return name }',
    'const token = getToken()',
    'const API_KEY = process.env.API_KEY',
  ]) {
    const out = await typeText({ driver, lease: lease(), target: TARGET, ref: 's1:3', text })
    assert.equal(out.delivery, 'background')
  }
  assert.equal(actionCalls(driver).length, 5)
})

test('typeText forwards replace only when the driver supports it', async () => {
  const plain = fakeDriver()
  await typeText({
    driver: plain,
    lease: lease(),
    target: TARGET,
    ref: 's1:3',
    text: 'abc',
    replace: true,
  })
  assert.deepEqual(actionCalls(plain)[0].args, {
    pid: 2,
    window_id: 5,
    text: 'abc',
    element_token: 's1:3',
    delivery_mode: 'background',
  })

  const capable = fakeDriver({ supports: (feature) => feature === 'replace' })
  await typeText({
    driver: capable,
    lease: lease(),
    target: TARGET,
    ref: 's1:3',
    text: 'abc',
    replace: true,
  })
  assert.equal(actionCalls(capable)[0].args.replace, true)

  await assert.rejects(
    () => typeText({
      driver: fakeDriver(),
      lease: lease(),
      target: TARGET,
      text: 'abc',
      replace: 'yes',
    }),
    (err) => err.code === 'BAD_ARGS',
  )
})

/* ---------------------------------------------------------------- press_key */

test('pressKey maps modifiers and rejects system-level keys/combos', async () => {
  const driver = fakeDriver()
  const out = await pressKey({
    driver,
    lease: lease(),
    target: TARGET,
    key: 'Enter',
    modifiers: ['ctrl', 'shift', 'ctrl'],
  })
  assert.equal(out.delivery, 'background')
  assert.deepEqual(actionCalls(driver)[0].args, {
    pid: 2,
    window_id: 5,
    key: 'enter',
    modifiers: ['ctrl', 'shift'],
    delivery_mode: 'background',
  })

  for (const args of [
    { key: 'win' },
    { key: 'f4', modifiers: ['alt'] },
    { key: 'escape', modifiers: ['ctrl', 'shift'] },
    { key: 'delete', modifiers: ['ctrl', 'alt'] },
    { key: 'tab', modifiers: ['alt'] },
    { key: 'a', modifiers: ['win'] },
    { key: 'ctrl+n' },
    // Aliases must not slip past the allowlist as host-level combos.
    { key: 'esc', modifiers: ['ctrl', 'shift'] },
    { key: 'del', modifiers: ['ctrl', 'alt'] },
    { key: 'lwin' },
    { key: 'rwin' },
    { key: 'leftwin' },
    { key: 'rightwin' },
    { key: 'os' },
    { key: 'super' },
    { key: 'meta' },
    { key: 'cmd' },
    { key: 'windows' },
    { key: 'a', modifiers: ['super'] },
    // Unlisted keys are refused too.
    { key: 'insert' },
  ]) {
    await assert.rejects(
      () => pressKey({ driver, lease: lease(), target: TARGET, ...args }),
      (err) => err.code === 'BAD_ARGS',
      JSON.stringify(args),
    )
  }
  assert.equal(actionCalls(driver).length, 1)
})

test('pressKey accepts only allowlisted safe keys', async () => {
  const driver = fakeDriver()
  const keys = [
    'a', 'Z', '7', 'space', 'tab', 'enter', 'return', 'escape',
    'backspace', 'delete', 'up', 'down', 'left', 'right', 'home', 'end',
    'pageup', 'pagedown', 'f1', 'f12',
  ]
  for (const key of keys) {
    await pressKey({ driver, lease: lease(), target: TARGET, key })
  }
  assert.deepEqual(
    actionCalls(driver).map((call) => call.args.key),
    keys.map((key) => key.toLowerCase()),
  )
})

/* ------------------------------------------------------- scroll/drag/menu/value */

test('scroll maps direction, amount and optional ref', async () => {
  const driver = fakeDriver()
  await scroll({
    driver,
    lease: lease(),
    target: TARGET,
    ref: 's1:4',
    direction: 'Down',
    amount: 3,
  })
  assert.deepEqual(actionCalls(driver)[0], {
    tool: 'scroll',
    args: {
      pid: 2,
      window_id: 5,
      direction: 'down',
      amount: 3,
      element_token: 's1:4',
      delivery_mode: 'background',
    },
  })

  await assert.rejects(
    () => scroll({ driver, lease: lease(), target: TARGET, direction: 'sideways', amount: 1 }),
    (err) => err.code === 'BAD_ARGS',
  )
  await assert.rejects(
    () => scroll({ driver, lease: lease(), target: TARGET, direction: 'down', amount: 0 }),
    (err) => err.code === 'BAD_ARGS',
  )
})

test('drag maps from/to points and captureId', async () => {
  const driver = fakeDriver()
  await drag({
    driver,
    lease: lease(),
    target: TARGET,
    from: { x: 1, y: 2 },
    to: { x: 30, y: 40 },
    captureId: 'cap-9',
  })
  assert.deepEqual(actionCalls(driver)[0], {
    tool: 'drag',
    args: {
      pid: 2,
      window_id: 5,
      scope: 'window',
      from_x: 1,
      from_y: 2,
      to_x: 30,
      to_y: 40,
      capture_id: 'cap-9',
      delivery_mode: 'background',
    },
  })

  await assert.rejects(
    () => drag({ driver, lease: lease(), target: TARGET, from: { x: 1 }, to: { x: 2, y: 3 } }),
    (err) => err.code === 'BAD_ARGS',
  )
})

test('invokeMenu maps a path array and setValue maps ref/value', async () => {
  const driver = fakeDriver()
  await invokeMenu({
    driver,
    lease: lease(),
    target: TARGET,
    path: ['File', 'Save As'],
  })
  await setValue({
    driver,
    lease: lease(),
    target: TARGET,
    ref: 's1:3',
    value: '你好',
  })

  const [menu, value] = actionCalls(driver)
  assert.deepEqual(menu, {
    tool: 'invoke_menu',
    args: { pid: 2, window_id: 5, path: ['File', 'Save As'], delivery_mode: 'background' },
  })
  assert.deepEqual(value, {
    tool: 'set_value',
    args: { pid: 2, window_id: 5, element_token: 's1:3', value: '你好', delivery_mode: 'background' },
  })

  await assert.rejects(
    () => invokeMenu({ driver, lease: lease(), target: TARGET, path: [] }),
    (err) => err.code === 'BAD_ARGS',
  )
  await assert.rejects(
    () => setValue({ driver, lease: lease(), target: TARGET, value: 'x' }),
    (err) => err.code === 'BAD_ARGS',
  )
})

test('setValue refuses credential-shaped values', async () => {
  const driver = fakeDriver()
  await assert.rejects(
    () => setValue({
      driver,
      lease: lease(),
      target: TARGET,
      ref: 's1:3',
      value: 'password: hunter2',
    }),
    (err) => err.code === 'INPUT_DENIED',
  )
  assert.equal(driver.calls.length, 0)
})

/* ----------------------------------------------------------- lease lifetime */

test('expired and revoked leases fail before any driver call', async () => {
  const driver = fakeDriver()

  await assert.rejects(
    () => click({
      driver,
      lease: lease({ expiresAt: 1_000 }),
      target: TARGET,
      ref: 's1:2',
      now: () => 2_000,
    }),
    (err) => err.code === 'LEASE_EXPIRED',
  )
  await assert.rejects(
    () => typeText({
      driver,
      lease: lease({ revokedReason: 'revoked' }),
      target: TARGET,
      text: '你好',
    }),
    (err) => err.code === 'LEASE_EXPIRED',
  )
  await assert.rejects(
    () => click({ driver, lease: undefined, target: TARGET, ref: 's1:2' }),
    (err) => err.code === 'LEASE_REQUIRED',
  )
  assert.equal(driver.calls.length, 0)
})

test('leases without a finite expiry fail closed before any driver call', async () => {
  const driver = fakeDriver()

  for (const expiresAt of [undefined, Number.NaN, 'soon', 0, null]) {
    await assert.rejects(
      () => click({
        driver,
        lease: lease({ expiresAt }),
        target: TARGET,
        ref: 's1:2',
        now: () => 1_000,
      }),
      (err) => err.code === 'LEASE_EXPIRED',
      `expiresAt: ${String(expiresAt)}`,
    )
  }
  assert.equal(driver.calls.length, 0)
})

/* -------------------------------------------------------------------- budget */

test('budget exhaustion rejects before the action reaches the driver', async () => {
  const driver = fakeDriver()
  const limited = lease({
    budget: { maxActions: 1, maxActionsPer10s: 100, maxTypedChars: 1_000 },
  })

  await click({ driver, lease: limited, target: TARGET, ref: 's1:2' })
  await assert.rejects(
    () => click({ driver, lease: limited, target: TARGET, ref: 's1:2' }),
    (err) => err.code === 'ACTION_BUDGET',
  )
  assert.equal(actionCalls(driver).length, 1)

  const typed = fakeDriver()
  await assert.rejects(
    () => typeText({
      driver: typed,
      lease: lease({ budget: { maxActions: 10, maxActionsPer10s: 10, maxTypedChars: 5 } }),
      target: TARGET,
      text: '123456',
    }),
    (err) => err.code === 'ACTION_BUDGET',
  )
  assert.equal(actionCalls(typed).length, 0)
})

/* ------------------------------------------------------------ driver errors */

test('background_unavailable passes through unchanged', async () => {
  const returned = fakeDriver({
    actionResult: {
      isError: true,
      structuredContent: { error_code: 'background_unavailable' },
    },
  })
  await assert.rejects(
    () => click({ driver: returned, lease: lease(), target: TARGET, ref: 's1:2' }),
    (err) => err.code === 'BACKGROUND_UNAVAILABLE' && err instanceof GuiError,
  )

  const thrown = fakeDriver({
    actionThrows: Object.assign(new Error('needs foreground'), { code: 'background_unavailable' }),
  })
  await assert.rejects(
    () => typeText({ driver: thrown, lease: lease(), target: TARGET, text: '你好' }),
    (err) => err.code === 'BACKGROUND_UNAVAILABLE',
  )
})

test('driver errors keep their codes and unknown failures are DRIVER_EXIT', async () => {
  const gone = fakeDriver({
    actionResult: { isError: true, structuredContent: { error_code: 'target_gone' } },
  })
  await assert.rejects(
    () => pressKey({ driver: gone, lease: lease(), target: TARGET, key: 'enter' }),
    (err) => err.code === 'TARGET_GONE',
  )

  const passThrough = fakeDriver({
    actionThrows: new GuiError('TARGET_BUSY', 'someone else is typing'),
  })
  await assert.rejects(
    () => pressKey({ driver: passThrough, lease: lease(), target: TARGET, key: 'enter' }),
    (err) => err.code === 'TARGET_BUSY',
  )

  const broken = fakeDriver({ actionThrows: new Error('pipe closed') })
  await assert.rejects(
    () => pressKey({ driver: broken, lease: lease(), target: TARGET, key: 'enter' }),
    (err) => err.code === 'DRIVER_EXIT' && err.retryable === true,
  )
})

/* ------------------------------------------------------------------- target */

test('app not allowed is rejected by target resolution', async () => {
  const driver = fakeDriver()
  await assert.rejects(
    () => click({
      driver,
      lease: lease({ apps: { allow: ['Weixin.exe'], deny: [] } }),
      target: TARGET,
      ref: 's1:2',
    }),
    (err) => err.code === 'APP_NOT_ALLOWED',
  )
  assert.equal(actionCalls(driver).length, 0)
})

test('result spreads driver fields without overriding ok/delivery', async () => {
  const driver = fakeDriver({
    actionResult: {
      structuredContent: {
        ok: false,
        delivery: 'foreground',
        snapshot_id: 's9',
        moved: true,
      },
    },
  })
  const out = await click({ driver, lease: lease(), target: TARGET, ref: 's1:2' })
  assert.deepEqual(out, {
    ok: true,
    delivery: 'background',
    snapshot_id: 's9',
    moved: true,
  })
})
