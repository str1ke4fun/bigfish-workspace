import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { runPlan } from '../examples/saas-test.mjs'

const TAB = { kind: 'tab', browserPid: 4242, targetId: 'T1', tabId: 'tab-1' }
const APP_URL = 'https://app.example.test/'

function makeSnapshot({ index, url = APP_URL, title = 'App', elements = [], snapshotId, imagePath }) {
  return {
    target: TAB,
    url,
    title,
    detail: 'full',
    snapshotId: snapshotId ?? `snap-${index + 1}`,
    captureId: '',
    source: 'cdp',
    image: { path: imagePath ?? `/tmp/media/step-${index + 1}.png`, width: 10, height: 10 },
    elements,
    truncated: false,
  }
}

/**
 * Fake client: records every call and serves snapshots by their 0-based call
 * index. The runner takes one baseline snapshot after the initial navigation,
 * so index 0 is that baseline and each later index belongs to a plan step.
 */
function fakeClient({ snapshotFor, onAction } = {}) {
  const calls = []
  let snapshotIndex = 0
  return {
    calls,
    async call(name, args = {}) {
      calls.push({ name, args })
      if (name === 'workspace.browser') return { ok: true, target: TAB, browserPid: TAB.browserPid, targetId: TAB.targetId, tabId: TAB.tabId }
      if (name === 'web.navigate') return { target: TAB, url: args.url, title: 'App' }
      if (name === 'web.snapshot') {
        const index = snapshotIndex
        snapshotIndex += 1
        const snap = snapshotFor
          ? snapshotFor({ args, index })
          : makeSnapshot({ index })
        if (!snap) throw new Error(`fake client has no snapshot for index ${index}`)
        return snap
      }
      const custom = onAction?.[name]
      if (custom) return custom(args)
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

test('a failing assertion keeps the step screenshot and stops', async (t) => {
  const outDir = tmpOut(t)
  const client = fakeClient({
    snapshotFor: ({ index }) => makeSnapshot({
      index,
      elements: index === 0
        ? []
        : [{ ref: 'e1', role: 'heading', name: 'Welcome', value: '', actions: [], frame: null }],
    }),
  })
  const plan = {
    url: APP_URL,
    target: TAB,
    steps: [
      { action: 'click', ref: 'e1' },
      { action: 'click', ref: 'e2' },
    ],
    asserts: [{ step: 1, kind: 'text', ref: 'e1', text: 'Not on this page' }],
  }

  const r = await runPlan({ client, plan, outDir })

  assert.equal(r.ok, false)
  assert.equal(r.steps.length, 1, 'the run stops at the failing step')
  assert.equal(r.steps.at(-1).screenshot.endsWith('.png'), true)
  assert.equal(r.steps.at(-1).assertion.ok, false)
  const clickCalls = client.calls.filter((call) => call.name === 'web.click')
  assert.equal(clickCalls.length, 1, 'later steps never run')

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
      elements: index === 0
        ? []
        : [{ ref: 'e1', role: 'heading', name: 'Welcome', value: '', actions: [], frame: null }],
    }),
  })
  const plan = {
    url: APP_URL,
    steps: [
      { action: 'type', ref: 'e1', text: 'hunter2', replace: true },
      { action: 'click', ref: 'e2' },
    ],
    asserts: [
      { step: 1, kind: 'exists', ref: 'e1' },
      { step: 1, kind: 'text', ref: 'e1', text: 'Welcome' },
      { step: 2, kind: 'url_contains', text: 'app.example.test' },
      { step: 2, kind: 'title_contains', text: 'App' },
    ],
  }

  const r = await runPlan({ client, plan, outDir })

  assert.equal(r.ok, true)
  assert.equal(r.steps.length, 2)
  assert.deepEqual(readdirSync(outDir), ['report.json'])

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
  const plan = { url: APP_URL, steps: [{ action: 'hover', ref: 'e1' }] }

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
      elements: index === 0
        ? []
        : [{ ref: 'e1', role: 'heading', name: 'Welcome', value: '', actions: [], frame: null }],
    }),
  })
  const plan = {
    url: APP_URL,
    target: TAB,
    steps: [
      { action: 'click', ref: 'e1' },
      { action: 'click', ref: 'e2' },
    ],
    asserts: [{ step: 2, kind: 'exists', ref: 'e1' }],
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
  assert.equal(r.steps[0].snapshotId, 'snap-2')
  assert.equal(r.steps[1].snapshotId, 'snap-3')
})

test('without a plan target the runner opens a browser tab and navigates first', async (t) => {
  const client = fakeClient()
  const plan = { url: APP_URL, steps: [{ action: 'click', ref: 'e1' }] }

  const r = await runPlan({ client, plan, outDir: tmpOut(t) })

  assert.equal(r.ok, true)
  assert.deepEqual(
    client.calls.slice(0, 3).map((call) => call.name),
    ['workspace.browser', 'web.navigate', 'web.snapshot'],
  )
  assert.equal(client.calls[0].args.mode, 'isolated_named')
  assert.equal(client.calls[0].args.name, 'saas-test')
  assert.equal(client.calls[1].args.url, APP_URL)
  assert.deepEqual(client.calls.find((call) => call.name === 'web.click').args.target, TAB)
})

test('a provided plan target skips workspace.browser', async (t) => {
  const client = fakeClient()
  const plan = { url: APP_URL, target: TAB, steps: [{ action: 'click', ref: 'e1' }] }

  await runPlan({ client, plan, outDir: tmpOut(t) })

  assert.equal(client.calls.some((call) => call.name === 'workspace.browser'), false)
  assert.equal(client.calls[0].name, 'web.navigate')
})

test('wait_for polls snapshots on the injected clock until the condition holds', async (t) => {
  let clock = 0
  const sleeps = []
  const match = (index) => makeSnapshot({
    index,
    elements: index === 0
      ? []
      : [{ ref: 'e1', role: 'heading', name: 'Done', value: '', actions: [], frame: null }],
  })
  const client = fakeClient({
    snapshotFor: ({ index }) => (index >= 2 ? match(index) : makeSnapshot({ index })),
  })
  const plan = {
    url: APP_URL,
    target: TAB,
    steps: [{ action: 'wait_for', kind: 'exists', ref: 'e1', timeoutMs: 1000, intervalMs: 100 }],
    asserts: [{ step: 1, kind: 'exists', ref: 'e1' }],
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
  assert.equal(client.calls.filter((call) => call.name === 'web.snapshot').length, 4)
  assert.equal(r.steps[0].screenshot.endsWith('.png'), true)
})

test('wait_for times out with a kept failure screenshot and an ok:false report', async (t) => {
  let clock = 0
  const client = fakeClient({ snapshotFor: ({ index }) => makeSnapshot({ index }) })
  const plan = {
    url: APP_URL,
    target: TAB,
    steps: [{ action: 'wait_for', kind: 'exists', ref: 'missing', timeoutMs: 1000, intervalMs: 500 }],
  }

  const r = await runPlan({
    client,
    plan,
    outDir: tmpOut(t),
    now: () => clock,
    sleep: async (ms) => { clock += ms },
  })

  assert.equal(r.ok, false)
  assert.equal(r.steps.length, 1)
  assert.equal(r.steps[0].screenshot.endsWith('.png'), true)
  assert.equal(r.report.error.code, 'NOT_FOUND')
  const report = JSON.parse(readFileSync(r.reportPath, 'utf8'))
  assert.equal(report.ok, false)
})

test('an action error keeps a failure screenshot and stops the run', async (t) => {
  const client = fakeClient({
    onAction: {
      'web.click': () => { throw new Error('boom') },
    },
  })
  const plan = {
    url: APP_URL,
    target: TAB,
    steps: [
      { action: 'click', ref: 'e1' },
      { action: 'click', ref: 'e2' },
    ],
  }

  const r = await runPlan({ client, plan, outDir: tmpOut(t) })

  assert.equal(r.ok, false)
  assert.equal(r.steps.length, 1)
  assert.equal(r.steps[0].screenshot.endsWith('.png'), true)
  assert.equal(client.calls.filter((call) => call.name === 'web.click').length, 1)
  assert.equal(r.report.error.code, 'INTERNAL')
})
