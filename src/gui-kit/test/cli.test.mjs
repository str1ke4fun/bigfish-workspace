import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const bin = fileURLToPath(new URL('../bin/gui-kit.mjs', import.meta.url))

test('package manifest exposes the CLI bin and it is executable', () => {
  const manifest = JSON.parse(
    readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
  )
  assert.deepEqual(manifest.bin, { 'gui-kit': './bin/gui-kit.mjs' })

  const stat = statSync(bin)
  assert.ok(stat.isFile(), 'bin target must exist')
  assert.equal(readFileSync(bin, 'utf8').split('\n', 1)[0], '#!/usr/bin/env node')
  if (process.platform !== 'win32') {
    assert.ok((stat.mode & 0o111) !== 0, 'bin target must be executable')
  }
})

test('a node_modules/.bin symlink still runs main', { skip: process.platform === 'win32' }, async (t) => {
  const root = makeRoot(t)
  const binDir = join(root, 'node_modules', '.bin')
  mkdirSync(binDir, { recursive: true })
  const link = join(binDir, 'gui-kit')
  symlinkSync(bin, link)

  const out = await run(['--help'], { script: link })
  assert.equal(out.code, 0)
  assert.match(out.stdout, /Usage:/)
  assert.match(out.stdout, /serve/)
})

/** Run the CLI with a fully controlled environment and collect its output. */
function run(args, { env = {}, input, script = bin } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      env: cleanEnv(env),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
    child.stdin.end(input ?? '')
  })
}

/** Strip variables that could leak in from the developer/CI environment. */
function cleanEnv(extra = {}) {
  const env = { ...process.env }
  for (const key of [
    'GUI_KIT_URL',
    'GUI_KIT_TOKEN',
    'GUI_KIT_LEASE',
    'GUI_KIT_ROOT',
    'GUI_KIT_DRIVER_EXE',
  ]) delete env[key]
  return { ...env, ...extra }
}

function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'gui-kit-cli-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

/** A tiny fake HTTP control plane that records every request. */
async function startFake(t, handler) {
  const calls = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      let body = null
      try { body = raw ? JSON.parse(raw) : null } catch { body = null }
      const call = { method: req.method, path: req.url, headers: req.headers, body }
      calls.push(call)
      let out
      try {
        out = handler(call)
      } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: false, code: 'INTERNAL', message: String(error?.message ?? error) }))
        return
      }
      const status = out?.status ?? 200
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(out?.body ?? { ok: true }))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    last: () => calls[calls.length - 1],
  }
}

test('--help lists every subcommand and exits 0', async () => {
  const out = await run(['--help'])
  assert.equal(out.code, 0)
  for (const word of ['serve', 'mcp', 'doctor', 'targets', 'call', 'lease', 'config']) {
    assert.match(out.stdout, new RegExp(`\\b${word}\\b`))
  }
  assert.match(out.stdout, /lease create/)
  assert.match(out.stdout, /lease revoke/)
  assert.match(out.stdout, /config show/)
})

test('no arguments prints usage and exits 2', async () => {
  const out = await run([])
  assert.equal(out.code, 2)
  assert.match(out.stderr, /Usage/i)
})

test('unknown subcommand exits 2', async () => {
  const out = await run(['frobnicate'])
  assert.equal(out.code, 2)
  assert.match(out.stderr, /unknown command/i)
})

test('call forwards name/args with the lease secret and prints JSON', async (t) => {
  const fake = await startFake(t, (call) => {
    if (call.path !== '/call') return { status: 404, body: { ok: false, code: 'NOT_FOUND', message: 'not found' } }
    return { body: { ok: true, result: { windows: [] } } }
  })
  const out = await run(['call', 'targets.list', '{}'], {
    env: { GUI_KIT_URL: fake.url, GUI_KIT_LEASE: 'sek' },
  })
  assert.equal(out.code, 0)
  assert.deepEqual(JSON.parse(out.stdout), { ok: true, result: { windows: [] } })
  assert.equal(fake.last().body.name, 'targets.list')
  assert.deepEqual(fake.last().body.args, {})
  assert.equal(fake.last().headers.authorization, 'Bearer sek')
})

test('call without JSON arguments defaults to {}', async (t) => {
  const fake = await startFake(t, () => ({ body: { ok: true, result: [] } }))
  const out = await run(['call', 'targets.list'], {
    env: { GUI_KIT_URL: fake.url, GUI_KIT_LEASE: 'sek' },
  })
  assert.equal(out.code, 0)
  assert.deepEqual(fake.last().body.args, {})
})

test('call failure prints a coded envelope and exits non-zero', async (t) => {
  const fake = await startFake(t, () => ({
    status: 404,
    body: { ok: false, code: 'UNKNOWN_CAPABILITY', message: 'unknown capability: nope.nope', retryable: false },
  }))
  const out = await run(['call', 'nope.nope', '{}'], {
    env: { GUI_KIT_URL: fake.url, GUI_KIT_LEASE: 'sek' },
  })
  assert.notEqual(out.code, 0)
  assert.deepEqual(JSON.parse(out.stdout), {
    ok: false,
    code: 'UNKNOWN_CAPABILITY',
    message: 'unknown capability: nope.nope',
  })
})

test('call with invalid JSON exits 2 with BAD_ARGS', async () => {
  const out = await run(['call', 'targets.list', '{not json'], {
    env: { GUI_KIT_LEASE: 'sek' },
  })
  assert.equal(out.code, 2)
  assert.deepEqual(JSON.parse(out.stdout), {
    ok: false,
    code: 'BAD_ARGS',
    message: 'arguments must be valid JSON',
  })
})

test('call without a lease reports LEASE_REQUIRED without touching the network', async () => {
  const out = await run(['call', 'targets.list', '{}'], {
    env: { GUI_KIT_URL: 'http://127.0.0.1:1' },
  })
  assert.equal(out.code, 2)
  assert.equal(JSON.parse(out.stdout).code, 'LEASE_REQUIRED')
})

test('targets prints the targets.list result as JSON', async (t) => {
  const fake = await startFake(t, (call) => {
    assert.equal(call.body.name, 'targets.list')
    return { body: { ok: true, result: [{ title: 'Editor', kind: 'window' }] } }
  })
  const out = await run(['targets'], {
    env: { GUI_KIT_URL: fake.url, GUI_KIT_LEASE: 'sek' },
  })
  assert.equal(out.code, 0)
  assert.deepEqual(JSON.parse(out.stdout), [{ title: 'Editor', kind: 'window' }])
})

test('lease create sends the control token and prints the secret once', async (t) => {
  const fake = await startFake(t, (call) => {
    if (call.path !== '/control/leases') return { status: 404, body: { ok: false, code: 'NOT_FOUND', message: 'not found' } }
    return { body: { lease: { id: 'lse_1', mode: 'managed' }, secret: 'lease-secret' } }
  })
  const out = await run(['lease', 'create', '--json', '{"mode":"managed"}'], {
    env: { GUI_KIT_URL: fake.url, GUI_KIT_TOKEN: 'ctrl' },
  })
  assert.equal(out.code, 0)
  assert.equal(fake.last().headers['x-control-token'], 'ctrl')
  assert.deepEqual(fake.last().body, { mode: 'managed' })
  const body = JSON.parse(out.stdout)
  assert.equal(body.ok, true)
  assert.equal(body.lease.id, 'lse_1')
  assert.equal(body.secret, 'lease-secret')
})

test('lease create reads the control token from the token file', async (t) => {
  const root = makeRoot(t)
  writeFileSync(join(root, 'token'), 'file-token-abc\n', { mode: 0o600 })
  chmodSync(join(root, 'token'), 0o600)
  const fake = await startFake(t, () => ({
    body: { lease: { id: 'lse_2' }, secret: 'lease-secret-2' },
  }))
  const out = await run(['lease', 'create', '--json', '{}'], {
    env: { GUI_KIT_URL: fake.url, GUI_KIT_ROOT: root },
  })
  assert.equal(out.code, 0)
  assert.equal(fake.last().headers['x-control-token'], 'file-token-abc')
})

test('lease create without any control token fails without a request', async (t) => {
  const root = makeRoot(t)
  const fake = await startFake(t, () => ({ body: { ok: true } }))
  const out = await run(['lease', 'create', '--json', '{}'], {
    env: { GUI_KIT_URL: fake.url, GUI_KIT_ROOT: root },
  })
  assert.notEqual(out.code, 0)
  assert.equal(JSON.parse(out.stdout).code, 'CONTROL_DENIED')
  assert.equal(fake.calls.length, 0)
})

test('lease revoke posts the id with the control token', async (t) => {
  const fake = await startFake(t, (call) => {
    if (!call.path.startsWith('/control/leases/')) {
      return { status: 404, body: { ok: false, code: 'NOT_FOUND', message: 'not found' } }
    }
    return { body: { ok: true, revoked: true } }
  })
  const out = await run(['lease', 'revoke', 'lse_1'], {
    env: { GUI_KIT_URL: fake.url, GUI_KIT_TOKEN: 'ctrl' },
  })
  assert.equal(out.code, 0)
  assert.equal(fake.last().path, '/control/leases/lse_1/revoke')
  assert.equal(fake.last().headers['x-control-token'], 'ctrl')
  assert.deepEqual(JSON.parse(out.stdout), { ok: true, revoked: true })
})

test('doctor reports driver path/version/port and never prints the token', async (t) => {
  const root = makeRoot(t)
  writeFileSync(join(root, 'token'), 'file-token-xyz\n', { mode: 0o600 })
  chmodSync(join(root, 'token'), 0o600)
  const fake = await startFake(t, (call) => {
    if (call.path === '/health') return { body: { ok: true } }
    if (call.path === '/control/state') {
      return {
        body: {
          ok: true,
          port: 9345,
          driver: { connected: true, exe: 'C:\\tools\\cua-driver.exe', version: '0.55.0', pid: 7 },
          leases: { active: 0, total: 0 },
          claims: 0,
        },
      }
    }
    return { status: 404, body: { ok: false, code: 'NOT_FOUND', message: 'not found' } }
  })

  const out = await run(['doctor'], {
    env: {
      GUI_KIT_URL: fake.url,
      GUI_KIT_TOKEN: 'super-secret-token',
      GUI_KIT_ROOT: root,
    },
  })
  assert.equal(out.code, 0)
  const report = JSON.parse(out.stdout)
  assert.equal(report.ok, true)
  assert.equal(report.driver.exe, 'C:\\tools\\cua-driver.exe')
  assert.equal(report.driver.version, '0.55.0')
  assert.equal(report.port, 9345)
  assert.equal(report.configuredPort, 8791)
  assert.equal(report.token.present, true)
  assert.equal(report.token.source, 'env')
  assert.equal(report.token.file.exists, true)
  assert.equal(report.token.file.mode, '600')
  assert.equal(report.health.reachable, true)
  assert.equal(report.health.ok, true)
  assert.equal(fake.last().headers['x-control-token'], 'super-secret-token')
  assert.ok(!out.stdout.includes('super-secret-token'), 'doctor must not print the token')
  assert.ok(!out.stdout.includes('file-token-xyz'), 'doctor must not print the file token')
})

test('doctor still reports local config when the service is unreachable', async (t) => {
  const root = makeRoot(t)
  writeFileSync(join(root, 'token'), 'abc\n', { mode: 0o600 })
  chmodSync(join(root, 'token'), 0o600)
  const out = await run(['doctor'], {
    env: {
      GUI_KIT_URL: 'http://127.0.0.1:1',
      GUI_KIT_ROOT: root,
      GUI_KIT_DRIVER_EXE: '/opt/cua-driver.exe',
    },
  })
  assert.equal(out.code, 0)
  const report = JSON.parse(out.stdout)
  assert.equal(report.ok, false)
  assert.equal(report.health.reachable, false)
  assert.equal(report.driver.exe, '/opt/cua-driver.exe')
  assert.equal(report.driver.version, null)
  assert.equal(report.port, 8791)
  assert.equal(report.token.file.exists, true)
})

test('doctor is not ok when no control token is available', async (t) => {
  const root = makeRoot(t)
  const fake = await startFake(t, (call) => (
    call.path === '/health'
      ? { body: { ok: true } }
      : { status: 403, body: { ok: false, code: 'CONTROL_DENIED', message: 'denied' } }
  ))
  const out = await run(['doctor'], { env: { GUI_KIT_URL: fake.url, GUI_KIT_ROOT: root } })
  assert.equal(out.code, 0)
  const report = JSON.parse(out.stdout)
  assert.equal(report.token.present, false)
  assert.equal(report.health.reachable, true)
  assert.equal(report.health.ok, true)
  assert.equal(report.control.ok, false)
  assert.equal(report.ok, false)
})

test('doctor redacts credentials from the printed service URL', async (t) => {
  const root = makeRoot(t)
  const fake = await startFake(t, () => ({ body: { ok: true } }))
  const withCreds = fake.url.replace('http://', 'http://alice:hunter2@')
  const out = await run(['doctor'], { env: { GUI_KIT_URL: withCreds, GUI_KIT_ROOT: root } })
  assert.equal(out.code, 0)
  assert.ok(!out.stdout.includes('hunter2'), 'password must not be printed')
  assert.ok(!out.stdout.includes('alice'), 'username must not be printed')
  const report = JSON.parse(out.stdout)
  assert.match(report.url, /^http:\/\/127\.0\.0\.1:/)
})

test('call to an unreachable service is coded and exits 1', async () => {
  const out = await run(['call', 'targets.list', '{}'], {
    env: { GUI_KIT_URL: 'http://127.0.0.1:1', GUI_KIT_LEASE: 'sek' },
  })
  assert.equal(out.code, 1)
  const body = JSON.parse(out.stdout)
  assert.equal(body.ok, false)
  assert.equal(body.code, 'GUI_KIT_UNAVAILABLE')
  assert.match(body.message, /unreachable/i)
})

test('an unreadable token file degrades to a coded CONTROL_DENIED', async (t) => {
  const root = makeRoot(t)
  // A directory at the token path stats successfully but cannot be read.
  mkdirSync(join(root, 'token'))
  const fake = await startFake(t, () => ({ body: { ok: true } }))
  const out = await run(['lease', 'create', '--json', '{}'], {
    env: { GUI_KIT_URL: fake.url, GUI_KIT_ROOT: root },
  })
  assert.notEqual(out.code, 0)
  assert.equal(JSON.parse(out.stdout).code, 'CONTROL_DENIED')
  assert.equal(out.stderr, '')
  assert.equal(fake.calls.length, 0)
})

test('commands reject unexpected extra positional arguments', async () => {
  const cases = [
    { args: ['call', 'targets.list', '{}', 'extra'], pattern: /takes at most/ },
    { args: ['targets', 'extra'], pattern: /takes no arguments/ },
    { args: ['config', 'show', 'extra'], pattern: /takes no arguments/ },
    { args: ['lease', 'create', '--json', '{}', 'extra'], pattern: /unexpected argument/ },
    { args: ['lease', 'revoke', 'lse_1', 'extra'], pattern: /one lease id/ },
  ]
  for (const { args, pattern } of cases) {
    const out = await run(args, { env: {} })
    assert.equal(out.code, 2, `${args.join(' ')} should exit 2`)
    assert.match(out.stderr, pattern)
  }
})

test('config show prints the effective configuration', async (t) => {
  const root = makeRoot(t)
  writeFileSync(join(root, 'config.json'), JSON.stringify({ port: 9999, driver: { exe: '/opt/x.exe' } }))
  const out = await run(['config', 'show'], { env: { GUI_KIT_ROOT: root } })
  assert.equal(out.code, 0)
  const report = JSON.parse(out.stdout)
  assert.equal(report.root, root)
  assert.equal(report.config.port, 9999)
  assert.equal(report.config.driver.exe, '/opt/x.exe')
})

test('mcp without GUI_KIT_LEASE exits 2 with LEASE_REQUIRED on stderr', async () => {
  const out = await run(['mcp'], { env: {} })
  assert.equal(out.code, 2)
  assert.match(out.stderr, /LEASE_REQUIRED/)
})

test('mcp serves tools/list over stdio with a lease', async () => {
  const out = await run(['mcp'], {
    env: { GUI_KIT_URL: 'http://127.0.0.1:1', GUI_KIT_LEASE: 'sek' },
    input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n',
  })
  assert.equal(out.code, 0)
  const line = out.stdout.trim().split('\n').find((entry) => entry.includes('"tools"'))
  assert.ok(line, `expected a tools/list response, got: ${out.stdout}`)
  const response = JSON.parse(line)
  assert.equal(response.id, 1)
  assert.ok(Array.isArray(response.result.tools))
  assert.equal(response.result.tools.length, 7)
})

test('serve binds an ephemeral loopback port and logs it', async (t) => {
  const root = makeRoot(t)
  const child = spawn(process.execPath, [bin, 'serve', '--port', '0'], {
    env: cleanEnv({ GUI_KIT_ROOT: root, HOME: root }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL') })

  const match = await waitFor(() => /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout), 8000)
    .catch(() => { throw new Error(`serve did not start. stdout=${stdout} stderr=${stderr}`) })
  const port = Number(match[1])
  assert.ok(port > 0 && port !== 8791)

  child.kill('SIGTERM')
  const [code] = await once(child, 'close')
  // Windows has no graceful SIGTERM semantics; only assert the POSIX exit code.
  if (process.platform !== 'win32') assert.equal(code, 0)
})

test('serve rejects an empty --port value', async () => {
  const out = await run(['serve', '--port='])
  assert.equal(out.code, 2)
  assert.match(out.stderr, /invalid port/)
})

function waitFor(check, timeoutMs) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = () => {
      const value = check()
      if (value) return resolve(value)
      if (Date.now() - started > timeoutMs) return reject(new Error('timed out'))
      setTimeout(tick, 20)
    }
    tick()
  })
}
