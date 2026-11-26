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
 * ref 会在动作前对“当前快照”解析：
 *   - `p<snapshot>:<index>`：前缀改写成当前快照 id，保留 index；该 index
 *     不在当前快照时返回 `TARGET_GONE`。
 *   - `name:<exact>` 或裸字符串：按元素 name 精确匹配，使用它当前的 ref；
 *     找不到时返回 `TARGET_GONE`。
 * 断言/等待条件里的 ref 也按同样规则解析；解析不到就是断言失败。
 *
 * `runPlan` 在 `plan.url` 上先导航，再做一次基线快照（让 ref 指向当前
 * 快照），然后逐步执行、每步截图并评估该步的断言。断言失败或动作报错都
 * 会停下、保留失败截图，并写入 `report.json`。setup 阶段失败时，若已有
 * target，也会补一张 step 0 的 `setup` 证据截图。
 *
 * `detail` 默认 `full`，会保留元素 name/value（即不脱敏正文），文本断言
 * 依赖这一点；改成 `structure`/`none` 时正文会被脱敏，且服务端会拒绝
 * `screenshot:true`。本示例不会私自把调用者的 detail 改成 full。
 *
 * 报告不会包含 `type.text` 的原文：计划副本里的输入文本会替换为
 * `[redacted]`，`error.message` 里出现的已知输入文本也会被替换。
 *
 * CLI（推荐用环境变量或 stdin 传 lease，避免出现在进程参数里）：
 *   GUI_KIT_LEASE=… node examples/saas-test.mjs <plan.json> --url <service> [--out <dir>]
 *   printf '%s' "$SECRET" | node examples/saas-test.mjs <plan.json> --url <service>
 * 为了兼容仍支持 `--lease <secret>`。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { createClient } from '../lib/client.js'
import { GuiError } from '../lib/errors.js'

const SUPPORTED_ACTIONS = new Set(['navigate', 'click', 'type', 'select', 'upload', 'wait_for'])
const CONDITION_KINDS = new Set(['exists', 'text', 'url_contains', 'title_contains'])
const DETAILS = new Set(['full', 'structure', 'image', 'none'])
const REDACTED = '[redacted]'
const DEFAULT_TIMEOUT_MS = 5000
const DEFAULT_INTERVAL_MS = 100
const PREFIXED_REF = /^p\d+:(.+)$/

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

/**
 * Normalize a duration: only `undefined` takes the fallback. `null`, NaN,
 * negatives and non-numbers are rejected instead of silently becoming a
 * default (a JSON `null` must not disable the wait timeout).
 */
function normalizeDuration(value, name, fallback) {
  if (value === undefined) return fallback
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
      normalizeDuration(step.timeoutMs, `${label}.timeoutMs`, DEFAULT_TIMEOUT_MS)
      const interval = normalizeDuration(step.intervalMs, `${label}.intervalMs`, DEFAULT_INTERVAL_MS)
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
 * Resolve a plan ref against one snapshot.
 *
 * `p<snapshot>:<index>` is re-prefixed with the current snapshot id while
 * keeping the element index. Anything else (`name:<exact>` or a bare string)
 * is an exact element-name lookup. Returns the live ref or null.
 */
function resolveRef(snapshot, ref) {
  const text = typeof ref === 'string' ? ref.trim() : ''
  if (!text) return null
  const elements = Array.isArray(snapshot?.elements) ? snapshot.elements : []
  const prefixed = PREFIXED_REF.exec(text)
  if (prefixed) {
    const snapshotId = snapshotIdOf(snapshot)
    if (!snapshotId) return null
    const resolved = `${snapshotId}:${prefixed[1]}`
    return elements.some((element) => element?.ref === resolved) ? resolved : null
  }
  const name = text.startsWith('name:') ? text.slice('name:'.length) : text
  if (!name) return null
  const match = elements.find((element) => element?.name === name)
  return isNonEmptyString(match?.ref) ? match.ref : null
}

/** Resolve an action's ref or fail `TARGET_GONE` before any action call. */
function resolveStepRef(step, snapshot) {
  const resolved = resolveRef(snapshot, step.ref)
  if (!resolved) {
    throw new GuiError('TARGET_GONE', `ref ${step.ref} is not present in the current snapshot`)
  }
  return resolved
}

/**
 * Evaluate one `exists`/`text`/`url_contains`/`title_contains` condition
 * against the latest snapshot. A condition ref is resolved against that same
 * snapshot first; text matches the snapshot's (possibly redacted) name/value
 * fields, so a full-detail snapshot matches real text while a structure
 * snapshot only matches what survived redaction.
 */
function evaluateCondition(condition, snapshot) {
  const { kind } = condition
  const elements = Array.isArray(snapshot?.elements) ? snapshot.elements : []
  const result = { kind, ok: false }
  if (condition.ref !== undefined) result.ref = condition.ref
  if (condition.text !== undefined) result.text = condition.text

  switch (kind) {
    case 'exists': {
      const resolved = resolveRef(snapshot, condition.ref)
      result.ok = resolved !== null
      result.message = result.ok
        ? `ref ${condition.ref} is present`
        : `ref ${condition.ref} is missing`
      break
    }
    case 'text': {
      let scoped = elements
      if (condition.ref !== undefined) {
        const resolved = resolveRef(snapshot, condition.ref)
        if (!resolved) {
          result.message = `ref ${condition.ref} is missing`
          break
        }
        scoped = elements.filter((element) => element?.ref === resolved)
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

/** Every non-empty `type.text` in the plan, longest first for safe replacing. */
function typedSecrets(plan) {
  return (plan.steps ?? [])
    .filter((step) => step?.action === 'type' && isNonEmptyString(step.text))
    .map((step) => step.text)
    .sort((left, right) => right.length - left.length)
}

/** Keep known typed secrets out of free-form report text (e.g. error messages). */
function scrubSecrets(text, secrets) {
  let output = String(text ?? '')
  for (const secret of secrets) {
    if (secret) output = output.split(secret).join(REDACTED)
  }
  return output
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
 * @param {'full'|'structure'|'image'|'none'} [options.detail] Snapshot detail
 *   forwarded verbatim. Defaults to `full`, which keeps element name/value text
 *   (needed for text assertions). `structure`/`none` redact body text and
 *   cannot take a step screenshot; this runner never rewrites it to `full`.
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
  detail = 'full',
} = {}) {
  validateClient(client)
  if (!isNonEmptyString(outDir)) bad('runPlan requires an outDir')
  const assertGroups = validatePlan(plan)
  if (!DETAILS.has(detail)) bad(`detail must be one of ${[...DETAILS].join(', ')}`)
  const waitTimeout = normalizeDuration(timeoutMs, 'timeoutMs', DEFAULT_TIMEOUT_MS)
  const waitInterval = normalizeDuration(intervalMs, 'intervalMs', DEFAULT_INTERVAL_MS)
  if (waitInterval <= 0) bad('intervalMs must be greater than zero')
  if (typeof now !== 'function') bad('now must be a function')
  if (typeof sleep !== 'function') bad('sleep must be a function')

  const startedAt = new Date().toISOString()
  const steps = []
  const secrets = typedSecrets(plan)
  let ok = true
  let error = null
  let target = plan.target ?? null
  let currentSnapshot = null

  /** One snapshot call; a requested image must actually carry a media path. */
  async function takeSnapshot({ screenshot }) {
    const snapshot = await client.call('web.snapshot', { target, detail, screenshot })
    if (screenshot && imagePathOf(snapshot) === null) {
      throw new GuiError('CAPTURE_INVALID', 'web.snapshot returned no image path')
    }
    return snapshot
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
    const limit = normalizeDuration(step.timeoutMs, 'timeoutMs', waitTimeout)
    const interval = normalizeDuration(step.intervalMs, 'intervalMs', waitInterval)
    if (interval <= 0) bad('wait_for intervalMs must be greater than zero')
    // The iteration cap makes a frozen/injected clock terminate even when the
    // clock never advances.
    const maxIterations = Math.ceil(limit / interval) + 1

    const start = now()
    let attempts = 0
    for (;;) {
      attempts += 1
      const snapshot = await takeSnapshot({ screenshot: false })
      if (evaluateCondition(step, snapshot).ok) return
      if (attempts >= maxIterations || now() - start >= limit) {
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
    // the plan's refs resolvable for the first input step without adding a
    // plan step. Later steps resolve against the snapshot taken after the
    // previous step.
    await client.call('web.navigate', { target, url: plan.url })
    currentSnapshot = await takeSnapshot({ screenshot: false })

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
        if (step.action === 'wait_for') {
          await waitFor(step)
        } else if (step.action !== 'navigate') {
          // Resolve the ref against the snapshot the previous step produced.
          const resolved = { ...step, ref: resolveStepRef(step, currentSnapshot) }
          await performAction(resolved)
        } else {
          await performAction(step)
        }

        const snapshot = await takeSnapshot({ screenshot: true })
        currentSnapshot = snapshot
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
    // Setup failures (browser/navigate/baseline) still get one evidence shot
    // when a target already exists. Step 0 never collides with plan steps.
    const setup = {
      step: 0,
      action: 'setup',
      target,
      snapshotId: '',
      screenshot: null,
      assertion: null,
    }
    if (target) {
      try {
        const snapshot = await takeSnapshot({ screenshot: true })
        setup.snapshotId = snapshotIdOf(snapshot)
        setup.screenshot = imagePathOf(snapshot)
      } catch {
        // A screenshot can fail for the same reason setup did; keep the error.
      }
    }
    steps.push(setup)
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
  if (error) {
    report.error = {
      code: error.code,
      message: scrubSecrets(error.message, secrets),
    }
  }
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
  if (!options.planPath) {
    throw new Error(
      'usage: saas-test.mjs <plan.json> --url <service> [--out <dir>] '
      + '(lease from GUI_KIT_LEASE, stdin, or --lease <secret>)',
    )
  }
  if (!options.url) throw new Error('missing --url <service>')
  return options
}

/** Read a lease secret from stdin when it is piped; a TTY is never read. */
async function readLeaseFromStdin() {
  if (process.stdin.isTTY) return ''
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  return text.trim()
}

async function main(argv) {
  const options = parseCliArgs(argv)
  const plan = JSON.parse(readFileSync(options.planPath, 'utf8'))
  // Prefer the environment or piped stdin so the secret stays out of argv.
  const lease = options.lease || process.env.GUI_KIT_LEASE || await readLeaseFromStdin()
  if (!lease) throw new Error('missing lease: set GUI_KIT_LEASE, pipe it on stdin, or use --lease <secret>')
  const client = createClient({ url: options.url, lease })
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
