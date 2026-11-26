import test from 'node:test'
import assert from 'node:assert/strict'

import { runLoop, parseTarget } from '../examples/game-loop.mjs'

const TARGET = { kind: 'window', pid: 1234, windowId: 5678 }

function makeFrame(seq) {
  return { seq, at: 1_000 + seq, image: { path: `/tmp/frame-${seq}.png`, width: 800, height: 600 } }
}

/**
 * Fake client: every frames/act call is recorded. `onAction` may return a
 * response or throw; `onStart`/`onStop` may throw; `startResult` overrides the
 * frames.start response. The fake's `actions` array mirrors what the loop
 * actually sent to act.*.
 */
function fakeClient({ frameFor, onAction, onStart, onStop, startResult } = {}) {
  const calls = []
  const actions = []
  let nextIndex = 0
  let started = false
  return {
    calls,
    actions,
    async call(name, args = {}) {
      calls.push({ name, args })
      if (name === 'frames.start') {
        if (onStart) onStart({ args })
        started = true
        return startResult !== undefined ? startResult : { framesId: 'fr_test' }
      }
      if (name === 'frames.next') {
        const index = nextIndex
        nextIndex += 1
        const frame = frameFor ? frameFor({ index, args }) : makeFrame(index + 1)
        if (frame instanceof Error) throw frame
        return frame
      }
      if (name === 'frames.stop') {
        if (onStop) onStop({ args })
        return { ok: true, stopped: started }
      }
      if (name === 'act.click' || name === 'act.key') {
        const index = actions.length
        actions.push({ name, args })
        const response = onAction ? onAction({ name, args, index }) : undefined
        if (response instanceof Error) throw response
        return response ?? { ok: true, delivery: args.delivery ?? 'background' }
      }
      throw new Error(`unexpected capability: ${name}`)
    },
  }
}

function callsNamed(client, name) {
  return client.calls.filter((call) => call.name === name)
}

function codedError(code, message = code) {
  const error = new Error(message)
  error.code = code
  return error
}

test('the loop feeds frames to the strategy and stops at maxTicks', async () => {
  const client = fakeClient()
  const seen = []
  const r = await runLoop({
    client,
    target: TARGET,
    strategy: ({ frame, tick }) => {
      seen.push({ tick, seq: frame.seq })
      return [{ action: 'key', key: 'space' }]
    },
    maxTicks: 3,
    shouldStop: () => false,
  })

  assert.deepEqual(seen, [
    { tick: 1, seq: 1 },
    { tick: 2, seq: 2 },
    { tick: 3, seq: 3 },
  ], 'tick is 1-based and every frame reaches the strategy')
  assert.equal(client.actions.length, 3)
  assert.equal(r.ok, true)
  assert.equal(r.stoppedBy, 'maxTicks')
  assert.equal(r.ticks.length, 3)
  assert.equal(r.actions.length, 3)
  assert.deepEqual(r.ticks.map((tick) => tick.tick), [1, 2, 3])
  assert.equal(r.error, undefined)

  assert.equal(callsNamed(client, 'frames.start').length, 1)
  assert.deepEqual(callsNamed(client, 'frames.start')[0].args, { target: TARGET })
  assert.equal(callsNamed(client, 'frames.next').length, 3)
  assert.equal(callsNamed(client, 'frames.stop').length, 1)
  assert.deepEqual(callsNamed(client, 'frames.stop')[0].args, { framesId: 'fr_test' })

  // The cursor advances, so the strategy never sees the same frame twice.
  const nextCalls = callsNamed(client, 'frames.next')
  assert.deepEqual(nextCalls[0].args, { framesId: 'fr_test' })
  assert.deepEqual(nextCalls[1].args, { framesId: 'fr_test', sinceSeq: 1 })
  assert.deepEqual(nextCalls[2].args, { framesId: 'fr_test', sinceSeq: 2 })
})

test('the loop result carries no image paths or frame bytes', async () => {
  const r = await runLoop({
    client: fakeClient(),
    target: TARGET,
    strategy: () => [],
    maxTicks: 1,
  })

  const serialized = JSON.stringify(r)
  assert.equal(serialized.includes('/tmp/frame-'), false)
  assert.equal(serialized.includes('image'), false)
  assert.equal(serialized.includes('base64'), false)
})

test('shouldStop stops early and sees the tick frame and result', async () => {
  const client = fakeClient()
  const seen = []
  const r = await runLoop({
    client,
    target: TARGET,
    strategy: () => [{ action: 'key', key: 'space' }],
    maxTicks: 10,
    shouldStop: ({ tick, frame, result }) => {
      seen.push({ tick, seq: frame.seq, actions: result.actions.length })
      return tick === 2
    },
  })

  assert.deepEqual(seen, [
    { tick: 1, seq: 1, actions: 1 },
    { tick: 2, seq: 2, actions: 1 },
  ], 'shouldStop runs after each tick action and receives the tick result')
  assert.equal(r.ok, true)
  assert.equal(r.stoppedBy, 'shouldStop')
  assert.equal(r.ticks.length, 2)
  assert.equal(r.actions.length, 2)
  assert.equal(client.actions.length, 2, 'no third tick after shouldStop')
  assert.equal(callsNamed(client, 'frames.stop').length, 1)
})

test('a BACKGROUND_UNAVAILABLE action is recorded and the loop continues', async () => {
  const client = fakeClient({
    onAction: ({ index }) => (
      index % 2 === 0 ? codedError('BACKGROUND_UNAVAILABLE', 'background input unsupported') : undefined
    ),
  })
  const r = await runLoop({
    client,
    target: TARGET,
    strategy: () => [{ action: 'key', key: 'space' }, { action: 'key', key: 'enter' }],
    maxTicks: 2,
  })

  assert.equal(r.ok, true)
  assert.equal(r.stoppedBy, 'maxTicks')
  assert.equal(r.ticks.length, 2)
  assert.equal(r.actions.length, 4)
  assert.deepEqual(
    r.actions.map((action) => action.ok),
    [false, true, false, true],
    'only the unavailable action fails; the rest of the tick and loop continue',
  )
  assert.equal(r.actions[0].code, 'BACKGROUND_UNAVAILABLE')
  assert.equal(r.actions[2].code, 'BACKGROUND_UNAVAILABLE')
  assert.equal(client.actions.length, 4)
  assert.equal(r.error, undefined)
})

test('maxTicks is required and must be a positive integer', async () => {
  const invalid = [undefined, null, 0, -1, 2.5, '3', Number.NaN, Number.POSITIVE_INFINITY]
  for (const maxTicks of invalid) {
    const client = fakeClient()
    await assert.rejects(
      () => runLoop({ client, target: TARGET, strategy: () => [], maxTicks }),
      (error) => error.code === 'BAD_ARGS',
      `maxTicks ${String(maxTicks)} must be rejected`,
    )
    assert.deepEqual(client.calls, [], 'validation happens before any client call')
  }
})

test('an unsupported strategy action is BAD_ARGS before any action call', async () => {
  const client = fakeClient()
  await assert.rejects(
    () => runLoop({
      client,
      target: TARGET,
      strategy: () => [{ action: 'hover', ref: 'e1' }],
      maxTicks: 2,
    }),
    (error) => error.code === 'BAD_ARGS',
  )

  assert.equal(callsNamed(client, 'act.click').length, 0)
  assert.equal(callsNamed(client, 'act.key').length, 0)
  assert.equal(callsNamed(client, 'frames.next').length, 1, 'the bad action is caught on its tick')
  assert.deepEqual(callsNamed(client, 'frames.stop')[0].args, { framesId: 'fr_test' })
})

test('malformed actions are BAD_ARGS before any action call', async () => {
  const cases = [
    () => ({ action: 'click', ref: 'e1', x: 1, y: 2 }),
    () => ({ action: 'click', x: 1, y: 2 }),
    () => ({ action: 'click', ref: '' }),
    () => ({ action: 'click', x: 1, y: 2, captureId: 'cap', delivery: 7 }),
    () => ({ action: 'key' }),
    () => ({ action: 'key', key: 'a', modifiers: 'ctrl' }),
    () => 'not-an-action',
  ]

  for (const build of cases) {
    const client = fakeClient()
    await assert.rejects(
      () => runLoop({ client, target: TARGET, strategy: () => [build()], maxTicks: 1 }),
      (error) => error.code === 'BAD_ARGS',
      `expected BAD_ARGS for ${JSON.stringify(build())}`,
    )
    assert.equal(callsNamed(client, 'act.click').length, 0)
    assert.equal(callsNamed(client, 'act.key').length, 0)
    assert.equal(callsNamed(client, 'frames.stop').length, 1, 'frames.stop still runs')
  }
})

test('a non-BACKGROUND_UNAVAILABLE action error stops the loop with the error recorded', async () => {
  const client = fakeClient({
    onAction: () => codedError('INPUT_DENIED', 'lease does not allow input'),
  })
  const r = await runLoop({
    client,
    target: TARGET,
    strategy: () => [{ action: 'key', key: 'space' }, { action: 'key', key: 'enter' }],
    maxTicks: 5,
  })

  assert.equal(r.ok, false)
  assert.equal(r.stoppedBy, 'error')
  assert.equal(r.error.code, 'INPUT_DENIED')
  assert.match(r.error.message, /does not allow input/)
  assert.equal(r.actions.length, 1, 'the remaining action in the tick never runs')
  assert.equal(client.actions.length, 1)
  assert.equal(r.ticks.length, 1)
  assert.equal(callsNamed(client, 'frames.next').length, 1, 'a fatal action error ends the loop')
  assert.equal(callsNamed(client, 'frames.stop').length, 1, 'frames.stop still runs')
})

test('a strategy error stops the loop and still stops the frame stream', async () => {
  const client = fakeClient()
  const r = await runLoop({
    client,
    target: TARGET,
    strategy: () => { throw new Error('strategy exploded') },
    maxTicks: 2,
  })

  assert.equal(r.ok, false)
  assert.equal(r.stoppedBy, 'error')
  assert.equal(r.error.code, 'INTERNAL')
  assert.match(r.error.message, /strategy exploded/)
  assert.equal(r.ticks.length, 0)
  assert.equal(r.actions.length, 0)
  assert.equal(callsNamed(client, 'frames.stop').length, 1)
})

test('a non-Error throw is recorded instead of being swallowed', async () => {
  const actionClient = fakeClient({ onAction: () => { throw null } })
  const actionRun = await runLoop({
    client: actionClient,
    target: TARGET,
    strategy: () => [{ action: 'key', key: 'space' }],
    maxTicks: 2,
  })

  assert.equal(actionRun.ok, false)
  assert.equal(actionRun.stoppedBy, 'error')
  assert.equal(actionRun.error.code, 'INTERNAL')
  assert.equal(actionRun.actions.length, 1)
  assert.equal(callsNamed(actionClient, 'frames.stop').length, 1)

  const strategyClient = fakeClient()
  const strategyRun = await runLoop({
    client: strategyClient,
    target: TARGET,
    strategy: () => { throw null },
    maxTicks: 1,
  })

  assert.equal(strategyRun.ok, false)
  assert.equal(strategyRun.stoppedBy, 'error')
  assert.equal(strategyRun.error.code, 'INTERNAL')
  assert.equal(callsNamed(strategyClient, 'frames.stop').length, 1)
})

test('a frames.start failure is recorded and no stop is attempted without an id', async () => {
  const client = fakeClient({ onStart: () => { throw codedError('TARGET_GONE', 'window is gone') } })
  const r = await runLoop({
    client,
    target: TARGET,
    strategy: () => [],
    maxTicks: 2,
  })

  assert.equal(r.ok, false)
  assert.equal(r.stoppedBy, 'error')
  assert.equal(r.error.code, 'TARGET_GONE')
  assert.equal(r.ticks.length, 0)
  assert.equal(r.actions.length, 0)
  assert.equal(callsNamed(client, 'frames.stop').length, 0)
})

test('click and key actions forward only the fields the caller provided', async () => {
  const client = fakeClient()
  const r = await runLoop({
    client,
    target: TARGET,
    strategy: () => [
      { action: 'click', ref: ' e12 ' },
      { action: 'click', x: 10, y: 20, captureId: 'cap_1', delivery: 'foreground' },
      { action: 'key', key: 'a', modifiers: ['ctrl'], delivery: 'background' },
    ],
    maxTicks: 1,
  })

  assert.equal(r.ok, true)
  const clicks = callsNamed(client, 'act.click')
  assert.deepEqual(clicks[0].args, { target: TARGET, ref: 'e12' })
  assert.deepEqual(clicks[1].args, {
    target: TARGET,
    x: 10,
    y: 20,
    captureId: 'cap_1',
    delivery: 'foreground',
  })
  const keys = callsNamed(client, 'act.key')
  assert.deepEqual(keys[0].args, {
    target: TARGET,
    key: 'a',
    modifiers: ['ctrl'],
    delivery: 'background',
  })
  assert.equal(r.actions.length, 3)
  assert.equal(r.ticks[0].actions.length, 3)
})

test('delivery is omitted when the caller does not pass it', async () => {
  const client = fakeClient()
  const actions = [
    { action: 'click', ref: 'e1' },
    { action: 'key', key: 'space' },
  ]
  await runLoop({
    client,
    target: TARGET,
    strategy: () => actions,
    maxTicks: 1,
  })

  assert.equal('delivery' in callsNamed(client, 'act.click')[0].args, false)
  assert.equal('delivery' in callsNamed(client, 'act.key')[0].args, false)
})

test('intervalMs is honoured between ticks through the injected sleep', async () => {
  const sleeps = []
  const client = fakeClient()
  await runLoop({
    client,
    target: TARGET,
    strategy: () => [],
    maxTicks: 3,
    intervalMs: 25,
    sleep: async (ms) => { sleeps.push(ms) },
  })

  assert.deepEqual(sleeps, [25, 25], 'sleep only between ticks, never after the last one')
})

test('a missing or malformed client is BAD_ARGS', async () => {
  for (const client of [undefined, null, {}, { call: 'nope' }]) {
    await assert.rejects(
      () => runLoop({ client, target: TARGET, strategy: () => [], maxTicks: 1 }),
      (error) => error.code === 'BAD_ARGS',
    )
  }
})

test('a non-function strategy, shouldStop or sleep is BAD_ARGS', async () => {
  const client = fakeClient()
  await assert.rejects(
    () => runLoop({ client, target: TARGET, strategy: 'nope', maxTicks: 1 }),
    (error) => error.code === 'BAD_ARGS',
  )
  await assert.rejects(
    () => runLoop({ client, target: TARGET, strategy: () => [], shouldStop: true, maxTicks: 1 }),
    (error) => error.code === 'BAD_ARGS',
  )
  await assert.rejects(
    () => runLoop({ client, target: TARGET, strategy: () => [], sleep: 1, maxTicks: 1 }),
    (error) => error.code === 'BAD_ARGS',
  )
  assert.deepEqual(client.calls, [])
})

test('a missing or malformed target is BAD_ARGS before any client call', async () => {
  const invalid = [
    undefined,
    null,
    'w:1:2',
    [],
    {},
    { kind: 'tab', targetId: 't', tabId: 'b' },
    { kind: 'window' },
    { kind: 'window', pid: 1 },
    { kind: 'window', windowId: 2 },
    { kind: 'window', pid: '', windowId: 2 },
  ]

  for (const target of invalid) {
    const client = fakeClient()
    await assert.rejects(
      () => runLoop({ client, target, strategy: () => [], maxTicks: 1 }),
      (error) => error.code === 'BAD_ARGS',
      `expected BAD_ARGS for ${JSON.stringify(target)}`,
    )
    assert.deepEqual(client.calls, [])
  }
})

test('a strategy result that is not an array is BAD_ARGS before any action call', async () => {
  const client = fakeClient()
  await assert.rejects(
    () => runLoop({
      client,
      target: TARGET,
      strategy: () => ({ action: 'key', key: 'space' }),
      maxTicks: 1,
    }),
    (error) => error.code === 'BAD_ARGS',
  )

  assert.equal(callsNamed(client, 'act.key').length, 0)
  assert.equal(callsNamed(client, 'act.click').length, 0)
  assert.equal(callsNamed(client, 'frames.stop').length, 1)
})

test('a throwing shouldStop stops the loop and still stops the frame stream', async () => {
  const client = fakeClient()
  const r = await runLoop({
    client,
    target: TARGET,
    strategy: () => [{ action: 'key', key: 'space' }],
    maxTicks: 3,
    shouldStop: () => { throw codedError('INTERNAL', 'stop check failed') },
  })

  assert.equal(r.ok, false)
  assert.equal(r.stoppedBy, 'error')
  assert.equal(r.error.code, 'INTERNAL')
  assert.match(r.error.message, /stop check failed/)
  assert.equal(r.ticks.length, 1)
  assert.equal(r.actions.length, 1)
  assert.equal(callsNamed(client, 'frames.stop').length, 1)
})

test('a malformed frames.start result is recorded and never stopped', async () => {
  const malformed = [{}, { framesId: '' }, { framesId: '   ' }, { framesId: 42 }, null]

  for (const startResult of malformed) {
    const client = fakeClient({ startResult })
    const r = await runLoop({ client, target: TARGET, strategy: () => [], maxTicks: 1 })

    assert.equal(r.ok, false)
    assert.equal(r.stoppedBy, 'error')
    assert.equal(r.error.code, 'CAPTURE_INVALID')
    assert.equal(r.ticks.length, 0)
    assert.equal(r.actions.length, 0)
    assert.equal(callsNamed(client, 'frames.next').length, 0)
    assert.equal(callsNamed(client, 'frames.stop').length, 0, 'no id means nothing to stop')
  }
})

test('NO_NEW_FRAME is retried on a fixed poll interval until a frame arrives', async () => {
  let attempts = 0
  const sleeps = []
  const client = fakeClient({
    frameFor: ({ index }) => {
      attempts += 1
      if (attempts <= 2) return codedError('NO_NEW_FRAME', 'no frame captured yet')
      return makeFrame(index + 1)
    },
  })
  const r = await runLoop({
    client,
    target: TARGET,
    strategy: () => [],
    maxTicks: 1,
    intervalMs: 1000,
    sleep: async (ms) => { sleeps.push(ms) },
  })

  assert.equal(r.ok, true)
  assert.deepEqual(sleeps, [100, 100], 'the retry poll is fixed, not intervalMs')
  assert.equal(callsNamed(client, 'frames.next').length, 3)
  assert.equal(r.ticks.length, 1)
})

test('a stop failure does not mask the action or strategy error that ended the loop', async () => {
  const stopError = codedError('DRIVER_EXIT', 'stop failed')

  const actionClient = fakeClient({
    onAction: () => codedError('INPUT_DENIED', 'input denied'),
    onStop: () => { throw stopError },
  })
  const actionRun = await runLoop({
    client: actionClient,
    target: TARGET,
    strategy: () => [{ action: 'key', key: 'space' }],
    maxTicks: 2,
  })

  assert.equal(actionRun.ok, false)
  assert.equal(actionRun.stoppedBy, 'error')
  assert.equal(actionRun.error.code, 'INPUT_DENIED', 'the original action error wins')
  assert.match(actionRun.error.message, /input denied/)
  assert.equal(callsNamed(actionClient, 'frames.stop').length, 1)

  const strategyClient = fakeClient({ onStop: () => { throw stopError } })
  const strategyRun = await runLoop({
    client: strategyClient,
    target: TARGET,
    strategy: () => { throw codedError('INTERNAL', 'strategy failed') },
    maxTicks: 1,
  })

  assert.equal(strategyRun.ok, false)
  assert.equal(strategyRun.stoppedBy, 'error')
  assert.equal(strategyRun.error.code, 'INTERNAL', 'the original strategy error wins')
  assert.match(strategyRun.error.message, /strategy failed/)
  assert.equal(callsNamed(strategyClient, 'frames.stop').length, 1)
})

test('a stop failure after a clean run is recorded as the loop error', async () => {
  const client = fakeClient({ onStop: () => { throw codedError('DRIVER_EXIT', 'stop failed') } })
  const r = await runLoop({
    client,
    target: TARGET,
    strategy: () => [{ action: 'key', key: 'space' }],
    maxTicks: 2,
  })

  assert.equal(r.ok, false)
  assert.equal(r.stoppedBy, 'error')
  assert.equal(r.error.code, 'DRIVER_EXIT')
  assert.match(r.error.message, /stop failed/)
  assert.equal(r.ticks.length, 2, 'the completed ticks stay in the result')
  assert.equal(r.actions.length, 2)
  assert.equal(callsNamed(client, 'frames.stop').length, 1)
})

test('parseTarget accepts valid pid:windowId pairs and rejects zero/unsafe values', () => {
  assert.deepEqual(parseTarget('1234:5678'), { kind: 'window', pid: 1234, windowId: 5678 })

  const invalid = [
    '0:0',
    '0:1',
    '1:0',
    `${Number.MAX_SAFE_INTEGER + 1}:1`,
    `1:${Number.MAX_SAFE_INTEGER + 1}`,
    '1',
    '1:2:3',
    'abc:def',
    '',
  ]
  for (const value of invalid) {
    assert.throws(() => parseTarget(value), /positive/, `expected reject for ${value}`)
  }
})
