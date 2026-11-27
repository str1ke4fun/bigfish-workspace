import test from 'node:test'
import assert from 'node:assert/strict'
import { buildDeskState, HIDDEN_TITLE } from '../lib/desk-state.js'

const PRIMARY = {
  id: '\\\\.\\DISPLAY1',
  name: '主屏',
  primary: true,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 0, width: 1920, height: 1040 },
  scaleFactor: 1,
}

const SECOND = {
  id: '\\\\.\\DISPLAY2',
  name: '\\\\.\\DISPLAY2',
  primary: false,
  bounds: { x: 1920, y: 0, width: 1280, height: 1024 },
  workArea: { x: 1920, y: 0, width: 1280, height: 984 },
  scaleFactor: 1,
}

function window(over = {}) {
  return {
    windowId: 1,
    pid: 10,
    app: 'Code.exe',
    title: 'server.mjs — bigfish',
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    minimized: false,
    onScreen: true,
    leaseId: 'lse_1',
    mode: 'observe',
    claimedBy: null,
    taskId: null,
    detail: 'full',
    at: 100,
    lastActionAt: 0,
    ...over,
  }
}

function visual(targets = [], candidates = []) {
  return { targets, candidates, lastAction: null, leases: [] }
}

function byId(windows, id) {
  return windows.find((w) => w.windowId === id)
}

test('空输入：所有来源缺席时给出诚实的空状态', () => {
  for (const input of [undefined, null, {}]) {
    const state = buildDeskState(input)
    assert.equal(state.ok, true)
    assert.equal(state.profile, null)
    assert.equal(state.managed, false)
    assert.equal(state.backend, null)
    assert.equal(state.session, null)
    assert.deepEqual(state.lease, { remainingMs: 0 })
    assert.equal(state.display, null)
    assert.equal(state.frontmost, null)
    assert.deepEqual(state.windows, [])
    assert.deepEqual(state.candidates, [])
    assert.deepEqual(state.tasks, [])
    assert.equal(state.pilot, null)
    assert.equal(state.screen, null)
    assert.equal(state.wake, null)
  }
})

test('display：按 hostCua.display.id 匹配，否则回退主屏，再否则 null', () => {
  const second = buildDeskState({
    hostCua: { display: { id: SECOND.id } },
    displays: [PRIMARY, SECOND],
  })
  assert.deepEqual(second.display, { id: SECOND.id, name: SECOND.name, bounds: SECOND.bounds })

  const primary = buildDeskState({ displays: [SECOND, PRIMARY] })
  assert.deepEqual(primary.display, { id: PRIMARY.id, name: PRIMARY.name, bounds: PRIMARY.bounds })

  const unknown = buildDeskState({ hostCua: { display: { id: 'missing' } }, displays: [PRIMARY] })
  assert.equal(unknown.display.id, PRIMARY.id)

  assert.equal(buildDeskState({ displays: [] }).display, null)
  assert.equal(buildDeskState({ displays: null }).display, null)
})

test('windows：托管屏交集 ≥50% 过滤，managed 跟随屏幕', () => {
  const display = { ...PRIMARY, bounds: { x: 0, y: 0, width: 1000, height: 1000 } }
  const state = buildDeskState({
    hostCua: { mode: 'managed' },
    displays: [display],
    visual: visual([
      window({ windowId: 1, app: 'MostlyIn.exe', bounds: { x: 600, y: 0, width: 600, height: 600 }, at: 100 }),
      window({ windowId: 2, app: 'MostlyOut.exe', bounds: { x: 800, y: 0, width: 600, height: 600 }, at: 200 }),
      window({ windowId: 3, app: 'ExactlyHalf.exe', bounds: { x: 700, y: 0, width: 600, height: 600 }, at: 300 }),
    ]),
  })
  assert.deepEqual(state.windows.map((w) => w.windowId), [3, 1])
  assert.ok(state.windows.every((w) => w.managed === true))

  // 没有屏幕时不过滤，但 managed 无法成立。
  const noDisplay = buildDeskState({ visual: visual([window({ windowId: 9, bounds: null })]) })
  assert.equal(noDisplay.windows.length, 1)
  assert.equal(noDisplay.windows[0].managed, false)
})

test('windows：按 max(at, lastActionAt) 倒序（最近看到优先），最多 8 个', () => {
  const display = { ...PRIMARY, bounds: { x: 0, y: 0, width: 1000, height: 1000 } }
  const ordered = buildDeskState({
    displays: [display],
    visual: visual([
      // 刚看到但上次动作较早：旧公式 lastActionAt || at 会把它排到后面。
      window({ windowId: 1, at: 1000, lastActionAt: 100 }),
      window({ windowId: 2, at: 500, lastActionAt: 200 }),
    ]),
  })
  assert.deepEqual(ordered.windows.map((w) => w.windowId), [1, 2])

  const many = Array.from({ length: 10 }, (_, i) => window({
    windowId: i + 1,
    at: i,
    bounds: { x: 0, y: 0, width: 100, height: 100 },
  }))
  const capped = buildDeskState({ displays: [display], visual: visual(many) })
  assert.equal(capped.windows.length, 8)
  assert.deepEqual(capped.windows.map((w) => w.windowId), [10, 9, 8, 7, 6, 5, 4, 3])
})

test('input：apps[].input 优先、显式 input 覆盖、未知应用默认 deny', () => {
  const display = { ...PRIMARY, bounds: { x: 0, y: 0, width: 1000, height: 1000 } }
  const state = buildDeskState({
    hostCua: {
      apps: [
        { app: 'Code.exe', detail: 'full', input: 'allow' },
        { app: 'Weixin.exe', detail: 'full', input: 'deny' },
      ],
    },
    displays: [display],
    visual: visual([
      window({ windowId: 1, app: 'Code.exe' }),
      window({ windowId: 2, app: 'Weixin.exe' }),
      window({ windowId: 3, app: 'notepad.exe' }),
    ]),
  })
  assert.equal(byId(state.windows, 1).input, 'allow')
  assert.equal(byId(state.windows, 2).input, 'deny')
  assert.equal(byId(state.windows, 3).input, 'deny', '未知应用不能放大成 allow')

  // 显式 hostCua.input 覆盖 apps[].input，且大小写不敏感。
  const explicit = buildDeskState({
    hostCua: {
      apps: [{ app: 'Code.exe', detail: 'full', input: 'deny' }],
      input: { 'CODE.EXE': 'allow' },
    },
    displays: [display],
    visual: visual([window({ windowId: 1, app: 'Code.exe' })]),
  })
  assert.equal(explicit.windows[0].input, 'allow')

  // 没有可读的 input 表时，deny 列表兜底。
  const denied = buildDeskState({
    hostCua: { apps: ['Code.exe'], deny: ['Weixin.exe'] },
    displays: [display],
    visual: visual([window({ windowId: 1, app: 'Weixin.exe' })]),
  })
  assert.equal(denied.windows[0].input, 'deny')

  // 现有 host-cua status 的 apps 也可以是纯字符串列表；未知档位仍是 deny。
  const strings = buildDeskState({
    hostCua: { apps: ['Code.exe'] },
    displays: [display],
    visual: visual([window({ windowId: 1, app: 'Code.exe' })]),
  })
  assert.equal(strings.windows[0].input, 'deny')
})

test('标题：detail structure/none/app 或 deny 应用隐藏，full/image 保留', () => {
  const display = { ...PRIMARY, bounds: { x: 0, y: 0, width: 1000, height: 1000 } }
  const state = buildDeskState({
    hostCua: { apps: { allow: [], deny: ['Bad.exe'] } },
    displays: [display],
    visual: visual([
      window({ windowId: 1, title: 'hidden-none', detail: 'none' }),
      window({ windowId: 2, title: 'hidden-app', detail: 'app' }),
      window({ windowId: 3, title: 'visible-full', detail: 'full' }),
      window({ windowId: 4, title: 'visible-image', detail: 'image' }),
      window({ windowId: 5, app: 'Bad.exe', title: 'denied', detail: 'full' }),
      window({ windowId: 6, title: HIDDEN_TITLE, detail: 'full' }),
      window({ windowId: 7, title: 'hidden-structure', detail: 'structure' }),
    ]),
  })
  assert.equal(byId(state.windows, 1).title, HIDDEN_TITLE)
  assert.equal(byId(state.windows, 2).title, HIDDEN_TITLE)
  assert.equal(byId(state.windows, 3).title, 'visible-full')
  assert.equal(byId(state.windows, 4).title, 'visible-image')
  assert.equal(byId(state.windows, 5).title, HIDDEN_TITLE)
  assert.equal(byId(state.windows, 6).title, HIDDEN_TITLE)
  assert.equal(byId(state.windows, 7).title, HIDDEN_TITLE)
})

test('frontmost：hostCua.frontmost 优先（同样脱敏），否则首个 onScreen 且未最小化', () => {
  const display = { ...PRIMARY, bounds: { x: 0, y: 0, width: 1000, height: 1000 } }
  const fromStatus = buildDeskState({
    hostCua: { frontmost: { windowId: 2, pid: 20, app: 'chrome.exe', title: 'mail' } },
    displays: [display],
    visual: visual([
      window({ windowId: 1, title: 'other', at: 200 }),
      window({ windowId: 2, pid: 20, app: 'chrome.exe', title: 'mail', detail: 'none', at: 100 }),
    ]),
  })
  assert.deepEqual(fromStatus.frontmost, {
    windowId: 2, pid: 20, app: 'chrome.exe', title: HIDDEN_TITLE,
  })

  const fallback = buildDeskState({
    displays: [display],
    visual: visual([
      window({ windowId: 1, onScreen: false, at: 300 }),
      window({ windowId: 2, minimized: true, at: 200 }),
      window({ windowId: 3, onScreen: true, minimized: false, at: 100 }),
    ]),
  })
  assert.equal(fallback.frontmost.windowId, 3)
  assert.equal(fallback.frontmost.title, 'server.mjs — bigfish')

  const none = buildDeskState({
    displays: [display],
    visual: visual([window({ windowId: 1, onScreen: false })]),
  })
  assert.equal(none.frontmost, null)
})

test('candidates：denied 标题隐藏、claimed 保留、其余按 detail 脱敏', () => {
  const state = buildDeskState({
    visual: visual([], [
      {
        windowId: 9, pid: 90, app: 'Bad.exe', title: 'top secret',
        bounds: { x: 0, y: 0, width: 10, height: 10 }, display: PRIMARY.id,
        status: 'denied', reason: '不在白名单', detail: 'full', input: 'deny',
        claimed: false, firstSeen: 1, lastSeen: 2,
      },
      {
        windowId: 10, pid: 100, app: 'Code.exe', title: 'ok',
        bounds: { x: 0, y: 0, width: 10, height: 10 }, display: PRIMARY.id,
        status: 'allowed', reason: '', detail: 'full', input: 'allow',
        claimed: true, firstSeen: 3, lastSeen: 4,
      },
      {
        windowId: 11, pid: 110, app: 'Other.exe', title: 'on other screen',
        bounds: { x: 0, y: 0, width: 10, height: 10 }, display: SECOND.id,
        status: 'out_of_scope', reason: '不在托管屏', detail: 'full', input: 'allow',
        claimed: false, firstSeen: 5, lastSeen: 6,
      },
      {
        windowId: 12, pid: 120, app: 'Quiet.exe', title: 'allowed but narrow',
        bounds: null, display: PRIMARY.id, status: 'allowed', reason: '',
        detail: 'none', input: 'deny', claimed: false, firstSeen: 7, lastSeen: 8,
      },
    ]),
  })
  assert.equal(state.candidates.length, 4)
  assert.equal(state.candidates[0].title, HIDDEN_TITLE)
  assert.equal(state.candidates[0].claimed, false)
  assert.equal(state.candidates[1].title, 'ok')
  assert.equal(state.candidates[1].claimed, true)
  assert.equal(state.candidates[2].title, 'on other screen')
  assert.equal(state.candidates[3].title, HIDDEN_TITLE)
  assert.equal(state.candidates[0].input, 'deny')
})

test('profile/session/lease/backend/screen/tasks/pilot/wake 照实投影', () => {
  const state = buildDeskState({
    hostCua: {
      ok: true,
      mode: 'managed',
      profile: 'worker',
      backend: 'gui-kit',
      remainingMs: 720_000,
      lease: { remainingMs: 123 },
      session: { id: 's1', title: 'home', startedAt: 1 },
      wake: { pending: false, lastWakeAt: 0, wakesThisHour: 0 },
      pilot: { state: 'running' },
    },
    screen: {
      on: true,
      mode: 'work',
      lastFrameAt: 99,
      lastError: '',
      snapshot: { id: 1 },
      recent: [{ id: 2 }],
    },
    tasks: [{ id: 't1' }],
  })
  assert.equal(state.profile, 'worker')
  assert.equal(state.managed, true)
  assert.equal(state.backend, 'gui-kit')
  assert.deepEqual(state.session, { id: 's1', title: 'home' })
  assert.deepEqual(state.lease, { remainingMs: 123 })
  assert.deepEqual(state.screen, { on: true, mode: 'work', lastFrameAt: 99, lastError: '' })
  assert.deepEqual(state.tasks, [{ id: 't1' }])
  assert.deepEqual(state.pilot, { state: 'running' })
  assert.deepEqual(state.wake, { pending: false, lastWakeAt: 0, wakesThisHour: 0 })

  const observe = buildDeskState({ hostCua: { mode: 'observe', remainingMs: -5 } })
  assert.equal(observe.managed, false)
  assert.deepEqual(observe.lease, { remainingMs: 0 })
})

test('window 映射保留身份、窗口字段与空 pid', () => {
  const display = { ...PRIMARY, bounds: { x: 0, y: 0, width: 1000, height: 1000 } }
  const state = buildDeskState({
    displays: [display],
    visual: visual([window({
      windowId: 7,
      pid: undefined,
      app: 'Weixin.exe',
      title: 'chat',
      minimized: true,
      onScreen: false,
      claimedBy: 'lse_9',
      taskId: 'task-2',
      detail: 'image',
    })]),
  })
  assert.deepEqual(state.windows[0], {
    windowId: 7,
    pid: null,
    app: 'Weixin.exe',
    title: 'chat',
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    minimized: true,
    onScreen: false,
    managed: true,
    claimedBy: 'lse_9',
    taskId: 'task-2',
    detail: 'image',
    input: 'deny',
  })
})

test('malformed 输入不抛错：非对象 visual/displays/screen/tasks 与坏 targets', () => {
  const state = buildDeskState({ visual: 42, displays: 'x', screen: 'x', tasks: 'x' })
  assert.equal(state.display, null)
  assert.deepEqual(state.windows, [])
  assert.deepEqual(state.candidates, [])
  assert.deepEqual(state.tasks, [])
  assert.equal(state.screen, null)

  const rows = buildDeskState({
    displays: [],
    visual: {
      targets: [null, 3, window({
        windowId: 4,
        app: 'A.exe',
        title: 'kept',
        detail: 'full',
        bounds: { x: 0, y: 0, width: 10, height: 10 },
      })],
      candidates: 'x',
    },
  })
  assert.equal(rows.windows.length, 1)
  assert.equal(rows.windows[0].windowId, 4)
  assert.equal(rows.windows[0].title, 'kept')
  assert.deepEqual(rows.candidates, [])
})
