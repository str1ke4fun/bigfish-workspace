/**
 * service.js —— capability orchestration (spec §7).
 *
 * The service owns the single driver child, the lease store, target claims and
 * the media store. It is deliberately transport-free: `server.js` maps HTTP
 * onto `call`/`mintLease`/`revokeLease`, and `mcp.js` will do the same later.
 *
 * Lifecycle:
 *   - the driver starts lazily on the first lease and stops when the last
 *     active lease is revoked or expires;
 *   - a driver failure invalidates every live lease and clears the driver
 *     (fail closed) so no lease outlives its driver;
 *   - lease revocation/expiry hooks release the lease's claims.
 *
 * Security: `call` re-verifies the secret on every request and never clones a
 * verified lease — budget counters are symbol-keyed state attached to it.
 */

import { createAudit } from './audit.js'
import { createCapabilities, isInputCapability } from './capabilities.js'
import { createClaims } from './claims.js'
import { createPaths, loadConfig, resolveDriverExe } from './config.js'
import { createDriver } from './driver.js'
import { GuiError } from './errors.js'
import { createLeaseStore } from './lease.js'
import { createMedia } from './media.js'

const DRIVER_FAILURES = new Set([
  'DRIVER_EXIT',
  'DRIVER_NOT_FOUND',
  'DRIVER_NOT_CONNECTED',
  'DRIVER_TOOLS_MISSING',
])

function driverFailure(error) {
  return error instanceof GuiError && DRIVER_FAILURES.has(error.code)
}

function messageOf(error) {
  return String(error?.message ?? error).slice(0, 200)
}

/**
 * Create the long-lived gui-kit service.
 *
 * @param {{
 *   root?: string,
 *   config?: object,
 *   now?: () => number,
 *   driverFactory?: (options: { exe: string }) => object,
 *   log?: (message: string) => void,
 * }} [options]
 *   `driverFactory` defaults to `createDriver` and receives `{ exe }`.
 * @returns {{
 *   start(): Promise<object>,
 *   call(name: string, args: object, secret: string): Promise<unknown>,
 *   mintLease(spec?: object): Promise<{ lease: object, secret: string }>,
 *   revokeLease(id: string): boolean,
 *   setDriver(exe: string): { exe: string },
 *   verify(secret: string): object | null,
 *   mediaPath(id: string): string,
 *   status(): object,
 *   dispose(): void,
 * }}
 */
export function createService({
  root,
  config,
  now = Date.now,
  driverFactory = createDriver,
  log = () => {},
} = {}) {
  if (typeof now !== 'function') throw new TypeError('service now must be a function')
  if (typeof driverFactory !== 'function') throw new TypeError('driverFactory must be a function')
  if (typeof log !== 'function') throw new TypeError('service log must be a function')

  const settings = config === undefined ? loadConfig(root) : config
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new TypeError('service config must be an object')
  }

  const paths = createPaths(root)
  const audit = createAudit({ root, now, log })
  const leases = createLeaseStore({
    now,
    audit,
    onRevoke: (lease) => onLeaseEnd(lease),
    onExpire: (lease) => onLeaseEnd(lease),
  })
  const claims = createClaims({ now, audit })
  const media = createMedia({ root: paths.mediaDir, now })

  let driver = null
  let capabilities = null
  let driverExe = resolveDriverExe({ config: settings })
  let disposed = false

  /** A lease ended: drop its claims and stop the driver if it is now idle. */
  function onLeaseEnd(lease) {
    try {
      claims.releaseAll(lease.id)
    } catch {
      // Claims already gone or a custom store failed; never break the lease.
    }
    maybeStopDriver()
  }

  function maybeStopDriver() {
    if (!driver) return
    let active
    try {
      active = leases.status().active
    } catch {
      return
    }
    if (active > 0) return
    try {
      driver.dispose()
    } catch {
      // Disposal is best effort; the handle is replaced on the next start.
    }
  }

  /** Stop the driver and fail every live lease closed. */
  function invalidateLeases(reason) {
    let live = []
    try {
      live = leases.list().filter((lease) => !lease.revokedReason)
    } catch {
      live = []
    }
    for (const lease of live) {
      try {
        leases.revoke(lease.id, reason)
      } catch {
        // Keep invalidating the rest.
      }
    }
    if (driver) {
      try {
        driver.dispose()
      } catch {
        // Ignore disposal errors.
      }
    }
    driver = null
    capabilities = null
  }

  /** Start the driver if it is not connected and rebuild the capability map. */
  async function ensureDriver() {
    if (disposed) throw new GuiError('DRIVER_EXIT', 'service is disposed')
    if (driver && driver.status().connected) return driver

    let created
    try {
      created = driverFactory({ exe: driverExe })
    } catch (error) {
      throw new GuiError('DRIVER_NOT_FOUND', `driver factory failed: ${messageOf(error)}`, {
        cause: error,
      })
    }
    if (!created || typeof created.start !== 'function') {
      throw new GuiError('DRIVER_NOT_FOUND', 'driver factory returned no driver')
    }

    try {
      await created.start()
    } catch (error) {
      try {
        created.dispose?.()
      } catch {
        // Ignore.
      }
      driver = null
      capabilities = null
      if (error instanceof GuiError) throw error
      throw new GuiError('DRIVER_EXIT', `driver failed to start: ${messageOf(error)}`, {
        cause: error,
      })
    }

    if (!created.status().connected) {
      try {
        created.dispose?.()
      } catch {
        // Ignore.
      }
      driver = null
      capabilities = null
      throw new GuiError('DRIVER_EXIT', 'driver did not report a connected state')
    }

    driver = created
    capabilities = createCapabilities({ driver, media, leases, claims, now })
    return driver
  }

  /**
   * Verify a secret against the live lease table.
   * @param {string} secret
   */
  function verify(secret) {
    return leases.verify(secret)
  }

  /** Resolve a media id to an absolute path (path traversal is refused). */
  function mediaPath(id) {
    return media.resolve(id)
  }

  /** Create a lease and make sure its driver is up before the secret is used. */
  async function mintLease(spec) {
    if (disposed) throw new GuiError('DRIVER_EXIT', 'service is disposed')
    const created = leases.create(spec)
    try {
      await ensureDriver()
    } catch (error) {
      try {
        leases.revoke(created.lease.id, 'driver-unavailable')
      } catch {
        // Ignore: the lease is already unusable.
      }
      throw error
    }
    return created
  }

  /**
   * Execute one capability for a verified lease.
   * @param {string} name
   * @param {object} [args]
   * @param {string} secret Lease secret sent by the caller.
   */
  async function call(name, args, secret) {
    // Never trust a cached lease: the secret is the only authority here.
    const lease = leases.verify(secret)
    if (!lease) throw new GuiError('LEASE_REQUIRED', 'a valid lease secret is required')

    if (typeof name !== 'string' || !name.trim()) {
      throw new GuiError('BAD_ARGS', 'capability name must be a non-empty string')
    }

    if (!capabilities) {
      invalidateLeases('driver-unavailable')
      throw new GuiError('DRIVER_NOT_CONNECTED', 'driver is not connected')
    }
    const capability = capabilities.get(name)
    if (!capability) {
      throw new GuiError('UNKNOWN_CAPABILITY', `unknown capability: ${name}`)
    }
    if (lease.mode === 'observe' && isInputCapability(name)) {
      throw new GuiError('MODE_DENIED', 'observe leases cannot call input capabilities')
    }
    if (!driver || !driver.status().connected) {
      invalidateLeases('driver-unavailable')
      throw new GuiError('DRIVER_NOT_CONNECTED', 'driver is not connected')
    }

    try {
      return await capability(args ?? {}, lease)
    } catch (error) {
      if (driverFailure(error)) invalidateLeases('driver-failure')
      throw error
    }
  }

  /** Revoke one lease, release its claims and stop an idle driver. */
  function revokeLease(id) {
    const revoked = leases.revoke(id)
    try {
      claims.releaseAll(id)
    } catch {
      // The revoke hook already tried; never break the control call.
    }
    maybeStopDriver()
    return revoked
  }

  /** Store the driver executable reported by the desktop pet. */
  function setDriver(exe) {
    if (typeof exe !== 'string' || !exe.trim()) {
      throw new GuiError('BAD_ARGS', 'driver exe must be a non-empty string')
    }
    const trimmed = exe.trim()
    if (!/\.exe$/i.test(trimmed)) {
      throw new GuiError('BAD_ARGS', 'driver exe must end with .exe')
    }
    if (trimmed === driverExe) return { exe: trimmed }

    driverExe = trimmed
    if (settings.driver && typeof settings.driver === 'object') {
      settings.driver.exe = trimmed
    } else {
      settings.driver = { exe: trimmed }
    }

    // The configured binary changed; stop the old child. Live leases fail
    // closed on their next call rather than silently running the old driver.
    if (driver) {
      try {
        driver.dispose()
      } catch {
        // Ignore.
      }
      driver = null
      capabilities = null
    }
    return { exe: trimmed }
  }

  /** Start the service handle. The driver itself starts on the first lease. */
  async function start() {
    if (disposed) throw new GuiError('DRIVER_EXIT', 'service is disposed')
    return status()
  }

  /**
   * Content-free operational snapshot: counts and driver identity, never
   * lease secrets, claim details or captured content.
   */
  function status() {
    const leaseStatus = leases.status()
    return {
      ok: true,
      port: settings.port ?? 8791,
      driver: driver ? driver.status() : null,
      leases: { active: leaseStatus.active, total: leaseStatus.total },
      claims: claims.list().length,
    }
  }

  /** Stop everything and make further calls fail closed. */
  function dispose() {
    if (disposed) return
    disposed = true
    if (driver) {
      try {
        driver.dispose()
      } catch {
        // Ignore.
      }
    }
    driver = null
    capabilities = null
    leases.dispose()
  }

  return {
    start,
    call,
    mintLease,
    revokeLease,
    setDriver,
    verify,
    mediaPath,
    status,
    dispose,
  }
}
