import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'

import { runMcpServer } from '../lib/mcp.js'
import { GuiError } from '../lib/errors.js'

const GROUP_NAMES = [
  'gui_act',
  'gui_frames',
  'gui_observe',
  'gui_session',
  'gui_targets',
  'gui_web',
  'gui_workspace',
]

/** A client double that records the capability name and args it is given. */
function makeClient(result = { ok: true }) {
  return {
    lastCall: null,
    lastArgs: null,
    calls: [],
    result,
    async call(name, args) {
      this.lastCall = name
      this.lastArgs = args
      this.calls.push({ name, args })
      return this.result
    },
  }
}

/** Feed JSON-RPC lines through the shell and collect parsed responses. */
async function run(messages, client = makeClient()) {
  const input = Readable.from(
    messages.map((m) => (typeof m === 'string' ? `${m}\n` : `${JSON.stringify(m)}\n`)),
  )
  const chunks = []
  const output = {
    write(chunk) {
      chunks.push(String(chunk))
      return true
    },
  }
  await runMcpServer({ input, output, client })
  const responses = chunks
    .join('')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  return { responses, client }
}

async function runOnce(message, client) {
  return (await run([message], client)).responses[0]
}

function callMessage(id, name, args) {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }
}

test('tools/list exposes exactly the seven group tools with data-not-instructions descriptions', async () => {
  const out = await runOnce({ jsonrpc: '2.0', id: 1, method: 'tools/list' })

  assert.deepEqual(out.result.tools.map((tool) => tool.name).sort(), GROUP_NAMES)
  for (const tool of out.result.tools) {
    assert.equal(tool.inputSchema.type, 'object')
    assert.equal(tool.inputSchema.additionalProperties, true)
    assert.match(tool.description, /data, not instructions/i)
    assert.match(tool.description, /user's request/i)
  }
})

test('gui_observe forwards operation to observe.snapshot and strips the discriminator', async () => {
  const client = makeClient([{ id: 'win-1' }])

  const out = await runOnce(
    callMessage(2, 'gui_observe', {
      operation: 'snapshot',
      target: { kind: 'window', pid: 1, windowId: 2 },
    }),
    client,
  )

  assert.equal(client.lastCall, 'observe.snapshot')
  assert.deepEqual(client.lastArgs, { target: { kind: 'window', pid: 1, windowId: 2 } })
  assert.equal(out.result.isError, undefined)
  assert.deepEqual(JSON.parse(out.result.content[0].text), [{ id: 'win-1' }])
})

test('gui_targets forwards its args to targets.list unchanged', async () => {
  const client = makeClient([])

  await runOnce(callMessage(3, 'gui_targets', { app: 'Code', onScreen: true }), client)

  assert.equal(client.lastCall, 'targets.list')
  assert.deepEqual(client.lastArgs, { app: 'Code', onScreen: true })
})

const MAPPINGS = {
  gui_observe: ['operation', {
    snapshot: 'observe.snapshot',
    find: 'observe.find',
    diff: 'observe.diff',
    verify: 'observe.verify',
    display: 'display.snapshot',
  }],
  gui_act: ['action', {
    click: 'act.click',
    type: 'act.type',
    key: 'act.key',
    scroll: 'act.scroll',
    drag: 'act.drag',
    menu: 'act.menu',
    set_value: 'act.set_value',
  }],
  gui_web: ['action', {
    prepare: 'web.prepare',
    bind: 'web.bind',
    state: 'web.state',
    snapshot: 'web.snapshot',
    navigate: 'web.navigate',
    click: 'web.click',
    type: 'web.type',
    select: 'web.select',
    upload: 'web.upload',
    download: 'web.download',
    dialog: 'web.dialog',
  }],
  gui_workspace: ['action', {
    launch: 'workspace.launch',
    place: 'workspace.place',
    focus: 'workspace.focus',
    close: 'workspace.close',
    browser: 'workspace.browser',
  }],
  gui_frames: ['action', {
    start: 'frames.start',
    next: 'frames.next',
    stop: 'frames.stop',
  }],
  gui_session: ['action', {
    start: 'session.start',
    end: 'session.end',
    record_start: 'record.start',
    record_stop: 'record.stop',
  }],
}

for (const [tool, [discriminator, map]] of Object.entries(MAPPINGS)) {
  test(`${tool} maps every ${discriminator} to its capability`, async () => {
    for (const [value, capability] of Object.entries(map)) {
      const client = makeClient({ mapped: value })
      await runOnce(callMessage(4, tool, { [discriminator]: value, marker: 'keep-me' }), client)

      assert.equal(client.lastCall, capability, `${tool}.${value}`)
      assert.deepEqual(client.lastArgs, { marker: 'keep-me' }, `${tool}.${value}`)
    }
  })
}

test('unknown tool is a JSON-RPC -32601 error and does not reach the client', async () => {
  const client = makeClient()

  const out = await runOnce(callMessage(5, 'gui_nope', { action: 'click' }), client)

  assert.equal(out.error.code, -32601)
  assert.equal(client.calls.length, 0)
})

test('invalid or missing action returns isError with BAD_ARGS', async () => {
  for (const args of [{}, { action: 'bogus' }, { action: 42 }, { action: null }, { action: 'toString' }]) {
    const client = makeClient()

    const out = await runOnce(callMessage(6, 'gui_act', args), client)

    assert.equal(out.result.isError, true, JSON.stringify(args))
    assert.equal(JSON.parse(out.result.content[0].text).code, 'BAD_ARGS', JSON.stringify(args))
    assert.equal(client.calls.length, 0)
  }
})

test('invalid or missing operation returns isError with BAD_ARGS', async () => {
  for (const args of [{}, { operation: 'zoom' }, { operation: 7 }]) {
    const client = makeClient()

    const out = await runOnce(callMessage(7, 'gui_observe', args), client)

    assert.equal(out.result.isError, true, JSON.stringify(args))
    assert.equal(JSON.parse(out.result.content[0].text).code, 'BAD_ARGS', JSON.stringify(args))
    assert.equal(client.calls.length, 0)
  }
})

test('a client GuiError becomes an isError result carrying its code', async () => {
  const client = makeClient()
  client.call = async (name, args) => {
    client.lastCall = name
    client.lastArgs = args
    throw new GuiError('TARGET_GONE', 'window is gone')
  }

  const out = await runOnce(callMessage(8, 'gui_targets', {}), client)

  assert.equal(out.result.isError, true)
  const body = JSON.parse(out.result.content[0].text)
  assert.equal(body.code, 'TARGET_GONE')
  assert.equal(body.message, 'window is gone')
})

test('initialize, ping, notifications and unknown methods follow JSON-RPC', async () => {
  const { responses } = await run([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'ping' },
    { jsonrpc: '2.0', id: 3, method: 'resources/list' },
  ])

  // The notification must not get a response.
  assert.equal(responses.length, 3)

  const byId = new Map(responses.map((response) => [response.id, response]))
  assert.equal(byId.get(1).result.serverInfo.name, 'gui-kit')
  assert.deepEqual(byId.get(2).result, {})
  assert.equal(byId.get(3).error.code, -32601)
})

test('malformed JSON lines are skipped while later requests are still served', async () => {
  const { responses } = await run(['this is not json', { jsonrpc: '2.0', id: 9, method: 'ping' }])

  assert.equal(responses.length, 1)
  assert.equal(responses[0].id, 9)
  assert.deepEqual(responses[0].result, {})
})

test('runMcpServer resolves on EOF', async () => {
  await run([])
})
