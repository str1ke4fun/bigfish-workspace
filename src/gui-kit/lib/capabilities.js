/**
 * capabilities.js —— the core capability registry (spec §7.2).
 *
 * `createCapabilities(deps)` returns a Map from wire capability name to
 * `(args, lease) => Promise<result>`. The service looks up names here, so the
 * registry — not the transport — is the authority on what can be called.
 *
 * Task 10 registers only the core names. Tasks 13–16 append web/workspace/
 * frames names to the same map; this module must not import those files.
 *
 * Every input capability is wrapped in `withTargetLock(targetKey(target), …)`
 * so two calls for the same target never overlap: preemption changes who owns
 * the target, but it does not cancel an in-flight driver call. `act.js` still
 * acquires/releases the claim itself.
 */

import { listWindowTargets, targetKey } from './targets.js'
import { displaySnapshot, diff, find, snapshot, verify } from './observe.js'
import { click, drag, invokeMenu, pressKey, scroll, setValue, typeText } from './act.js'
import { withTargetLock } from './claims.js'

/** Names treated as input for lease-mode gating by the service. */
const INPUT_NAMES = new Set([
  'act.click',
  'act.type',
  'act.key',
  'act.scroll',
  'act.drag',
  'act.menu',
  'act.set_value',
  // Reserved for Tasks 13–16; observation names stay allowed for observe.
  'web.navigate',
  'web.click',
  'web.type',
  'web.select',
  'web.upload',
  'web.download',
  'web.dialog',
])

/**
 * True when a capability drives input and therefore cannot run under an
 * `observe` lease.
 * @param {string} name
 */
export function isInputCapability(name) {
  return INPUT_NAMES.has(name)
}

/** Serialize input on one target key; the action acquires the claim inside. */
function locked(target, run) {
  return withTargetLock(targetKey(target), run)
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
 * }} deps
 * @returns {Map<string, (args: object, lease: object) => Promise<unknown>>}
 */
export function createCapabilities({ driver, media, leases, claims, now = Date.now } = {}) {
  const map = new Map()

  map.set('targets.list', async (args = {}, lease) => listWindowTargets(driver, {
    allow: lease?.apps?.allow,
    deny: lease?.apps?.deny,
    app: args.app,
    onScreen: args.onScreen,
  }))

  map.set('observe.snapshot', async (args = {}, lease) => snapshot({
    driver,
    lease,
    media,
    target: args.target,
    detail: args.detail,
    screenshot: args.screenshot,
    maxElements: args.maxElements,
    maxDimension: args.maxDimension,
    query: args.query,
  }))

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

  map.set('act.click', async (args = {}, lease) => locked(args.target, () => click({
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
  })))

  map.set('act.type', async (args = {}, lease) => locked(args.target, () => typeText({
    driver,
    lease,
    claims,
    now,
    target: args.target,
    ref: args.ref,
    text: args.text,
    replace: args.replace,
    delivery: args.delivery,
  })))

  map.set('act.key', async (args = {}, lease) => locked(args.target, () => pressKey({
    driver,
    lease,
    claims,
    now,
    target: args.target,
    key: args.key,
    modifiers: args.modifiers,
    delivery: args.delivery,
  })))

  map.set('act.scroll', async (args = {}, lease) => locked(args.target, () => scroll({
    driver,
    lease,
    claims,
    now,
    target: args.target,
    ref: args.ref,
    direction: args.direction,
    amount: args.amount,
    delivery: args.delivery,
  })))

  map.set('act.drag', async (args = {}, lease) => locked(args.target, () => drag({
    driver,
    lease,
    claims,
    now,
    target: args.target,
    from: args.from,
    to: args.to,
    captureId: args.captureId,
    delivery: args.delivery,
  })))

  map.set('act.menu', async (args = {}, lease) => locked(args.target, () => invokeMenu({
    driver,
    lease,
    claims,
    now,
    target: args.target,
    path: args.path,
    delivery: args.delivery,
  })))

  map.set('act.set_value', async (args = {}, lease) => locked(args.target, () => setValue({
    driver,
    lease,
    claims,
    now,
    target: args.target,
    ref: args.ref,
    value: args.value,
    delivery: args.delivery,
  })))

  return map
}
