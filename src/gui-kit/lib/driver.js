/**
 * driver.js —— cua-driver MCP stdio lifecycle and tool ceiling (gui-kit).
 *
 * One driver child process speaks newline-delimited JSON-RPC over stdio. This
 * layer owns three things and nothing else:
 *
 *   - spawn/initialize a `cua-driver.exe mcp --direct` child with a scrubbed
 *     environment and telemetry disabled;
 *   - refuse any tool name outside `DRIVER_TOOLS`, so later modules cannot
 *     reach the driver's larger surface even by mistake;
 *   - fail closed: a child exit or `dispose()` rejects everything in flight and
 *     makes `status().connected` false.
 *
 * Callers inject `createClient` so tests use the fake driver without spawning
 * Windows binaries; the default is the real stdio client.
 */

import { spawn as nodeSpawn } from 'node:child_process'
import { dirname } from 'node:path'

import { GuiError } from './errors.js'
import { createMcpStdioClient } from './mcp-stdio.js'

/**
 * The only tool names this layer may send. Anything else is rejected before it
 * reaches the driver (spec §12: do not forward the driver's 62 tools).
 */
export const DRIVER_TOOLS = new Set([
  'list_windows',
  'get_window_state',
  'click',
  'type_text',
  'press_key',
  'scroll',
  'drag',
  'launch_app',
  'set_window_frame',
  'get_desktop_state',
  'invoke_menu',
  'set_value',
  'verify_state',
  'start_session',
  'end_session',
  'start_recording',
  'stop_recording',
  'bring_to_front',
  'browser_prepare',
  'get_browser_state',
  'browser_navigate',
  'browser_click',
  'browser_type',
  'browser_select',
  'browser_set_input_files',
  'browser_download',
  'browser_dialog',
])

/** Tools the v1 driver must expose before `start()` reports success. */
const REQUIRED_TOOLS = Object.freeze([
  'list_windows',
  'get_window_state',
  'click',
  'type_text',
  'press_key',
])

/**
 * Drop environment variables that can carry credentials and every `DSH_*`
 * variable. Windows/interop variables (PATH, SYSTEMROOT, …) survive.
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, string | undefined>}
 */
export function scrubEnv(env = process.env) {
  const out = {}
  for (const [key, value] of Object.entries(env ?? {})) {
    if (/KEY|PASSWORD|SECRET|TOKEN|COOKIE|CREDENTIAL/i.test(key)) continue
    if (/^DSH_/i.test(key)) continue
    out[key] = value
  }
  return out
}

/**
 * Create the driver lifecycle handle.
 *
 * @param {object} [options]
 * @param {string} [options.exe] Absolute path to `cua-driver.exe`.
 * @param {Record<string, string | undefined>} [options.env] Base environment (defaults to `process.env`).
 * @param {Function} [options.spawn] `child_process.spawn`-compatible (used for telemetry disable).
 * @param {Function} [options.createClient] Factory matching `createMcpStdioClient`.
 * @param {Function} [options.log] Diagnostic sink.
 * @param {Function} [options.now] Clock used to time the successful start log.
 * @param {(error?: unknown) => void} [options.onExit] Called once when the
 *   child exits unexpectedly (never on a normal `dispose()`), after the handle
 *   has disconnected and rejected in-flight calls.
 */
export function createDriver({
  exe = '',
  env = process.env,
  spawn = nodeSpawn,
  createClient = createMcpStdioClient,
  log = () => {},
  now = Date.now,
  onExit,
} = {}) {
  const exePath = String(exe ?? '').trim()
  const exeDir = exePath ? dirname(exePath) : ''

  let client = null
  let pending = null
  let connected = false
  let version = ''
  let disposed = false
  let startPromise = null
  let startReject = null
  let telemetryTried = false
  const inFlight = new Set()

  function childEnv() {
    return { ...scrubEnv(env), CUA_DRIVER_TELEMETRY_ENABLED: '0' }
  }

  function status() {
    const live = Boolean(connected && client && !client.closed)
    return {
      connected: live,
      exe: exePath,
      version,
      pid: live ? Number(client?.pid) || 0 : 0,
    }
  }

  function rejectAllInFlight(error) {
    for (const entry of inFlight) entry.reject(error)
    inFlight.clear()
  }

  /** Stop both the live client and a client still being initialized. */
  function stopClient() {
    const current = client
    const waiting = pending
    client = null
    pending = null
    try { current?.dispose?.() } catch { /* ignore */ }
    if (waiting && waiting !== current) {
      try { waiting.dispose?.() } catch { /* ignore */ }
    }
  }

  function ensureAlive() {
    if (disposed) throw new GuiError('DRIVER_EXIT', 'driver is disposed')
  }

  function telemetryDisable() {
    if (telemetryTried) return
    telemetryTried = true
    if (!exePath) return
    try {
      const child = spawn(exePath, ['telemetry', 'disable'], {
        cwd: exeDir,
        env: childEnv(),
        windowsHide: true,
        stdio: 'ignore',
        detached: true,
      })
      child?.on?.('error', (err) => {
        log(`[driver] telemetry disable failed: ${String(err?.message ?? err).slice(0, 200)}`)
      })
      child?.unref?.()
    } catch (err) {
      log(`[driver] telemetry disable failed: ${String(err?.message ?? err).slice(0, 200)}`)
    }
  }

  async function doStart() {
    ensureAlive()
    if (!exePath) throw new GuiError('DRIVER_NOT_FOUND', 'driver executable is not configured')

    const startedAt = now()
    telemetryDisable()

    let created = null
    try {
      created = createClient({
        command: exePath,
        args: ['mcp', '--direct'],
        cwd: exeDir,
        env: childEnv(),
        spawn,
        windowsHide: true,
        log: (...args) => log(...args),
        onExit: (err) => {
          // Ignore exits from a client this handle has already replaced.
          if (client !== created) return
          connected = false
          const reason = String(err?.message ?? err ?? 'unknown')
          rejectAllInFlight(new GuiError('DRIVER_EXIT', `driver exited: ${reason}`, { cause: err }))
          if (typeof onExit === 'function') {
            try {
              onExit(err)
            } catch {
              // A consumer callback must not break the driver's own fail-closed
              // handling.
            }
          }
        },
      })
      pending = created

      const init = await created.initialize({ clientInfo: { name: 'gui-kit', version: '0.1.0' } })
      ensureAlive()
      const tools = await created.listTools()
      ensureAlive()
      const names = new Set(
        (Array.isArray(tools) ? tools : []).map((tool) => String(tool?.name ?? '')),
      )
      const missing = REQUIRED_TOOLS.filter((name) => !names.has(name))
      if (missing.length > 0) {
        throw new GuiError(
          'DRIVER_TOOLS_MISSING',
          `driver is missing required tools: ${missing.join(', ')}`,
        )
      }

      ensureAlive()
      pending = null
      client = created
      connected = true
      version = String(init?.serverInfo?.version ?? '')
      log(`[driver] started ${exePath} (${Math.max(0, now() - startedAt)}ms)`)
      return status()
    } catch (err) {
      connected = false
      if (client === created) client = null
      if (pending === created) pending = null
      try { created?.dispose?.() } catch { /* ignore */ }
      throw err
    }
  }

  /** Start (or reuse) the driver child. Resolves with a `status()` snapshot. */
  function start() {
    if (connected && client && !client.closed) return Promise.resolve(status())
    if (startPromise) return startPromise
    const run = new Promise((resolve, reject) => {
      startReject = reject
      doStart().then(resolve, reject)
    })
    startPromise = run.finally(() => {
      startPromise = null
      startReject = null
    })
    return startPromise
  }

  /**
   * Send one allowed tool call. Rejects with `TOOL_NOT_ALLOWED` for names
   * outside `DRIVER_TOOLS`, `DRIVER_NOT_CONNECTED` before start, and otherwise
   * passes the client's own rejection through.
   * @param {string} tool
   * @param {object} [args]
   * @param {{ timeoutMs?: number }} [options]
   */
  function call(tool, args = {}, { timeoutMs } = {}) {
    if (!DRIVER_TOOLS.has(tool)) {
      return Promise.reject(new GuiError('TOOL_NOT_ALLOWED', `tool not allowed: ${String(tool)}`))
    }
    if (!connected || !client || client.closed) {
      return Promise.reject(new GuiError('DRIVER_NOT_CONNECTED', 'driver is not connected'))
    }

    let result
    try {
      result = client.callTool(
        tool,
        args && typeof args === 'object' ? args : {},
        timeoutMs === undefined ? {} : { timeoutMs },
      )
    } catch (err) {
      return Promise.reject(err)
    }

    // Track the call so a child exit can reject it even if the injected client
    // does not surface the exit itself. Whichever settles first wins.
    return new Promise((resolve, reject) => {
      const entry = { reject }
      inFlight.add(entry)
      Promise.resolve(result).then(
        (value) => {
          inFlight.delete(entry)
          resolve(value)
        },
        (err) => {
          inFlight.delete(entry)
          reject(err)
        },
      )
    })
  }

  /** Stop the child and reject anything in flight. Idempotent. */
  function dispose() {
    if (disposed) return
    disposed = true
    connected = false
    const failure = new GuiError('DRIVER_EXIT', 'driver is disposed')
    rejectAllInFlight(failure)
    // Cancel a start() still awaiting initialize/listTools so it cannot come
    // back connected after disposal; doStart re-checks `disposed` after every
    // await and closes the pending client in its catch.
    if (startReject) {
      const reject = startReject
      startReject = null
      reject(failure)
    }
    stopClient()
  }

  return { start, call, status, dispose }
}
