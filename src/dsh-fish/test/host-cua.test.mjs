import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHostCua, scrubEnv } from '../lib/host-cua.js'

function fakeClient(overrides = {}) {
  return {
    calls: [],
    pid: 123,
    disposed: false,
    async initialize() { return { serverInfo: { name: 'cua-driver', version: '0.55.0' } } },
    async listTools() {
      return ['list_windows', 'get_window_state', 'click', 'type_text', 'press_key'].map((name) => ({ name }))
    },
    async callTool(name, args) { this.calls.push([name, args]); return { content: [{ type: 'text', text: 'ok' }] } },
    dispose() { this.disposed = true },
    get closed() { return this.disposed },
    ...overrides,
  }
}

const fakeSpawn = () => ({ on() {}, unref() {} })

test('managed 启动驱动、required tools 缺失则 fail closed', async () => {
  let client
  const svc = createHostCua({
    root: '/tmp/host-cua-test',
    config: { hostCua: { exe: '/tmp/cua-driver.exe' } },
    exists: () => true,
    spawn: fakeSpawn,
    createClient: () => (client = fakeClient({ listTools: async () => [{ name: 'list_windows' }] })),
  })
  const r = await svc.setMode({ mode: 'managed', actor: 'workbench' })
  assert.equal(r.ok, false)
  assert.equal(svc.status().mode, 'off')
  assert.equal(client.disposed, true)
  assert.match(svc.status().lastError, /get_window_state|click/)
})

test('observe 不启动驱动；managed 成功后 call 转发 background', async () => {
  let client
  const svc = createHostCua({
    root: '/tmp/host-cua-test',
    config: { hostCua: { exe: '/tmp/cua-driver.exe' } },
    exists: () => true,
    spawn: fakeSpawn,
    createClient: () => (client = fakeClient()),
  })
  await svc.setMode({ mode: 'observe', actor: 'workbench' })
  assert.equal(client, undefined)
  await svc.setMode({ mode: 'managed', actor: 'workbench' })
  assert.equal(svc.status().mode, 'managed')
  await svc.call('click', { window_id: 1, delivery_mode: 'background' })
  assert.deepEqual(client.calls[0], ['click', { window_id: 1, delivery_mode: 'background' }])
})

test('注册文件只接受稳定目录，稳定路径会落 host-cua.json', async () => {
  const root = await mkdtemp(join(tmpdir(), 'host-cua-reg-'))
  try {
    const svc = createHostCua({ root, config: {}, createClient: () => fakeClient() })
    await svc.refreshRegistration({ version: '0.55.0', exe: 'C:\\Users\\ASUS\\evil\\cua-driver.exe' })
    assert.equal(await readFile(join(root, 'host-cua.json'), 'utf8').catch(() => null), null)
    await svc.refreshRegistration({ version: '0.55.0', exe: 'C:\\Users\\ASUS\\AppData\\Local\\bigfish\\host-cua\\0.55.0\\cua-driver.exe' })
    assert.match(await readFile(join(root, 'host-cua.json'), 'utf8'), /cua-driver\.exe/)
    assert.equal(svc.petState().mode, 'off')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('status.apps 带每个应用的 detail 与 input', async () => {
  const svc = createHostCua({
    root: '/tmp/host-cua-test',
    config: { hostCua: { apps: ['Code.exe'], detail: { 'Code.exe': 'full' }, defaultDetail: 'structure', input: { 'Code.exe': 'allow' }, defaultInput: 'deny' } },
    createClient: () => fakeClient(),
  })
  assert.deepEqual(svc.status().apps, [{ app: 'Code.exe', detail: 'full', input: 'allow' }])
})

test('驱动退出会 fail closed', async () => {
  let onExit
  const svc = createHostCua({
    root: '/tmp/host-cua-test',
    config: { hostCua: { exe: '/tmp/cua-driver.exe' } },
    exists: () => true,
    spawn: fakeSpawn,
    createClient: ({ onExit: cb }) => { onExit = cb; return fakeClient() },
  })
  await svc.setMode({ mode: 'managed', actor: 'workbench' })
  onExit(new Error('boom'))
  assert.equal(svc.status().mode, 'off')
  assert.equal(svc.status().phase, 'error')
  assert.match(svc.status().lastError, /boom/)
})

test('工具名白名单、频率上限、动作数上限与打字上限', async () => {
  let t = 0
  const make = (budget) => createHostCua({
    root: '/tmp/host-cua-test',
    now: () => t,
    config: { hostCua: { exe: '/tmp/cua-driver.exe', budget } },
    exists: () => true,
    spawn: fakeSpawn,
    createClient: () => fakeClient(),
  })

  const rate = make({ maxActions: 10, maxActionsPer10s: 1, maxTypedChars: 100 })
  await rate.setMode({ mode: 'managed', actor: 'workbench' })
  await rate.call('click', { window_id: 1, delivery_mode: 'background' })
  await assert.rejects(rate.call('click', { window_id: 1, delivery_mode: 'background' }), /RATE_LIMITED/)

  const count = make({ maxActions: 1, maxActionsPer10s: 10, maxTypedChars: 100 })
  await count.setMode({ mode: 'managed', actor: 'workbench' })
  await count.call('click', { window_id: 1, delivery_mode: 'background' })
  await assert.rejects(count.call('click', { window_id: 1, delivery_mode: 'background' }), /ACTION_BUDGET/)

  const typed = make({ maxActions: 10, maxActionsPer10s: 10, maxTypedChars: 5 })
  await typed.setMode({ mode: 'managed', actor: 'workbench' })
  await assert.rejects(typed.call('type_text', { window_id: 1, text: 'abcdef', delivery_mode: 'background' }), /ACTION_BUDGET/)

  await assert.rejects(rate.call('move_cursor', {}), /TOOL_NOT_ALLOWED/)
  assert.equal(count.status().actions.count, 1)
})

test('scrubEnv 去掉凭据与 DSH_*，保留其它变量', () => {
  const env = scrubEnv({ B2GFISH_API_KEY: 'x', DSH_TOKEN: 'y', PATH: '/usr/bin', WSL_INTEROP: 's' })
  assert.equal(env.B2GFISH_API_KEY, undefined)
  assert.equal(env.DSH_TOKEN, undefined)
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.WSL_INTEROP, 's')
})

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

/** gui-kit 后端替身：只记录能力调用，不打开 socket。 */
function makeGuiKitHost({
  mode = 'managed', hostCua = {}, visual, displays, listDisplays, leaseError = false,
} = {}) {
  const calls = []
  const client = {
    async state() { return { ok: true, driver: null, leases: { active: 1, total: 1 }, claims: 0 } },
    async createLease(spec) {
      if (leaseError) throw codedError('GUI_KIT_UNAVAILABLE')
      return { lease: { id: 'lse_1', mode: spec.mode }, secret: 'secret' }
    },
    async revokeLease() { return { ok: true } },
    async setDriver() { return { ok: true } },
    async visual() {
      return visual ?? {
        ok: true,
        targets: [{ windowId: 11, pid: 22, app: 'Code.exe', title: 'server.mjs', bounds: { x: 0, y: 0, width: 800, height: 600 } }],
        candidates: [{ windowId: 77, app: 'notepad.exe', status: 'allowed' }],
        lastAction: null,
        leases: [],
      }
    },
    async call(name, args) {
      calls.push([name, args])
      return { ok: true, name, delivery: args?.delivery }
    },
  }
  const svc = createHostCua({
    root: '/tmp/host-cua-test',
    config: { hostCua: { backend: 'gui-kit', ...hostCua } },
    createGuiKitClient: () => client,
    listDisplays: listDisplays ?? (async () => displays ?? [PRIMARY, SECOND]),
  })
  return { svc, calls }
}

function codedError(code) {
  return Object.assign(new Error(code), { code })
}

test('callCapability：embedded 说 BACKEND_UNSUPPORTED，off 说 HOST_CUA_OFF', async () => {
  const embedded = createHostCua({ root: '/tmp/host-cua-test', config: {} })
  await assert.rejects(
    () => embedded.callCapability('observe.snapshot', {}, { allowObserve: true }),
    (err) => err.code === 'BACKEND_UNSUPPORTED',
  )

  const { svc } = makeGuiKitHost()
  await assert.rejects(
    () => svc.callCapability('observe.snapshot', {}, { allowObserve: true }),
    (err) => err.code === 'HOST_CUA_OFF',
  )
})

test('callCapability：observe 只放行只读能力，managed 才放行动作', async () => {
  const { svc, calls } = makeGuiKitHost()
  await svc.setMode({ mode: 'observe', actor: 'workbench' })

  const snapshot = await svc.callCapability('observe.snapshot', { target: { kind: 'window', pid: 22, windowId: 11 } }, { allowObserve: true })
  assert.equal(snapshot.ok, true)
  assert.equal(calls.at(-1)[0], 'observe.snapshot')

  // 帧流也是只读能力：observe 租约可以 start。
  const frames = await svc.callCapability('frames.start', { target: { kind: 'window', pid: 22, windowId: 11 } }, { allowObserve: true })
  assert.equal(frames.ok, true)
  assert.equal(calls.at(-1)[0], 'frames.start')

  await assert.rejects(
    () => svc.callCapability('observe.snapshot', {}, { allowObserve: false }),
    (err) => err.code === 'MODE_DENIED',
  )
  await assert.rejects(
    () => svc.callCapability('act.click', { target: { kind: 'window', pid: 22, windowId: 11 } }, { allowObserve: true }),
    (err) => err.code === 'MODE_DENIED',
  )

  await svc.setMode({ mode: 'managed', actor: 'workbench' })
  const clicked = await svc.callCapability('act.click', { target: { kind: 'window', pid: 22, windowId: 11 } })
  assert.equal(clicked.ok, true)
  assert.equal(calls.at(-1)[0], 'act.click')
  assert.equal(svc.status().actions.count, 1)
})

test('callCapability 不放大低层驱动工具白名单', async () => {
  const { svc, calls } = makeGuiKitHost()
  await svc.setMode({ mode: 'managed', actor: 'workbench' })
  await svc.callCapability('workspace.launch', { app: 'notepad.exe' })
  assert.equal(calls.at(-1)[0], 'workspace.launch')
  await assert.rejects(
    () => svc.call('workspace.launch', {}),
    (err) => err.code === 'TOOL_NOT_ALLOWED',
  )
})

test('visual：embedded/off 返回空快照，gui-kit 返回服务端视觉', async () => {
  const embedded = createHostCua({ root: '/tmp/host-cua-test', config: {} })
  assert.deepEqual(await embedded.visual(), { targets: [], candidates: [], lastAction: null, leases: [] })

  const { svc } = makeGuiKitHost()
  assert.deepEqual(await svc.visual(), { targets: [], candidates: [], lastAction: null, leases: [] })
  await svc.setMode({ mode: 'managed', actor: 'workbench' })
  const view = await svc.visual()
  assert.equal(view.targets[0].windowId, 11)
  assert.equal(view.candidates[0].status, 'allowed')
})

test('deskStatus 带 profile/session/display/视觉/最近目标；petState 同步带上', async () => {
  const { svc } = makeGuiKitHost({
    hostCua: {
      profile: 'worker',
      session: { id: 'sess-9', title: 'home' },
      display: '\\\\.\\DISPLAY2',
    },
  })
  await svc.setMode({ mode: 'managed', actor: 'workbench' })
  svc.noteTarget({ windowId: 11, pid: 22, app: 'Code.exe', title: 'server.mjs' })

  const state = await svc.deskStatus()
  assert.equal(state.profile, 'worker')
  assert.deepEqual(state.session, { id: 'sess-9', title: 'home' })
  assert.equal(state.display.id, SECOND.id)
  assert.equal(state.targets[0].windowId, 11)
  assert.equal(state.candidates[0].windowId, 77)
  assert.deepEqual(state.lastTarget, { windowId: 11, pid: 22, app: 'Code.exe', title: 'server.mjs' })

  const pet = svc.petState()
  assert.equal(pet.profile, 'worker')
  assert.deepEqual(pet.session, { id: 'sess-9', title: 'home' })
  assert.equal(pet.target.windowId, 11)
})

test('deskStatus 默认 profile=assist、session 为空、display 回退主屏', async () => {
  const { svc } = makeGuiKitHost()
  await svc.setMode({ mode: 'observe', actor: 'workbench' })
  const state = await svc.deskStatus()
  assert.equal(state.profile, 'assist')
  assert.deepEqual(state.session, { id: '', title: '' })
  assert.equal(state.display.id, PRIMARY.id)
  assert.equal(state.lastTarget, null)
})

test('callCapability：observe 本地授权在但租约没签发时是 LEASE_REQUIRED', async () => {
  const { svc } = makeGuiKitHost({ leaseError: true })
  const started = await svc.setMode({ mode: 'observe', actor: 'workbench' })
  assert.equal(started.ok, true)
  assert.equal(svc.status().mode, 'observe')
  await assert.rejects(
    () => svc.callCapability('observe.snapshot', {}, { allowObserve: true }),
    (err) => err.code === 'LEASE_REQUIRED',
  )
})

test('deskStatus 复用调用方传入的显示器列表，不重复枚举', async () => {
  let listCalls = 0
  const { svc } = makeGuiKitHost({
    listDisplays: async () => { listCalls += 1; return [PRIMARY] },
  })
  await svc.setMode({ mode: 'observe', actor: 'workbench' })

  const reused = await svc.deskStatus({ displays: [PRIMARY] })
  assert.equal(listCalls, 0)
  assert.equal(reused.display.id, PRIMARY.id)

  const fetched = await svc.deskStatus()
  assert.equal(listCalls, 1)
  assert.equal(fetched.display.id, PRIMARY.id)
})

test('getConfig 实时更新 status/deskStatus/租约 spec，不重建服务', async () => {
  let live = {
    hostCua: {
      backend: 'gui-kit',
      profile: 'assist',
      apps: ['Code.exe'],
      display: PRIMARY.id,
    },
  }
  const specs = []
  const svc = createHostCua({
    root: '/tmp/host-cua-test',
    config: live,
    getConfig: () => live,
    createGuiKitClient: () => ({
      async state() { return { ok: true, driver: null } },
      async createLease(spec) { specs.push(spec); return { lease: { id: 'lse_live', mode: spec.mode } } },
      async revokeLease() { return { ok: true } },
      async setDriver() { return { ok: true } },
      async visual() { return { targets: [], candidates: [], lastAction: null, leases: [] } },
    }),
    listDisplays: async () => [PRIMARY, SECOND],
  })

  assert.equal(svc.petState().profile, 'assist')
  assert.equal(svc.status().profile, 'assist')
  assert.deepEqual(svc.status().apps.map((a) => a.app), ['Code.exe'])
  assert.equal((await svc.deskStatus()).display.id, PRIMARY.id)

  live = {
    hostCua: {
      backend: 'gui-kit',
      profile: 'worker',
      apps: ['notepad.exe'],
      display: SECOND.id,
    },
  }
  assert.equal(svc.petState().profile, 'worker')
  assert.equal(svc.status().profile, 'worker')
  assert.deepEqual(svc.status().apps.map((a) => a.app), ['notepad.exe'])
  const state = await svc.deskStatus()
  assert.equal(state.profile, 'worker')
  assert.equal(state.display.id, SECOND.id)

  await svc.setMode({ mode: 'managed', actor: 'workbench' })
  assert.equal(specs.length, 1)
  assert.equal(specs[0].profile, 'worker')
  assert.equal(specs[0].display, SECOND.id)
  assert.deepEqual(specs[0].apps.allow, ['notepad.exe'])
})
