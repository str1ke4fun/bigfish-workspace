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
 *   - driver starts are single-flight, so two simultaneous first leases cannot
 *     spawn two children or null each other's winner;
 *   - a child exit invalidates every live lease immediately (fail closed) via
 *     the driver's `onExit` callback;
 *   - a merely disconnected driver (`DRIVER_NOT_CONNECTED`) is reported as a
 *     retryable 503 without destroying healthy leases;
 *   - lease revocation/expiry hooks release the lease's claims.
 *
 * Security: `call` re-verifies the secret on every request and never clones a
 * verified lease — budget counters are symbol-keyed state attached to it.
 * Every call writes one content-free audit entry.
 */

import { createAudit } from './audit.js'
import { forgetCapturesForLease } from './captures.js'
import { createCapabilities, isObserveForbiddenCapability } from './capabilities.js'
import { createClaims } from './claims.js'
import { createPaths, loadConfig, resolveDriverExe } from './config.js'
import { createDriver } from './driver.js'
import { GuiError } from './errors.js'
import { createFrames } from './frames.js'
import { createLeaseStore } from './lease.js'
import { createMedia } from './media.js'
import { targetKey } from './targets.js'
import { createVisualStore } from './visual.js'
import { takeWebTargetsForLease } from './web.js'
import { releaseOwned, takeRecordingOwner } from './workspace.js'

const DRIVER_FAILURES = new Set(['DRIVER_EXIT', 'DRIVER_TOOLS_MISSING'])

/** Frame media accumulates on disk; sweep once an hour unless configured. */
const DEFAULT_MEDIA_SWEEP_MS = 3_600_000
const DEFAULT_RETENTION_HOURS = 24

function messageOf(error) {
  return String(error?.message ?? error).slice(0, 200)
}

/** Copy caller config so `setDriver` never mutates an object we do not own. */
function cloneConfig(config) {
  return {
    ...config,
    driver: { ...(config.driver && typeof config.driver === 'object' ? config.driver : {}) },
  }
}

/** Content-free target summary: the stable target key, or null. */
function targetSummary(target) {
  if (!target || typeof target !== 'object') return null
  try {
    return targetKey(target)
  } catch {
    return null
  }
}

/**
 * Create the long-lived gui-kit service.
 *
 * @param {{
 *   root?: string,
 *   config?: object,
 *   now?: () => number,
 *   driverFactory?: (options: { exe: string, onExit?: Function }) => object,
 *   framesFactory?: (options: { driver: object, media: object, now: () => number }) => object,
 *   setInterval?: (fn: () => void, ms: number) => unknown,
 *   clearInterval?: (id: unknown) => void,
 *   mediaSweepIntervalMs?: number,
 *   log?: (message: string) => void,
 * }} [options]
 *   `driverFactory` defaults to `createDriver` and receives `{ exe, onExit }`.
 *   `framesFactory` defaults to `createFrames`; the service keeps the instance
 *   so lease end can stop its streams and driver teardown can dispose it.
 *   The media sweep runs on `start()` and every `mediaSweepIntervalMs`
 *   (default one hour) using `config.media.retentionHours`; its timer is
 *   unref'd and cleared on dispose. Injected timers keep tests deterministic.
 * @returns {{
 *   start(): Promise<object>,
 *   call(name: string, args: object, secret: string): Promise<unknown>,
 *   mintLease(spec?: object): Promise<{ lease: object, secret: string }>,
 *   revokeLease(id: string): boolean,
 *   setDriver(exe: string): { exe: string },
 *   setBoundPort(port: number): void,
 *   verify(secret: string): object | null,
 *   mediaPath(id: string): string,
 *   status(): object,
 *   visual(): { targets: object[], lastAction: object|null, candidates: object[], leases: object[] },
 *   dispose(): void,
 * }}
 */
export function createService({
  root,
  config,
  now = Date.now,
  driverFactory = createDriver,
  framesFactory = createFrames,
  setInterval: setIntervalFn,
  clearInterval: clearIntervalFn,
  mediaSweepIntervalMs = DEFAULT_MEDIA_SWEEP_MS,
  log = () => {},
} = {}) {
  if (typeof now !== 'function') throw new TypeError('service now must be a function')
  if (typeof driverFactory !== 'function') throw new TypeError('driverFactory must be a function')
  if (typeof framesFactory !== 'function') throw new TypeError('framesFactory must be a function')
  if (!Number.isFinite(mediaSweepIntervalMs) || mediaSweepIntervalMs <= 0) {
    throw new TypeError('mediaSweepIntervalMs must be a positive number')
  }
  if (typeof log !== 'function') throw new TypeError('service log must be a function')

  const settings = config === undefined ? loadConfig(root) : cloneConfig(config)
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
  const visualStore = createVisualStore({ now })
  const startTimer = typeof setIntervalFn === 'function' ? setIntervalFn : globalThis.setInterval
  const stopTimer = typeof clearIntervalFn === 'function' ? clearIntervalFn : globalThis.clearInterval

  let driver = null
  let capabilities = null
  let frames = null
  let sweepTimer = null
  let starting = null
  let driverExe = resolveDriverExe({ config: settings })
  let boundPort = null
  let disposed = false

  /**
   * Stop a recording owned by this lease. Lease hooks are synchronous, so the
   * driver call is fire-and-forget; the owner is cleared immediately so a later
   * lease can start a new recording. Connection teardown also stops recording,
   * so a failure here is not fatal.
   */
  function stopRecordingForLease(leaseId) {
    const owner = takeRecordingOwner(leaseId)
    if (!owner) return
    const active = driver
    if (!active || typeof active.call !== 'function') return
    try {
      const args = owner.label ? { session: owner.label } : {}
      const pending = active.call('stop_recording', args)
      if (pending && typeof pending.catch === 'function') pending.catch(() => {})
    } catch {
      // Best effort; the child/browser connection teardown handles recording.
    }
  }

  /**
   * Drop this lease's browser bindings and end each driver session they used.
   * Driver 0.55.0 requires an explicit session for browser operations; ending
   * it keeps an `isolated_new` browser from outliving its lease. The profile
   * itself persists (`isolated_named` reuse is intentional). Fire-and-forget:
   * lease hooks are synchronous and connection teardown also ends sessions.
   */
  function endBrowserSessionsForLease(leaseId) {
    const { sessions } = takeWebTargetsForLease(leaseId)
    if (sessions.length === 0) return
    const active = driver
    if (!active || typeof active.call !== 'function') return
    for (const session of sessions) {
      try {
        const pending = active.call('end_session', { session })
        if (pending && typeof pending.catch === 'function') pending.catch(() => {})
      } catch {
        // Best effort; never break lease revocation.
      }
    }
  }

  /** Stop every frame stream owned by this lease (idempotent, best effort). */
  function stopFramesForLease(leaseId) {
    if (!frames || typeof frames.stopAllForLease !== 'function') return
    try {
      frames.stopAllForLease(leaseId)
    } catch {
      // Frame cleanup must never break lease revocation.
    }
  }

  /** Dispose the frame manager before its driver goes away. */
  function disposeFrames() {
    const current = frames
    frames = null
    if (!current) return
    try {
      current.dispose?.()
    } catch {
      // Disposal is best effort; the driver is being torn down anyway.
    }
  }

  /** Configured disk retention, falling back to the built-in default. */
  function retentionHours() {
    const value = settings.media?.retentionHours
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? value
      : DEFAULT_RETENTION_HOURS
  }

  /** Sweep old frame images; the ring buffer bounds metadata, not disk. */
  function sweepMedia() {
    try {
      const pending = media.sweep(retentionHours())
      if (pending && typeof pending.catch === 'function') {
        pending.catch((error) => log(`[media] retention sweep failed: ${messageOf(error)}`))
      }
    } catch (error) {
      log(`[media] retention sweep failed: ${messageOf(error)}`)
    }
  }

  /** Sweep once at start, then hourly on an unref'd timer. */
  function startMediaSweep() {
    if (sweepTimer !== null) return
    sweepMedia()
    sweepTimer = startTimer(sweepMedia, mediaSweepIntervalMs)
    if (sweepTimer && typeof sweepTimer.unref === 'function') sweepTimer.unref()
  }

  function stopMediaSweep() {
    if (sweepTimer === null) return
    const timer = sweepTimer
    sweepTimer = null
    try {
      stopTimer(timer)
    } catch {
      // Timer teardown is best effort.
    }
  }

  /** A lease ended: drop its claims, ownership, frames and stop an idle driver. */
  function onLeaseEnd(lease) {
    try {
      claims.releaseAll(lease.id)
    } catch {
      // Claims already gone or a custom store failed; never break the lease.
    }
    try {
      releaseOwned(lease.id)
    } catch {
      // Ownership cleanup is best effort; it must never break revocation.
    }
    try {
      stopRecordingForLease(lease.id)
    } catch {
      // Recording cleanup is best effort; it must never break revocation.
    }
    // Browser sessions and tab bindings must not outlive the authorization.
    try {
      endBrowserSessionsForLease(lease.id)
    } catch {
      // Session/registry cleanup is best effort.
    }
    try {
      forgetCapturesForLease(lease.id)
    } catch {
      // Capture cleanup is best effort.
    }
    // Input borders are claim/lease-governed; a dead lease must not leave one.
    try {
      visualStore.forgetLease(lease.id)
    } catch {
      // Visual cleanup is best effort.
    }
    stopFramesForLease(lease.id)
    maybeStopDriver()
  }

  /** Stop an idle driver and clear the handle so `status().driver` is null. */
  function maybeStopDriver() {
    if (!driver) return
    let active
    try {
      active = leases.status().active
    } catch {
      return
    }
    if (active > 0) return
    const stopping = driver
    driver = null
    capabilities = null
    disposeFrames()
    try {
      stopping.dispose()
    } catch {
      // Disposal is best effort; the child is already unreachable.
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
    const current = driver
    driver = null
    capabilities = null
    disposeFrames()
    if (current) {
      try {
        current.dispose()
      } catch {
        // Ignore disposal errors.
      }
    }
  }

  /** One content-free call audit entry (spec §7.5). */
  function auditCall(entry) {
    try {
      const pending = audit.write(entry)
      if (pending && typeof pending.then === 'function') pending.then(undefined, () => {})
    } catch {
      // Audit failure never affects the call result.
    }
  }

  /**
   * Create and start a fresh child. Runs under `ensureDriver`'s single-flight.
   */
  async function startDriver() {
    // A disconnected handle is dead weight (normal stop or setDriver); make
    // sure it and its frame streams are disposed before its replacement is
    // created.
    if (driver) {
      const stale = driver
      driver = null
      capabilities = null
      disposeFrames()
      try {
        stale.dispose()
      } catch {
        // Ignore.
      }
    }

    let created = null
    const handleExit = () => {
      // Only an installed child may invalidate leases; a pre-install exit is
      // surfaced through `start()` itself.
      if (created && driver === created) invalidateLeases('driver-failure')
    }

    try {
      created = driverFactory({ exe: driverExe, onExit: handleExit })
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
      if (driver === created) {
        driver = null
        capabilities = null
      }
      if (error instanceof GuiError) throw error
      throw new GuiError('DRIVER_EXIT', `driver failed to start: ${messageOf(error)}`, {
        cause: error,
      })
    }

    // The service may have been disposed, or the only lease may have been
    // revoked/expired, while the child was starting. Never install a driver
    // nobody owns.
    if (disposed) {
      try {
        created.dispose?.()
      } catch {
        // Ignore.
      }
      throw new GuiError('DRIVER_EXIT', 'service is disposed')
    }
    if (!created.status().connected) {
      try {
        created.dispose?.()
      } catch {
        // Ignore.
      }
      throw new GuiError('DRIVER_EXIT', 'driver did not report a connected state')
    }

    let active = 0
    try {
      active = leases.status().active
    } catch {
      active = 0
    }
    if (active === 0) {
      try {
        created.dispose?.()
      } catch {
        // Ignore.
      }
      throw new GuiError('LEASE_REQUIRED', 'no active lease requires a driver')
    }

    driver = created
    try {
      frames = framesFactory({ driver: created, media, now })
    } catch (error) {
      driver = null
      try {
        created.dispose?.()
      } catch {
        // Ignore.
      }
      throw new GuiError('INTERNAL', `frames factory failed: ${messageOf(error)}`, {
        cause: error,
      })
    }
    capabilities = createCapabilities({
      driver,
      media,
      leases,
      claims,
      now,
      audit,
      frames,
      visual: visualStore,
    })
    return driver
  }

  /** Start the driver once, even when several first leases arrive together. */
  function ensureDriver() {
    if (disposed) return Promise.reject(new GuiError('DRIVER_EXIT', 'service is disposed'))
    if (driver && driver.status().connected) return Promise.resolve(driver)
    if (starting) return starting

    const attempt = startDriver()
    starting = attempt
    const clear = () => {
      if (starting === attempt) starting = null
    }
    attempt.then(clear, clear)
    return attempt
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

  /** Record the port the HTTP server actually bound. */
  function setBoundPort(port) {
    if (Number.isInteger(port) && port > 0) boundPort = port
  }

  /** Map a lease that ended during start to the right failure code. */
  function endedLeaseError(leaseId) {
    let current = null
    try {
      current = leases.get(leaseId)
    } catch {
      current = null
    }
    if (!current) return new GuiError('LEASE_REQUIRED', 'lease ended while the driver was starting')
    if (current.revokedReason === 'expired') {
      return new GuiError('LEASE_EXPIRED', 'lease expired while the driver was starting')
    }
    if (current.revokedReason) {
      return new GuiError('LEASE_REQUIRED', 'lease was revoked while the driver was starting')
    }
    return null
  }

  /**
   * Create a lease and make sure its driver is up before the secret is used.
   *
   * The returned promise also carries `lease`/`secret` properties so callers
   * that destructure synchronously still get the public lease; the driver
   * itself is only guaranteed after awaiting.
   */
  function mintLease(spec) {
    if (disposed) return Promise.reject(new GuiError('DRIVER_EXIT', 'service is disposed'))

    let created
    try {
      created = leases.create(spec)
    } catch (error) {
      return Promise.reject(error)
    }

    const run = (async () => {
      try {
        await ensureDriver()
      } catch (error) {
        if (disposed) throw new GuiError('DRIVER_EXIT', 'service is disposed')
        const ended = endedLeaseError(created.lease.id)
        try {
          leases.revoke(created.lease.id, 'driver-unavailable')
        } catch {
          // Ignore: the lease is already unusable.
        }
        throw ended ?? error
      }

      // The lease may have been revoked/expired while the driver was starting
      // alongside other live leases.
      const ended = endedLeaseError(created.lease.id)
      if (ended) throw ended
      return created
    })()

    Object.defineProperties(run, {
      lease: { value: created.lease, enumerable: true },
      secret: { value: created.secret, enumerable: true },
    })
    return run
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

    const capability = capabilities?.get(name)
    if (!capability) {
      // Without an installed driver we cannot know the registry; report the
      // retryable gap instead of destroying healthy leases.
      if (!capabilities) {
        throw new GuiError('DRIVER_NOT_CONNECTED', 'driver is not connected', {
          retryable: true,
        })
      }
      throw new GuiError('UNKNOWN_CAPABILITY', `unknown capability: ${name}`)
    }
    if (lease.mode === 'observe' && isObserveForbiddenCapability(name)) {
      throw new GuiError(
        'MODE_DENIED',
        'observe leases are read-only: no input or mutating capabilities',
      )
    }

    const activeDriver = driver
    if (!activeDriver || !activeDriver.status().connected) {
      throw new GuiError('DRIVER_NOT_CONNECTED', 'driver is not connected', {
        retryable: true,
      })
    }

    const startedAt = safeNow()
    let ok = false
    let code
    try {
      const result = await capability(args ?? {}, lease)
      ok = true
      return result
    } catch (error) {
      code = error instanceof GuiError ? error.code : 'INTERNAL'
      // A real child death invalidates leases. Guard against a stale action
      // reporting on a driver that has already been replaced.
      if (
        driver === activeDriver
        && error instanceof GuiError
        && DRIVER_FAILURES.has(error.code)
      ) {
        invalidateLeases('driver-failure')
      }
      throw error
    } finally {
      auditCall({
        kind: 'call',
        name,
        leaseId: lease.id,
        target: targetSummary(args?.target),
        ok,
        code,
        ms: Math.max(0, safeNow() - startedAt),
      })
    }
  }

  /** Clock read used for audit timing; never let a broken clock break a call. */
  function safeNow() {
    try {
      const value = Number(now())
      return Number.isFinite(value) ? value : 0
    } catch {
      return 0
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
    try {
      // Covers an already-ended lease whose revoke hook did not run.
      releaseOwned(id)
    } catch {
      // Never break the control call.
    }
    try {
      stopRecordingForLease(id)
    } catch {
      // Never break the control call.
    }
    // The revoke hook above stops frames too. This covers an already-ended
    // lease whose hook did not run (idempotent either way).
    if (!revoked) stopFramesForLease(id)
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
    settings.driver.exe = trimmed

    // The configured binary changed; stop the old child. Live leases get a
    // retryable DRIVER_NOT_CONNECTED on their next call.
    if (driver) {
      const stale = driver
      driver = null
      capabilities = null
      disposeFrames()
      try {
        stale.dispose()
      } catch {
        // Ignore.
      }
    }
    return { exe: trimmed }
  }

  /** Start the service handle. The driver itself starts on the first lease. */
  async function start() {
    if (disposed) throw new GuiError('DRIVER_EXIT', 'service is disposed')
    startMediaSweep()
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
      port: boundPort ?? settings.port ?? 8791,
      driver: driver ? driver.status() : null,
      leases: { active: leaseStatus.active, total: leaseStatus.total },
      claims: claims.list().length,
      frames: frames && typeof frames.list === 'function' ? frames.list().length : 0,
    }
  }

  /**
   * Read-only visual state for the desk overlay and dsh-fish (overlay §5.1).
   * Content-light: window identity, redacted titles, bounds, modes and the last
   * action point. Never includes lease secrets, element values or input text.
   */
  function visual() {
    // List leases first: this sweeps expired leases and runs their end hooks
    // before we read claims or visual state. Claims are then the authority for
    // input borders, so a released/expired claim drops the input target.
    const active = leases
      .list()
      .filter((lease) => !lease.revokedReason)
      .map((lease) => ({
        id: lease.id,
        mode: lease.mode,
        remainingMs: Math.max(0, lease.expiresAt - safeNow()),
      }))
    const claimedKeys = new Set(
      claims
        .list()
        // Advisory observe claims must not keep a solid input border alive.
        .filter((claim) => claim.mode !== 'observe')
        .map((claim) => claim.key),
    )
    const snapshot = visualStore.snapshot({ claimedKeys })
    return {
      targets: snapshot.targets,
      lastAction: snapshot.lastAction,
      candidates: snapshot.candidates,
      display: snapshot.display,
      leases: active,
    }
  }

  /** Stop everything and make further calls fail closed. */
  function dispose() {
    if (disposed) return
    disposed = true
    stopMediaSweep()
    const current = driver
    // Stop recordings and end browser sessions while the driver connection is
    // still alive. The calls are fire-and-forget; connection teardown also
    // stops recording and ends sessions.
    try {
      for (const lease of leases.list()) {
        stopRecordingForLease(lease.id)
        endBrowserSessionsForLease(lease.id)
      }
    } catch {
      // Shutdown cleanup is best effort.
    }
    driver = null
    capabilities = null
    disposeFrames()
    if (current) {
      try {
        current.dispose()
      } catch {
        // Ignore.
      }
    }
    // The lease store does not run revocation hooks on dispose; release each
    // lease's workspace ownership and registry entries here so module maps do
    // not leak.
    try {
      for (const lease of leases.list()) {
        releaseOwned(lease.id)
        forgetCapturesForLease(lease.id)
      }
    } catch {
      // Shutdown cleanup is best effort.
    }
    leases.dispose()
  }

  return {
    start,
    call,
    mintLease,
    revokeLease,
    setDriver,
    setBoundPort,
    verify,
    mediaPath,
    status,
    visual,
    dispose,
  }
}
