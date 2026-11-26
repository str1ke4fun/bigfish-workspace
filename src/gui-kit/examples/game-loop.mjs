#!/usr/bin/env node
/**
 * game-loop.mjs —— 一个最小的“观察 → 决策 → 动作”游戏循环示例（非核心）。
 *
 * 循环形状：
 *
 *   frames.start
 *     ↓
 *   frames.next ——→ strategy({ frame, tick }) ——→ act.click / act.key
 *     ↑                                              ↓
 *     └───────────── shouldStop / maxTicks ←─────────┘
 *   frames.stop（finally，任何错误路径都会执行）
 *
 * `runLoop` 只通过 `client.call(...)` 与 gui-kit 交互，不 import driver 或
 * frames 模块。策略是调用方代码：它拿到当前帧和 1-based tick，返回一个动作
 * 数组；示例不内置任何游戏规则。
 *
 * 动作形状（validateActions 会在任何 act.* 调用前检查）：
 *   { action: 'click', ref }                      按元素点击
 *   { action: 'click', x, y, captureId }          按截图坐标点击
 *   { action: 'key', key, modifiers? }            按键/组合键
 *   三者都可以带 `delivery: 'background' | 'foreground'`。示例只转发调用方
 *   显式给出的 delivery；不传时由服务端使用默认的 background，绝不自行升级。
 *
 * 错误约定：
 *   - 参数/策略形状错误（缺 maxTicks、策略不返回数组、动作类型不支持等）是
 *     `BAD_ARGS`，在 `frames.stop` 之后抛出；
 *   - 运行期错误（帧流、策略抛错、act.* 或 frames.stop 失败）记录在返回值里：
 *     `{ ok: false, stoppedBy: 'error', error: { code, message } }`；stop 失败
 *     不会掩盖已经结束循环的原始错误；
 *   - `BACKGROUND_UNAVAILABLE` 只记录该动作失败，循环继续（同一 tick 的后续
 *     动作照常执行）；其他动作错误立即结束循环。
 *
 * 返回 `{ ok, ticks, actions, stoppedBy, error? }`：
 *   - `ticks`: `[{ tick, seq, actions: [...] }]`，只含帧序号，不含图片路径/字节；
 *   - `actions`: 每个执行过的动作一条 `{ tick, index, action, ok, code?, delivery? }`；
 *   - `stoppedBy`: `'maxTicks' | 'shouldStop' | 'error'`。
 *
 * CLI（推荐用环境变量传 lease；`--lease` 仅为兼容保留，会暴露在 argv 里）：
 *   GUI_KIT_LEASE=… node examples/game-loop.mjs --target 1234:5678 \
 *     [--url <service>] [--max-ticks <n>] [--interval-ms <n>] [--delivery <mode>]
 *   # 兼容写法：node examples/game-loop.mjs --target 1234:5678 --lease <secret>
 */

import { pathToFileURL } from 'node:url'

import { createClient } from '../lib/client.js'
import { GuiError } from '../lib/errors.js'

const DEFAULT_URL = 'http://127.0.0.1:8791'
const DEFAULT_MAX_TICKS = 10
const DEFAULT_INTERVAL_MS = 0
/**
 * `frames.next` throws `NO_NEW_FRAME` until the stream has captured its first
 * frame (or a newer one). Poll on this fixed interval instead of spinning or
 * reusing `intervalMs`, so the retry bound stays 50 × 100 ms regardless of the
 * caller's tick pacing.
 */
const FRAME_POLL_MS = 100
const MAX_EMPTY_FRAME_WAITS = 50
const DELIVERIES = new Set(['background', 'foreground'])
const ACTION_KINDS = new Set(['click', 'key'])
const MODIFIERS = new Set(['ctrl', 'shift', 'alt'])

/** Marker for caller-facing argument errors: thrown, never recorded. */
const BAD_ARGS = Symbol('game-loop.bad-args')

function bad(message) {
  const error = new GuiError('BAD_ARGS', message)
  error[BAD_ARGS] = true
  return error
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function codeOf(error) {
  return isNonEmptyString(error?.code) ? error.code : 'INTERNAL'
}

function errorInfo(error) {
  return {
    code: codeOf(error),
    message: String(error?.message ?? error).slice(0, 500),
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function validateClient(client) {
  if (!client || typeof client.call !== 'function') {
    throw bad('runLoop requires a client with call()')
  }
}

function validateTarget(target) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) {
    throw bad('runLoop requires a target object')
  }
  if (target.kind !== 'window') {
    throw bad("runLoop target must be { kind: 'window', pid, windowId }")
  }
  if (target.pid === undefined || target.pid === null || target.pid === '') {
    throw bad('runLoop target requires pid')
  }
  if (target.windowId === undefined || target.windowId === null || target.windowId === '') {
    throw bad('runLoop target requires windowId')
  }
}

function validateOptions({ strategy, maxTicks, shouldStop, intervalMs, sleep }) {
  if (typeof strategy !== 'function') throw bad('runLoop requires a strategy function')
  if (!Number.isInteger(maxTicks) || maxTicks <= 0) {
    throw bad('maxTicks must be a positive integer')
  }
  if (shouldStop !== undefined && shouldStop !== null && typeof shouldStop !== 'function') {
    throw bad('shouldStop must be a function')
  }
  if (!isFiniteNumber(intervalMs) || intervalMs < 0) {
    throw bad('intervalMs must be a non-negative finite number')
  }
  if (typeof sleep !== 'function') throw bad('sleep must be a function')
}

function deliveryOf(action) {
  if (action.delivery === undefined) return ''
  if (!DELIVERIES.has(action.delivery)) {
    throw bad("action delivery must be 'background' or 'foreground'")
  }
  return action.delivery
}

function validateClick(action) {
  const hasRef = action.ref !== undefined && action.ref !== null
  const hasXY = action.x !== undefined || action.y !== undefined
  if (hasRef && hasXY) throw bad('click action accepts either ref or x/y, not both')
  if (!hasRef && !hasXY) throw bad('click action requires ref or x/y')

  const args = {}
  if (hasRef) {
    if (!isNonEmptyString(action.ref)) throw bad('click action ref must be a non-empty string')
    args.ref = action.ref.trim()
  } else {
    if (!isFiniteNumber(action.x) || !isFiniteNumber(action.y)) {
      throw bad('click action requires numeric x and y')
    }
    if (!isNonEmptyString(action.captureId)) {
      throw bad('click action requires a captureId for coordinates')
    }
    args.x = action.x
    args.y = action.y
    args.captureId = action.captureId.trim()
  }
  return args
}

function validateKey(action) {
  if (!isNonEmptyString(action.key)) throw bad('key action requires a key')
  const args = { key: action.key.trim() }
  if (action.modifiers !== undefined && action.modifiers !== null) {
    if (!Array.isArray(action.modifiers)) throw bad('key action modifiers must be an array')
    for (const modifier of action.modifiers) {
      if (typeof modifier !== 'string' || !MODIFIERS.has(modifier.trim().toLowerCase())) {
        throw bad('key action modifiers must be ctrl, shift or alt')
      }
    }
    args.modifiers = action.modifiers.map((modifier) => modifier.trim().toLowerCase())
  }
  return args
}

/**
 * Validate the strategy's action list before any act.* call for that tick.
 * Returns `{ action, name, args }` records consumed by the executor.
 */
function validateActions(rawActions, target) {
  if (!Array.isArray(rawActions)) throw bad('strategy must return an array of actions')
  return rawActions.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw bad(`actions[${index}] must be an object`)
    }
    if (!ACTION_KINDS.has(raw.action)) {
      throw bad(`actions[${index}] has an unsupported action: ${String(raw.action)}`)
    }
    const delivery = deliveryOf(raw)
    const args = raw.action === 'click' ? validateClick(raw) : validateKey(raw)
    args.target = target
    if (delivery) args.delivery = delivery
    return {
      action: raw.action,
      name: raw.action === 'click' ? 'act.click' : 'act.key',
      args,
    }
  })
}

function validateFrame(frame) {
  if (!frame || typeof frame !== 'object' || !isFiniteNumber(frame.seq)) {
    throw new GuiError('CAPTURE_INVALID', 'frames.next returned no frame sequence')
  }
}

/**
 * Run a minimal observe → decide → act loop against one window target.
 *
 * @param {object} options
 * @param {{ call(name: string, args?: object): Promise<unknown> }} options.client
 * @param {{ kind: 'window', pid: number|string, windowId: number|string }} options.target
 * @param {(context: { frame: object, tick: number }) => object[] | Promise<object[]>} options.strategy
 * @param {number} options.maxTicks Required positive integer hard cap.
 * @param {(context: { tick: number, frame: object, result: object }) => boolean | Promise<boolean>} [options.shouldStop]
 * @param {number} [options.intervalMs] Sleep between ticks (default 0; the
 *   frame stream already paces captures).
 * @param {(ms: number) => Promise<void>} [options.sleep] Sleep override (tests).
 * @returns {Promise<{ ok: boolean, ticks: object[], actions: object[], stoppedBy: string, error?: object }>}
 */
export async function runLoop({
  client,
  target,
  strategy,
  maxTicks,
  shouldStop,
  intervalMs = DEFAULT_INTERVAL_MS,
  sleep = defaultSleep,
} = {}) {
  validateClient(client)
  validateTarget(target)
  validateOptions({ strategy, maxTicks, shouldStop, intervalMs, sleep })

  const result = {
    ok: false,
    ticks: [],
    actions: [],
    stoppedBy: 'error',
  }
  let framesId = null
  let cursor = null
  let failed = false
  let fatal = null

  /** Wait for one captured frame; an empty ring is retried, not fatal. */
  async function nextFrame() {
    for (let waits = 0; ; waits += 1) {
      const args = { framesId }
      if (cursor !== null) args.sinceSeq = cursor
      try {
        const frame = await client.call('frames.next', args)
        validateFrame(frame)
        cursor = frame.seq
        return frame
      } catch (error) {
        if (codeOf(error) !== 'NO_NEW_FRAME') throw error
        if (waits >= MAX_EMPTY_FRAME_WAITS) throw error
        await sleep(FRAME_POLL_MS)
      }
    }
  }

  try {
    const started = await client.call('frames.start', { target })
    const startedId = started?.framesId
    if (!isNonEmptyString(startedId)) {
      throw new GuiError('CAPTURE_INVALID', 'frames.start returned no framesId')
    }
    framesId = startedId

    for (let tick = 1; tick <= maxTicks; tick += 1) {
      const frame = await nextFrame()
      const actions = validateActions(await strategy({ frame, tick }), target)

      const tickResult = { tick, seq: frame.seq, actions: [] }
      result.ticks.push(tickResult)

      for (const [index, action] of actions.entries()) {
        const record = { tick, index, action: action.action, ok: true }
        try {
          const response = await client.call(action.name, action.args)
          const delivery = response?.delivery ?? action.args.delivery
          if (isNonEmptyString(delivery)) record.delivery = delivery
        } catch (error) {
          record.ok = false
          record.code = codeOf(error)
          if (isNonEmptyString(action.args.delivery)) record.delivery = action.args.delivery
          tickResult.actions.push(record)
          result.actions.push(record)
          if (record.code !== 'BACKGROUND_UNAVAILABLE') throw error
          continue
        }
        tickResult.actions.push(record)
        result.actions.push(record)
      }

      if (shouldStop && await shouldStop({ tick, frame, result: tickResult })) {
        result.ok = true
        result.stoppedBy = 'shouldStop'
        break
      }
      if (tick < maxTicks && intervalMs > 0) await sleep(intervalMs)
    }

    if (result.stoppedBy !== 'shouldStop') {
      result.ok = true
      result.stoppedBy = 'maxTicks'
    }
  } catch (error) {
    failed = true
    fatal = error
  } finally {
    if (isNonEmptyString(framesId)) {
      try {
        await client.call('frames.stop', { framesId })
      } catch (error) {
        // A stop failure must not mask the error that ended the loop.
        if (!failed) {
          failed = true
          fatal = error
        }
      }
    }
  }

  if (failed) {
    // Shape/argument mistakes are caller bugs: surface them as BAD_ARGS, but
    // only after the finally block has stopped the frame stream.
    if (fatal?.[BAD_ARGS]) throw fatal
    result.ok = false
    result.stoppedBy = 'error'
    result.error = errorInfo(fatal)
  }
  return result
}

export function parseTarget(value) {
  const match = /^(\d+):(\d+)$/.exec(String(value ?? '').trim())
  if (!match) throw new Error('--target must be <pid:windowId> (positive integers)')
  const pid = Number(match[1])
  const windowId = Number(match[2])
  if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(windowId) || windowId <= 0) {
    throw new Error('--target must be <pid:windowId> (positive safe integers)')
  }
  return { kind: 'window', pid, windowId }
}

function parsePositiveInt(value, name) {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`)
  return parsed
}

function parseArgs(argv) {
  const options = {
    target: null,
    lease: '',
    url: '',
    maxTicks: DEFAULT_MAX_TICKS,
    intervalMs: DEFAULT_INTERVAL_MS,
    delivery: '',
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    switch (arg) {
      case '--target':
        options.target = parseTarget(argv[index += 1])
        break
      case '--lease':
        options.lease = argv[index += 1] ?? ''
        break
      case '--url':
        options.url = argv[index += 1] ?? ''
        break
      case '--max-ticks':
        options.maxTicks = parsePositiveInt(argv[index += 1], '--max-ticks')
        break
      case '--interval-ms': {
        const parsed = Number(argv[index += 1])
        if (!isFiniteNumber(parsed) || parsed < 0) {
          throw new Error('--interval-ms must be a non-negative finite number')
        }
        options.intervalMs = parsed
        break
      }
      case '--delivery':
        options.delivery = argv[index += 1] ?? ''
        if (!DELIVERIES.has(options.delivery)) {
          throw new Error('--delivery must be background or foreground')
        }
        break
      case '--help':
      case '-h':
        options.help = true
        break
      default:
        throw new Error(`unknown option: ${arg}`)
    }
  }
  return options
}

const USAGE = [
  'usage: GUI_KIT_LEASE=<secret> game-loop.mjs --target <pid:windowId>',
  '       [--url <service>] [--max-ticks <n>] [--interval-ms <n>]',
  '       [--delivery background|foreground]',
  '',
  'The built-in demo strategy presses space once per tick; write your own',
  'strategy({ frame, tick }) and pass it to runLoop() for real behaviour.',
  'GUI_KIT_LEASE keeps the secret out of argv. --lease <secret> is kept only',
  'for compatibility and exposes the secret in the process list.',
].join('\n')

async function main(argv) {
  const options = parseArgs(argv)
  if (options.help) {
    console.log(USAGE)
    return
  }
  if (!options.target) throw new Error('missing --target <pid:windowId>')
  const lease = process.env.GUI_KIT_LEASE || options.lease || ''
  if (!lease) throw new Error('missing lease: set GUI_KIT_LEASE (--lease is compatibility only)')
  const url = options.url || process.env.GUI_KIT_URL || DEFAULT_URL

  const client = createClient({ url, lease })
  const action = { action: 'key', key: 'space' }
  if (options.delivery) action.delivery = options.delivery

  const result = await runLoop({
    client,
    target: options.target,
    strategy: () => [action],
    maxTicks: options.maxTicks,
    intervalMs: options.intervalMs,
  })

  console.log(JSON.stringify(result, null, 2))
  if (!result.ok) process.exitCode = 1
}

const entry = process.argv[1]
// `node --test` also picks up *-test.mjs, so the CLI must not run there.
const inTestRunner = Boolean(process.env.NODE_TEST_CONTEXT)
if (!inTestRunner && entry && import.meta.url === pathToFileURL(entry).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error?.message ?? error)
    process.exitCode = 1
  })
}
