/**
 * capabilities.js —— the core capability registry (spec §7.2).
 *
 * `createCapabilities(deps)` returns a Map from wire capability name to
 * `(args, lease) => Promise<result>`. The service looks up names here, so the
 * registry — not the transport — is the authority on what can be called.
 *
 * Task 10 registers the core names; later tasks append web/workspace/frames
 * names to the same map. Task 13 adds the browser binding/state names.
 *
 * Every input capability is wrapped in `withTargetLock(targetKey(target), …)`
 * so two calls for the same target never overlap: preemption changes who owns
 * the target, but it does not cancel an in-flight driver call. `act.js` still
 * acquires/releases the claim itself.
 */

import { findWindowTarget, listWindowTargets, targetKey } from './targets.js'
import { displaySnapshot, diff, find, snapshot, verify } from './observe.js'
import { createFrames } from './frames.js'
import { click, drag, invokeMenu, pressKey, scroll, setValue, typeText } from './act.js'
import { withTargetLock } from './claims.js'
import { GuiError } from './errors.js'
import { detailAllowsImage, effectiveDetail, resolveInput } from './policy.js'
import {
  bindBrowser,
  browserState,
  prepareBrowser,
  webClick,
  webDialog,
  webDownload,
  webNavigate,
  webSelect,
  webSnapshot,
  webType,
  webUpload,
} from './web.js'
import {
  close,
  focus,
  launch,
  openBrowser,
  place,
  recordStart,
  recordStop,
  sessionEnd,
  sessionStart,
} from './workspace.js'

/** Names treated as input for lease-mode gating by the service. */
const INPUT_NAMES = new Set([
  'act.click',
  'act.type',
  'act.key',
  'act.scroll',
  'act.drag',
  'act.menu',
  'act.set_value',
  // Web input only. `web.snapshot`, `web.navigate` and `web.download` are
  // observation/lifecycle names: navigation is checked at the destination and
  // download is a free lifecycle action in policy.js.
  'web.click',
  'web.type',
  'web.select',
  'web.upload',
  'web.dialog',
  // Workspace actions that mutate the desktop. `session.*` and `record.*` are
  // lifecycle operations, not input. Launch/close/browser are included here
  // even though `web.prepare` is not, because they also start/stop/re-layout
  // desktop UI; an observe lease must stay read-only.
  'workspace.launch',
  'workspace.place',
  'workspace.focus',
  'workspace.close',
  'workspace.browser',
])

/**
 * Capabilities that mutate the desktop, the page or the filesystem even
 * without typing. An `observe` lease is read-only, so these are denied too
 * (spec: observe cannot prepare/launch/place/focus/navigate/upload/download/
 * dialog/record.start). `web.bind` and read-only state stay allowed.
 */
const MUTATION_NAMES = new Set([
  'web.prepare',
  'web.navigate',
  'web.upload',
  'web.download',
  'web.dialog',
  'workspace.launch',
  'workspace.place',
  'workspace.focus',
  'workspace.close',
  'workspace.browser',
  'record.start',
  // Candidate dismissal mutates the desk/candidate set; observe is read-only.
  'targets.dismiss',
])

/**
 * True when a capability drives input and therefore cannot run under an
 * `observe` lease.
 * @param {string} name
 */
export function isInputCapability(name) {
  return INPUT_NAMES.has(name)
}

/**
 * True when a capability mutates the desktop/page/filesystem and therefore
 * cannot run under an `observe` lease.
 * @param {string} name
 */
export function isMutationCapability(name) {
  return MUTATION_NAMES.has(name)
}

/** Observe is read-only: input and mutation names are both denied. */
export function isObserveForbiddenCapability(name) {
  return INPUT_NAMES.has(name) || MUTATION_NAMES.has(name)
}

/** Titles are content: `targets.list` must not leak them below `full`. */
const HIDDEN_TITLE = '[标题已隐藏]'

function titleForDetail(title, level) {
  return level === 'full' ? String(title ?? '') : HIDDEN_TITLE
}

/**
 * Serialize input on one target key; the action acquires the claim inside.
 *
 * `leases` is re-checked *after* the lock is granted and before any claim or
 * driver call. A queued call can wait behind an earlier action long enough for
 * the control plane to revoke its lease; without this check the waiter would
 * re-acquire a claim and drive host input after revocation.
 */
function locked(target, lease, leases, now, run) {
  return withTargetLock(targetKey(target), () => {
    assertLeaseLive(lease, leases, now)
    return run()
  })
}

/** Best-effort audit write; a broken audit never affects the capability. */
function auditWrite(sink, entry) {
  if (!sink || typeof sink.write !== 'function') return
  try {
    const pending = sink.write(entry)
    if (pending && typeof pending.then === 'function') pending.then(undefined, () => {})
  } catch {
    // Audit failures are logged by the audit sink itself.
  }
}

/**
 * Failures that leave a target visibly blocked and needing a human. They are
 * written to the visual store as a short-lived `blocked` border; ordinary
 * argument errors are not.
 */
const VISUAL_BLOCKED_CODES = new Set([
  'TARGET_GONE',
  'WINDOW_MINIMIZED',
  'BACKGROUND_UNAVAILABLE',
  'PERMISSION_DENIED',
  'INPUT_DENIED',
  'DETAIL_NONE',
  'TARGET_BUSY',
])

/** Best-effort visual write: a broken visual store never affects a call. */
function recordVisualObserve(visual, result, lease, requestedDetail) {
  if (!visual || typeof visual.observe !== 'function') return
  if (!result || typeof result !== 'object' || !result.target) return
  try {
    visual.observe({
      leaseId: lease?.id,
      target: result.target,
      app: result.app,
      title: result.title,
      bounds: result.bounds,
      detail: result.detail ?? effectiveDetail(lease, result.app, requestedDetail),
      mode: 'observe',
      minimized: result.minimized,
      onScreen: result.onScreen,
    })
  } catch {
    // Visual state is advisory, never an authority.
  }
}

function recordVisualAction(visual, actionName, args, lease, meta) {
  if (!visual || typeof visual.action !== 'function') return
  if (!args || typeof args !== 'object' || !args.target) return
  try {
    visual.action({
      leaseId: lease?.id,
      target: args.target,
      action: actionName,
      point: meta?.point,
      app: meta?.app,
      title: meta?.title,
      bounds: meta?.bounds,
      detail: meta?.detail,
      minimized: meta?.minimized,
      onScreen: meta?.onScreen,
    })
  } catch {
    // Visual state is advisory, never an authority.
  }
}

function recordVisualBlocked(visual, args, lease, error) {
  if (!visual || typeof visual.observe !== 'function') return
  if (!args || typeof args !== 'object' || !args.target) return
  if (!error || !VISUAL_BLOCKED_CODES.has(error.code)) return
  try {
    visual.observe({ leaseId: lease?.id, target: args.target, mode: 'blocked' })
  } catch {
    // Visual state is advisory, never an authority.
  }
}

/** Wrap an input capability so success/failure lands in the visual store. */
function actWithVisual(visual, actionName, run) {
  return async (args = {}, lease) => {
    try {
      const result = await run(args, lease)
      recordVisualAction(visual, actionName, args, lease, result?.actionVisual)
      return result
    } catch (error) {
      recordVisualBlocked(visual, args, lease, error)
      throw error
    }
  }
}

/** Fail if the lease was revoked/expired while this action was queued. */
function assertLeaseLive(lease, leases, now) {
  if (!leases || typeof leases.get !== 'function') return
  const current = leases.get(lease?.id)
  if (!current) throw new GuiError('LEASE_REQUIRED', 'lease is no longer valid')
  if (current.revokedReason === 'expired') {
    throw new GuiError('LEASE_EXPIRED', 'lease expired while the action was queued')
  }
  if (current.revokedReason) {
    throw new GuiError('LEASE_REQUIRED', 'lease was revoked while the action was queued')
  }
  if (typeof current.expiresAt === 'number' && now() >= current.expiresAt) {
    throw new GuiError('LEASE_EXPIRED', 'lease expired while the action was queued')
  }
}

/**
 * Read a wire argument that may arrive in camelCase or snake_case. Two
 * conflicting spellings are a client bug, not a preference: fail closed
 * rather than silently choosing one.
 */
function aliasArg(args, camel, snake) {
  const hasCamel = args?.[camel] !== undefined
  const hasSnake = args?.[snake] !== undefined
  if (hasCamel && hasSnake && args[camel] !== args[snake]) {
    throw new GuiError('BAD_ARGS', `conflicting ${camel} and ${snake}`)
  }
  return hasCamel ? args[camel] : args[snake]
}

/**
 * Build the core capability map.
 *
 * @param {{
 *   driver: { call(tool: string, args?: object): Promise<unknown> },
 *   media?: { saveImage(buffer: Buffer, options?: object): Promise<object> },
 *   leases?: object,
 *   claims?: object,
 *   now?: () => number,
 *   audit?: { write(entry: object): Promise<void> | void },
 *   frames?: object,
 *   visual?: { observe(entry: object): unknown, action(entry: object): unknown },
 * }} deps
 *   `frames` is owned by the service so it can stop streams on lease end and
 *   dispose them with the driver. Standalone callers get a module-local
 *   instance.
 * @returns {Map<string, (args: object, lease: object) => Promise<unknown>>}
 */
export function createCapabilities({
  driver,
  media,
  leases,
  claims,
  now = Date.now,
  audit,
  frames,
  visual,
} = {}) {
  const map = new Map()
  const frameStreams = frames ?? createFrames({ driver, media, now })

  map.set('targets.list', async (args = {}, lease) => {
    const windows = await listWindowTargets(driver, {
      allow: lease?.apps?.allow,
      deny: lease?.apps?.deny,
      app: args.app,
      onScreen: args.onScreen,
    })
    // Titles are page/document content; only a `full` grant may see them.
    return windows.map((window) => ({
      ...window,
      title: titleForDetail(window.title, effectiveDetail(lease, window.app)),
    }))
  })

  /**
   * Persistent desk claim. `input` serializes across leases and needs the same
   * `input:allow` gate as act; `observe` is advisory and may coexist.
   * The target is resolved through the window list so a disappeared window
   * fails with TARGET_GONE and a title/detail can feed the visual overlay.
   */
  map.set('targets.claim', async (args = {}, lease) => {
    const mode = args.mode === undefined ? 'input' : args.mode
    if (mode !== 'input' && mode !== 'observe') {
      throw new GuiError('BAD_ARGS', "targets.claim mode must be 'observe' or 'input'")
    }
    if (!args.target || typeof args.target !== 'object' || args.target.kind !== 'window') {
      throw new GuiError('BAD_ARGS', 'targets.claim requires a window target')
    }
    if (!claims || typeof claims.claim !== 'function') {
      throw new GuiError('INTERNAL', 'claims store is not available')
    }

    let window
    try {
      window = await findWindowTarget(driver, args.target, lease?.apps)
    } catch (error) {
      if (error instanceof GuiError && error.code === 'CAPTURE_INVALID') {
        throw new GuiError('BAD_ARGS', error.message)
      }
      throw error
    }

    // The window list is async. The lease can be revoked/expire while this call
    // is suspended, and its end hook (releaseAll) runs before we resume. Check
    // again before inserting the persistent claim so a dead lease cannot
    // orphan one and block every other lease until restart.
    assertLeaseLive(lease, leases, now)

    if (mode === 'input' && resolveInput(lease, window.app) !== 'allow') {
      throw new GuiError('INPUT_DENIED', 'lease does not allow input for this app')
    }

    const target = { kind: 'window', pid: window.pid, windowId: window.windowId }
    const result = claims.claim({ leaseId: lease?.id, target, mode })

    // A claim is ownership even before the first action: show the border.
    try {
      visual?.observe?.({
        leaseId: lease?.id,
        target,
        app: window.app,
        title: window.title,
        bounds: window.bounds,
        detail: effectiveDetail(lease, window.app),
        mode,
        minimized: window.minimized,
        onScreen: window.onScreen,
      })
    } catch {
      // Visual state is advisory, never an authority.
    }
    return result
  })

  /** Release a persistent claim; unknown/foreign claims are idempotent no-ops. */
  map.set('targets.release', async (args = {}, lease) => {
    if (!args.target || typeof args.target !== 'object') {
      throw new GuiError('BAD_ARGS', 'targets.release requires a target')
    }
    if (!claims || typeof claims.release !== 'function') {
      throw new GuiError('INTERNAL', 'claims store is not available')
    }
    const result = claims.release({ leaseId: lease?.id, target: args.target })
    // Drop an advisory observe border immediately instead of waiting out its
    // 30s TTL. Input borders are claim-governed and swept by service.visual().
    try {
      visual?.forgetTarget?.({ leaseId: lease?.id, target: args.target, mode: 'observe' })
    } catch {
      // Visual state is advisory, never an authority.
    }
    return result
  })

  /**
   * Dismiss a candidate window; this is a visual decision, not a claim.
   * Dismissal is scoped to the calling lease: a candidate recorded by another
   * lease is reported as CANDIDATE_NOT_FOUND. Observe leases cannot call this
   * (it is a mutation name).
   */
  map.set('targets.dismiss', async (args = {}, lease) => {
    let windowId = aliasArg(args, 'windowId', 'window_id')
    if (windowId === undefined && args.target?.kind === 'window') {
      windowId = args.target.windowId
    }
    if (windowId === undefined || windowId === null || String(windowId) === '') {
      throw new GuiError('BAD_ARGS', 'targets.dismiss requires a windowId or window target')
    }
    if (!visual || typeof visual.dismiss !== 'function') {
      throw new GuiError('INTERNAL', 'visual store is not available')
    }
    const dismissed = visual.dismiss(windowId, { leaseId: lease?.id })
    if (dismissed === 0) {
      throw new GuiError(
        'CANDIDATE_NOT_FOUND',
        'candidate not found or recorded by another lease',
      )
    }
    return { ok: true, dismissed }
  })

  map.set('web.prepare', async (args = {}, lease) => prepareBrowser({
    driver,
    lease,
    mode: args.mode,
    name: args.name,
    allowLaunch: aliasArg(args, 'allowLaunch', 'allow_launch'),
  }))

  map.set('web.bind', async (args = {}, lease) => bindBrowser({
    driver,
    lease,
    pid: args.pid,
    windowId: aliasArg(args, 'windowId', 'window_id'),
  }))

  map.set('web.state', async (args = {}, lease) => browserState({
    driver,
    lease,
    media,
    target: args.target,
    screenshot: args.screenshot,
  }))

  map.set('web.snapshot', async (args = {}, lease) => {
    const result = await webSnapshot({
      driver,
      lease,
      media,
      target: args.target,
      detail: args.detail,
      screenshot: args.screenshot,
      query: args.query,
    })
    recordVisualObserve(visual, result, lease, args.detail)
    return result
  })

  map.set('web.navigate', async (args = {}, lease) => webNavigate({
    driver,
    lease,
    target: args.target,
    url: args.url,
  }))

  map.set('web.download', async (args = {}, lease) => {
    const result = await webDownload({
      driver,
      lease,
      target: args.target,
      ref: args.ref,
      directory: args.directory,
    })
    // Downloads record file names only; contents and paths never enter audit.
    auditWrite(audit, {
      kind: 'download',
      name: 'web.download',
      leaseId: lease?.id,
      files: result.files ?? [],
    })
    return result
  })

  map.set('web.click', async (args = {}, lease) => locked(args.target, lease, leases, now, () => webClick({
    driver,
    lease,
    claims,
    target: args.target,
    ref: args.ref,
    now,
  })))

  map.set('web.type', async (args = {}, lease) => locked(args.target, lease, leases, now, () => webType({
    driver,
    lease,
    claims,
    target: args.target,
    ref: args.ref,
    text: args.text,
    replace: args.replace,
    now,
  })))

  map.set('web.select', async (args = {}, lease) => locked(args.target, lease, leases, now, () => webSelect({
    driver,
    lease,
    claims,
    target: args.target,
    ref: args.ref,
    value: args.value,
    now,
  })))

  map.set('web.upload', async (args = {}, lease) => locked(args.target, lease, leases, now, () => webUpload({
    driver,
    lease,
    claims,
    target: args.target,
    ref: args.ref,
    paths: args.paths,
    now,
  })))

  map.set('web.dialog', async (args = {}, lease) => locked(args.target, lease, leases, now, () => webDialog({
    driver,
    lease,
    claims,
    target: args.target,
    action: args.action,
    now,
  })))

  map.set('workspace.launch', async (args = {}, lease) => launch({
    driver,
    lease,
    // `app` stays the lease allow/deny subject; the selector is independent so
    // a packaged app can pass app:'notepad.exe' plus its AUMID.
    app: args.app,
    name: args.name,
    aumid: args.aumid,
    bundleId: aliasArg(args, 'bundleId', 'bundle_id'),
    path: args.path,
    args: args.args,
    minimize: args.minimize,
    now,
  }))

  map.set('workspace.place', async (args = {}, lease) => locked(args.target, lease, leases, now, () => place({
    driver,
    lease,
    target: args.target,
    display: args.display,
    x: args.x,
    y: args.y,
    width: args.width,
    height: args.height,
  })))

  map.set('workspace.focus', async (args = {}, lease) => locked(args.target, lease, leases, now, () => focus({
    driver,
    lease,
    target: args.target,
  })))

  map.set('workspace.close', async (args = {}, lease) => locked(args.target, lease, leases, now, () => close({
    driver,
    lease,
    target: args.target,
  })))

  map.set('workspace.browser', async (args = {}, lease) => openBrowser({
    driver,
    lease,
    mode: args.mode,
    name: args.name,
    display: args.display,
  }))

  map.set('session.start', async (args = {}, lease) => sessionStart({
    driver,
    lease,
    label: aliasArg(args, 'label', 'session'),
    cursor: args.cursor,
  }))

  map.set('session.end', async (args = {}, lease) => sessionEnd({
    driver,
    lease,
    label: aliasArg(args, 'label', 'session'),
  }))

  map.set('record.start', async (args = {}, lease) => recordStart({
    driver,
    lease,
    directory: aliasArg(args, 'directory', 'output_dir'),
  }))

  map.set('record.stop', async (args = {}, lease) => recordStop({
    driver,
    lease,
    label: aliasArg(args, 'label', 'session'),
  }))

  map.set('observe.snapshot', async (args = {}, lease) => {
    const result = await snapshot({
      driver,
      lease,
      media,
      target: args.target,
      detail: args.detail,
      screenshot: args.screenshot,
      maxElements: args.maxElements,
      maxDimension: args.maxDimension,
      query: args.query,
    })
    recordVisualObserve(visual, result, lease, args.detail)
    return result
  })

  map.set('observe.find', async (args = {}, lease) => find({
    driver,
    lease,
    target: args.target,
    query: args.query,
  }))

  map.set('observe.diff', async (args = {}, lease) => diff({
    driver,
    lease,
    target: args.target,
    since: args.since,
  }))

  map.set('observe.verify', async (args = {}, lease) => verify({
    driver,
    lease,
    target: args.target,
    predicates: args.predicates,
  }))

  map.set('display.snapshot', async (args = {}, lease) => displaySnapshot({
    driver,
    lease,
    media,
    maxDimension: args.maxDimension,
  }))

  // Frame streams can run for a long time, so the window and its lease
  // allow/deny are resolved once *before* an interval exists. A denied app is
  // refused without ever starting a timer.
  map.set('frames.start', async (args = {}, lease) => {
    const window = await findWindowTarget(driver, args.target, lease?.apps)
    // Frames are pixels: the lease must grant an image-capable detail, and a
    // caller may only narrow that grant. `structure`/`none` never stream.
    const level = effectiveDetail(lease, window.app, args.detail)
    if (!detailAllowsImage(level)) {
      throw new GuiError('MODE_DENIED', `detail ${level} does not allow frame pixels`)
    }
    return frameStreams.start({
      target: args.target,
      fps: args.fps,
      maxDimension: args.maxDimension,
      leaseId: lease?.id,
    })
  })

  // Reads and stops are scoped to the calling lease, so a foreign frames id is
  // reported exactly like a missing one.
  map.set('frames.next', async (args = {}, lease) => frameStreams.next({
    framesId: args.framesId,
    sinceSeq: args.sinceSeq,
    leaseId: lease?.id,
  }))

  // The wire value is coerced to a string: an object like
  // `{ framesId, leaseId }` must never smuggle its own `leaseId` past the
  // calling lease's ownership check.
  map.set('frames.stop', async (args = {}, lease) => {
    const framesId = typeof args.framesId === 'string' ? args.framesId : ''
    return frameStreams.stop(framesId, lease?.id)
  })

  map.set('act.click', actWithVisual(visual, 'click', (args = {}, lease) => locked(args.target, lease, leases, now, () => click({
    driver,
    lease,
    claims,
    now,
    target: args.target,
    ref: args.ref,
    x: args.x,
    y: args.y,
    captureId: args.captureId,
    button: args.button,
    count: args.count,
    delivery: args.delivery,
  }))))

  map.set('act.type', actWithVisual(visual, 'type', (args = {}, lease) => locked(args.target, lease, leases, now, () => typeText({
    driver,
    lease,
    claims,
    now,
    target: args.target,
    ref: args.ref,
    text: args.text,
    replace: args.replace,
    delivery: args.delivery,
  }))))

  map.set('act.key', actWithVisual(visual, 'key', (args = {}, lease) => locked(args.target, lease, leases, now, () => pressKey({
    driver,
    lease,
    claims,
    now,
    target: args.target,
    key: args.key,
    modifiers: args.modifiers,
    delivery: args.delivery,
  }))))

  map.set('act.scroll', actWithVisual(visual, 'scroll', (args = {}, lease) => locked(args.target, lease, leases, now, () => scroll({
    driver,
    lease,
    claims,
    now,
    target: args.target,
    ref: args.ref,
    direction: args.direction,
    amount: args.amount,
    delivery: args.delivery,
  }))))

  map.set('act.drag', actWithVisual(visual, 'drag', (args = {}, lease) => locked(args.target, lease, leases, now, () => drag({
    driver,
    lease,
    claims,
    now,
    target: args.target,
    from: args.from,
    to: args.to,
    captureId: args.captureId,
    delivery: args.delivery,
  }))))

  map.set('act.menu', actWithVisual(visual, 'menu', (args = {}, lease) => locked(args.target, lease, leases, now, () => invokeMenu({
    driver,
    lease,
    claims,
    now,
    target: args.target,
    path: args.path,
    delivery: args.delivery,
  }))))

  map.set('act.set_value', actWithVisual(visual, 'set_value', (args = {}, lease) => locked(args.target, lease, leases, now, () => setValue({
    driver,
    lease,
    claims,
    now,
    target: args.target,
    ref: args.ref,
    value: args.value,
    delivery: args.delivery,
  }))))

  return map
}
