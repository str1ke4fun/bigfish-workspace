import test from 'node:test'
import assert from 'node:assert/strict'

import { createFrames } from '../lib/frames.js'
import { createCapabilities } from '../lib/capabilities.js'

// `list_windows` shape from the real driver (see observe.test.mjs).
const CODE_WINDOW = {
  window_id: 5,
  pid: 2,
  app_name: 'Code.exe',
  title: 'frames.js — gui-kit',
  bounds: { x: 0, y: 0, width: 800, height: 600 },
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

const TARGET = { kind: 'window', pid: CODE_WINDOW.pid, windowId: CODE_WINDOW.window_id }
// Frames are pixels, so the lease must grant an image-capable detail.
const MANAGED_LEASE = {
  id: 'lse_frames',
  mode: 'managed',
  apps: { allow: ['Code.exe'], deny: [] },
  defaultDetail: 'image',
}

/** A buffer carrying a real PNG signature and IHDR dimensions. */
function pngFixture(width = 640, height = 480) {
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
 * Driver double for `list_windows` + `get_window_state`.
 *
 * `captures` replays a per-call script: a Buffer becomes an inline image, an
 * Error is thrown, and an `isError` payload is returned verbatim. The last
 * script entry repeats; an empty script means a fresh PNG every call.
 */
function fakeDriver({ windows = [CODE_WINDOW, WEIXIN_WINDOW], captures = [] } = {}) {
  const calls = []
  let index = 0
  return {
    calls,
    async call(tool, args = {}) {
      calls.push({ tool, args })
      if (tool === 'list_windows') {
        const visible = args.on_screen_only ? windows.filter((win) => win.is_on_screen) : windows
        return { structuredContent: { windows: visible } }
      }
      if (tool === 'get_window_state') {
        const scripted = captures.length > 0
          ? captures[Math.min(index, captures.length - 1)]
          : pngFixture()
        index += 1
        if (scripted instanceof Error) throw scripted
        if (scripted?.isError) return scripted
        return {
          content: [{ type: 'image', data: scripted.toString('base64') }],
          structuredContent: { snapshot_id: 's1' },
        }
      }
      throw new Error(`unexpected tool: ${tool}`)
    },
  }
}

/** Media double: records every buffer and returns a deterministic path. */
function fakeMedia() {
  const saves = []
  return {
    saves,
    async saveImage(buffer, options = {}) {
      const path = `/media/frame-${saves.length + 1}.png`
      saves.push({ buffer, options, path })
      return { id: path.slice(path.lastIndexOf('/') + 1), path, bytes: buffer.length }
    },
  }
}

/** Injected timer double: `tick()` fires every live interval synchronously. */
function fakeTimers() {
  const intervals = new Map()
  let nextId = 1
  return {
    intervals,
    get size() {
      return intervals.size
    },
    setInterval(fn, ms) {
      const id = nextId
      nextId += 1
      intervals.set(id, { fn, ms })
      return id
    },
    clearInterval(id) {
      intervals.delete(id)
    },
    tick() {
      for (const timer of [...intervals.values()]) timer.fn()
    },
    periods() {
      return [...intervals.values()].map((timer) => timer.ms)
    },
  }
}

/**
 * Driver whose `get_window_state` stays pending until the test releases it.
 * Used to model a driver slower than the frame interval.
 */
function gatedDriver() {
  const calls = []
  const gates = []
  return {
    calls,
    gates,
    captureCalls() {
      return calls.filter((entry) => entry.tool === 'get_window_state').length
    },
    async call(tool, args = {}) {
      calls.push({ tool, args })
      if (tool === 'list_windows') return { structuredContent: { windows: [CODE_WINDOW] } }
      if (tool !== 'get_window_state') throw new Error(`unexpected tool: ${tool}`)
      return new Promise((resolve) => {
        gates.push({
          release: () => resolve({
            content: [{ type: 'image', data: pngFixture().toString('base64') }],
            structuredContent: {},
          }),
        })
      })
    },
  }
}

/** Let queued microtasks/timers settle without relying on a frame tick. */
function flush() {
  return new Promise((resolve) => setImmediate(resolve))
}

function makeFrames({ driver = fakeDriver(), media = fakeMedia(), timers = fakeTimers(), now } = {}) {
  const frames = createFrames({
    driver,
    media,
    now,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  })
  return { frames, driver, media, timers }
}

/** Live-stream summary from `frames.list()`, or undefined when forgotten. */
function streamView(frames, framesId) {
  return frames.list().find((entry) => entry.framesId === framesId)
}

test('start captures frames and next returns only new ones', async () => {
  const timers = fakeTimers()
  const driver = fakeDriver()
  const media = fakeMedia()
  const f = createFrames({
    driver,
    media,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  })

  const { framesId } = f.start({ target: TARGET, fps: 1 })
  assert.equal(typeof framesId, 'string')
  assert.equal(timers.size, 1)

  // The interval drives capture; start itself captures nothing.
  assert.equal(driver.calls.length, 0)
  timers.tick()
  const a = await f.next({ framesId })
  assert.equal(a.seq, 1)
  assert.equal(a.image.path, media.saves[0].path)
  assert.equal(a.image.width, 640)
  assert.equal(a.image.height, 480)
  assert.deepEqual(media.saves[0].buffer, pngFixture())

  await assert.rejects(
    () => f.next({ framesId, sinceSeq: 1 }),
    (e) => e.code === 'NO_NEW_FRAME',
  )

  f.stop(framesId)
})

test('capture asks for an image only, with the 1280 default and no tree', async () => {
  const { frames, driver, timers } = makeFrames()
  const { framesId } = frames.start({ target: TARGET })
  timers.tick()
  await frames.next({ framesId })

  const call = driver.calls.find((entry) => entry.tool === 'get_window_state')
  assert.equal(call.args.pid, 2)
  assert.equal(call.args.window_id, 5)
  assert.equal(call.args.include_accessibility_tree, false)
  assert.equal(call.args.include_screenshot, true)
  assert.equal(call.args.max_image_dimension, 1280)
  assert.equal('tree_format' in call.args, false)
  frames.stop(framesId)
})

test('maxDimension is forwarded and validated', async () => {
  const { frames, driver, timers } = makeFrames()
  const { framesId } = frames.start({ target: TARGET, maxDimension: 800 })
  timers.tick()
  await frames.next({ framesId })
  const call = driver.calls.find((entry) => entry.tool === 'get_window_state')
  assert.equal(call.args.max_image_dimension, 800)

  for (const maxDimension of [0, -5, 'wide', Number.NaN]) {
    assert.throws(
      () => frames.start({ target: TARGET, maxDimension }),
      (e) => e.code === 'BAD_ARGS',
      String(maxDimension),
    )
  }
  frames.dispose()
})

test('fps defaults to 1 and accepts only 1 or 2', () => {
  const { frames, timers } = makeFrames()

  frames.start({ target: TARGET })
  frames.start({ target: TARGET, fps: 2 })
  assert.deepEqual(timers.periods(), [1000, 500])

  for (const fps of [3, 0, -1, 1.5, '1', Number.NaN]) {
    assert.throws(
      () => frames.start({ target: TARGET, fps }),
      (e) => e.code === 'BAD_ARGS',
      String(fps),
    )
  }
  // Rejected starts never leave a live interval behind.
  assert.equal(timers.size, 2)
  frames.dispose()
})

test('start requires a window target, a driver and media', () => {
  const { frames } = makeFrames()
  assert.throws(() => frames.start(), (e) => e.code === 'CAPTURE_INVALID')
  assert.throws(
    () => frames.start({ target: { kind: 'tab', targetId: 't1', tabId: '1' } }),
    (e) => e.code === 'CAPTURE_INVALID',
  )
  assert.throws(
    () => frames.start({ target: { kind: 'window', pid: 2 } }),
    (e) => e.code === 'CAPTURE_INVALID',
  )

  const timers = fakeTimers()
  const noDriver = createFrames({ media: fakeMedia(), setInterval: timers.setInterval, clearInterval: timers.clearInterval })
  assert.throws(() => noDriver.start({ target: TARGET }), (e) => e.code === 'BAD_ARGS')

  const noMedia = createFrames({ driver: fakeDriver(), setInterval: timers.setInterval, clearInterval: timers.clearInterval })
  assert.throws(() => noMedia.start({ target: TARGET }), (e) => e.code === 'BAD_ARGS')
  assert.equal(timers.size, 0)
})

test('a capture error is recorded but does not stop the stream', async () => {
  const driver = fakeDriver({ captures: [new Error('pipe closed'), pngFixture(320, 200)] })
  const { frames, timers } = makeFrames({ driver })
  const { framesId } = frames.start({ target: TARGET })

  timers.tick()
  await assert.rejects(() => frames.next({ framesId }), (e) => e.code === 'NO_NEW_FRAME')
  const failed = streamView(frames, framesId)
  assert.equal(failed.lastError.code, 'CAPTURE_INVALID')
  assert.equal(failed.buffered, 0)
  // The interval was never cleared by the failure.
  assert.equal(timers.size, 1)

  timers.tick()
  const frame = await frames.next({ framesId })
  assert.equal(frame.seq, 1)
  assert.equal(frame.image.width, 320)
  assert.equal(frame.image.height, 200)
  assert.equal(streamView(frames, framesId).lastError, null)
  frames.stop(framesId)
})

test('a driver isError result is a capture error, not a frame', async () => {
  const driver = fakeDriver({
    captures: [{ isError: true, structuredContent: { error_code: 'background_unavailable' } }, pngFixture()],
  })
  const { frames, timers } = makeFrames({ driver })
  const { framesId } = frames.start({ target: TARGET })

  timers.tick()
  await assert.rejects(() => frames.next({ framesId }), (e) => e.code === 'NO_NEW_FRAME')
  assert.equal(streamView(frames, framesId).lastError.code, 'CAPTURE_INVALID')

  timers.tick()
  assert.equal((await frames.next({ framesId })).seq, 1)
  frames.stop(framesId)
})

test('the ring buffer keeps only the last 20 frames', async () => {
  const { frames, timers } = makeFrames()
  const { framesId } = frames.start({ target: TARGET })

  for (let tick = 0; tick < 25; tick += 1) {
    timers.tick()
    await frames.next({ framesId })
  }

  const view = streamView(frames, framesId)
  assert.equal(view.seq, 25)
  assert.equal(view.buffered, 20)
  assert.equal(view.oldestSeq, 6)
  assert.equal(view.latestSeq, 25)

  // `next` still answers with the latest frame, and a newer cursor is empty.
  assert.equal((await frames.next({ framesId })).seq, 25)
  await assert.rejects(
    () => frames.next({ framesId, sinceSeq: 25 }),
    (e) => e.code === 'NO_NEW_FRAME',
  )
  frames.stop(framesId)
})

test('next rejects a non-numeric sinceSeq', async () => {
  const { frames, timers } = makeFrames()
  const { framesId } = frames.start({ target: TARGET })
  timers.tick()
  await frames.next({ framesId })

  await assert.rejects(
    () => frames.next({ framesId, sinceSeq: 'later' }),
    (e) => e.code === 'BAD_ARGS',
  )
  frames.stop(framesId)
})

test('frames are stamped from the injected clock', async () => {
  let clock = 1000
  const { frames, timers } = makeFrames({ now: () => clock })
  const { framesId } = frames.start({ target: TARGET })
  clock = 1234
  timers.tick()
  const frame = await frames.next({ framesId })
  assert.equal(frame.at, 1234)
  frames.stop(framesId)
})

test('unknown streams are WATCH_NOT_FOUND and never captured', async () => {
  const { frames } = makeFrames()
  await assert.rejects(() => frames.next({ framesId: 'fr_nope' }), (e) => e.code === 'WATCH_NOT_FOUND')
  await assert.rejects(() => frames.next({}), (e) => e.code === 'WATCH_NOT_FOUND')
  await assert.rejects(
    () => frames.next({ framesId: 'fr_nope', sinceSeq: 0 }),
    (e) => e.code === 'WATCH_NOT_FOUND',
  )
})

test('stop clears the interval, forgets the stream and is idempotent', async () => {
  const { frames, driver, timers } = makeFrames()
  const { framesId } = frames.start({ target: TARGET })
  assert.equal(timers.size, 1)
  // Hold the real callback: after stop, a stale timer firing it must be a no-op.
  const stale = [...timers.intervals.values()][0].fn

  assert.deepEqual(frames.stop(framesId), { ok: true, stopped: true })
  assert.equal(timers.size, 0)
  assert.deepEqual(frames.stop(framesId), { ok: true, stopped: false })
  // Unknown/foreign ids share the same idempotent no-op (no existence probe).
  assert.deepEqual(frames.stop('fr_never_existed'), { ok: true, stopped: false })
  await assert.rejects(() => frames.next({ framesId }), (e) => e.code === 'WATCH_NOT_FOUND')

  stale()
  await flush()
  assert.equal(driver.calls.filter((entry) => entry.tool === 'get_window_state').length, 0)
  assert.equal(streamView(frames, framesId), undefined)
})

test('dispose stops every stream', async () => {
  const { frames, driver, timers } = makeFrames()
  const a = frames.start({ target: TARGET })
  const b = frames.start({ target: TARGET })
  assert.equal(timers.size, 2)
  const stale = [...timers.intervals.values()].map((timer) => timer.fn)

  frames.dispose()
  assert.equal(timers.size, 0)
  for (const { framesId } of [a, b]) {
    await assert.rejects(() => frames.next({ framesId }), (e) => e.code === 'WATCH_NOT_FOUND')
  }

  for (const fire of stale) fire()
  await flush()
  assert.equal(driver.calls.filter((entry) => entry.tool === 'get_window_state').length, 0)
})

test('streams are independent', async () => {
  const { frames, timers } = makeFrames()
  const a = frames.start({ target: TARGET })
  const b = frames.start({ target: TARGET })

  timers.tick()
  assert.equal((await frames.next({ framesId: a.framesId })).seq, 1)
  assert.equal((await frames.next({ framesId: b.framesId })).seq, 1)

  frames.stop(a.framesId)
  timers.tick()
  await assert.rejects(
    () => frames.next({ framesId: a.framesId }),
    (e) => e.code === 'WATCH_NOT_FOUND',
  )
  assert.equal((await frames.next({ framesId: b.framesId })).seq, 2)
  frames.dispose()
})

test('a slow capture keeps at most one queued tick, never a backlog', async () => {
  const driver = gatedDriver()
  const { frames, timers } = makeFrames({ driver })
  const { framesId } = frames.start({ target: TARGET, fps: 2 })

  // Five ticks while the first capture hangs: exactly one capture starts and
  // one follow-up tick is remembered; the rest are dropped.
  for (let index = 0; index < 5; index += 1) timers.tick()
  assert.equal(driver.captureCalls(), 1)
  let view = streamView(frames, framesId)
  assert.equal(view.pending, true)
  assert.equal(view.inFlight, true)
  assert.equal(view.queued, true)

  driver.gates[0].release()
  await flush()
  // The single queued tick starts after the in-flight run settles.
  assert.equal(driver.captureCalls(), 2)
  view = streamView(frames, framesId)
  assert.equal(view.inFlight, true)
  assert.equal(view.queued, false)
  assert.equal(view.seq, 1)

  driver.gates[1].release()
  const frame = await frames.next({ framesId })
  assert.equal(frame.seq, 2)
  view = streamView(frames, framesId)
  assert.equal(view.pending, false)
  assert.equal(view.inFlight, false)
  assert.equal(view.queued, false)
  frames.stop(framesId)
})

test('a foreign lease cannot read or stop a stream', async () => {
  const { frames, timers } = makeFrames()
  const { framesId } = frames.start({ target: TARGET, leaseId: 'lse_owner' })

  await assert.rejects(
    () => frames.next({ framesId, leaseId: 'lse_other' }),
    (e) => e.code === 'WATCH_NOT_FOUND',
  )
  assert.deepEqual(frames.stop(framesId, 'lse_other'), { ok: true, stopped: false })
  // Object form is equally scoped.
  assert.deepEqual(
    frames.stop({ framesId, leaseId: 'lse_other' }),
    { ok: true, stopped: false },
  )
  assert.equal(timers.size, 1)
  assert.ok(streamView(frames, framesId))

  timers.tick()
  assert.equal((await frames.next({ framesId, leaseId: 'lse_owner' })).seq, 1)
  assert.deepEqual(frames.stop(framesId, 'lse_owner'), { ok: true, stopped: true })
  assert.equal(timers.size, 0)
})

test('a stop while next waits on a capture rejects WATCH_NOT_FOUND', async () => {
  const driver = gatedDriver()
  const { frames, timers } = makeFrames({ driver })
  const { framesId } = frames.start({ target: TARGET })
  timers.tick()

  const pendingNext = frames.next({ framesId })
  frames.stop(framesId)
  driver.gates[0].release()
  await assert.rejects(() => pendingNext, (e) => e.code === 'WATCH_NOT_FOUND')
  assert.equal(driver.captureCalls(), 1)
  assert.equal(streamView(frames, framesId), undefined)
})

test('lastError is truncated so diagnostics stay content-free', async () => {
  const driver = fakeDriver({ captures: [new Error('x'.repeat(1000)), pngFixture()] })
  const { frames, timers } = makeFrames({ driver })
  const { framesId } = frames.start({ target: TARGET })

  timers.tick()
  await assert.rejects(() => frames.next({ framesId }), (e) => e.code === 'NO_NEW_FRAME')
  const failure = streamView(frames, framesId).lastError
  assert.equal(failure.code, 'CAPTURE_INVALID')
  assert.ok(failure.message.length <= 200, `message length ${failure.message.length}`)
  assert.ok(failure.message.startsWith('frame capture failed:'))
  frames.stop(framesId)
})

test('start records the owning lease and stopAllForLease is scoped', async () => {
  const { frames, timers } = makeFrames()
  const a = frames.start({ target: TARGET, leaseId: 'lse_a' })
  const b = frames.start({ target: TARGET, leaseId: 'lse_a' })
  const c = frames.start({ target: TARGET, leaseId: 'lse_b' })
  const anonymous = frames.start({ target: TARGET })
  assert.equal(timers.size, 4)
  assert.equal(streamView(frames, a.framesId).leaseId, 'lse_a')
  assert.equal(streamView(frames, anonymous.framesId).leaseId, null)

  assert.deepEqual(frames.stopAllForLease('lse_a'), { ok: true, stopped: 2 })
  assert.equal(timers.size, 2)
  assert.deepEqual(
    frames.list().map((entry) => entry.framesId).sort(),
    [c.framesId, anonymous.framesId].sort(),
  )
  // Idempotent, and an absent/undefined owner never sweeps anonymous streams.
  assert.deepEqual(frames.stopAllForLease('lse_a'), { ok: true, stopped: 0 })
  assert.deepEqual(frames.stopAllForLease(), { ok: true, stopped: 0 })
  assert.deepEqual(frames.stopAllForLease(null), { ok: true, stopped: 0 })
  assert.equal(timers.size, 2)
  frames.dispose()
})

test('capabilities pass the calling lease id into the stream', async () => {
  const starts = []
  const stub = {
    start(options) {
      starts.push(options)
      return { framesId: 'fr_stub' }
    },
    async next() { return null },
    stop() { return { ok: true, stopped: true } },
    stopAllForLease() { return { ok: true, stopped: 0 } },
    list() { return [] },
    dispose() {},
  }
  const map = createCapabilities({
    driver: fakeDriver(),
    media: fakeMedia(),
    leases: {},
    claims: {},
    now: () => 1,
    frames: stub,
  })

  const out = await map.get('frames.start')(
    { target: TARGET, fps: 2, maxDimension: 800 },
    MANAGED_LEASE,
  )
  assert.equal(out.framesId, 'fr_stub')
  assert.deepEqual(starts, [{
    target: TARGET,
    fps: 2,
    maxDimension: 800,
    leaseId: 'lse_frames',
  }])
})

test('capabilities register frames and check the lease before starting', async () => {
  const driver = fakeDriver()
  const media = fakeMedia()
  const map = createCapabilities({ driver, media, leases: {}, claims: {}, now: () => 1 })

  for (const name of ['frames.start', 'frames.next', 'frames.stop']) {
    assert.equal(map.has(name), true, name)
  }

  // A denied app is refused by the target check before any stream exists.
  await assert.rejects(
    () => map.get('frames.start')(
      { target: { kind: 'window', pid: 1, windowId: 2 } },
      MANAGED_LEASE,
    ),
    (e) => e.code === 'APP_NOT_ALLOWED',
  )
  assert.equal(driver.calls.filter((entry) => entry.tool === 'get_window_state').length, 0)

  // The allowed path starts a real (but immediately cleared) timer.
  const { framesId } = await map.get('frames.start')({ target: TARGET }, MANAGED_LEASE)
  assert.equal(typeof framesId, 'string')
  assert.deepEqual(
    await map.get('frames.stop')({ framesId }, MANAGED_LEASE),
    { ok: true, stopped: true },
  )
  // A different lease cannot stop it: same no-op as an unknown id.
  assert.deepEqual(
    await map.get('frames.stop')({ framesId: 'fr_other' }, MANAGED_LEASE),
    { ok: true, stopped: false },
  )
})

test('frames.start refuses structure/none detail and cannot be widened', async () => {
  const starts = []
  const stub = {
    start(options) {
      starts.push(options)
      return { framesId: 'fr_stub' }
    },
    async next() { return null },
    stop() { return { ok: true, stopped: true } },
    stopAllForLease() { return { ok: true, stopped: 0 } },
    list() { return [] },
    dispose() {},
  }
  const map = createCapabilities({
    driver: fakeDriver(),
    media: fakeMedia(),
    leases: {},
    claims: {},
    now: () => 1,
    frames: stub,
  })

  for (const defaultDetail of ['structure', 'none']) {
    await assert.rejects(
      () => map.get('frames.start')({ target: TARGET }, { ...MANAGED_LEASE, defaultDetail }),
      (e) => e.code === 'MODE_DENIED',
      defaultDetail,
    )
  }
  // A caller may narrow the request to a non-image level, but not to widen.
  await assert.rejects(
    () => map.get('frames.start')(
      { target: TARGET, detail: 'structure' },
      MANAGED_LEASE,
    ),
    (e) => e.code === 'MODE_DENIED',
  )
  assert.equal(starts.length, 0, 'no stream is created for a denied detail')

  // A structure grant cannot be widened to image by the caller.
  await assert.rejects(
    () => map.get('frames.start')(
      { target: TARGET, detail: 'image' },
      { ...MANAGED_LEASE, defaultDetail: 'structure' },
    ),
    (e) => e.code === 'MODE_DENIED',
  )
})

test('frames.stop ignores an object framesId from the wire', async () => {
  const map = createCapabilities({
    driver: fakeDriver(),
    media: fakeMedia(),
    leases: {},
    claims: {},
    now: () => 1,
  })
  const { framesId } = await map.get('frames.start')({ target: TARGET }, MANAGED_LEASE)
  // A wire object naming another lease must never override the caller's lease.
  assert.deepEqual(
    await map.get('frames.stop')({ framesId: { framesId, leaseId: 'lse_other' } }, MANAGED_LEASE),
    { ok: true, stopped: false },
  )
  assert.deepEqual(
    await map.get('frames.stop')({ framesId }, MANAGED_LEASE),
    { ok: true, stopped: true },
  )
})
