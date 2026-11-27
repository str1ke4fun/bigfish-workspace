import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveTarget } from '../lib/desk-targets.js'

const HIDDEN_TITLE = '[标题已隐藏]'

const DISPLAY = {
  id: '\\\\.\\DISPLAY1',
  name: '主屏',
  primary: true,
  bounds: { x: 0, y: 0, width: 1000, height: 1000 },
  workArea: { x: 0, y: 0, width: 1000, height: 1000 },
  scaleFactor: 1,
}

function win(over = {}) {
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

function visual(targets) {
  return { targets, candidates: [], lastAction: null, leases: [] }
}

test('windowId：显式目标返回完整窗口并标记 matchedBy', () => {
  const out = resolveTarget({
    visual: visual([win({ windowId: 1 }), win({ windowId: 2, pid: 20, app: 'chrome.exe' })]),
    target: { windowId: 2 },
  })
  assert.equal(out.code, undefined)
  assert.equal(out.target.windowId, 2)
  assert.equal(out.target.pid, 20)
  assert.equal(out.target.app, 'chrome.exe')
  assert.equal(out.target.matchedBy, 'windowId')
  assert.deepEqual(out.target.bounds, { x: 0, y: 0, width: 800, height: 600 })
})

test('pid+windowId：pid 必须同时一致', () => {
  const vis = visual([win({ windowId: 1, pid: 10 })])
  assert.equal(resolveTarget({ visual: vis, target: { windowId: 1, pid: 10 } }).target.windowId, 1)
  assert.deepEqual(
    resolveTarget({ visual: vis, target: { windowId: 1, pid: 999 } }),
    { code: 'TARGET_GONE' },
  )
  // 字符串/数字 id 都能比，不因类型不同而丢目标。
  assert.equal(resolveTarget({ visual: vis, target: { windowId: '1', pid: '10' } }).target.windowId, 1)
})

test('app：大小写不敏感、精确匹配（不做子串）', () => {
  const vis = visual([
    win({ windowId: 1, app: 'Code.exe' }),
    win({ windowId: 2, app: 'chrome.exe' }),
  ])
  assert.equal(resolveTarget({ visual: vis, app: 'code.exe' }).target.windowId, 1)
  assert.equal(resolveTarget({ visual: vis, app: 'CHROME.EXE' }).target.windowId, 2)
  assert.deepEqual(resolveTarget({ visual: vis, app: 'code' }), { code: 'TARGET_GONE' })
})

test('title：大小写不敏感子串匹配', () => {
  const vis = visual([
    win({ windowId: 1, title: 'server.mjs — bigfish' }),
    win({ windowId: 2, title: 'Inbox — mail' }),
  ])
  assert.equal(resolveTarget({ visual: vis, title: 'SERVER' }).target.windowId, 1)
  assert.equal(resolveTarget({ visual: vis, title: 'mail' }).target.windowId, 2)
  assert.deepEqual(resolveTarget({ visual: vis, title: 'nothing' }), { code: 'TARGET_GONE' })
})

test('frontmost：通过已过滤快照严格解析；无快照/过滤时才回退身份对象', () => {
  const vis = visual([win({ windowId: 2, pid: 20, app: 'chrome.exe', title: 'mail' })])
  const out = resolveTarget({ visual: vis, frontmost: { windowId: 2, pid: 20, app: 'chrome.exe', title: 'mail' } })
  assert.equal(out.target.windowId, 2)
  assert.equal(out.target.matchedBy, 'frontmost')
  assert.deepEqual(out.target.bounds, { x: 0, y: 0, width: 800, height: 600 })

  // 有视觉快照但前台窗口不在其中（已关闭/移出）→ TARGET_GONE。
  const stale = resolveTarget({
    visual: vis,
    frontmost: { windowId: 999, pid: 99, app: 'unknown.exe', title: 'x' },
  })
  assert.deepEqual(stale, { code: 'TARGET_GONE' })

  // 有托管屏过滤、前台窗口在屏外 → TARGET_GONE。
  const offScreen = resolveTarget({
    visual: visual([win({ windowId: 5, app: 'Outside.exe', bounds: { x: 800, y: 0, width: 600, height: 600 } })]),
    display: DISPLAY,
    frontmost: { windowId: 5, pid: 50, app: 'Outside.exe', title: 'x' },
  })
  assert.deepEqual(offScreen, { code: 'TARGET_GONE' })

  // 完全没有快照/过滤：hostCua 的身份对象本身可用。
  const identity = resolveTarget({
    frontmost: { windowId: 999, pid: 99, app: 'unknown.exe', title: 'x' },
  })
  assert.equal(identity.target.windowId, 999)
  assert.equal(identity.target.pid, 99)
  assert.equal(identity.target.matchedBy, 'frontmost')
})

test('歧义：多个匹配返回 TARGET_AMBIGUOUS，choices 至多 8 个且按规则隐藏标题', () => {
  const targets = Array.from({ length: 10 }, (_, i) => win({
    windowId: i + 1,
    pid: 100 + i,
    app: 'chrome.exe',
    title: i === 0 ? 'secret tab' : `tab ${i}`,
    detail: i === 0 ? 'none' : 'full',
  }))
  const out = resolveTarget({ visual: visual(targets), app: 'chrome.exe' })
  assert.equal(out.code, 'TARGET_AMBIGUOUS')
  assert.equal(out.choices.length, 8)
  assert.deepEqual(Object.keys(out.choices[0]).sort(), ['app', 'bounds', 'pid', 'title', 'windowId'])
  assert.equal(out.choices[0].title, HIDDEN_TITLE)
  assert.equal(out.choices[1].title, 'tab 1')
})

test('display：交集 ≥50% 才进入候选池（40% 排除、60% 包含、恰好 50% 包含）', () => {
  const vis = visual([
    win({ windowId: 1, app: 'MostlyIn.exe', bounds: { x: 600, y: 0, width: 600, height: 600 } }),
    win({ windowId: 2, app: 'MostlyOut.exe', bounds: { x: 800, y: 0, width: 600, height: 600 } }),
    win({ windowId: 3, app: 'ExactlyHalf.exe', bounds: { x: 700, y: 0, width: 600, height: 600 } }),
  ])
  assert.equal(resolveTarget({ visual: vis, app: 'MostlyIn.exe', display: DISPLAY }).target.windowId, 1)
  assert.equal(resolveTarget({ visual: vis, app: 'ExactlyHalf.exe', display: DISPLAY }).target.windowId, 3)
  assert.deepEqual(
    resolveTarget({ visual: vis, app: 'MostlyOut.exe', display: DISPLAY }),
    { code: 'TARGET_GONE' },
  )
})

test('未知 windowId → TARGET_GONE；无选择器 → TARGET_REQUIRED', () => {
  assert.deepEqual(
    resolveTarget({ visual: visual([win({ windowId: 1 })]), target: { windowId: 404 } }),
    { code: 'TARGET_GONE' },
  )
  assert.deepEqual(resolveTarget({ visual: visual([win()]) }), { code: 'TARGET_REQUIRED' })
  assert.deepEqual(resolveTarget({ visual: visual([win()]), frontmost: null }), { code: 'TARGET_REQUIRED' })
})

test('malformed 输入不抛错：null visual、缺字段、非对象参数', () => {
  assert.deepEqual(resolveTarget(), { code: 'TARGET_REQUIRED' })
  assert.deepEqual(resolveTarget(null), { code: 'TARGET_REQUIRED' })
  assert.deepEqual(resolveTarget({ visual: null, app: 'Code.exe' }), { code: 'TARGET_GONE' })
  assert.deepEqual(resolveTarget({ visual: { targets: null } }), { code: 'TARGET_REQUIRED' })
  assert.deepEqual(resolveTarget({ visual: 42, title: 'x' }), { code: 'TARGET_GONE' })
  assert.deepEqual(resolveTarget({ visual: visual([null, 3, win({ windowId: 5 })]), target: { windowId: 5 } }).target.windowId, 5)
})
