import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { runAcceptance } from '../../../scripts/gui-kit-acceptance/run.mjs'

const WINDOW = Object.freeze({
  kind: 'window',
  pid: 1111,
  windowId: 2222,
  app: 'notepad.exe',
  title: 'Untitled - Notepad',
  bounds: { x: 0, y: 0, width: 800, height: 600 },
  minimized: false,
  onScreen: true,
})

/** `workspace.launch` must return a different window from the existing one. */
const LAUNCHED = Object.freeze({
  ...WINDOW,
  pid: 3333,
  windowId: 4444,
  title: 'Untitled - Notepad',
})

const TAB = Object.freeze({
  kind: 'tab',
  browserPid: 4444,
  targetId: 'T1',
  tabId: 'tab-1',
})

function codedError(code, message = code) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * Fake gui-kit client. It mimics the service gates the harness depends on:
 * observe input is MODE_DENIED, detail none → DETAIL_NONE, missing input grant →
 * INPUT_DENIED, coordinate click without captureId → CAPTURE_REQUIRED, and a
 * second active lease makes the explicit busy probe TARGET_BUSY.
 */
function makeFakeClient(options = {}) {
  const {
    typeUnavailable = false,
    failReadback = false,
    failReadbackAfter = 0,
    breakStructure = false,
    typedValue = true,
    mediaPath = '/tmp/gui-kit-media/window-1.png',
    launchTarget = LAUNCHED,
    launchError = null,
  } = options
  const calls = []
  const leases = new Map()
  let sequence = 0
  let secret = ''
  let currentId = ''
  let typed = ''
  let webSnapshotIndex = 0
  let fullSnapshots = 0

  function baseSnapshot() {
    return {
      target: WINDOW,
      app: 'notepad.exe',
      title: 'Untitled - Notepad',
      bounds: WINDOW.bounds,
      display: null,
      minimized: false,
      snapshotId: 's1',
      captureId: 'c1',
      image: null,
      source: 'uia',
      elements: [],
      truncated: false,
    }
  }

  return {
    calls,
    get typed() {
      return typed
    },
    get activeLeases() {
      return leases.size
    },
    async health() {
      calls.push({ name: 'health', args: {} })
      return { ok: true }
    },
    async state() {
      calls.push({ name: 'state', args: {} })
      return {
        ok: true,
        port: 8791,
        driver: { exe: 'C:\\cua-driver\\cua-driver.exe', version: '0.55.0', connected: true },
        leases: { active: leases.size, total: sequence },
        claims: 0,
        frames: 0,
      }
    },
    async createLease(spec = {}) {
      calls.push({ name: 'createLease', args: spec })
      const grantsInput = spec.defaultInput === 'allow'
        || Object.values(spec.input ?? {}).includes('allow')
      if (spec.mode === 'observe' && grantsInput) throw codedError('MODE_DENIED')
      sequence += 1
      const lease = {
        id: `L${sequence}`,
        mode: spec.mode ?? 'managed',
        apps: spec.apps ?? { allow: [], deny: [] },
        web: spec.web ?? { origins: [] },
        detail: spec.detail ?? {},
        defaultDetail: spec.defaultDetail ?? 'structure',
        input: spec.input ?? {},
        defaultInput: spec.defaultInput ?? 'deny',
      }
      leases.set(lease.id, lease)
      secret = `secret-${sequence}`
      currentId = lease.id
      return { lease, secret }
    },
    async revokeLease(id) {
      calls.push({ name: 'revokeLease', args: { id } })
      leases.delete(id)
      if (currentId === id) {
        currentId = ''
        secret = ''
      }
      return { ok: true }
    },
    async call(name, args = {}) {
      calls.push({ name, args })
      if (!secret) throw codedError('LEASE_REQUIRED')
      const lease = leases.get(currentId)
      if (!lease) throw codedError('LEASE_REQUIRED')
      const app = String(args.target?.app ?? 'notepad.exe').toLowerCase()
      const detail = lease.detail[app] ?? lease.defaultDetail
      const inputAllowed = lease.input[app] === 'allow'
        || (lease.input[app] === undefined && lease.defaultInput === 'allow')

      if (name === 'targets.list') return [WINDOW]

      if (name === 'observe.snapshot') {
        if (args.detail === 'structure') {
          if (breakStructure) throw codedError('CAPTURE_INVALID')
          return {
            ...baseSnapshot(),
            detail: 'structure',
            title: '[标题已隐藏]',
            image: null,
            elements: [{ ref: 'e1', role: 'menuitem', name: 'File', value: '', actions: [], frame: null }],
          }
        }
        if (failReadback && fullSnapshots >= failReadbackAfter) throw codedError('CAPTURE_INVALID')
        fullSnapshots += 1
        return {
          ...baseSnapshot(),
          detail: 'full',
          image: { path: mediaPath, width: 800, height: 600 },
          elements: [
            { ref: 'e1', role: 'menuitem', name: 'File', value: '', actions: ['invoke'], frame: null },
            { ref: 'e2', role: 'edit', name: 'Text editor', value: typed, actions: [], frame: null },
          ],
        }
      }

      if (name === 'act.type') {
        if (lease.mode === 'observe') throw codedError('MODE_DENIED')
        if (detail === 'none') throw codedError('DETAIL_NONE')
        if (!inputAllowed) throw codedError('INPUT_DENIED')
        if (leases.size >= 2 && String(args.text ?? '').includes('busy-probe')) {
          throw codedError('TARGET_BUSY')
        }
        if (typeUnavailable) {
          throw codedError(
            typeof typeUnavailable === 'string' ? typeUnavailable : 'BACKGROUND_UNAVAILABLE',
          )
        }
        typed = typedValue ? String(args.text ?? '') : ''
        return { ok: true, delivery: 'background' }
      }

      if (name === 'act.click') {
        if (lease.mode === 'observe') throw codedError('MODE_DENIED')
        if ((args.x !== undefined || args.y !== undefined) && !args.captureId) {
          throw codedError('CAPTURE_REQUIRED')
        }
        return { ok: true, delivery: 'background' }
      }

      if (name === 'workspace.launch') {
        if (launchError) throw launchError
        return { ok: true, target: launchTarget }
      }
      if (name === 'workspace.focus') return { ok: true, focused: true }
      if (name === 'workspace.browser') {
        return { ok: true, ...TAB, target: TAB }
      }
      if (name === 'web.navigate') return { target: TAB, url: args.url, title: 'Fixture' }
      if (name === 'web.snapshot') {
        webSnapshotIndex += 1
        return {
          target: TAB,
          url: 'http://127.0.0.1:1/',
          title: 'Fixture',
          detail: 'full',
          snapshotId: `w${webSnapshotIndex}`,
          captureId: '',
          source: 'cdp',
          image: { path: `/tmp/gui-kit-media/web-${webSnapshotIndex}.png`, width: 640, height: 480 },
          elements: [
            { ref: `w${webSnapshotIndex}:0`, role: 'textbox', name: 'Search', value: '', actions: [] },
            { ref: `w${webSnapshotIndex}:1`, role: 'button', name: 'Go', value: '', actions: [] },
          ],
          truncated: false,
        }
      }
      if (name === 'web.type' || name === 'web.click') return { ok: true }
      throw codedError('UNKNOWN_CAPABILITY', `fake has no ${name}`)
    },
  }
}

function tmpOut(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gui-kit-acceptance-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function byId(results, id) {
  return results.find((entry) => entry.id === id)
}

function callsNamed(client, name) {
  return client.calls.filter((call) => call.name === name)
}

/** Fake `fetch` for the raw `/call` lease-required probe. */
function fakeServiceFetch(code = 'LEASE_REQUIRED', status = 401) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    return new Response(JSON.stringify({ ok: false, code, message: code }), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }
  return { calls, impl }
}

async function runLive(client, outDir, extra = {}) {
  const service = fakeServiceFetch()
  const result = await runAcceptance({
    client,
    outDir,
    live: true,
    url: 'http://gui-kit.test',
    fetchImpl: service.impl,
    ...extra,
  })
  return { result, service }
}

test('refuses to run live checks without --live', async (t) => {
  const outDir = tmpOut(t)
  const client = makeFakeClient()

  const r = await runAcceptance({ client, outDir, live: false })

  assert.equal(r.results.length > 0, true, 'a skipped phase list is still reported')
  assert.equal(r.results.every((entry) => entry.status === 'skipped'), true)
  assert.equal(r.results.every((entry) => typeof entry.reason === 'string' && entry.reason), true)
  assert.equal(r.results.every((entry) => typeof entry.expected === 'string' && entry.expected), true)
  assert.equal(client.calls.length, 0, 'no client call without --live')

  const report = JSON.parse(readFileSync(r.reportPath, 'utf8'))
  assert.equal(report.outDir, outDir)
  assert.equal(report.args.live, false)
  assert.equal(report.ok, false, 'a skipped-only report is not acceptance success')
  assert.deepEqual(report.counts, { skipped: r.results.length })
  assert.deepEqual(report.results, r.results)
})

test('a live run exercises every phase and writes a secret-free report', async (t) => {
  const outDir = tmpOut(t)
  const client = makeFakeClient()

  const { result: r, service } = await runLive(client, outDir)

  assert.equal(byId(r.results, 'P0.health').status, 'passed')
  assert.equal(byId(r.results, 'P0.control').status, 'passed')
  assert.match(JSON.stringify(byId(r.results, 'P0.driver').actual), /0\.55\.0/)

  assert.equal(byId(r.results, 'P1.observe-lease').status, 'passed')
  assert.equal(byId(r.results, 'P1.targets').actual.count >= 1, true)
  assert.equal(byId(r.results, 'P1.observe-input-denied').actual.code, 'MODE_DENIED')

  assert.equal(byId(r.results, 'P2.target').actual.app, 'notepad.exe')
  assert.equal(byId(r.results, 'P2.target').actual.title, 'Untitled - Notepad')
  const full = byId(r.results, 'P2.snapshot-full')
  assert.equal(full.actual.snapshotId, 's1')
  assert.equal(full.actual.captureId, 'c1')
  assert.match(full.actual.image.path, /\.png$/)
  assert.equal(byId(r.results, 'P2.snapshot-structure').actual.image, null)

  assert.equal(byId(r.results, 'P3.type').status, 'passed')
  assert.equal(byId(r.results, 'P3.type-readback').actual.found, true)
  assert.equal(byId(r.results, 'P3.click-background').status, 'passed')

  assert.equal(byId(r.results, 'P3.lease-required').actual.code, 'LEASE_REQUIRED')
  assert.equal(service.calls.length, 1)
  assert.match(service.calls[0].init.headers.Authorization, /^Bearer gui-kit-acceptance-bogus/)
  assert.equal(byId(r.results, 'P3.local-lease-guard').status, 'observed')
  assert.equal(byId(r.results, 'P3.detail-none').actual.code, 'DETAIL_NONE')
  assert.equal(byId(r.results, 'P3.input-denied').actual.code, 'INPUT_DENIED')
  assert.equal(byId(r.results, 'P3.capture-required').actual.code, 'CAPTURE_REQUIRED')
  assert.equal(byId(r.results, 'P3.target-busy').actual.code, 'TARGET_BUSY')
  assert.equal(byId(r.results, 'P3.target-busy').actual.exercised, true)

  assert.equal(byId(r.results, 'P4.web').status, 'skipped')
  assert.equal(callsNamed(client, 'workspace.browser').length, 0)
  assert.equal(byId(r.results, 'P5.foreground').status, 'skipped')
  assert.equal(callsNamed(client, 'workspace.focus').length, 0)

  const text = readFileSync(r.reportPath, 'utf8')
  const report = JSON.parse(text)
  assert.equal(text.includes(client.typed), false, 'typed text is never written to the report')
  assert.equal(text.includes('secret-'), false, 'lease secrets are never written to the report')
  assert.equal(report.counts.failed ?? 0, 0, JSON.stringify(report.results.filter((x) => x.status === 'failed')))
  assert.equal(typeof report.stamp, 'string')
  assert.equal(report.args.live, true)
  assert.equal(report.ok, true)
})

test('a default live run types into the freshly launched Notepad, not the existing window', async (t) => {
  const outDir = tmpOut(t)
  const client = makeFakeClient()

  const { result: r } = await runLive(client, outDir)

  assert.equal(callsNamed(client, 'workspace.launch').length, 1)
  const launches = callsNamed(client, 'workspace.launch')
  assert.equal(launches[0].args.minimize, false, 'visible so background input works')
  assert.equal(launches[0].args.app, 'notepad.exe')
  // Packaged Notepad must be activated by AUMID; name/path may be refused.
  assert.equal(launches[0].args.aumid, 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App')
  const target = byId(r.results, 'P3.target')
  assert.equal(target.actual.launched, true)
  assert.equal(target.actual.pid, LAUNCHED.pid)
  assert.equal(byId(r.results, 'P2.target').actual.pid, WINDOW.pid, 'P2 is still read-only on the existing window')

  const typed = callsNamed(client, 'act.type')
  // The first act.type is the P1 observe probe against the existing window;
  // every later typing action (P3 marker, matrix probes) must use the launch.
  assert.equal(typed[0].args.target?.pid, WINDOW.pid)
  assert.equal(typed.length > 1, true)
  assert.equal(typed.slice(1).every((call) => call.args.target?.pid === LAUNCHED.pid), true)
})

test('an explicit target that is absent fails instead of launching another window', async (t) => {
  const outDir = tmpOut(t)
  const client = makeFakeClient()

  const { result: r } = await runLive(client, outDir, { target: 'Code.exe' })

  assert.equal(byId(r.results, 'P3.target').status, 'failed')
  assert.equal(byId(r.results, 'P3.type').status, 'skipped')
  assert.equal(callsNamed(client, 'workspace.launch').length, 0)
})

test('foreground checks only run with allowForeground', async (t) => {
  const outDir = tmpOut(t)
  const client = makeFakeClient()

  const { result: r } = await runLive(client, outDir, { allowForeground: true })

  assert.equal(byId(r.results, 'P5.foreground').status, 'passed')
  assert.equal(byId(r.results, 'P5.foreground-input').status, 'passed')
  assert.equal(callsNamed(client, 'workspace.focus').length, 1)
  assert.equal(callsNamed(client, 'act.type').some((call) => call.args.delivery === 'foreground'), true)
})

test('the web phase is opt-in and captures browser evidence when enabled', async (t) => {
  const outDir = tmpOut(t)
  const client = makeFakeClient()

  const { result: r } = await runLive(client, outDir, { web: true })

  assert.equal(callsNamed(client, 'workspace.browser').length, 1)
  assert.equal(byId(r.results, 'P4.browser').status, 'passed')
  assert.equal(byId(r.results, 'P4.navigate').status, 'passed')
  assert.equal(byId(r.results, 'P4.form').status, 'passed')
  assert.match(byId(r.results, 'P4.screenshot').actual.image.path, /\.png$/)
  assert.equal(byId(r.results, 'P4.web'), undefined, 'the group skip is replaced by real checks')
})

test('a failed check keeps the latest screenshot copied into outDir as evidence', async (t) => {
  const outDir = tmpOut(t)
  const mediaDir = tmpOut(t)
  const mediaPath = join(mediaDir, 'window-1.png')
  writeFileSync(mediaPath, 'fake-png-bytes')
  const client = makeFakeClient({
    mediaPath,
    failReadback: true,
    failReadbackAfter: 1,
    typeUnavailable: false,
  })

  const { result: r } = await runLive(client, outDir)

  const readback = byId(r.results, 'P3.type-readback')
  const expectedEvidence = join(outDir, 'P2-full.png')
  assert.equal(readback.status, 'failed')
  assert.equal(readback.evidence, expectedEvidence)
  assert.equal(existsSync(expectedEvidence), true)
  assert.equal(readFileSync(expectedEvidence, 'utf8'), 'fake-png-bytes')
  assert.equal(byId(r.results, 'P2.snapshot-full').status, 'passed', 'earlier evidence survives')

  const report = JSON.parse(readFileSync(r.reportPath, 'utf8'))
  assert.equal(report.ok, false)
  assert.equal(report.counts.failed >= 1, true)
})

test('a BACKGROUND_UNAVAILABLE typing result is observed, not failed', async (t) => {
  const outDir = tmpOut(t)
  const client = makeFakeClient({ typeUnavailable: true })

  const { result: r } = await runLive(client, outDir)

  const type = byId(r.results, 'P3.type')
  assert.equal(type.status, 'observed')
  assert.equal(type.actual.code, 'BACKGROUND_UNAVAILABLE')
  const readback = byId(r.results, 'P3.type-readback')
  assert.equal(readback.status, 'skipped')
  assert.equal(r.results.some((entry) => entry.status === 'failed'
    && ['P3.type', 'P3.type-readback'].includes(entry.id)), false)
})

test('a WINDOW_MINIMIZED typing result is observed as a fallback too', async (t) => {
  const outDir = tmpOut(t)
  const client = makeFakeClient({ typeUnavailable: 'WINDOW_MINIMIZED' })

  const { result: r } = await runLive(client, outDir)

  const type = byId(r.results, 'P3.type')
  assert.equal(type.status, 'observed')
  assert.equal(type.actual.code, 'WINDOW_MINIMIZED')
  assert.equal(byId(r.results, 'P3.type-readback').status, 'skipped')
  assert.equal(r.results.some((entry) => entry.status === 'failed'
    && ['P3.type', 'P3.type-readback'].includes(entry.id)), false)
})

test('a launch that returns a pre-existing window is refused before typing', async (t) => {
  const outDir = tmpOut(t)
  // Single-instance apps may hand back the user's existing window; the harness
  // must never type into it.
  const client = makeFakeClient({ launchTarget: WINDOW })

  const { result: r } = await runLive(client, outDir)

  assert.equal(byId(r.results, 'P3.target').status, 'failed')
  assert.match(byId(r.results, 'P3.target').actual.message, /pre-existing window/)
  assert.equal(byId(r.results, 'P3.type').status, 'skipped')
  assert.equal(byId(r.results, 'P3.type-readback').status, 'skipped')
  // The P1 observe probe also calls act.type (and is denied), so assert on the
  // fake's typed buffer instead: no text ever landed in the pre-existing window.
  assert.equal(client.typed, '', 'nothing was typed')
})

test('a missing Notepad AUMID fails P3 with the AUMID in the error and no fallback', async (t) => {
  const outDir = tmpOut(t)
  const client = makeFakeClient({
    launchError: codedError('BACKGROUND_UNAVAILABLE', 'background_unavailable'),
  })

  const { result: r } = await runLive(client, outDir)

  const target = byId(r.results, 'P3.target')
  assert.equal(target.status, 'failed')
  assert.equal(target.actual.code, 'BACKGROUND_UNAVAILABLE')
  assert.match(target.actual.message, /Microsoft\.WindowsNotepad_8wekyb3d8bbwe!App/)
  assert.equal(byId(r.results, 'P3.type').status, 'skipped')
  assert.equal(client.typed, '', 'no fallback launch/type happened')
  // Only the AUMID launch was attempted; no name fallback.
  assert.equal(callsNamed(client, 'workspace.launch').length, 1)
  assert.equal(callsNamed(client, 'workspace.launch')[0].args.aumid, 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App')
})
