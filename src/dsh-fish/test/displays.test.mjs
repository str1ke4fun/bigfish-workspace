/**
 * displays.test.mjs —— 显示器枚举（Desk 底座）
 *
 * 不跑真 PowerShell：exec 一律注入。覆盖解析、5s 缓存、失败不缓存、
 * 坏 JSON、空屏，以及 `/host-cua/displays` 路由的 GET/405 与失败形状。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'

import { parseDisplays, listDisplays, buildDisplayListScript } from '../lib/displays.js'
import { registerObserve } from '../lib/observe.js'

const DISPLAY1 = '\\\\.\\DISPLAY1'
const DISPLAY2 = '\\\\.\\DISPLAY2'

function payload(displays) {
  return JSON.stringify({ ok: true, displays })
}

function successOnce(displays) {
  return { code: 0, stdout: payload(displays), stderr: '' }
}

test('解析 DeviceName/Bounds/Primary/scaleFactor，主屏回退名', () => {
  const stdout = `WARNING: something\n${payload([
    {
      id: DISPLAY1,
      primary: true,
      bounds: { x: 0, y: 0, width: 2560, height: 1440 },
      workArea: { x: 0, y: 0, width: 2560, height: 1400 },
      scaleFactor: 1.5,
    },
    {
      id: DISPLAY2,
      primary: false,
      bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
      workArea: { x: -1920, y: 0, width: 1920, height: 1040 },
      scaleFactor: 1,
    },
  ])}`
  const r = parseDisplays(stdout)
  assert.equal(r.ok, true)
  assert.equal(r.displays.length, 2)
  assert.equal(r.displays[0].id, DISPLAY1)
  assert.equal(r.displays[0].name, '主屏')
  assert.equal(r.displays[0].primary, true)
  assert.deepEqual(r.displays[0].bounds, { x: 0, y: 0, width: 2560, height: 1440 })
  assert.deepEqual(r.displays[0].workArea, { x: 0, y: 0, width: 2560, height: 1400 })
  assert.equal(r.displays[0].scaleFactor, 1.5)
  assert.equal(r.displays[1].name, DISPLAY2)
  assert.deepEqual(r.displays[1].bounds, { x: -1920, y: 0, width: 1920, height: 1080 })
})

test('scaleFactor 缺失/非法回退 1；无 bounds 的条目丢弃', () => {
  const r = parseDisplays(payload([
    { id: 'A', primary: false, bounds: { x: 0, y: 0, width: 10, height: 10 }, scaleFactor: 'bad' },
    { id: 'B', primary: false },
    { primary: true, bounds: { x: 0, y: 0, width: 1, height: 1 } },
  ]))
  assert.equal(r.ok, true)
  assert.equal(r.displays.length, 1)
  assert.equal(r.displays[0].scaleFactor, 1)
})

test('空 AllScreens 是合法结果，不伪造', () => {
  const r = parseDisplays(payload([]))
  assert.equal(r.ok, true)
  assert.deepEqual(r.displays, [])
})

test('坏 JSON / 坏形状返回 ok:false', () => {
  assert.equal(parseDisplays('not json').ok, false)
  assert.equal(parseDisplays(JSON.stringify({ ok: true, displays: 'x' })).code, 'bad-shape')
})

test('5s 内缓存命中，不再 exec；过期后再枚举', async () => {
  let calls = 0
  let t = 1_000
  const exec = async () => {
    calls += 1
    return successOnce([{ id: 'A', primary: true, bounds: { x: 0, y: 0, width: 10, height: 10 }, scaleFactor: 1 }])
  }
  const now = () => t
  const first = await listDisplays({ exec, now })
  assert.equal(first.length, 1)
  assert.equal(calls, 1)

  t = 4_000 // 3s 后仍命中
  const second = await listDisplays({ exec, now })
  assert.equal(second.length, 1)
  assert.equal(calls, 1)

  t = 6_500 // 超过 5s
  await listDisplays({ exec, now })
  assert.equal(calls, 2)
})

test('失败不写缓存：下一次会重新 exec', async () => {
  let calls = 0
  let fail = true
  const t = 20_000
  const exec = async () => {
    calls += 1
    if (fail) return { code: 1, stdout: '', stderr: 'boom' }
    return successOnce([])
  }
  await assert.rejects(
    () => listDisplays({ exec, now: () => t }),
    (err) => err.code === 'DISPLAY_ENUM_FAILED' && /boom/.test(err.message),
  )
  fail = false
  const r = await listDisplays({ exec, now: () => t })
  assert.deepEqual(r, [])
  assert.equal(calls, 2)
})

test('坏 JSON 枚举抛 DISPLAY_ENUM_FAILED', async () => {
  const t = 30_000
  await assert.rejects(
    () => listDisplays({ exec: async () => ({ code: 0, stdout: 'not json' }), now: () => t }),
    (err) => err.code === 'DISPLAY_ENUM_FAILED',
  )
})

test('PowerShell 非零退出抛 DISPLAY_ENUM_FAILED', async () => {
  const t = 40_000
  await assert.rejects(
    () => listDisplays({ exec: async () => ({ code: 3, stdout: '', stderr: 'no powershell' }), now: () => t }),
    (err) => err.code === 'DISPLAY_ENUM_FAILED' && /powershell exit 3/.test(err.message),
  )
})

test('脚本设 per-monitor-v2 DPI 感知并读 AllScreens / DeviceName', () => {
  const script = buildDisplayListScript()
  assert.match(script, /System\.Windows\.Forms/)
  assert.match(script, /SetProcessDpiAwarenessContext/)
  assert.match(script, /AllScreens/)
  assert.match(script, /DeviceName/)
  assert.match(script, /GetDpiForMonitor/)
})

// ---- 路由：/host-cua/displays ----

function fakeCtx() {
  const routes = []
  const cfg = { connection: { requestRejection: () => null } }
  const webServer = { register: (def) => { routes.push(def); return () => {} } }
  return {
    routes,
    cfg,
    get: (k) => (k === 'connection' ? cfg.connection : k === 'webServer' ? webServer : undefined),
    tools: { register: () => {} },
    slots: { inject: () => {}, register: () => {} },
    effect: (fn) => fn(),
    on: () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    log: () => {},
  }
}

function callRoute(routes, path, method) {
  const pathname = path.split('?')[0]
  const def = routes.find((d) => d.path === '/dsh-fish' + pathname)
  if (!def) throw new Error(`没注册这条路由：${pathname}`)
  const req = Readable.from([])
  req.method = method
  req.url = '/dsh-fish' + path
  req.headers = { 'content-type': 'application/json' }
  let out = null
  const res = {
    statusCode: 0,
    ended: false,
    setHeader() {},
    writeHead(n) { this.statusCode = n },
    end(t) { this.ended = true; try { out = JSON.parse(String(t)) } catch { out = String(t) } },
  }
  return def.handler(req, res).then(() => ({ status: res.statusCode, body: out }))
}

test('GET /host-cua/displays 返回 {ok:true,displays}，不依赖托管模式', async () => {
  const ctx = fakeCtx()
  const shown = [{ id: 'A', name: '主屏', primary: true, bounds: { x: 0, y: 0, width: 10, height: 10 }, workArea: { x: 0, y: 0, width: 10, height: 10 }, scaleFactor: 1 }]
  // hostCua 缺省（off）：屏幕清单仍可读。
  registerObserve(ctx, { root: '/tmp/fish-displays-unused', displays: { list: async () => shown } })

  const r = await callRoute(ctx.routes, '/host-cua/displays', 'GET')
  assert.equal(r.status, 200)
  assert.equal(r.body.ok, true)
  assert.equal(r.body.displays.length, 1)
  assert.equal(r.body.displays[0].id, 'A')
})

test('非 GET → 405', async () => {
  const ctx = fakeCtx()
  registerObserve(ctx, { root: '/tmp/fish-displays-unused', displays: { list: async () => [] } })
  const r = await callRoute(ctx.routes, '/host-cua/displays', 'POST')
  assert.equal(r.status, 405)
})

test('枚举失败如实回 200 {ok:false,DISPLAY_ENUM_FAILED}', async () => {
  const ctx = fakeCtx()
  registerObserve(ctx, {
    root: '/tmp/fish-displays-unused',
    displays: { list: async () => { throw new Error('enum blew up') } },
  })
  const r = await callRoute(ctx.routes, '/host-cua/displays', 'GET')
  assert.equal(r.status, 200)
  assert.equal(r.body.ok, false)
  assert.equal(r.body.code, 'DISPLAY_ENUM_FAILED')
  assert.match(r.body.error, /enum blew up/)
})
