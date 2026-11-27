import test from 'node:test'
import assert from 'node:assert/strict'

import { registerDeskTools } from '../lib/desk-tools.js'
import { DEFAULT_POWERSHELL_EXE } from '../lib/displays.js'

const PRIMARY = {
  id: '\\\\.\\DISPLAY1',
  name: '主屏',
  primary: true,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 0, width: 1920, height: 1040 },
  scaleFactor: 1,
}

function coded(code) {
  return Object.assign(new Error(code), { code })
}

function codeWindow(over = {}) {
  return {
    kind: 'window',
    windowId: 11,
    pid: 22,
    app: 'Code.exe',
    title: 'server.mjs — bigfish',
    bounds: { x: 10, y: 10, width: 800, height: 600 },
    minimized: false,
    onScreen: true,
    detail: 'full',
    at: 100,
    lastActionAt: 0,
    ...over,
  }
}

function makeHost({
  mode = 'managed',
  backend = 'gui-kit',
  caps = {},
  targets = [codeWindow()],
  candidates = [],
} = {}) {
  const calls = []
  const visual = { targets, candidates, lastAction: null, leases: [] }
  const host = {
    calls,
    lastTarget: null,
    get mode() { return mode },
    get backend() { return backend },
    status() {
      return {
        ok: true,
        mode,
        backend: backend === 'gui-kit' ? 'gui-kit' : undefined,
        remainingMs: 60_000,
        apps: [],
        actions: { count: 0, typedChars: 0, lastAt: 0 },
        lastError: '',
      }
    },
    authorize(need) {
      if (mode === 'off') return { ok: false, code: 'HOST_CUA_OFF' }
      if (need === 'managed') return { ok: mode === 'managed' }
      return { ok: true }
    },
    async deskStatus() {
      return {
        ...this.status(),
        profile: 'assist',
        session: { id: 'sess-1', title: 'home' },
        display: null,
        candidates: visual.candidates,
        targets: visual.targets,
        lastTarget: this.lastTarget,
      }
    },
    async visual() {
      return visual
    },
    noteTarget(target) {
      this.lastTarget = target
    },
    async callCapability(name, args, options = {}) {
      calls.push({ name, args, options })
      if (!caps[name]) throw coded('TOOL_NOT_ALLOWED')
      return caps[name](args, options)
    },
    async call(name, args) {
      calls.push({ name, args })
      if (!caps[name]) throw coded('MANAGED_OFF')
      return caps[name](args)
    },
  }
  return host
}

function setup(host, {
  listDisplays = async () => [PRIMARY],
  probe = null,
  startWatcher,
  config = {},
  deps = {},
} = {}) {
  const defs = new Map()
  const off = registerDeskTools(
    { tools: { register: (def) => { defs.set(def.name, def); return () => {} } } },
    {
      hostCua: host,
      root: '/tmp/desk-tools-test',
      config: {
        hostCua: {
          apps: ['Code.exe', 'notepad.exe'],
          deny: [],
          detail: { 'Code.exe': 'full', 'notepad.exe': 'full' },
          defaultDetail: 'structure',
          input: { 'Code.exe': 'allow', 'notepad.exe': 'allow' },
          defaultInput: 'deny',
          ...(config.hostCua ?? {}),
        },
        ...config,
      },
      guard: {
        looksLikeSecret: (s) => /Bearer|sk-/.test(String(s)),
        sanitizeForeign: (s) => ({ text: String(s) }),
      },
      listDisplays,
      probe,
      ...(startWatcher ? { startWatcher } : {}),
      ...deps,
    },
  )
  return { defs, off }
}

test('九个 desk 工具始终注册，定义里没有 load/load group', () => {
  const host = makeHost({ mode: 'off' })
  const { defs } = setup(host)
  assert.deepEqual([...defs.keys()].sort(), [
    'desk_act', 'desk_claim', 'desk_dismiss', 'desk_displays', 'desk_look',
    'desk_open', 'desk_place', 'desk_state', 'desk_watch',
  ])
  for (const def of defs.values()) {
    const text = JSON.stringify({ description: def.description, parameters: def.parameters }).toLowerCase()
    assert.doesNotMatch(text, /load group/)
    assert.doesNotMatch(text, /\bload\b/)
  }
})

test('managed desk_state 返回 profile/windows/candidates，并带短文本投影', async () => {
  const host = makeHost({
    targets: [codeWindow()],
    candidates: [{
      windowId: 77, pid: 88, app: 'notepad.exe', title: 'secret.txt',
      bounds: { x: 100, y: 100, width: 400, height: 300 }, detail: 'full',
      status: 'denied', input: 'deny', firstSeen: 1, lastSeen: 2,
    }],
  })
  const { defs } = setup(host, {
    probe: { sample: () => ({ hwnd: 11, pid: 22, name: 'Code.exe' }) },
  })
  const out = await defs.get('desk_state').execute({}, {})
  assert.equal(out.ok, true)
  assert.equal(out.profile, 'assist')
  assert.equal(out.backend, 'gui-kit')
  assert.equal(out.windows.length, 1)
  assert.equal(out.windows[0].windowId, 11)
  assert.equal(out.candidates.length, 1)
  assert.equal(out.candidates[0].status, 'denied')
  assert.equal(out.candidates[0].title, '[标题已隐藏]')
  assert.equal(out.frontmost.windowId, 11)
  assert.ok(out.text.length > 0 && out.text.length <= 800)
  assert.match(out.text, /assist/)
})

test('desk_look {frontmost:true} 通过惰性 probe 解析到窗口', async () => {
  let observed = null
  const host = makeHost({
    caps: {
      'targets.list': async () => [codeWindow()],
      'observe.snapshot': async (args) => {
        observed = args
        return {
          snapshotId: 'snap-1',
          captureId: 'cap-1',
          elements: [{ ref: 's1:1', role: 'button', name: '保存', value: '', frame: { x: 1, y: 2, width: 30, height: 20 } }],
          image: null,
        }
      },
    },
  })
  const { defs } = setup(host, {
    probe: () => ({ hwnd: 11, pid: 22, name: 'Code.exe' }),
  })
  const out = await defs.get('desk_look').execute({ frontmost: true }, {})
  assert.equal(out.ok, true)
  assert.equal(out.target.windowId, 11)
  assert.equal(out.snapshotId, 'snap-1')
  assert.deepEqual(observed.target, { kind: 'window', pid: 22, windowId: 11 })
  const list = host.calls.find((call) => call.name === 'targets.list')
  assert.equal(list.options.allowObserve, true)
})

test('desk_look frontmost 拿不到样本时诚实返回 TARGET_REQUIRED', async () => {
  const host = makeHost({ caps: { 'targets.list': async () => [codeWindow()] } })
  const { defs } = setup(host, { probe: { sample: () => null } })
  const out = await defs.get('desk_look').execute({ frontmost: true }, {})
  assert.equal(out.ok, false)
  assert.equal(out.code, 'TARGET_REQUIRED')
  assert.ok(!host.calls.some((call) => call.name === 'observe.snapshot'))
})

test('desk_act {app,type} 转向 act.type 并带上解析出的窗口目标', async () => {
  const host = makeHost({
    caps: {
      'targets.list': async () => [codeWindow()],
      'act.type': async (args) => ({ ok: true, delivery: args.delivery }),
      'observe.snapshot': async () => ({ snapshotId: 'after-1', elements: [], truncated: false }),
    },
  })
  const { defs } = setup(host)
  const out = await defs.get('desk_act').execute({
    app: 'Code.exe',
    action: { type: 'type', text: 'hello' },
  }, {})
  assert.equal(out.ok, true)
  assert.equal(out.action, 'type')
  assert.equal(out.changed, null)
  assert.equal(out.after.snapshotId, 'after-1')
  const act = host.calls.find((call) => call.name === 'act.type')
  assert.deepEqual(act.args.target, { kind: 'window', pid: 22, windowId: 11 })
  assert.equal(act.args.text, 'hello')
  assert.equal(act.args.delivery, 'background')
  assert.equal(host.lastTarget.windowId, 11)
})

test('desk_act 坐标点击先自动截图再带 captureId 点击', async () => {
  const host = makeHost({
    caps: {
      'targets.list': async () => [codeWindow()],
      'observe.snapshot': async () => ({
        snapshotId: 'snap-1',
        captureId: 'cap-1',
        elements: [],
        image: { path: '/tmp/desk-shot.png', width: 800, height: 600 },
      }),
      'act.click': async (args) => ({ ok: true, delivery: args.delivery }),
    },
  })
  const { defs } = setup(host)
  const out = await defs.get('desk_act').execute({
    app: 'Code.exe',
    action: { type: 'click', x: 5, y: 6 },
  }, {})
  assert.equal(out.ok, true)
  assert.equal(out.evidence.captureId, 'cap-1')
  assert.equal(out.evidence.path, '/tmp/desk-shot.png')
  const click = host.calls.find((call) => call.name === 'act.click')
  assert.deepEqual(click.args.target, { kind: 'window', pid: 22, windowId: 11 })
  assert.equal(click.args.x, 5)
  assert.equal(click.args.y, 6)
  assert.equal(click.args.captureId, 'cap-1')
})

test('off 时 desk_state / desk_look fail closed；desk_displays 仍可读', async () => {
  const host = makeHost({ mode: 'off', caps: { 'targets.list': async () => [codeWindow()] } })
  const { defs } = setup(host)
  const state = await defs.get('desk_state').execute({}, {})
  assert.equal(state.ok, false)
  assert.equal(state.code, 'HOST_CUA_OFF')
  const look = await defs.get('desk_look').execute({ app: 'Code.exe' }, {})
  assert.equal(look.ok, false)
  assert.equal(look.code, 'HOST_CUA_OFF')
  const displays = await defs.get('desk_displays').execute({}, {})
  assert.equal(displays.ok, true)
  assert.equal(displays.displays[0].id, PRIMARY.id)
})

test('embedded 后端：claim / open / place / dismiss / watch 明说 BACKEND_UNSUPPORTED', async () => {
  const host = makeHost({ backend: 'embedded', mode: 'managed' })
  const { defs } = setup(host)
  for (const [name, args] of [
    ['desk_claim', { app: 'Code.exe' }],
    ['desk_open', { app: 'notepad.exe' }],
    ['desk_place', { app: 'Code.exe', width: 100, height: 100 }],
    ['desk_dismiss', { windowId: 11 }],
    ['desk_watch', { action: 'start', app: 'Code.exe' }],
  ]) {
    const out = await defs.get(name).execute(args, {})
    assert.equal(out.ok, false, name)
    assert.equal(out.code, 'BACKEND_UNSUPPORTED', name)
  }
  assert.equal(host.calls.length, 0)
})

test('observe 租约：desk_look 能读（allowObserve），desk_act/desk_claim 是 MODE_DENIED', async () => {
  const host = makeHost({
    mode: 'observe',
    caps: {
      'targets.list': async () => [codeWindow()],
      'observe.snapshot': async () => ({ snapshotId: 's', elements: [], image: null }),
    },
  })
  const { defs } = setup(host, { probe: { sample: () => null } })
  const look = await defs.get('desk_look').execute({ app: 'Code.exe' }, {})
  assert.equal(look.ok, true)
  const snap = host.calls.find((call) => call.name === 'observe.snapshot')
  assert.equal(snap.options.allowObserve, true)

  const act = await defs.get('desk_act').execute({
    app: 'Code.exe', action: { type: 'key', key: 'enter' },
  }, {})
  assert.equal(act.ok, false)
  assert.equal(act.code, 'MODE_DENIED')

  const claim = await defs.get('desk_claim').execute({ app: 'Code.exe' }, {})
  assert.equal(claim.ok, false)
  assert.equal(claim.code, 'MODE_DENIED')
  assert.ok(!host.calls.some((call) => call.name === 'act.key'))
  assert.ok(!host.calls.some((call) => call.name === 'targets.claim'))
})

test('候选忽略把 CANDIDATE_NOT_FOUND 原样带回', async () => {
  const host = makeHost({
    caps: {
      'targets.dismiss': async () => { throw coded('CANDIDATE_NOT_FOUND') },
    },
  })
  const { defs } = setup(host)
  const out = await defs.get('desk_dismiss').execute({ windowId: 77 }, {})
  assert.equal(out.ok, false)
  assert.equal(out.code, 'CANDIDATE_NOT_FOUND')
})

test('desk_displays 枚举失败如实返回 DISPLAY_ENUM_FAILED', async () => {
  const host = makeHost({ mode: 'managed' })
  const { defs } = setup(host, { listDisplays: async () => { throw new Error('nope') } })
  const out = await defs.get('desk_displays').execute({}, {})
  assert.equal(out.ok, false)
  assert.equal(out.code, 'DISPLAY_ENUM_FAILED')
})

test('desk_act 拒绝凭据形态的文字，不转发', async () => {
  const host = makeHost({
    caps: {
      'targets.list': async () => [codeWindow()],
      'act.type': async () => ({ ok: true, delivery: 'background' }),
    },
  })
  const { defs } = setup(host)
  const out = await defs.get('desk_act').execute({
    app: 'Code.exe', action: { type: 'type', text: 'Bearer abc' },
  }, {})
  assert.equal(out.ok, false)
  assert.equal(out.code, 'INPUT_DENIED')
  assert.ok(!host.calls.some((call) => call.name === 'act.type'))
})

test('前台 watcher 用 WSL interop 的绝对 powershell 路径（配置可覆盖）', async () => {
  const started = []
  const host = makeHost({ caps: { 'targets.list': async () => [codeWindow()] } })
  const first = setup(host, {
    startWatcher: (opts) => { started.push(opts); return { stop() {} } },
  })
  const out = await first.defs.get('desk_look').execute({ frontmost: true }, {})
  assert.equal(out.code, 'TARGET_REQUIRED')
  assert.equal(started.length, 1)
  assert.equal(started[0].powershellExe, DEFAULT_POWERSHELL_EXE)

  const second = setup(makeHost({ caps: { 'targets.list': async () => [codeWindow()] } }), {
    startWatcher: (opts) => { started.push(opts); return { stop() {} } },
    config: { presence: { powershellExe: '/custom/powershell.exe' } },
  })
  await second.defs.get('desk_look').execute({ frontmost: true }, {})
  assert.equal(started[1].powershellExe, '/custom/powershell.exe')
})

test('desk_state 没有 probe 样本时 frontmost 为 null，不猜窗口', async () => {
  const host = makeHost({ targets: [codeWindow()] })
  const { defs } = setup(host, { probe: { sample: () => null } })
  const out = await defs.get('desk_state').execute({}, {})
  assert.equal(out.ok, true)
  assert.equal(out.frontmost, null)
  assert.doesNotMatch(out.text, /前台/)
})

test('配置了托管屏但枚举失败：目标解析 fail closed，desk_state 不带窗口', async () => {
  const host = makeHost({ caps: { 'targets.list': async () => [codeWindow()] } })
  const { defs } = setup(host, {
    listDisplays: async () => { throw new Error('no displays') },
    config: { hostCua: { display: '\\\\.\\DISPLAY2' } },
    probe: { sample: () => null },
  })

  const look = await defs.get('desk_look').execute({ app: 'Code.exe' }, {})
  assert.equal(look.ok, false)
  assert.equal(look.code, 'DISPLAY_ENUM_FAILED')
  assert.ok(!host.calls.some((call) => call.name === 'targets.list'))

  const state = await defs.get('desk_state').execute({}, {})
  assert.equal(state.ok, true)
  assert.equal(state.displaysError, 'DISPLAY_ENUM_FAILED')
  assert.deepEqual(state.windows, [])
})

test('desk 工具按 getConfig 实时读取应用白名单，不重建工具', async () => {
  let live = {
    hostCua: {
      apps: ['Code.exe'],
      deny: [],
      detail: { 'Code.exe': 'full', 'notepad.exe': 'full' },
      defaultDetail: 'structure',
      input: { 'Code.exe': 'allow', 'notepad.exe': 'allow' },
      defaultInput: 'deny',
    },
  }
  const host = makeHost({
    caps: {
      'targets.list': async () => [codeWindow({ app: 'notepad.exe' })],
      'observe.snapshot': async () => ({ snapshotId: 's1', captureId: 'c1', elements: [], image: null }),
    },
  })
  const { defs } = setup(host, {
    config: { hostCua: live.hostCua },
    deps: { getConfig: () => live },
  })

  const denied = await defs.get('desk_look').execute({ app: 'notepad.exe' }, {})
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'TARGET_NOT_ALLOWED')

  live = { hostCua: { ...live.hostCua, apps: ['notepad.exe'] } }
  const allowed = await defs.get('desk_look').execute({ app: 'notepad.exe' }, {})
  assert.equal(allowed.ok, true)
  assert.equal(allowed.target.app, 'notepad.exe')
})

test('desk_watch start/next/stop，重新 start 先停旧流，dispose 也停', async () => {
  const calls = []
  let nextId = 1
  const host = makeHost({
    caps: {
      'targets.list': async () => [codeWindow()],
      'frames.start': async (args) => {
        const framesId = `f${nextId++}`
        calls.push(['start', framesId, args])
        return { framesId, fps: args.fps }
      },
      'frames.next': async (args) => {
        calls.push(['next', args.framesId, args.sinceSeq])
        return { seq: 2 }
      },
      'frames.stop': async (args) => {
        calls.push(['stop', args.framesId])
        return { ok: true }
      },
    },
  })
  const { defs, off } = setup(host)

  const start1 = await defs.get('desk_watch').execute({ action: 'start', app: 'Code.exe', fps: 2 }, {})
  assert.equal(start1.ok, true)
  assert.equal(start1.framesId, 'f1')
  assert.deepEqual(start1.frames.fps, 2)

  const next = await defs.get('desk_watch').execute({ action: 'next', sinceSeq: 1 }, {})
  assert.equal(next.ok, true)
  assert.equal(next.framesId, 'f1')

  const start2 = await defs.get('desk_watch').execute({ action: 'start', app: 'Code.exe' }, {})
  assert.equal(start2.framesId, 'f2')
  assert.deepEqual(calls.filter((c) => c[0] === 'stop'), [['stop', 'f1']])

  const stopped = await defs.get('desk_watch').execute({ action: 'stop' }, {})
  assert.equal(stopped.ok, true)
  assert.equal(stopped.framesId, 'f2')

  await defs.get('desk_watch').execute({ action: 'start', app: 'Code.exe' }, {})
  off()
  assert.ok(calls.some((c) => c[0] === 'stop' && c[1] === 'f3'))
})

test('desk_open 在 gui-kit 认不出新窗口时诚实返回 target:null', async () => {
  const host = makeHost({
    caps: { 'workspace.launch': async () => { throw coded('CAPTURE_INVALID') } },
  })
  const { defs } = setup(host)
  const out = await defs.get('desk_open').execute({ app: 'notepad.exe' }, {})
  assert.equal(out.ok, true)
  assert.equal(out.target, null)
  assert.match(out.message, /没认出新窗口/)
})

test('desk_act：非数组 modifiers 与 null 坐标都拒绝，不转发', async () => {
  const host = makeHost({
    caps: {
      'targets.list': async () => [codeWindow()],
      'act.key': async () => ({ ok: true }),
      'act.click': async () => ({ ok: true }),
      'observe.snapshot': async () => ({ snapshotId: 's', elements: [] }),
    },
  })
  const { defs } = setup(host)
  const key = await defs.get('desk_act').execute({
    app: 'Code.exe', action: { type: 'key', key: 'enter', modifiers: 'ctrl' },
  }, {})
  assert.equal(key.ok, false)
  assert.equal(key.code, 'BAD_ARGS')

  const click = await defs.get('desk_act').execute({
    app: 'Code.exe', action: { type: 'click', x: null, y: null },
  }, {})
  assert.equal(click.ok, false)
  assert.equal(click.code, 'BAD_ARGS')
  assert.ok(!host.calls.some((call) => call.name === 'act.key'))
  assert.ok(!host.calls.some((call) => call.name === 'act.click'))
})
