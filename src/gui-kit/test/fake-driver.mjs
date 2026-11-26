#!/usr/bin/env node
/**
 * fake-driver.mjs —— test double for `cua-driver.exe mcp --direct`.
 *
 * NOTE: `node --test` treats every file under test/ as a test, so the runner
 * would launch this fixture and wait on stdin forever. When the runner does
 * that NODE_TEST_CONTEXT is set; exit immediately. Client tests spawn this
 * script with a clean env, so the variable is absent in real driver runs.
 *
 * Speaks newline-delimited JSON-RPC 2.0 on stdin/stdout and implements just
 * enough of MCP for the client tests: initialize, tools/list, tools/call.
 *
 * `tools/list` advertises exactly the six production-shaped tools. Two hidden
 * control behaviors are handled but not advertised, so tests can exercise the
 * client's timeout and child-exit paths deterministically:
 *   - test_slow: replies after 500ms (used with a shorter timeoutMs)
 *   - test_exit: exits the process without replying
 */

if (process.env.NODE_TEST_CONTEXT) process.exit(0)

const PROTOCOL_VERSION = '2025-06-18'
const SLOW_REPLY_MS = 500

const WINDOWS = [
  { id: 'w1', title: 'Fake Window', app: 'fake-app', on_screen: true },
]

const TOOLS = [
  {
    name: 'list_windows',
    description: 'List visible windows.',
    inputSchema: {
      type: 'object',
      properties: { on_screen_only: { type: 'boolean' } },
    },
  },
  {
    name: 'get_window_state',
    description: 'Read the accessibility tree of a window.',
    inputSchema: {
      type: 'object',
      properties: { window_id: { type: 'string' } },
      required: ['window_id'],
    },
  },
  {
    name: 'click',
    description: 'Click a point or element in a window.',
    inputSchema: {
      type: 'object',
      properties: { window_id: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' } },
      required: ['window_id'],
    },
  },
  {
    name: 'type_text',
    description: 'Type text into the focused window.',
    inputSchema: {
      type: 'object',
      properties: { window_id: { type: 'string' }, text: { type: 'string' } },
      required: ['window_id', 'text'],
    },
  },
  {
    name: 'press_key',
    description: 'Press a key or key combination.',
    inputSchema: {
      type: 'object',
      properties: { window_id: { type: 'string' }, key: { type: 'string' } },
      required: ['window_id', 'key'],
    },
  },
  {
    name: 'test_fail',
    description: 'Always fails; used by client tests.',
    inputSchema: { type: 'object', properties: {} },
  },
]

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function replyText(id, text) {
  send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } })
}

function handleCall(id, params) {
  const name = params?.name
  const args = params?.arguments ?? {}

  switch (name) {
    case 'list_windows': {
      const windows = args.on_screen_only
        ? WINDOWS.filter((win) => win.on_screen)
        : WINDOWS
      const payload = { windows }
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredContent: payload,
        },
      })
      return
    }
    case 'get_window_state':
      replyText(id, JSON.stringify({
        window_id: args.window_id,
        role: 'window',
        children: [{ role: 'button', name: 'OK' }],
      }))
      return
    case 'click':
    case 'type_text':
    case 'press_key':
      replyText(id, 'ok')
      return
    case 'test_fail':
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: 'intentional test failure' },
      })
      return
    // Hidden control tools (not advertised by tools/list).
    case 'test_slow':
      setTimeout(() => replyText(id, 'slow ok'), SLOW_REPLY_MS)
      return
    case 'test_exit':
      process.exit(1)
      return
    default:
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `unknown tool: ${String(name)}` },
      })
  }
}

function handleMessage(message) {
  // Notifications (no id) need no reply; notifications/initialized lands here.
  if (!message || typeof message !== 'object' || message.id === undefined) return
  const { id, method, params } = message

  switch (method) {
    case 'initialize':
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'cua-driver', version: '0.55.0' },
        },
      })
      return
    case 'tools/list':
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
      return
    case 'tools/call':
      handleCall(id, params)
      return
    case 'ping':
      send({ jsonrpc: '2.0', id, result: {} })
      return
    default:
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `method not found: ${String(method)}` },
      })
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    try {
      handleMessage(JSON.parse(line))
    } catch {
      // Malformed input is ignored; the client only sends valid JSON.
    }
  }
})
process.stdin.on('end', () => process.exit(0))
