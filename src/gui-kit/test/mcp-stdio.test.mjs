import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { createMcpStdioClient } from '../lib/mcp-stdio.js'

const fakeDriver = fileURLToPath(new URL('../test-support/fake-driver.mjs', import.meta.url))
const clientInfo = { name: 'gui-kit-test', version: '0.0.0' }

// Spawn the fake driver with the current Node binary and always dispose it so
// no child process outlives a test.
function start(t, options = {}) {
  const client = createMcpStdioClient({
    command: process.execPath,
    args: [fakeDriver],
    ...options,
  })
  t.after(() => client.dispose())
  return client
}

test('client initializes and calls a tool', async (t) => {
  const client = start(t)
  assert.ok(client.pid > 0)

  const init = await client.initialize({ clientInfo })
  assert.equal(init.serverInfo.name, 'cua-driver')
  assert.equal(init.serverInfo.version, '0.55.0')

  const tools = await client.listTools()
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    ['click', 'get_window_state', 'list_windows', 'press_key', 'test_fail', 'type_text'],
  )

  const res = await client.callTool('list_windows', { on_screen_only: true })
  assert.equal(res.isError, undefined)
  const payload = JSON.parse(res.content[0].text)
  assert.equal(payload.windows.length, 1)
  assert.equal(payload.windows[0].id, 'w1')
})

test('callTool rejects with the server error for test_fail', async (t) => {
  const client = start(t)
  await client.initialize({ clientInfo })

  await assert.rejects(client.callTool('test_fail', {}), (err) => {
    assert.equal(err.message, 'intentional test failure')
    assert.equal(err.code, -32000)
    return true
  })
})

test('a call exceeding timeoutMs rejects with MCP_TIMEOUT', async (t) => {
  const client = start(t)
  await client.initialize({ clientInfo })

  await assert.rejects(client.callTool('test_slow', {}, { timeoutMs: 50 }), (err) => {
    assert.equal(err.code, 'MCP_TIMEOUT')
    return true
  })
})

test('child exit rejects all pending calls', async (t) => {
  const client = start(t)
  await client.initialize({ clientInfo })

  await assert.rejects(client.callTool('test_exit', {}, { timeoutMs: 5000 }), (err) => {
    assert.equal(err.code, 'MCP_EXITED')
    return true
  })
  assert.equal(client.closed, true)
})
