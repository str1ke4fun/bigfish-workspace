#!/usr/bin/env node
/**
 * gui-kit.mjs —— command-line shell over the gui-kit library.
 *
 * The CLI is deliberately thin: every command either builds a `createClient`
 * from the environment, starts the loopback service/HTTP server, or runs the
 * MCP stdio shell. It owns no protocol logic and never prints the control
 * token or a lease secret except when minting that lease by explicit request.
 *
 * Environment:
 *   GUI_KIT_URL    service URL  (default http://127.0.0.1:8791)
 *   GUI_KIT_TOKEN  control token (else <root>/token; never printed)
 *   GUI_KIT_LEASE  lease secret for call/targets/mcp
 *   GUI_KIT_ROOT   config/state root (default ~/.gui-kit)
 */

import { readFileSync, realpathSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { createClient } from '../lib/client.js'
import { createPaths, ensureToken, loadConfig, resolveDriverExe } from '../lib/config.js'
import { runMcpServer } from '../lib/mcp.js'
import { createServer } from '../lib/server.js'
import { createService } from '../lib/service.js'

export const DEFAULT_URL = 'http://127.0.0.1:8791'

export const USAGE = `Usage: gui-kit <command> [options]

Commands:
  serve                        Start the gui-kit service and loopback HTTP server
  mcp                          Run the MCP stdio shell (requires GUI_KIT_LEASE)
  doctor                       Report config, token, driver and service health
  targets                      List GUI targets (targets.list)
  call <name> [json]           Call a capability with an optional JSON object
  lease create --json <spec>   Mint a lease (requires the control token)
  lease revoke <id>            Revoke a lease (requires the control token)
  config show                  Show the effective configuration

Environment:
  GUI_KIT_URL    Service URL (default ${DEFAULT_URL})
  GUI_KIT_TOKEN  Control token, else <root>/token
  GUI_KIT_LEASE  Lease secret for call, targets and mcp
  GUI_KIT_ROOT   Config and state root (default ~/.gui-kit)

Options:
  --help, -h     Show this help and exit
`

const DEFAULT_DEPS = Object.freeze({
  loadConfig,
  resolveDriverExe,
  ensureToken,
  createService,
  createServer,
})

function rootFrom(env) {
  const raw = typeof env?.GUI_KIT_ROOT === 'string' ? env.GUI_KIT_ROOT.trim() : ''
  return raw || createPaths().root
}

function urlFrom(env) {
  const raw = typeof env?.GUI_KIT_URL === 'string' ? env.GUI_KIT_URL.trim() : ''
  return raw || DEFAULT_URL
}

function leaseFrom(env) {
  return typeof env?.GUI_KIT_LEASE === 'string' ? env.GUI_KIT_LEASE.trim() : ''
}

function envToken(env) {
  return typeof env?.GUI_KIT_TOKEN === 'string' ? env.GUI_KIT_TOKEN.trim() : ''
}

function modeString(mode) {
  return (mode & 0o777).toString(8).padStart(3, '0')
}

/**
 * Stat the token file without creating it; report its mode when present.
 * Never throws: an unreadable path degrades to `exists: false` plus `error`,
 * so `doctor`/`lease` can print a coded report instead of a stack trace.
 */
function tokenFileInfo(root) {
  const { tokenFile } = createPaths(root)
  try {
    const stat = statSync(tokenFile)
    return { path: tokenFile, exists: true, mode: modeString(stat.mode) }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { path: tokenFile, exists: false, mode: null }
    }
    return { path: tokenFile, exists: false, mode: null, error: error?.code ?? 'UNKNOWN' }
  }
}

/** Resolve the control token from the environment or `<root>/token`. */
function resolveControlToken(env, root) {
  const fromEnv = envToken(env)
  const file = tokenFileInfo(root)
  if (fromEnv) return { token: fromEnv, source: 'env', file }
  if (file.exists) {
    try {
      const token = readFileSync(file.path, 'utf8').trim()
      if (token) return { token, source: 'file', file }
    } catch (error) {
      return {
        token: '',
        source: null,
        file: { ...file, error: error?.code ?? 'UNKNOWN' },
      }
    }
  }
  return { token: '', source: null, file }
}

/** Remove credentials from a URL before printing it in diagnostics. */
function redactUrl(raw) {
  try {
    const parsed = new URL(raw)
    if (parsed.username || parsed.password) {
      parsed.username = ''
      parsed.password = ''
    }
    return parsed.toString().replace(/\/$/, '')
  } catch {
    return String(raw).replace(/\/\/[^/@]*@/, '//')
  }
}

/** Print the failure envelope required for `call` and friends. */
function writeFailure(stdout, error, fallbackCode = 'INTERNAL') {
  const code = typeof error?.code === 'string' ? error.code : fallbackCode
  const message = String(error?.message ?? error ?? code)
  stdout.write(`${JSON.stringify({ ok: false, code, message })}\n`)
}

/** Exit code for a capability failure: missing lease is a usage-class error. */
function failureExitCode(error) {
  return error?.code === 'LEASE_REQUIRED' ? 2 : 1
}

/** Write a usage-class error to stderr and return exit code 2. */
function usageError(stderr, message) {
  stderr.write(`gui-kit: ${message}\n\n${USAGE}`)
  return 2
}

/** Parse the optional `[json]` argument for `call`. */
function parseCallArgs(raw) {
  if (raw === undefined) return {}
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { error: 'arguments must be valid JSON' }
  }
  if (parsed === null) return {}
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: 'arguments must be a JSON object' }
  }
  return { args: parsed }
}

/** Parse `lease create` arguments, rejecting anything but one `--json <spec>`. */
function parseLeaseCreateArgs(argv) {
  let spec
  let seen = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') {
      if (seen) return { error: '--json may be specified only once' }
      if (argv[i + 1] === undefined) return { error: '--json requires a value' }
      spec = argv[i + 1]
      seen = true
      i += 1
    } else if (arg.startsWith('--json=')) {
      if (seen) return { error: '--json may be specified only once' }
      spec = arg.slice('--json='.length)
      seen = true
    } else {
      return { error: `unexpected argument: ${arg}` }
    }
  }
  if (!seen) return { error: 'lease create requires --json <spec>' }
  return { spec }
}

async function runCall(argv, { env, stdout, stderr, fetch }) {
  if (argv.length > 2) return usageError(stderr, 'call takes at most two arguments')
  const [name, rawArgs] = argv
  if (!name) return usageError(stderr, 'call requires a capability name')

  const parsed = parseCallArgs(rawArgs)
  if (parsed.error) {
    writeFailure(stdout, new Error(parsed.error), 'BAD_ARGS')
    return 2
  }

  const lease = leaseFrom(env)
  if (!lease) {
    writeFailure(stdout, { code: 'LEASE_REQUIRED', message: 'GUI_KIT_LEASE is required' })
    return 2
  }

  const client = createClient({ url: urlFrom(env), lease, fetch })
  try {
    const result = await client.call(name, parsed.args)
    stdout.write(`${JSON.stringify({ ok: true, result: result ?? null })}\n`)
    return 0
  } catch (error) {
    writeFailure(stdout, error)
    return failureExitCode(error)
  }
}

async function runTargets(argv, { env, stdout, stderr, fetch }) {
  if (argv.length > 0) return usageError(stderr, 'targets takes no arguments')

  const lease = leaseFrom(env)
  if (!lease) {
    writeFailure(stdout, { code: 'LEASE_REQUIRED', message: 'GUI_KIT_LEASE is required' })
    return 2
  }

  const client = createClient({ url: urlFrom(env), lease, fetch })
  try {
    const result = await client.call('targets.list', {})
    stdout.write(`${JSON.stringify(result ?? null)}\n`)
    return 0
  } catch (error) {
    writeFailure(stdout, error)
    return failureExitCode(error)
  }
}

async function runLeaseCreate(argv, { env, stdout, stderr, fetch }) {
  const parsed = parseLeaseCreateArgs(argv)
  if (parsed.error) return usageError(stderr, parsed.error)

  let spec
  try {
    spec = JSON.parse(parsed.spec)
  } catch {
    writeFailure(stdout, new Error('lease spec must be valid JSON'), 'BAD_ARGS')
    return 2
  }
  if (spec === null) spec = {}
  if (typeof spec !== 'object' || Array.isArray(spec)) {
    writeFailure(stdout, new Error('lease spec must be a JSON object'), 'BAD_ARGS')
    return 2
  }

  const root = rootFrom(env)
  const control = resolveControlToken(env, root)
  if (!control.token) {
    writeFailure(stdout, {
      code: 'CONTROL_DENIED',
      message: `no control token; set GUI_KIT_TOKEN or create ${control.file.path}`,
    })
    return 1
  }

  const client = createClient({ url: urlFrom(env), token: control.token, fetch })
  try {
    const created = await client.createLease(spec)
    stdout.write(`${JSON.stringify({ ok: true, lease: created.lease, secret: created.secret })}\n`)
    return 0
  } catch (error) {
    writeFailure(stdout, error)
    return failureExitCode(error)
  }
}

async function runLeaseRevoke(argv, { env, stdout, stderr, fetch }) {
  if (argv.length > 1) return usageError(stderr, 'lease revoke takes one lease id')
  const id = argv[0]
  if (!id || id.startsWith('--')) return usageError(stderr, 'lease revoke requires a lease id')

  const root = rootFrom(env)
  const control = resolveControlToken(env, root)
  if (!control.token) {
    writeFailure(stdout, {
      code: 'CONTROL_DENIED',
      message: `no control token; set GUI_KIT_TOKEN or create ${control.file.path}`,
    })
    return 1
  }

  const client = createClient({ url: urlFrom(env), token: control.token, fetch })
  try {
    const data = await client.revokeLease(id)
    stdout.write(`${JSON.stringify(data)}\n`)
    return 0
  } catch (error) {
    writeFailure(stdout, error)
    return failureExitCode(error)
  }
}

function runConfigShow(argv, { env, stdout, stderr }) {
  const sub = argv[0]
  if (sub !== 'show') return usageError(stderr, 'config expects "show"')
  if (argv.length > 1) return usageError(stderr, 'config show takes no arguments')

  const root = rootFrom(env)
  try {
    const config = loadConfig(root)
    const driverExe = resolveDriverExe({ config, env })
    config.driver = { ...config.driver, exe: driverExe }
    stdout.write(`${JSON.stringify({ root, config }, null, 2)}\n`)
    return 0
  } catch (error) {
    writeFailure(stdout, error, 'BAD_ARGS')
    return 1
  }
}

async function runDoctor(argv, { env, stdout, fetch }) {
  const root = rootFrom(env)
  const url = urlFrom(env)

  let config
  try {
    config = loadConfig(root)
  } catch (error) {
    writeFailure(stdout, error, 'BAD_ARGS')
    return 1
  }

  const driverExe = resolveDriverExe({ config, env })
  const control = resolveControlToken(env, root)
  const client = createClient({ url, token: control.token || undefined, fetch })

  let health = { reachable: false, ok: false }
  let state = null
  let controlCode = null
  try {
    const body = await client.health()
    health = { reachable: true, ok: body?.ok === true }
  } catch (error) {
    health = { reachable: false, ok: false, code: error?.code ?? 'INTERNAL' }
  }
  if (health.reachable && control.token) {
    try {
      state = await client.state()
    } catch (error) {
      controlCode = error?.code ?? 'INTERNAL'
    }
  }

  const boundPort = Number.isInteger(state?.port) && state.port > 0 ? state.port : config.port
  const controlOk = state !== null
  const report = {
    ok: health.reachable && health.ok && controlOk,
    root,
    url: redactUrl(url),
    port: boundPort,
    configuredPort: config.port,
    token: {
      present: Boolean(control.token),
      source: control.source,
      env: Boolean(envToken(env)),
      file: control.file,
    },
    driver: {
      exe: state?.driver?.exe ?? driverExe ?? '',
      version: state?.driver?.version ?? null,
      connected: Boolean(state?.driver?.connected),
    },
    health,
    control: { ok: controlOk, code: controlCode },
    leases: state?.leases ?? null,
    claims: state?.claims ?? null,
  }
  stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  return 0
}

async function runMcp(argv, { env, stdin, stdout, stderr, fetch }) {
  const lease = leaseFrom(env)
  if (!lease) {
    stderr.write('LEASE_REQUIRED: set GUI_KIT_LEASE to run the MCP shell\n')
    return 2
  }
  const client = createClient({ url: urlFrom(env), lease, fetch })
  await runMcpServer({ input: stdin, output: stdout, client })
  return 0
}

function parsePort(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('invalid port: expected an integer 0-65535')
  }
  const port = Number(value)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid port: ${value}`)
  }
  return port
}

function parseServeArgs(argv) {
  let port
  let driver
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--port') {
      port = parsePort(argv[i + 1])
      i += 1
    } else if (arg.startsWith('--port=')) {
      port = parsePort(arg.slice('--port='.length))
    } else if (arg === '--driver') {
      driver = argv[i + 1]
      if (driver === undefined) throw new Error('--driver requires a value')
      i += 1
    } else if (arg.startsWith('--driver=')) {
      driver = arg.slice('--driver='.length)
    } else {
      throw new Error(`unknown option: ${arg}`)
    }
  }
  return { port, driver }
}

/** Resolve after the server closes and the service is disposed. */
function waitForShutdown(server, service) {
  return new Promise((done) => {
    let stopping = false
    const stop = () => {
      if (stopping) return
      stopping = true
      Promise.resolve()
        .then(() => server.close())
        .catch(() => {})
        .finally(() => {
          try {
            service.dispose()
          } catch {
            // Shutdown is best effort.
          }
          done(0)
        })
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  })
}

async function runServe(argv, { env, stdout, stderr }, deps = DEFAULT_DEPS) {
  let parsed
  try {
    parsed = parseServeArgs(argv)
  } catch (error) {
    return usageError(stderr, error.message)
  }

  const root = rootFrom(env)
  let config
  try {
    config = deps.loadConfig(root)
  } catch (error) {
    stderr.write(`gui-kit serve: ${error.message}\n`)
    return 1
  }

  const resolvedDriver = parsed.driver || deps.resolveDriverExe({ config, env })
  if (resolvedDriver) config.driver = { ...config.driver, exe: resolvedDriver }

  const listenPort = parsed.port ?? config.port
  let token
  try {
    token = await deps.ensureToken(root)
  } catch (error) {
    stderr.write(`gui-kit serve: ${error.message}\n`)
    return 1
  }

  let service
  let server
  try {
    service = deps.createService({ root, config })
    await service.start()
    server = deps.createServer({ service, token, port: listenPort })
    const bound = await server.listen(listenPort)
    stdout.write(`gui-kit listening on ${bound.url}\n`)
  } catch (error) {
    try {
      await server?.close()
    } catch {
      // Ignore a listener that never opened.
    }
    try {
      service?.dispose()
    } catch {
      // Ignore.
    }
    stderr.write(`gui-kit serve: ${error.message}\n`)
    return 1
  }
  return waitForShutdown(server, service)
}

/**
 * Dispatch one CLI invocation. Returns the process exit code.
 *
 * Public so tests can drive the pure commands without spawning a child; the
 * long-running `serve`/`mcp` commands are also covered by child-process tests.
 *
 * @param {string[]} argv `process.argv.slice(2)`
 * @param {{
 *   env?: object,
 *   stdin?: AsyncIterable<string | Buffer> | string,
 *   stdout?: { write(chunk: string): unknown },
 *   stderr?: { write(chunk: string): unknown },
 *   fetch?: typeof fetch,
 *   deps?: object,
 * }} [io]
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const {
    env = process.env,
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    fetch = globalThis.fetch,
    deps = DEFAULT_DEPS,
  } = io

  if (!Array.isArray(argv) || argv.length === 0) return usageError(stderr, 'missing command')

  const [command, ...rest] = argv
  try {
    switch (command) {
      case '--help':
      case '-h':
      case 'help':
        stdout.write(USAGE)
        return 0
      case 'call':
        return await runCall(rest, { env, stdout, stderr, fetch })
      case 'targets':
        return await runTargets(rest, { env, stdout, stderr, fetch })
      case 'lease': {
        const [sub, ...tail] = rest
        if (sub === 'create') return await runLeaseCreate(tail, { env, stdout, stderr, fetch })
        if (sub === 'revoke') return await runLeaseRevoke(tail, { env, stdout, stderr, fetch })
        return usageError(stderr, 'lease expects "create" or "revoke"')
      }
      case 'config': {
        if (rest[0] === 'show') return await runConfigShow(rest, { env, stdout, stderr })
        return usageError(stderr, 'config expects "show"')
      }
      case 'doctor':
        return await runDoctor(rest, { env, stdout, fetch })
      case 'mcp':
        return await runMcp(rest, { env, stdin, stdout, stderr, fetch })
      case 'serve':
        return await runServe(rest, { env, stdout, stderr }, deps)
      default:
        return usageError(stderr, `unknown command: ${command}`)
    }
  } catch (error) {
    // Last resort: never leak a stack trace or a bare rejection to the user.
    // Long-running shells keep stdout for their protocol, so report on stderr.
    if (command === 'serve' || command === 'mcp') {
      const code = typeof error?.code === 'string' ? error.code : 'INTERNAL'
      stderr.write(`gui-kit: ${code}: ${String(error?.message ?? error)}\n`)
    } else {
      writeFailure(stdout, error, 'INTERNAL')
    }
    return 1
  }
}

/**
 * True when this module is the entrypoint. Must follow symlinks: package
 * managers install `<pkg>/bin/gui-kit.mjs` behind a symlink such as
 * `node_modules/.bin/gui-kit`, and a plain `resolve()` comparison would treat
 * the symlink path and the real module path as different files.
 */
function isDirectInvocation() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    const entryPath = realpathSync(entry)
    const modulePath = realpathSync(fileURLToPath(import.meta.url))
    return process.platform === 'win32'
      ? entryPath.toLowerCase() === modulePath.toLowerCase()
      : entryPath === modulePath
  } catch {
    return false
  }
}

if (isDirectInvocation()) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      process.stderr.write(`gui-kit: ${String(error?.message ?? error)}\n`)
      process.exitCode = 1
    },
  )
}
