import test from 'node:test'
import assert from 'node:assert/strict'
import { dirname } from 'node:path'

import { createDriver, DRIVER_TOOLS, scrubEnv } from '../lib/driver.js'

const fakeExe = '/opt/cua-driver/cua-driver.exe'

const V1_TOOLS = ['list_windows', 'get_window_state', 'click', 'type_text', 'press_key']

function toolsList(names = V1_TOOLS) {
  return names.map((name) => ({ name, inputSchema: { type: 'object' } }))
}

/**
 * Injected stand-in for `createMcpStdioClient`. It never spawns a process; it
 * records the options the driver passed and exposes `exit()` so tests can
 * simulate the child dying.
 */
function fakeClientFactory({ tools = toolsList(), version = '0.55.0', callTool, initError } = {}) {
  let instance = null

  function factory(options) {
    instance = {
      options,
      pid: 4242,
      closed: false,
      initCalls: 0,
      listCalls: 0,
      calls: [],
      async initialize() {
        instance.initCalls += 1
        if (initError) throw initError
        return { serverInfo: { name: 'cua-driver', version } }
      },
      async listTools() {
        instance.listCalls += 1
        return tools
      },
      callTool(name, args, opts) {
        instance.calls.push({ name, args, opts })
        if (callTool) return Promise.resolve(callTool({ name, args, opts, instance }))
        return Promise.resolve({ content: [{ type: 'text', text: 'ok' }] })
      },
      dispose() {
        instance.closed = true
      },
      exit(err) {
        instance.closed = true
        options.onExit?.(err ?? new Error('driver died'))
      },
    }
    return instance
  }

  factory.instance = () => instance
  return factory
}

function fakeSpawn() {
  const calls = []
  const spawn = (command, args, options) => {
    calls.push({ command, args, options })
    return { on() {}, unref() {}, kill() {} }
  }
  spawn.calls = calls
  return spawn
}

function makeDriver(overrides = {}) {
  const factory = overrides.createClient ?? fakeClientFactory()
  const spawned = overrides.spawn ?? fakeSpawn()
  const driver = createDriver({
    exe: fakeExe,
    env: { PATH: '/usr/bin', HOME: '/home/test' },
    ...overrides,
    createClient: factory,
    spawn: spawned,
  })
  return { driver, factory, spawned }
}

test('scrubEnv drops credentials and DSH_* but keeps PATH', () => {
  const out = scrubEnv({
    PATH: '/usr/bin',
    HOME: '/home/test',
    OPENAI_API_KEY: 'sk-secret',
    GITHUB_TOKEN: 'ghp-secret',
    DSH_X: 'internal',
    DSH_TOKEN: 'internal',
    MY_SECRET: 'secret',
    SERVICE_PASSWORD: 'secret',
    npm_config_cookie: 'cookie',
    AWS_CREDENTIAL: 'credential',
  })
  assert.deepEqual(out, { PATH: '/usr/bin', HOME: '/home/test' })
})

test('DRIVER_TOOLS is the exact 27-tool ceiling', () => {
  assert.ok(DRIVER_TOOLS instanceof Set)
  assert.deepEqual([...DRIVER_TOOLS].sort(), [
    'bring_to_front',
    'browser_click',
    'browser_dialog',
    'browser_download',
    'browser_navigate',
    'browser_prepare',
    'browser_select',
    'browser_set_input_files',
    'browser_type',
    'click',
    'drag',
    'end_session',
    'get_browser_state',
    'get_desktop_state',
    'get_window_state',
    'invoke_menu',
    'launch_app',
    'list_windows',
    'press_key',
    'scroll',
    'set_value',
    'set_window_frame',
    'start_recording',
    'start_session',
    'stop_recording',
    'type_text',
    'verify_state',
  ])
})

test('recording and focus tools are inside the driver ceiling', () => {
  assert.equal(DRIVER_TOOLS.has('start_recording'), true)
  assert.equal(DRIVER_TOOLS.has('stop_recording'), true)
  assert.equal(DRIVER_TOOLS.has('bring_to_front'), true)
})

test('every tool sent by act/observe/targets is inside the driver ceiling', () => {
  // Keep this table in sync with the literal tool names in lib/act.js,
  // lib/observe.js and lib/targets.js. A missing entry would surface at runtime
  // as TOOL_NOT_ALLOWED instead of here.
  const sent = [
    ['targets.list', 'list_windows'],
    ['observe.snapshot', 'get_window_state'],
    ['observe.diff', 'get_window_state'],
    ['display.snapshot', 'get_desktop_state'],
    ['act.click', 'click'],
    ['act.type', 'type_text'],
    ['act.key', 'press_key'],
    ['act.scroll', 'scroll'],
    ['act.drag', 'drag'],
    ['act.menu', 'invoke_menu'],
    ['act.set_value', 'set_value'],
  ]
  for (const [capability, tool] of sent) {
    assert.ok(DRIVER_TOOLS.has(tool), `${capability} sends "${tool}", which is outside DRIVER_TOOLS`)
  }
})

test('start checks required tools and rejects unknown ones', async () => {
  const { driver, factory } = makeDriver()
  const started = await driver.start()
  assert.equal(started.version, '0.55.0')
  assert.equal(started.connected, true)
  await assert.rejects(() => driver.call('move_cursor', {}), (e) => e.code === 'TOOL_NOT_ALLOWED')
  // The refused name must never reach the driver client.
  assert.equal(factory.instance().calls.length, 0)
  assert.equal(driver.status().connected, true)
  driver.dispose()
})

test('start spawns mcp --direct with scrubbed env and disables telemetry once', async () => {
  let factory
  const spawned = fakeSpawn()
  factory = fakeClientFactory()
  const driver = createDriver({
    exe: fakeExe,
    env: {
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'sk-secret',
      GITHUB_TOKEN: 'ghp-secret',
      DSH_X: 'internal',
    },
    spawn: spawned,
    createClient: factory,
  })

  await driver.start()
  await driver.start()

  const clientOptions = factory.instance().options
  assert.equal(clientOptions.command, fakeExe)
  assert.deepEqual(clientOptions.args, ['mcp', '--direct'])
  assert.equal(clientOptions.cwd, dirname(fakeExe))
  assert.equal(clientOptions.windowsHide, true)
  assert.equal(clientOptions.env.PATH, '/usr/bin')
  assert.equal(clientOptions.env.OPENAI_API_KEY, undefined)
  assert.equal(clientOptions.env.GITHUB_TOKEN, undefined)
  assert.equal(clientOptions.env.DSH_X, undefined)
  assert.equal(clientOptions.env.CUA_DRIVER_TELEMETRY_ENABLED, '0')

  const telemetry = spawned.calls.filter((call) => call.args?.[0] === 'telemetry')
  assert.equal(telemetry.length, 1)
  assert.deepEqual(telemetry[0].args, ['telemetry', 'disable'])
  assert.equal(telemetry[0].command, fakeExe)
  assert.equal(telemetry[0].options.cwd, dirname(fakeExe))
  assert.equal(telemetry[0].options.env.OPENAI_API_KEY, undefined)
  assert.equal(telemetry[0].options.env.DSH_X, undefined)
  assert.equal(telemetry[0].options.detached, true)
  assert.equal(telemetry[0].options.stdio, 'ignore')
  driver.dispose()
})

test('start is idempotent and initializes once', async () => {
  const { driver, factory } = makeDriver()
  const [first, second] = await Promise.all([driver.start(), driver.start()])
  assert.deepEqual(second, first)
  assert.equal(factory.instance().initCalls, 1)
  assert.deepEqual(await driver.start(), first)
  assert.equal(factory.instance().initCalls, 1)
  driver.dispose()
})

test('start rejects DRIVER_TOOLS_MISSING when a v1 tool is absent', async () => {
  const factory = fakeClientFactory({
    tools: toolsList(V1_TOOLS.filter((name) => name !== 'press_key')),
  })
  const { driver } = makeDriver({ createClient: factory })

  await assert.rejects(driver.start(), (e) => e.code === 'DRIVER_TOOLS_MISSING')
  assert.equal(driver.status().connected, false)
  assert.equal(factory.instance().closed, true)
  driver.dispose()
})

test('a failed start leaves connected false', async () => {
  const boom = Object.assign(new Error('initialize failed'), { code: 'MCP_EXITED' })
  const factory = fakeClientFactory({ initError: boom })
  const { driver } = makeDriver({ createClient: factory })

  await assert.rejects(driver.start(), (e) => e.code === 'MCP_EXITED')
  assert.equal(driver.status().connected, false)
  assert.equal(factory.instance().closed, true)
  driver.dispose()
})

test('call before start rejects with DRIVER_NOT_CONNECTED', async () => {
  const { driver } = makeDriver()
  await assert.rejects(() => driver.call('list_windows', {}), (e) => e.code === 'DRIVER_NOT_CONNECTED')
  driver.dispose()
})

test('call forwards arguments and timeoutMs to the client', async () => {
  const { driver, factory } = makeDriver()
  await driver.start()

  await driver.call('list_windows', { on_screen_only: true }, { timeoutMs: 1234 })
  assert.deepEqual(factory.instance().calls[0], {
    name: 'list_windows',
    args: { on_screen_only: true },
    opts: { timeoutMs: 1234 },
  })
  driver.dispose()
})

test('call passes through the client rejection code', async () => {
  const failure = Object.assign(new Error('timed out'), { code: 'MCP_TIMEOUT' })
  const { driver } = makeDriver({
    createClient: fakeClientFactory({ callTool: () => Promise.reject(failure) }),
  })
  await driver.start()

  await assert.rejects(() => driver.call('list_windows', {}), (e) => e.code === 'MCP_TIMEOUT')
  driver.dispose()
})

test('client exit fails closed: status disconnects and pending calls reject', async () => {
  let factory
  const pending = new Promise(() => {})
  factory = fakeClientFactory({ callTool: () => pending })
  const { driver } = makeDriver({ createClient: factory })
  await driver.start()

  const inFlight = driver.call('list_windows', {})
  factory.instance().exit(new Error('driver crashed'))

  assert.equal(driver.status().connected, false)
  await assert.rejects(inFlight, (e) => e.code === 'DRIVER_EXIT')
  await assert.rejects(() => driver.call('list_windows', {}), (e) => e.code === 'DRIVER_NOT_CONNECTED')
  driver.dispose()
})

test('dispose disconnects, rejects pending calls and stops the client', async () => {
  let factory
  factory = fakeClientFactory({ callTool: () => new Promise(() => {}) })
  const { driver } = makeDriver({ createClient: factory })
  await driver.start()

  const inFlight = driver.call('click', { window_id: 'w1' })
  driver.dispose()

  assert.equal(driver.status().connected, false)
  assert.equal(factory.instance().closed, true)
  await assert.rejects(inFlight, (e) => e.code === 'DRIVER_EXIT')
  await assert.rejects(() => driver.call('click', {}), (e) => e.code === 'DRIVER_NOT_CONNECTED')
})

test('dispose during start closes the pending client and never reconnects', async () => {
  let resolveInit
  const initGate = new Promise((resolve) => { resolveInit = resolve })
  let instance = null
  const factory = (options) => {
    instance = {
      options,
      pid: 555,
      closed: false,
      initialize: () => initGate,
      listTools: async () => toolsList(),
      callTool: async () => ({ content: [] }),
      dispose() { instance.closed = true },
    }
    return instance
  }
  const driver = createDriver({
    exe: fakeExe,
    env: {},
    spawn: fakeSpawn(),
    createClient: factory,
  })

  const started = driver.start()
  assert.ok(instance) // doStart reached createClient and is awaiting initialize

  driver.dispose()
  assert.equal(driver.status().connected, false)
  assert.equal(instance.closed, true)
  await assert.rejects(started, (e) => e.code === 'DRIVER_EXIT')

  // Let the deferred initialize resolve: doStart must not resurrect the handle.
  resolveInit({ serverInfo: { name: 'cua-driver', version: '0.55.0' } })
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(driver.status().connected, false)
  assert.equal(driver.status().pid, 0)
  assert.equal(instance.closed, true)
})

test('onExit fires on an unexpected child exit, never on dispose', async () => {
  const exits = []
  const factory = fakeClientFactory()
  const { driver } = makeDriver({
    createClient: factory,
    onExit: (error) => exits.push(error),
  })

  await driver.start()
  driver.dispose()
  assert.equal(exits.length, 0, 'a normal stop is not an unexpected exit')

  const secondFactory = fakeClientFactory()
  const second = createDriver({
    exe: fakeExe,
    env: {},
    spawn: fakeSpawn(),
    createClient: secondFactory,
    onExit: (error) => exits.push(error),
  })
  await second.start()
  secondFactory.instance().exit(new Error('child crashed'))

  assert.equal(exits.length, 1)
  assert.equal(exits[0].message, 'child crashed')
  second.dispose()
})
