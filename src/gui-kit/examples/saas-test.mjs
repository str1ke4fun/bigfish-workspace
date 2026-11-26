#!/usr/bin/env node
/**
 * saas-test.mjs —— 一个最小的 SaaS 测试跑批示例（非核心）。
 *
 * 计划形状（JSON）：
 *
 *   {
 *     "url": "https://app.example.test/",
 *     "target": { "kind": "tab", ... },   // 可选；省略时用 workspace.browser 开标签页
 *     "steps": [
 *       { "action": "click", "ref": "e12" },
 *       { "action": "type", "ref": "e13", "text": "…" },
 *       { "action": "wait_for", "kind": "exists", "ref": "e20", "timeoutMs": 5000 }
 *     ],
 *     "asserts": [
 *       { "step": 1, "kind": "exists", "ref": "e20" },
 *       { "step": 2, "kind": "text", "ref": "e21", "text": "已完成" }
 *     ]
 *   }
 *
 * 支持的 action：navigate / click / type / select / upload / wait_for。
 * 断言（以及 wait_for 的条件）支持：exists / text / url_contains /
 * title_contains。`step` 从 1 开始编号，对应 `plan.steps` 的位置。
 *
 * `runPlan` 在 `plan.url` 上先导航，再做一次基线快照（让 plan 里的 ref
 * 成为“最新快照”的 ref），然后逐步执行、每步截图并评估该步的断言。断言
 * 失败或动作报错都会停下、保留失败截图，并写入 `report.json`。
 *
 * 报告不会包含 `type.text` 的原文：计划副本里的输入文本会替换为
 * `[redacted]`。
 *
 * CLI：
 *   node examples/saas-test.mjs <plan.json> --lease <secret> --url <service> [--out <dir>]
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { createClient } from '../lib/client.js'
import { GuiError } from '../lib/errors.js'

const SUPPORTED_ACTIONS = new Set(['navigate', 'click', 'type', 'select', 'upload', 'wait_for'])
const CONDITION_KINDS = new Set(['exists', 'text', 'url_contains', 'title_contains'])
const REDACTED = '[redacted]'
const DEFAULT_TIMEOUT_MS = 5000
const DEFAULT_INTERVAL_MS = 100

function bad(message) {
  throw new GuiError('BAD_ARGS', message)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function requireNonEmptyString(value, name) {
  if (!isNonEmptyString(value)) bad(`${name} must be a non-empty string`)
  return value
}

function requireText(value, name, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') bad(`${name} must be a string`)
  if (!allowEmpty && value === '') bad(`${name} must not be empty`)
  return value
}

function optionalPositive(value, name, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    bad(`${name} must be a non-negative finite number`)
  }
  return value
}

function requireCondition(holder, label) {
  if (!holder || typeof holder !== 'object') bad(`${label} must be an object`)
  if (!CONDITION_KINDS.has(holder.kind)) {
    bad(`${label} has an unsupported kind: ${String(holder.kind)}`)
  }
  if (holder.kind === 'exists') {
    requireNonEmptyString(holder.ref, `${label}.ref`)
  } else if (holder.kind === 'text') {
    requireText(holder.text, `${label}.text`)
    if (holder.ref !== undefined) requireNonEmptyString(holder.ref, `${label}.ref`)
  } else {
    requireText(holder.text, `${label}.text`)
  }
  return holder
}

function validateStep(step, index) {
  const label = `steps[${index}]`
  if (!step || typeof step !== 'object' || Array.isArray(step)) bad(`${label} must be an object`)
  if (!SUPPORTED_ACTIONS.has(step.action)) {
    bad(`${label} has an unsupported action: ${String(step.action)}`)
  }

  switch (step.action) {
    case 'navigate':
      requireNonEmptyString(step.url, `${label}.url`)
      break
    case 'click':
      requireNonEmptyString(step.ref, `${label}.ref`)
      break
    case 'type':
      requireNonEmptyString(step.ref, `${label}.ref`)
      requireText(step.text, `${label}.text`, { allowEmpty: true })
      if (step.replace !== undefined && typeof step.replace !== 'boolean') {
        bad(`${label}.replace must be a boolean`)
      }
      break
    case 'select':
      requireNonEmptyString(step.ref, `${label}.ref`)
      requireText(step.value, `${label}.value`, { allowEmpty: true })
      break
    case 'upload':
      requireNonEmptyString(step.ref, `${label}.ref`)
      if (!Array.isArray(step.paths) || step.paths.length === 0) {
        bad(`${label}.paths must be a non-empty array`)
      }
      for (const [pathIndex, path] of step.paths.entries()) {
        requireNonEmptyString(path, `${label}.paths[${pathIndex}]`)
      }
      break
    case 'wait_for': {
      requireCondition(step, label)
      optionalPositive(step.timeoutMs, `${label}.timeoutMs`, DEFAULT_TIMEOUT_MS)
      const interval = optionalPositive(step.intervalMs, `${label}.intervalMs`, DEFAULT_INTERVAL_MS)
      if (interval <= 0) bad(`${label}.intervalMs must be greater than zero`)
      break
    }
    default:
      // SUPPORTED_ACTIONS and this switch must stay in sync.
      bad(`${label} has an unsupported action: ${String(step.action)}`)
  }
}

/**
 * Validate the whole plan before any client call. A malformed plan (including
 * an unsupported action) is `BAD_ARGS` and never touches the browser.
 */
function validatePlan(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) bad('plan must be an object')
  requireNonEmptyString(plan.url, 'plan.url')
  if (!Array.isArray(plan.steps)) bad('plan.steps must be an array')
  if (plan.asserts !== undefined && !Array.isArray(plan.asserts)) {
    bad('plan.asserts must be an array')
  }
  if (plan.target !== undefined) {
    if (!plan.target || typeof plan.target !== 'object' || Array.isArray(plan.target)) {
      bad('plan.target must be an object')
    }
  }

  for (const [index, step] of plan.steps.entries()) validateStep(step, index)

  const groups = new Map()
  for (const [index, assertion] of (plan.asserts ?? []).entries()) {
    const label = `asserts[${index}]`
    requireCondition(assertion, label)
    if (!Number.isInteger(assertion.step) || assertion.step < 1 || assertion.step > plan.steps.length) {
      bad(`${label}.step must reference a plan step between 1 and ${plan.steps.length}`)
    }
    if (!groups.has(assertion.step)) groups.set(assertion.step, [])
    groups.get(assertion.step).push(assertion)
  }
  return groups
}

function validateClient(client) {
  if (!client || typeof client.call !== 'function') bad('runPlan requires a client with call()')
}

function snapshotIdOf(snapshot) {
  return String(snapshot?.snapshotId ?? snapshot?.snapshot_id ?? '')
}

function imagePathOf(snapshot) {
  const image = snapshot?.image
  if (typeof image === 'string' && image) return image
  if (image && typeof image.path === 'string' && image.path) return image.path
  return null
}

function elementHasText(element, text) {
  return String(element?.name ?? '').includes(text)
    || String(element?.value ?? '').includes(text)
    || String(element?.text ?? '').includes(text)
}

/**
 * Evaluate one `exists`/`text`/`url_contains`/`title_contains` condition
 * against the latest snapshot. Text matches the snapshot's (possibly redacted)
 * name/value fields; a full-detail snapshot therefore matches real text while
 * a structure snapshot only matches what survived redaction.
 */
function evaluateCondition(condition, snapshot) {
  const { kind } = condition
  const elements = Array.isArray(snapshot?.elements) ? snapshot.elements : []
  const result = { kind, ok: false }
  if (condition.ref !== undefined) result.ref = condition.ref
  if (condition.text !== undefined) result.text = condition.text

  switch (kind) {
    case 'exists':
      result.ok = elements.some((element) => element?.ref === condition.ref)
      result.message = result.ok
        ? `ref ${condition.ref} is present`
        : `ref ${condition.ref} is missing`
      break
    case 'text': {
      const scoped = condition.ref === undefined
        ? elements
        : elements.filter((element) => element?.ref === condition.ref)
      if (condition.ref !== undefined && scoped.length === 0) {
        result.message = `ref ${condition.ref} is missing`
        break
      }
      result.ok = scoped.some((element) => elementHasText(element, condition.text))
      result.message = result.ok
        ? `text "${condition.text}" is present`
        : `text "${condition.text}" is not present`
      break
    }
    case 'url_contains':
      result.ok = String(snapshot?.url ?? '').includes(condition.text)
      result.message = result.ok
        ? `url contains "${condition.text}"`
        : `url "${String(snapshot?.url ?? '')}" does not contain "${condition.text}"`
      break
    case 'title_contains':
      result.ok = String(snapshot?.title ?? '').includes(condition.text)
      result.message = result.ok
        ? `title contains "${condition.text}"`
        : `title "${String(snapshot?.title ?? '')}" does not contain "${condition.text}"`
      break
    default:
      bad(`unsupported condition kind: ${String(kind)}`)
  }
  return result
}

function errorInfo(error) {
  return {
    code: isNonEmptyString(error?.code) ? error.code : 'INTERNAL',
    message: String(error?.message ?? error).slice(0, 500),
  }
}

/** Replace typed secrets in the plan copy that goes into the report. */
function sanitizePlan(plan) {
  const copy = JSON.parse(JSON.stringify(plan))
  for (const step of copy.steps ?? []) {
    if (step && step.action === 'type' && typeof step.text === 'string') step.text = REDACTED
  }
  return copy
}

function browserArgs(plan) {
  const mode = plan.mode ?? 'isolated_named'
  const args = { mode }
  if (mode === 'isolated_named') args.name = isNonEmptyString(plan.name) ? plan.name : 'saas-test'
  if (plan.display !== undefined) args.display = plan.display
  return args
}

/**
 * Run a JSON test plan against the gui-kit HTTP client.
 *
 * @param {object} options
 * @param {{ call(name: string, args?: object): Promise<unknown> }} options.client
 * @param {object} options.plan
 * @param {string} options.outDir Directory that receives `report.json`.
 * @param {() => number} [options.now] Clock override used only by `wait_for`.
 * @param {(ms: number) => Promise<void>} [options.sleep] Sleep override.
 * @param {number} [options.timeoutMs] Default wait_for timeout (5000).
 * @param {number} [options.intervalMs] Default wait_for poll interval (100).
 * @returns {Promise<{ ok: boolean, reportPath: string, steps: object[], report: object }>}
 */
export async function runPlan({
  client,
  plan,
  outDir,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  intervalMs = DEFAULT_INTERVAL_MS,
} = {}) {
  validateClient(client)
  if (!isNonEmptyString(outDir)) bad('runPlan requires an outDir')
  const assertGroups = validatePlan(plan)
  optionalPositive(timeoutMs, 'timeoutMs', DEFAULT_TIMEOUT_MS)
  optionalPositive(intervalMs, 'intervalMs', DEFAULT_INTERVAL_MS)
  if (intervalMs <= 0) bad('intervalMs must be greater than zero')
  if (typeof now !== 'function') bad('now must be a function')
  if (typeof sleep !== 'function') bad('sleep must be a function')

  const startedAt = new Date().toISOString()
  const steps = []
  let ok = true
  let error = null
  let target = plan.target ?? null

  async function takeSnapshot({ screenshot }) {
    return client.call('web.snapshot', { target, detail: 'full', screenshot })
  }

  /** Capture evidence after a failure, swallowing a second failure. */
  async function captureEvidence(entry) {
    if (entry.screenshot) return
    try {
      const snapshot = await takeSnapshot({ screenshot: true })
      entry.snapshotId = snapshotIdOf(snapshot)
      entry.screenshot = imagePathOf(snapshot)
    } catch {
      // The run already failed; a missing evidence image must not mask it.
    }
  }

  async function waitFor(step) {
    const limit = optionalPositive(step.timeoutMs, 'timeoutMs', timeoutMs)
    const interval = optionalPositive(step.intervalMs, 'intervalMs', intervalMs)
    if (interval <= 0) bad('wait_for intervalMs must be greater than zero')

    const start = now()
    for (;;) {
      const snapshot = await takeSnapshot({ screenshot: false })
      if (evaluateCondition(step, snapshot).ok) return
      if (now() - start >= limit) {
        throw new GuiError(
          'NOT_FOUND',
          `wait_for timed out after ${limit}ms: ${step.kind} ${step.ref ?? step.text ?? ''}`.trim(),
        )
      }
      await sleep(interval)
    }
  }

  async function performAction(step) {
    switch (step.action) {
      case 'navigate':
        return client.call('web.navigate', { target, url: step.url })
      case 'click':
        return client.call('web.click', { target, ref: step.ref })
      case 'type': {
        const args = { target, ref: step.ref, text: step.text }
        if (step.replace !== undefined) args.replace = step.replace
        return client.call('web.type', args)
      }
      case 'select':
        return client.call('web.select', { target, ref: step.ref, value: step.value })
      case 'upload':
        return client.call('web.upload', { target, ref: step.ref, paths: step.paths })
      default:
        // Validation already rejected this; keep the guard for safety.
        bad(`unsupported action: ${String(step.action)}`)
    }
  }

  try {
    if (!target) {
      const opened = await client.call('workspace.browser', browserArgs(plan))
      target = opened?.target ?? null
      if (!target) throw new GuiError('BAD_ARGS', 'workspace.browser returned no tab target')
    }

    // The initial navigation invalidates every ref; a baseline snapshot makes
    // plan refs "fresh" for the first input step without adding a plan step.
    await client.call('web.navigate', { target, url: plan.url })
    await takeSnapshot({ screenshot: false })

    for (const [index, step] of plan.steps.entries()) {
      const stepNo = index + 1
      const entry = {
        step: stepNo,
        action: step.action,
        target,
        snapshotId: '',
        screenshot: null,
        assertion: null,
      }
      steps.push(entry)

      try {
        if (step.action === 'wait_for') await waitFor(step)
        else await performAction(step)

        const snapshot = await takeSnapshot({ screenshot: true })
        entry.snapshotId = snapshotIdOf(snapshot)
        entry.screenshot = imagePathOf(snapshot)

        const group = assertGroups.get(stepNo)
        if (group) {
          const checks = group.map((assertion) => evaluateCondition(assertion, snapshot))
          entry.assertion = { ok: checks.every((check) => check.ok), checks }
          if (!entry.assertion.ok) {
            const failed = checks.find((check) => !check.ok)
            error = { code: 'ASSERTION_FAILED', message: failed?.message ?? 'assertion failed' }
            ok = false
            break
          }
        }
      } catch (failure) {
        await captureEvidence(entry)
        error = errorInfo(failure)
        ok = false
        break
      }
    }
  } catch (failure) {
    error = errorInfo(failure)
    ok = false
  }

  const finishedAt = new Date().toISOString()
  mkdirSync(outDir, { recursive: true })
  const reportPath = join(outDir, 'report.json')
  const report = {
    ok,
    plan: sanitizePlan(plan),
    steps,
    startedAt,
    finishedAt,
  }
  if (error) report.error = error
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`)

  return { ok, reportPath, steps, report }
}

function parseCliArgs(argv) {
  const options = { planPath: '', lease: '', url: '', outDir: 'saas-test-out' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--lease') {
      options.lease = argv[index += 1] ?? ''
    } else if (arg === '--url') {
      options.url = argv[index += 1] ?? ''
    } else if (arg === '--out') {
      options.outDir = argv[index += 1] ?? ''
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option: ${arg}`)
    } else if (!options.planPath) {
      options.planPath = arg
    } else {
      throw new Error(`unexpected argument: ${arg}`)
    }
  }
  if (!options.planPath) throw new Error('usage: saas-test.mjs <plan.json> --lease <secret> --url <service> [--out <dir>]')
  if (!options.lease) throw new Error('missing --lease <secret>')
  if (!options.url) throw new Error('missing --url <service>')
  return options
}

async function main(argv) {
  const options = parseCliArgs(argv)
  const plan = JSON.parse(readFileSync(options.planPath, 'utf8'))
  const client = createClient({ url: options.url, lease: options.lease })
  const result = await runPlan({ client, plan, outDir: options.outDir })
  if (result.ok) {
    console.log(`ok: ${result.reportPath}`)
  } else {
    console.error(`failed (${result.report.error?.code ?? 'ERROR'}): ${result.report.error?.message ?? ''}`)
    console.log(`report: ${result.reportPath}`)
    process.exitCode = 1
  }
}

const entry = process.argv[1]
// `node --test` also picks up `*-test.mjs`, so the CLI must not run there.
const inTestRunner = Boolean(process.env.NODE_TEST_CONTEXT)
if (!inTestRunner && entry && import.meta.url === pathToFileURL(entry).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error?.message ?? error)
    process.exitCode = 1
  })
}
