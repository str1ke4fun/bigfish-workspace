import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { runPlan } from '../examples/saas-test.mjs'

const TAB = { kind: 'tab', browserPid: 4242, targetId: 'T1', tabId: 'tab-1' }
const APP_URL = 'https://app.example.test/'

/**
 * Canned CDP-shaped snapshot. Element refs use the snapshot id prefix
 * (`p1:0`, `p2:1`, …), matching what the real driver returns.
 */
function makeSnapshot({
  index,
  names = [],
  url = APP_URL,
  title = 'App',
  image = true,
  snapshotId,
}) {
  const id = snapshotId ?? `p${index + 1}`
  return {
    target: TAB,
    url,
    title,
    detail: 'full',
    snapshotId: id,
    captureId: '',
    source: 'cdp',
    image: image ? { path: `/tmp/media/step-${index + 1}.png`, width: 10, height: 10 } : null,
    elements: names.map((name, position) => ({
      ref: `${id}:${position}`,
      role: 'heading',
      name,
      value: '',
      actions: [],
      frame: null,
    })),
    truncated: false,
  }
}

/**
 * Fake client: records every call and serves snapshots by their 0-based call
 * index. The runner takes one baseline snapshot after the initial navigation,
 * so index 0 is that baseline and each later index belongs to a plan step.
 * `onAction[name]` may override or throw for a capability.
 */
function fakeClient({ snapshotFor, onAction } = {}) {
  const calls = []
  let snapshotIndex = 0
  return {
    calls,
    async call(name, args = {}) {
      calls.push({ name, args })
      const custom = onAction?.[name]
      if (custom) return custom(args)
      if (name === 'workspace.browser') {
        return {
          ok: true,
          target: TAB,
          browserPid: TAB.browserPid,
          targetId: TAB.targetId,
          tabId: TAB.tabId,
        }
      }
      if (name === 'web.navigate') return { target: TAB, url: args.url, title: 'App' }
      if (name === 'web.snapshot') {
        const index = snapshotIndex
        snapshotIndex += 1
        const snap = snapshotFor ? snapshotFor({ args, index }) : makeSnapshot({ index })
        if (!snap) throw new Error(`fake client has no snapshot for index ${index}`)
        return snap
      }
      if (['web.click', 'web.type', 'web.select', 'web.upload'].includes(name)) return { ok: true }
      throw new Error(`unexpected capability: ${name}`)
    },
  }
}

function tmpOut(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gui-kit-saas-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function callsNamed(client, name) {
  return client.calls.filter((call) => call.name === name)
}

test('a failing assertion keeps the step screenshot and stops', async (t) => {
  const outDir = tmpOut(t)
  const client = fakeClient({
    snapshotFor: ({ index }) => makeSnapshot({
      index,
      names: index === 0 ? ['Start'] : ['Welcome'],
    }),
  })
  const plan = {
    url: APP_URL,
    target: TAB,
    steps: [
      { action: 'click', ref: 'p1:0' },
      { action: 'click', ref: 'p2:0' },
    ],
    asserts: [{ step: 1, kind: 'text', ref: 'p1:0', text: 'Not on this page' }],
  }

  const r = await runPlan({ client, plan, outDir })

  assert.equal(r.ok, false)
  assert.equal(r.steps.length, 1, 'the run stops at the failing step')
  assert.equal(r.steps.at(-1).screenshot.endsWith('.png'), true)
  assert.equal(r.steps.at(-1).assertion.ok, false)
  assert.equal(callsNamed(client, 'web.click').length, 1, 'later steps never run')

  const report = JSON.parse(readFileSync(r.reportPath, 'utf8'))
  assert.equal(report.ok, false)
  assert.equal(report.error.code, 'ASSERTION_FAILED')
  assert.equal(report.steps.length, 1)
  assert.equal(report.steps.at(-1).screenshot.endsWith('.png'), true)
})

test('a passing plan writes one report JSON and redacts typed text', async (t) => {
  const outDir = tmpOut(t)
  const client = fakeClient({
    snapshotFor: ({ index }) => makeSnapshot({
      index,
      names: index === 0
        ? ['Start']
        : index === 1
          ? ['Welcome', 'Go']
          : ['Welcome', 'Go', 'Done'],
    }),
  })
  const plan = {
    url: APP_URL,
    steps: [
      { action: 'type', ref: 'p1:0', text: 'hunter2', replace: true },
      // The prefix is from the baseline snapshot; the runner must re-prefix it
      // to the snapshot produced after step 1.
      { action: 'click', ref: 'p1:1' },
    ],
    asserts: [
      { step: 1, kind: 'exists', ref: 'name:Welcome' },
      { step: 1, kind: 'text', ref: 'name:Welcome', text: 'Welcome' },
      { step: 2, kind: 'url_contains', text: 'app.example.test' },
      { step: 2, kind: 'title_contains', text: 'App' },
    ],
  }

  const r = await runPlan({ client, plan, outDir })

  assert.equal(r.ok, true)
  assert.equal(r.steps.length, 2)
  assert.deepEqual(readdirSync(outDir), ['report.json'])
  assert.equal(callsNamed(client, 'web.type')[0].args.ref, 'p1:0')
  assert.equal(callsNamed(client, 'web.click')[0].args.ref, 'p2:1')

  const raw = readFileSync(r.reportPath, 'utf8')
  const report = JSON.parse(raw)
  assert.equal(report.ok, true)
  assert.equal(report.plan.steps[0].text, '[redacted]')
  assert.equal(raw.includes('hunter2'), false, 'typed secrets never enter the report')
  assert.equal(typeof report.startedAt, 'string')
  assert.equal(typeof report.finishedAt, 'string')
  assert.equal(report.error, undefined)
})

test('an unsupported action is BAD_ARGS before any client call', async (t) => {
  const client = fakeClient()
  const plan = { url: APP_URL, steps: [{ action: 'hover', ref: 'name:Start' }] }

  await assert.rejects(
    () => runPlan({ client, plan, outDir: tmpOut(t) }),
    (error) => error.code === 'BAD_ARGS',
  )
  assert.deepEqual(client.calls, [])
})

test('each step records action, target, snapshotId, screenshot and assertion', async (t) => {
  const client = fakeClient({
    snapshotFor: ({ index }) => makeSnapshot({
      index,
      names: index === 0
        ? ['Start']
        : index === 1
          ? ['Welcome', 'Next']
          : ['Done'],
    }),
  })
  const plan = {
    url: APP_URL,
    target: TAB,
    steps: [
      { action: 'click', ref: 'p1:0' },
      { action: 'click', ref: 'name:Next' },
    ],
    asserts: [{ step: 2, kind: 'exists', ref: 'name:Done' }],
  }

  const r = await runPlan({ client, plan, outDir: tmpOut(t) })

  assert.equal(r.ok, true)
  assert.deepEqual(r.steps.map((step) => step.step), [1, 2])
  for (const step of r.steps) {
    assert.equal(typeof step.action, 'string')
    assert.deepEqual(step.target, TAB)
    assert.equal(typeof step.snapshotId, 'string')
    assert.equal(typeof step.screenshot, 'string')
    assert.ok(step.assertion === null || typeof step.assertion === 'object')
  }
  assert.equal(r.steps[0].assertion, null)
  assert.equal(r.steps[1].assertion.ok, true)
  assert.equal(r.steps[0].snapshotId, 'p2')
  assert.equal(r.steps[1].snapshotId, 'p3')
  assert.equal(callsNamed(client, 'web.click')[1].args.ref, 'p2:1')
})

test('without a plan target the runner opens a browser tab and navigates first', async (t) => {
  const client = fakeClient({
    snapshotFor: ({ index }) => makeSnapshot({ index, names: ['Start'] }),
  })
  const plan = { url: APP_URL, steps: [{ action: 'click', ref: 'p1:0' }] }

  const r = await runPlan({ client, plan, outDir: tmpOut(t) })

  assert.equal(r.ok, true)
  assert.deepEqual(
    client.calls.slice(0, 3).map((call) => call.name),
    ['workspace.browser', 'web.navigate', 'web.snapshot'],
  )
  assert.equal(client.calls[0].args.mode, 'isolated_named')
  assert.equal(client.calls[0].args.name, 'saas-test')
  assert.equal(client.calls[1].args.url, APP_URL)
  assert.equal(client.calls[2].args.detail, 'full')
  assert.deepEqual(callsNamed(client, 'web.click')[0].args.target, TAB)
})

test('a provided plan target skips workspace.browser', async (t) => {
  const client = fakeClient({
    snapshotFor: ({ index }) => makeSnapshot({ index, names: ['Start'] }),
  })
  const plan = { url: APP_URL, target: TAB, steps: [{ action: 'click', ref: 'p1:0' }] }

  await runPlan({ client, plan, outDir: tmpOut(t) })

  assert.equal(callsNamed(client, 'workspace.browser').length, 0)
  assert.equal(client.calls[0].name, 'web.navigate')
})

test('wait_for polls snapshots on the injected clock until the condition holds', async (t) => {
  let clock = 0
  const sleeps = []
  const client = fakeClient({
    snapshotFor: ({ index }) => makeSnapshot({
      index,
      names: index >= 2 ? ['Ready'] : [],
    }),
  })
  const plan = {
    url: APP_URL,
    target: TAB,
    steps: [{ action: 'wait_for', kind: 'text', text: 'Ready', timeoutMs: 1000, intervalMs: 100 }],
    asserts: [{ step: 1, kind: 'exists', ref: 'name:Ready' }],
  }

  const r = await runPlan({
    client,
    plan,
    outDir: tmpOut(t),
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms },
  })

  assert.equal(r.ok, true)
  assert.deepEqual(sleeps, [100])
  assert.equal(callsNamed(client, 'web.snapshot').length, 4)
  assert.equal(r.steps[0].screenshot.endsWith('.png'), true)
})

test('wait_for terminates on a frozen clock via the iteration cap', async (t) => {
  const sleepCalls = []
  const client = fakeClient({
    snapshotFor: ({ index }) => makeSnapshot({ index }),
  })
  const plan = {
    url: APP_URL,
    target: TAB,
    steps: [{ action: 'wait_for', kind: 'exists', ref: 'name:Missing', timeoutMs: 1000, intervalMs: 500 }],
  }

  const r = await runPlan({
    client,
    plan,
    outDir: tmpOut(t),
    now: () => 0,
    sleep: async (ms) => { sleepCalls.push(ms) },
  })

  assert.equal(r.ok, false)
  assert.equal(r.steps.length, 1)
  assert.equal(r.steps[0].screenshot.endsWith('.png'), true)
  assert.equal(r.report.error.code, 'NOT_FOUND')
  // baseline + ceil(1000/500)+1 polls + one failure screenshot
  assert.equal(callsNamed(client, 'web.snapshot').length, 5)
  assert.deepEqual(sleepCalls, [500, 500])
})

test('an action error keeps a failure screenshot and stops the run', async (t) => {
  const client = fakeClient({
    snapshotFor: ({ index }) => makeSnapshot({ index, names: ['Start'] }),
    onAction: {
      'web.click': () => { throw new Error('boom') },
    },
  })
  const plan = {
    url: APP_URL,
    target: TAB,
    steps: [
      { action: 'click', ref: 'p1:0' },
      { action: 'click', ref: 'p1:0' },
    ],
  }

  const r = await runPlan({ client, plan, outDir: tmpOut(t) })

  assert.equal(r.ok, false)
  assert.equal(r.steps.length, 1)
  assert.equal(r.steps[0].screenshot.endsWith('.png'), true)
  assert.equal(callsNamed(client, 'web.click').length, 1)
  assert.equal(r.report.error.code, 'INTERNAL')
})

test('a step screenshot without an image path is CAPTURE_INVALID', async (t) => {
  const client = fakeClient({
    snapshotFor: ({ index }) => makeSnapshot({ index, names: ['Start'], image: false }),
  })
  const plan = {
    url: APP_URL,
    target: TAB,
    steps: [{ action: 'click', ref: 'p1:0' }],
  }

  const r = await runPlan({ client, plan, outDir: tmpOut(t) })

  assert.equal(r.ok, false)
  assert.equal(r.steps.length, 1)
  assert.equal(r.steps[0].screenshot, null)
  assert.equal(r.report.error.code, 'CAPTURE_INVALID')
  assert.equal(JSON.parse(readFileSync(r.reportPath, 'utf8')).ok, false)
})

test('prefixed refs are re-prefixed and name refs resolve to the live ref', async (t) => {
  const client = fakeClient({
    snapshotFor: ({ index }) => makeSnapshot({
      index,
      names: index === 0 ? ['Start'] : ['Submit'],
    }),
  })
  const plan = {
    url: APP_URL,
    target: TAB,
    steps: [
      { action: 'click', ref: 'p1:0' },
      { action: 'click', ref: 'name:Submit' },
    ],
  }

  const r = await runPlan({ client, plan, outDir: tmpOut(t) })

  assert.equal(r.ok, true)
  assert.deepEqual(callsNamed(client, 'web.click').map((call) => call.args.ref), ['p1:0', 'p2:0'])
})

test('an absent prefixed ref is TARGET_GONE before the action call', async (t) => {
  const client = fakeClient({
    snapshotFor: ({ index }) => makeSnapshot({ index, names: ['Start'] }),
  })
  const plan = {
    url: APP_URL,
    target: TAB,
    steps: [{ action: 'click', ref: 'p1:5' }],
  }

  const r = await runPlan({ client, plan, outDir: tmpOut(t) })

  assert.equal(r.ok, false)
  assert.equal(r.steps.length, 1)
  assert.equal(r.steps[0].screenshot.endsWith('.png'), true)
  assert.equal(r.report.error.code, 'TARGET_GONE')
  assert.equal(callsNamed(client, 'web.click').length, 0)
})

test('a malformed assert.step is BAD_ARGS before any client call', async (t) => {
  const client = fakeClient()
  const plan = {
    url: APP_URL,
    target: TAB,
    steps: [{ action: 'click', ref: 'name:Start' }],
    asserts: [{ step: 2, kind: 'exists', ref: 'name:Start' }],
  }

  await assert.rejects(
    () => runPlan({ client, plan, outDir: tmpOut(t) }),
    (error) => error.code === 'BAD_ARGS',
  )
  assert.deepEqual(client.calls, [])
})

test('navigate, select and upload forward their own arguments', async (t) => {
  const client = fakeClient({
    snapshotFor: ({ index }) => makeSnapshot({
      index,
      names: index === 0 ? ['Start'] : ['Choice', 'File'],
    }),
  })
  const plan = {
    url: APP_URL,
    target: TAB,
    steps: [
      { action: 'navigate', url: `${APP_URL}next` },
      { action: 'select', ref: 'name:Choice', value: 'opt-2' },
      { action: 'upload', ref: 'name:File', paths: ['/tmp/a.txt'] },
    ],
  }

  const r = await runPlan({ client, plan, outDir: tmpOut(t) })

  assert.equal(r.ok, true)
  assert.deepEqual(
    callsNamed(client, 'web.navigate').map((call) => call.args.url),
    [APP_URL, `${APP_URL}next`],
  )
  const select = callsNamed(client, 'web.select')[0]
  assert.equal(select.args.ref, 'p2:0')
  assert.equal(select.args.value, 'opt-2')
  const upload = callsNamed(client, 'web.upload')[0]
  assert.equal(upload.args.ref, 'p3:1')
  assert.deepEqual(upload.args.paths, ['/tmp/a.txt'])
  assert.deepEqual(r.steps.map((step) => step.snapshotId), ['p2', 'p3', 'p4'])
})

test('the detail option is forwarded verbatim to every snapshot', async (t) => {
  const client = fakeClient()
  const plan = { url: APP_URL, target: TAB, steps: [] }

  const r = await runPlan({ client, plan, outDir: tmpOut(t), detail: 'image' })

  assert.equal(r.ok, true)
  const snapshots = callsNamed(client, 'web.snapshot')
  assert.ok(snapshots.length > 0)
  for (const call of snapshots) assert.equal(call.args.detail, 'image')
})

test('a setup failure still attempts one evidence screenshot', async (t) => {
  const client = fakeClient({
    snapshotFor: ({ index }) => makeSnapshot({ index, names: ['Landing'] }),
    onAction: {
      'web.navigate': () => { throw new Error('navigation failed') },
    },
  })
  const plan = { url: APP_URL, target: TAB, steps: [{ action: 'click', ref: 'p1:0' }] }

  const r = await runPlan({ client, plan, outDir: tmpOut(t) })

  assert.equal(r.ok, false)
  assert.equal(r.steps.length, 1)
  assert.equal(r.steps[0].step, 0)
  assert.equal(r.steps[0].action, 'setup')
  assert.equal(r.steps[0].screenshot.endsWith('.png'), true)
  assert.equal(r.report.error.code, 'INTERNAL')
  assert.equal(callsNamed(client, 'web.snapshot').length, 1)
})

test('known typed text is scrubbed from error messages', async (t) => {
  const client = fakeClient({
    snapshotFor: ({ index }) => makeSnapshot({ index, names: ['Start'] }),
    onAction: {
      'web.click': () => { throw new Error('boom hunter2') },
    },
  })
  const plan = {
    url: APP_URL,
    target: TAB,
    steps: [
      { action: 'type', ref: 'p1:0', text: 'hunter2' },
      { action: 'click', ref: 'p1:0' },
    ],
  }

  const r = await runPlan({ client, plan, outDir: tmpOut(t) })

  assert.equal(r.ok, false)
  assert.equal(r.report.error.code, 'INTERNAL')
  assert.equal(r.report.error.message.includes('hunter2'), false)
  assert.equal(r.report.error.message.includes('[redacted]'), true)
  const raw = readFileSync(r.reportPath, 'utf8')
  assert.equal(raw.includes('hunter2'), false)
})

test('null timeoutMs/intervalMs are rejected, not treated as defaults', async (t) => {
  const client = fakeClient()
  const emptyPlan = { url: APP_URL, target: TAB, steps: [] }

  await assert.rejects(
    () => runPlan({ client, plan: emptyPlan, outDir: tmpOut(t), timeoutMs: null }),
    (error) => error.code === 'BAD_ARGS',
  )
  await assert.rejects(
    () => runPlan({ client, plan: emptyPlan, outDir: tmpOut(t), intervalMs: null }),
    (error) => error.code === 'BAD_ARGS',
  )

  const nullStepPlan = {
    url: APP_URL,
    target: TAB,
    steps: [{ action: 'wait_for', kind: 'exists', ref: 'name:X', timeoutMs: null }],
  }
  await assert.rejects(
    () => runPlan({ client, plan: nullStepPlan, outDir: tmpOut(t) }),
    (error) => error.code === 'BAD_ARGS',
  )
  assert.deepEqual(client.calls, [])
})
