#!/usr/bin/env node
/**
 * gui-kit 真机验收脚本
 *
 * 用法：
 *   node scripts/gui-kit-acceptance/run.mjs --live
 *   node scripts/gui-kit-acceptance/run.mjs --live --web
 *   node scripts/gui-kit-acceptance/run.mjs --live --allow-foreground
 *   node scripts/gui-kit-acceptance/run.mjs --live --url http://127.0.0.1:8791 \
 *     --token-file ~/.gui-kit/token --out ~/.gui-kit/acceptance/manual
 *
 * 设计：
 *   P0 预检     —— /health、控制 token、端口、驱动 exe/version
 *   P1 授权     —— 自建 observe 租约、targets.list、observe 下输入被拒
 *   P2 读路径   —— full 快照（有图）、structure 快照（无图）
 *   P3 后台输入 —— managed 租约、新开一个可见但不在前台的未命名 Notepad 窗口、
 *                  后台 type/读回/点击、fail-closed 矩阵
 *   P4 网页     —— 可选 --web；本地 127.0.0.1 fixture + isolated_new 浏览器
 *   P5 前台     —— 可选 --allow-foreground；会抢焦点
 *
 * 安全边界：
 *   - 必须显式 --live；没有 --live 时 runAcceptance 只写 skipped 报告，不发任何请求。
 *   - 永不前台：P5 需要 --allow-foreground，且只对本脚本自建的 exclusive 租约生效。
 *   - 自建租约；不使用已存在的 managed 租约，也不打印 lease secret 或控制 token。
 *   - 只操作白名单窗口；P3 新开一个可见、不在前台、未命名的 Notepad 窗口，
 *     不保存、不覆盖用户已有文档；新窗口检查仍然生效。
 *   - 只在 outDir 下写 report.json 和证据；不删除 outDir 以外的任何文件。
 *   - 后台输入只打时间戳标记；报告不记录输入原文。
 *
 * 这是真机脚本，不是核心库：它只通过 client.call/createLease 与服务交互。
 */

import { createServer } from 'node:http'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { createClient } from '../../src/gui-kit/lib/client.js'
import { createPaths } from '../../src/gui-kit/lib/config.js'

const DEFAULT_URL = 'http://127.0.0.1:8791'
const DEFAULT_APP = 'notepad.exe'
const DEFAULT_BROWSER_APP = 'chrome.exe'
const COMMON_APPS = Object.freeze([
  'notepad.exe',
  'Code.exe',
  'chrome.exe',
  'WindowsTerminal.exe',
  'explorer.exe',
])
const ACTOR = 'gui-kit-acceptance'
const BUSY_PROBE = 'gui-kit-acceptance busy-probe'
// Windows 11 Notepad is a packaged app: the driver refuses `name`/`path` with
// background_unavailable and needs the AUMID for activation.
const NOTEPAD_AUMID = 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App'

/** Every phase/id pair a skipped-only report may contain. */
const PHASE_CHECKS = Object.freeze([
  ['P0.health', 'P0', '/health 返回 ok'],
  ['P0.control', 'P0', '控制 token 可读 /control/state'],
  ['P0.driver', 'P0', '驱动 exe/version 可读（未启动时观察）'],
  ['P0.driver-live', 'P0', '首个租约后驱动 connected'],
  ['P1.observe-lease', 'P1', '签发自建 observe 租约'],
  ['P1.targets', 'P1', 'targets.list 返回白名单窗口'],
  ['P1.observe-input-denied', 'P1', 'observe 输入 → MODE_DENIED'],
  ['P2.target', 'P2', '选中一个白名单窗口（记录标题作为证据）'],
  ['P2.snapshot-full', 'P2', 'full 快照含 snapshotId/captureId/图片'],
  ['P2.snapshot-structure', 'P2', 'structure 快照无图片'],
  ['P3.managed-lease', 'P3', '签发自建 managed 租约'],
  ['P3.target', 'P3', '显式目标存在，或新开 Notepad 缓冲区'],
  ['P3.type', 'P3', '后台 type 时间戳标记'],
  ['P3.type-readback', 'P3', '快照读回标记'],
  ['P3.click-background', 'P3', '后台点击元素 token'],
  ['P3.lease-required', 'P3', '伪造 Bearer 到达 /call → LEASE_REQUIRED'],
  ['P3.local-lease-guard', 'P3', '撤销后客户端本地拒发（观察项）'],
  ['P3.detail-none', 'P3', 'detail none 输入 → DETAIL_NONE'],
  ['P3.input-denied', 'P3', '未授权输入 → INPUT_DENIED'],
  ['P3.capture-required', 'P3', '坐标点击无 captureId → CAPTURE_REQUIRED'],
  ['P3.target-busy', 'P3', '第二个租约同目标 → TARGET_BUSY'],
  ['P4.web', 'P4', '需要 --web（本地 fixture 浏览器）'],
  ['P5.foreground', 'P5', '需要 --allow-foreground（会抢焦点）'],
  ['P5.foreground-input', 'P5', '前台输入（会抢焦点）'],
])

class AcceptanceError extends Error {
  constructor(message, code = 'ACCEPTANCE_CHECK') {
    super(message)
    this.name = 'AcceptanceError'
    this.code = code
  }
}

function codeOf(error) {
  return String(error?.code ?? error?.cause?.code ?? '')
}

/** Background input unavailable for this window/session (still an observation). */
function backgroundUnavailable(error) {
  const code = codeOf(error)
  return code === 'BACKGROUND_UNAVAILABLE' || code === 'WINDOW_MINIMIZED'
}

function expect(condition, message) {
  if (!condition) throw new AcceptanceError(message)
}

function sameApp(left, right) {
  const normalize = (value) => String(value ?? '').trim().toLowerCase().replace(/\.exe$/, '')
  return normalize(left) === normalize(right)
}

/** Stable `pid:windowId` identity; empty when either part is missing. */
function windowIdentityOf(target) {
  const pid = target?.pid
  const windowId = target?.windowId ?? target?.window_id
  if (pid === undefined || pid === null || pid === '' || windowId === undefined || windowId === null || windowId === '') {
    return ''
  }
  return `${pid}:${windowId}`
}

function normalizeTarget(input) {
  if (input === undefined || input === null || input === '') {
    return { app: DEFAULT_APP, pid: '', windowId: '' }
  }
  if (typeof input === 'string') {
    const text = input.trim()
    const identity = /^(\d+):(\d+)$/.exec(text)
    if (identity) {
      return { app: DEFAULT_APP, pid: Number(identity[1]), windowId: Number(identity[2]) }
    }
    return { app: text || DEFAULT_APP, pid: '', windowId: '' }
  }
  if (typeof input === 'object' && !Array.isArray(input)) {
    const app = typeof input.app === 'string' && input.app.trim() ? input.app.trim() : DEFAULT_APP
    return { app, pid: input.pid ?? '', windowId: input.windowId ?? input.window_id ?? '' }
  }
  return { app: DEFAULT_APP, pid: '', windowId: '' }
}

function describeTarget(input) {
  const target = normalizeTarget(input)
  return { app: target.app, pid: target.pid || null, windowId: target.windowId || null }
}

/** Build the minimal `{kind:'window'}` target from a targets.list row. */
function windowTargetOf(target) {
  return {
    kind: 'window',
    pid: target?.pid ?? 0,
    windowId: target?.windowId ?? target?.window_id ?? 0,
  }
}

/**
 * Pick a target: explicit pid/windowId first, then the requested app. Only the
 * default Notepad request falls back to another allowed window; an explicit
 * app or identity that is absent returns null instead of silently switching.
 */
function pickTarget(windows, wanted) {
  const list = Array.isArray(windows) ? windows : []
  if (wanted.pid && wanted.windowId) {
    return list.find((window) => String(window.pid) === String(wanted.pid)
      && String(window.windowId ?? window.window_id) === String(wanted.windowId))
      ?? null
  }
  const byApp = list.find((window) => sameApp(window.app, wanted.app))
  if (byApp) return byApp
  if (!sameApp(wanted.app, DEFAULT_APP)) return null
  return list.find((window) => sameApp(window.app, DEFAULT_APP)) ?? list[0] ?? null
}

function byId(results, id) {
  return results.find((entry) => entry.id === id)
}

/** Run `fn` and require it to reject with exactly `expected`. */
async function expectCode(fn, expected) {
  try {
    await fn()
  } catch (error) {
    const code = codeOf(error)
    if (code !== expected) {
      throw new AcceptanceError(
        `expected ${expected}, got ${code || String(error?.message ?? error)}`,
        code || 'UNEXPECTED',
      )
    }
    return code
  }
  throw new AcceptanceError(`expected ${expected}, got success`, 'UNEXPECTED')
}

/** Start the local HTTP fixture used by --web. */
function startFixture() {
  return new Promise((resolvePromise, reject) => {
    const server = createServer((req, res) => {
      res.statusCode = 200
      res.setHeader('content-type', 'text/html; charset=utf-8')
      if (req.url?.startsWith('/submit')) {
        res.end('<!doctype html><html><body><h1>Submitted</h1></body></html>')
        return
      }
      res.end([
        '<!doctype html><html><body>',
        '<h1>gui-kit acceptance fixture</h1>',
        '<form method="get" action="/submit">',
        '<label>Search <input name="q" type="text"></label>',
        '<button type="submit">Go</button>',
        '</form>',
        '</body></html>',
      ].join(''))
    })
    server.once('error', reject)
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      const address = server.address()
      const port = address && typeof address === 'object' ? address.port : 0
      resolvePromise({
        origin: `http://127.0.0.1:${port}`,
        url: `http://127.0.0.1:${port}/`,
        close: () => new Promise((done) => server.close(() => done())),
      })
    })
  })
}

/**
 * Run the acceptance phases.
 *
 * @param {{
 *   client: object,
 *   outDir?: string,
 *   live?: boolean,
 *   allowForeground?: boolean,
 *   web?: boolean,
 *   target?: string | { app?: string, pid?: number|string, windowId?: number|string },
 *   url?: string,
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 * }} options
 *   `live:false` writes a skipped-only report and never touches `client`.
 *   `url` enables the raw `/call` lease-required probe (the CLI passes it).
 * @returns {Promise<{ reportPath: string, results: object[], report: object }>}
 */
export async function runAcceptance({
  client,
  outDir,
  live = false,
  allowForeground = false,
  web = false,
  target = null,
  url = '',
  fetchImpl = globalThis.fetch,
  now = Date.now,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
} = {}) {
  if (!client || typeof client.call !== 'function') {
    throw new TypeError('runAcceptance requires a client with call()')
  }
  if (typeof now !== 'function') throw new TypeError('now must be a function')
  if (typeof sleep !== 'function') throw new TypeError('sleep must be a function')

  const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-')
  const out = typeof outDir === 'string' && outDir.trim()
    ? outDir
    : join(homedir(), '.gui-kit', 'acceptance', stamp)
  await fs.mkdir(out, { recursive: true })

  const explicitTarget = target
  const targetGiven = explicitTarget !== null && explicitTarget !== undefined
    && !(typeof explicitTarget === 'string' && !explicitTarget.trim())
  const wanted = normalizeTarget(explicitTarget)
  const baseUrl = typeof url === 'string' ? url.replace(/\/+$/, '') : ''
  const args = {
    live: Boolean(live),
    allowForeground: Boolean(allowForeground),
    web: Boolean(web),
    target: describeTarget(explicitTarget),
    outDir: out,
  }
  const results = []
  let lastScreenshot = null

  async function check(id, phase, expected, fn, options = {}) {
    const { optional = false, observedOn = null, observedIf = null, keepEvidence = true } = options
    const startedAt = now()
    try {
      const actual = await fn()
      const observed = optional || (typeof observedIf === 'function' && observedIf(actual))
      results.push({ id, phase, expected, actual, status: observed ? 'observed' : 'passed', ms: now() - startedAt })
      console.log(`  ${observed ? 'OBS ' : 'PASS'} ${id}`)
      return actual
    } catch (error) {
      const actual = {
        code: codeOf(error),
        message: String(error?.message ?? error).slice(0, 500),
      }
      const observed = optional || (typeof observedOn === 'function' && observedOn(error))
      const entry = {
        id, phase, expected, actual,
        status: observed ? 'observed' : 'failed',
        ms: now() - startedAt,
      }
      if (keepEvidence && lastScreenshot) entry.evidence = lastScreenshot
      results.push(entry)
      console.log(`  ${observed ? 'OBS ' : 'FAIL'} ${id} — ${actual.code || ''}${actual.message && actual.message !== actual.code ? `: ${actual.message}` : ''}`)
      return undefined
    }
  }

  function skip(id, phase, reason, expected = reason) {
    results.push({
      id, phase, expected,
      actual: 'skipped', status: 'skipped', ms: 0, reason,
    })
    console.log(`  SKIP ${id} — ${reason}`)
  }

  /**
   * Best-effort copy of a service-side screenshot into outDir. A media path
   * that this process cannot read (for example a Windows path from a Windows
   * service) is still recorded verbatim; the check never fails because of it.
   */
  async function retainScreenshot(sourcePath, name) {
    const source = typeof sourcePath === 'string' ? sourcePath : ''
    let local = ''
    if (source) {
      try {
        local = join(out, name)
        await fs.copyFile(source, local)
      } catch {
        local = ''
      }
    }
    const evidence = local || source
    if (evidence) lastScreenshot = evidence
    return { source, local, evidence }
  }

  if (!live) {
    for (const [id, phase, expected] of PHASE_CHECKS) {
      results.push({
        id, phase, expected,
        actual: 'skipped', status: 'skipped', ms: 0,
        reason: '需要显式 --live（不会启动驱动或操作窗口）',
      })
    }
    return writeReport()
  }

  // All apps the harness may touch; leases are minted from this list.
  const allowedApps = [...new Set([wanted.app, ...COMMON_APPS])]
  const fullDetail = Object.fromEntries(allowedApps.map((app) => [app, 'full']))
  const allowInput = Object.fromEntries(allowedApps.map((app) => [app, 'allow']))
  const denyInputNone = {}
  const noneDetail = Object.fromEntries(allowedApps.map((app) => [app, 'none']))
  const leasesToRevoke = []
  let fixture = null

  const mint = async (spec) => {
    const created = await client.createLease({ actor: ACTOR, ttlMs: 120_000, ...spec })
    if (created?.lease?.id) leasesToRevoke.push(created.lease.id)
    return created
  }

  try {
    // ---------- P0 预检 ----------
    console.log('\n== P0 预检 ==')
    await check('P0.health', 'P0', '/health 返回 ok', async () => {
      const body = await client.health()
      expect(body?.ok === true, 'health did not return ok')
      return { ok: true }
    })

    await check('P0.control', 'P0', '控制 token 可读 /control/state', async () => {
      const state = await client.state()
      expect(state?.ok === true, 'state did not return ok')
      expect(Number.isInteger(state.port) && state.port > 0, 'state has no bound port')
      return {
        port: state.port,
        leases: state.leases ?? null,
        claims: state.claims ?? null,
      }
    })

    await check('P0.driver', 'P0', '驱动 exe/version 可读（未启动时观察）', async () => {
      const state = await client.state()
      const driver = state?.driver
      if (!driver) return { started: false, version: null, note: 'driver 在首个租约后启动' }
      expect(typeof driver.exe === 'string' && driver.exe, 'driver reported no exe')
      expect(typeof driver.version === 'string' && driver.version, 'driver reported no version')
      return {
        started: true,
        exe: driver.exe,
        version: driver.version,
        connected: Boolean(driver.connected),
      }
    }, { observedIf: (actual) => actual?.started === false })

    // ---------- P1 授权 ----------
    console.log('\n== P1 授权 ==')
    let observeLease = null
    await check('P1.observe-lease', 'P1', '签发自建 observe 租约', async () => {
      const created = await mint({
        mode: 'observe',
        apps: { allow: allowedApps },
        detail: fullDetail,
        defaultDetail: 'structure',
      })
      expect(created?.lease?.id, 'lease response has no id')
      observeLease = created.lease
      return { id: created.lease.id, mode: created.lease.mode, apps: allowedApps.length }
    })

    if (observeLease) {
      await check('P0.driver-live', 'P0', '首个租约后驱动 connected', async () => {
        const state = await client.state()
        const driver = state?.driver
        expect(driver?.connected === true, `driver connected=${driver?.connected}`)
        expect(typeof driver.version === 'string' && driver.version, 'driver reported no version')
        return { exe: driver.exe ?? '', version: driver.version }
      })
    } else {
      skip('P0.driver-live', 'P0', 'observe 租约未签发')
    }

    let windows = []
    if (observeLease) {
      const listed = await check('P1.targets', 'P1', 'targets.list 返回白名单窗口', async () => {
        const rows = await client.call('targets.list', {})
        expect(Array.isArray(rows), 'targets.list did not return an array')
        windows = rows
        return { count: rows.length, apps: [...new Set(rows.map((row) => row.app))] }
      })
      if (!listed) windows = []
      await check('P1.observe-input-denied', 'P1', 'observe 输入 → MODE_DENIED', async () => {
        const probeTarget = pickTarget(windows, wanted) ?? { kind: 'window', pid: 0, windowId: 0 }
        const code = await expectCode(
          () => client.call('act.type', { target: windowTargetOf(probeTarget), text: 'gui-kit-acceptance observe probe' }),
          'MODE_DENIED',
        )
        return { code }
      })
    } else {
      skip('P1.targets', 'P1', 'observe 租约未签发')
      skip('P1.observe-input-denied', 'P1', 'observe 租约未签发')
    }

    // ---------- P2 读路径 ----------
    console.log('\n== P2 读路径 ==')
    let p2Target = windows.length ? pickTarget(windows, wanted) : null
    if (windows.length === 0) {
      skip('P2.target', 'P2', 'targets.list 为空（P3 可以启动 Notepad）')
    } else {
      const picked = await check('P2.target', 'P2', '选中一个白名单窗口（记录标题作为证据）', async () => {
        expect(p2Target, 'targets.list 中没有可用的显式目标窗口')
        return {
          app: p2Target.app,
          pid: p2Target.pid,
          windowId: p2Target.windowId,
          title: String(p2Target.title ?? '').slice(0, 80),
          minimized: Boolean(p2Target.minimized),
        }
      })
      if (!picked) p2Target = null
    }

    if (p2Target) {
      await check('P2.snapshot-full', 'P2', 'full 快照含 snapshotId/captureId/图片', async () => {
        const snap = await client.call('observe.snapshot', {
          target: windowTargetOf(p2Target),
          detail: 'full',
          maxDimension: 1280,
        })
        expect(snap && typeof snap === 'object', 'snapshot is missing')
        expect(typeof snap.snapshotId === 'string' && snap.snapshotId, 'snapshot has no snapshotId')
        expect(typeof snap.captureId === 'string' && snap.captureId, 'snapshot has no captureId')
        expect(snap.image && typeof snap.image.path === 'string' && snap.image.path, 'snapshot has no media path')
        expect(Array.isArray(snap.elements), 'snapshot has no elements array')
        const retained = await retainScreenshot(snap.image.path, 'P2-full.png')
        return {
          snapshotId: snap.snapshotId,
          captureId: snap.captureId,
          image: snap.image,
          evidence: retained.evidence,
          elements: snap.elements.length,
          minimized: Boolean(snap.minimized),
        }
      })

      await check('P2.snapshot-structure', 'P2', 'structure 快照无图片', async () => {
        const snap = await client.call('observe.snapshot', {
          target: windowTargetOf(p2Target),
          detail: 'structure',
        })
        expect(snap && typeof snap === 'object', 'snapshot is missing')
        expect(snap.image === null || snap.image === undefined, 'structure snapshot must not carry an image')
        expect(Array.isArray(snap.elements), 'snapshot has no elements array')
        return {
          image: null,
          title: snap.title ?? '',
          elements: snap.elements.length,
        }
      })
    } else {
      skip('P2.snapshot-full', 'P2', '没有目标窗口')
      skip('P2.snapshot-structure', 'P2', '没有目标窗口')
    }

    // ---------- P3 后台输入 ----------
    console.log('\n== P3 后台输入 ==')
    let managedLease = null
    await check('P3.managed-lease', 'P3', '签发自建 managed 租约', async () => {
      const created = await mint({
        mode: 'managed',
        apps: { allow: allowedApps },
        detail: fullDetail,
        input: allowInput,
        defaultInput: 'deny',
        ttlMs: 180_000,
      })
      expect(created?.lease?.id, 'lease response has no id')
      managedLease = created.lease
      return { id: created.lease.id, mode: created.lease.mode, apps: allowedApps.length }
    })

    // Safety: without an explicit --target, typing always goes into a freshly
    // launched, visible but unfocused untitled Notepad window (never a window
    // the user may be editing). It stays minimized-free so the driver accepts
    // background input; the fresh-window check still runs. With --target, the
    // caller owns that choice and an absent target fails instead of silently
    // switching to another window.
    let actionTarget = null
    if (managedLease) {
      await check('P3.target', 'P3', '显式目标存在，或新开 Notepad 缓冲区', async () => {
        if (!targetGiven) {
          // Single-instance apps (modern Notepad tabs, Code, Explorer) may
          // return an existing user window from launch. Capture the windows
          // that exist *before* launch and refuse to type into any of them.
          const before = await client.call('targets.list', {})
          const existing = new Set(
            (Array.isArray(before) ? before : [])
              .map((row) => windowIdentityOf(row))
              .filter(Boolean),
          )
          if (p2Target) existing.add(windowIdentityOf(p2Target))
          let launched
          try {
            launched = await client.call('workspace.launch', {
              app: DEFAULT_APP,
              // Packaged Notepad: `name`/`path` may return
              // background_unavailable. Do not fall back to them.
              aumid: NOTEPAD_AUMID,
              // Keep the new window visible: the driver refuses background
              // input into a minimized window (window_minimized). Launch does
              // not focus it, and the fresh-window check still applies.
              minimize: false,
            })
          } catch (error) {
            throw new AcceptanceError(
              `workspace.launch failed for AUMID ${NOTEPAD_AUMID}: ${String(error?.message ?? error)}`,
              codeOf(error) || 'ACCEPTANCE_CHECK',
            )
          }
          expect(launched?.target?.pid, 'launch returned no window target')
          const launchedKey = windowIdentityOf(launched.target)
          expect(launchedKey, 'launch returned no window identity')
          expect(
            !existing.has(launchedKey),
            'launch returned a pre-existing window; refusing to type into it',
          )
          actionTarget = launched.target
          await sleep(300)
          return {
            app: actionTarget.app,
            pid: actionTarget.pid,
            windowId: actionTarget.windowId,
            launched: true,
            fresh: true,
            note: '新开的未命名 Notepad 窗口（可见、不在前台）',
          }
        }
        const rows = await client.call('targets.list', {})
        actionTarget = pickTarget(Array.isArray(rows) ? rows : [], wanted)
        expect(actionTarget, '显式 --target 不存在于白名单窗口列表；不会改启动其他窗口')
        return { app: actionTarget.app, pid: actionTarget.pid, windowId: actionTarget.windowId, launched: false }
      })
    } else {
      skip('P3.target', 'P3', 'managed 租约未签发')
    }

    const marker = `gui-kit-acceptance ${stamp}`
    let readBackElements = []
    if (actionTarget && managedLease) {
      await check('P3.type', 'P3', '后台 type 时间戳标记', async () => {
        const response = await client.call('act.type', {
          target: windowTargetOf(actionTarget),
          text: marker,
          delivery: 'background',
        })
        expect(response?.ok === true, 'act.type did not report ok')
        return { chars: marker.length, delivery: response.delivery ?? 'background' }
      }, { observedOn: backgroundUnavailable })

      const typeEntry = byId(results, 'P3.type')
      const typedSuccessfully = typeEntry?.status === 'passed'
      if (!typedSuccessfully) {
        skip('P3.type-readback', 'P3', '后台输入不可用，无法读回')
      } else {
        await check('P3.type-readback', 'P3', '快照读回标记', async () => {
          let found = false
          let snap = null
          for (let attempt = 0; attempt < 3 && !found; attempt += 1) {
            snap = await client.call('observe.snapshot', {
              target: windowTargetOf(actionTarget),
              detail: 'full',
            })
            const values = (Array.isArray(snap?.elements) ? snap.elements : [])
              .flatMap((element) => [element?.name, element?.value])
            found = values.some((value) => typeof value === 'string' && value.includes(marker))
            if (!found) await sleep(400)
          }
          if (snap?.image?.path) await retainScreenshot(snap.image.path, 'P3-readback.png')
          expect(found, 'typed marker is not present in the snapshot')
          readBackElements = Array.isArray(snap?.elements) ? snap.elements : []
          return { found: true, chars: marker.length, snapshotId: snap?.snapshotId ?? '' }
        })
      }

      const clickElements = readBackElements
      const ref = clickElements.find((element) => element?.ref && /menuitem/i.test(String(element.role)))?.ref
        ?? clickElements.find((element) => element?.ref)?.ref
      if (!ref) {
        skip('P3.click-background', 'P3', '读回快照没有可点击的 element token')
      } else {
        await check('P3.click-background', 'P3', '后台点击元素 token', async () => {
          const response = await client.call('act.click', {
            target: windowTargetOf(actionTarget),
            ref,
            delivery: 'background',
          })
          expect(response?.ok === true, 'act.click did not report ok')
          return { ref, result: 'ok' }
        }, { observedOn: backgroundUnavailable })
      }
    } else {
      skip('P3.type', 'P3', '没有目标窗口')
      skip('P3.type-readback', 'P3', '没有目标窗口')
      skip('P3.click-background', 'P3', '没有目标窗口')
    }

    // ---------- P3 fail-closed 矩阵 ----------
    console.log('\n== P3 fail-closed 矩阵 ==')
    if (actionTarget) {
      const probeTarget = windowTargetOf(actionTarget)

      if (baseUrl && typeof fetchImpl === 'function') {
        await check('P3.lease-required', 'P3', '伪造 Bearer 到达 /call → LEASE_REQUIRED', async () => {
          const response = await fetchImpl(`${baseUrl}/call`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer gui-kit-acceptance-bogus-lease',
            },
            body: JSON.stringify({ name: 'targets.list', args: {} }),
          })
          let body = null
          try {
            body = await response.json()
          } catch {
            body = null
          }
          expect(body?.code === 'LEASE_REQUIRED', `service returned ${body?.code ?? response.status}`)
          return { status: response.status, code: body.code }
        })
      } else {
        skip('P3.lease-required', 'P3', '没有 --url，无法直接探测服务的 /call', '伪造 Bearer 到达 /call → LEASE_REQUIRED')
      }

      await check('P3.local-lease-guard', 'P3', '撤销后客户端本地拒发（观察项）', async () => {
        if (managedLease) {
          await client.revokeLease(managedLease.id)
          const index = leasesToRevoke.indexOf(managedLease.id)
          if (index >= 0) leasesToRevoke.splice(index, 1)
          managedLease = null
        }
        const code = await expectCode(
          () => client.call('act.type', { target: probeTarget, text: 'gui-kit-acceptance no-lease probe' }),
          'LEASE_REQUIRED',
        )
        return { code, note: 'client 在无 secret 时本地拒绝，未发请求' }
      }, { optional: true })

      await check('P3.detail-none', 'P3', 'detail none 输入 → DETAIL_NONE', async () => {
        const created = await mint({
          mode: 'managed',
          apps: { allow: allowedApps },
          detail: noneDetail,
          defaultDetail: 'none',
          input: allowInput,
          defaultInput: 'deny',
          ttlMs: 60_000,
        })
        expect(created?.lease?.id, 'lease response has no id')
        const code = await expectCode(
          () => client.call('act.type', { target: probeTarget, text: 'gui-kit-acceptance detail probe' }),
          'DETAIL_NONE',
        )
        return { code, lease: created.lease.id }
      })

      await check('P3.input-denied', 'P3', '未授权输入 → INPUT_DENIED', async () => {
        const created = await mint({
          mode: 'managed',
          apps: { allow: allowedApps },
          detail: fullDetail,
          input: denyInputNone,
          defaultInput: 'deny',
          ttlMs: 60_000,
        })
        expect(created?.lease?.id, 'lease response has no id')
        const code = await expectCode(
          () => client.call('act.type', { target: probeTarget, text: 'gui-kit-acceptance deny probe' }),
          'INPUT_DENIED',
        )
        return { code, lease: created.lease.id }
      })

      await check('P3.capture-required', 'P3', '坐标点击无 captureId → CAPTURE_REQUIRED', async () => {
        const created = await mint({
          mode: 'managed',
          apps: { allow: allowedApps },
          detail: fullDetail,
          input: allowInput,
          defaultInput: 'deny',
          ttlMs: 60_000,
        })
        expect(created?.lease?.id, 'lease response has no id')
        const code = await expectCode(
          () => client.call('act.click', { target: probeTarget, x: 10, y: 10 }),
          'CAPTURE_REQUIRED',
        )
        return { code, lease: created.lease.id }
      })

      await check('P3.target-busy', 'P3', '第二个租约同目标 → TARGET_BUSY', async () => {
        // The capture-required lease is still active; mint one more on the same
        // target. A real service only answers TARGET_BUSY while a claim is held
        // by a concurrent call, so a success here is an observable boundary.
        const created = await mint({
          mode: 'managed',
          apps: { allow: allowedApps },
          detail: fullDetail,
          input: allowInput,
          defaultInput: 'deny',
          ttlMs: 60_000,
        })
        expect(created?.lease?.id, 'lease response has no id')
        try {
          const response = await client.call('act.type', {
            target: probeTarget,
            text: BUSY_PROBE,
            delivery: 'background',
          })
          if (response?.ok === true) {
            return {
              code: 'OK',
              exercised: false,
              note: '没有并发持有者；多租约争用需要人工并发，见 README 边界',
              lease: created.lease.id,
            }
          }
          throw new AcceptanceError('unexpected target-busy result')
        } catch (error) {
          const code = codeOf(error)
          if (code === 'TARGET_BUSY') return { code, exercised: true, lease: created.lease.id }
          throw error
        }
      }, { observedIf: (actual) => actual?.code === 'OK' })
    } else {
      skip('P3.lease-required', 'P3', '没有目标窗口', '伪造 Bearer 到达 /call → LEASE_REQUIRED')
      skip('P3.local-lease-guard', 'P3', '没有目标窗口', '撤销后客户端本地拒发（观察项）')
      skip('P3.detail-none', 'P3', '没有目标窗口')
      skip('P3.input-denied', 'P3', '没有目标窗口')
      skip('P3.capture-required', 'P3', '没有目标窗口')
      skip('P3.target-busy', 'P3', '没有目标窗口')
    }

    // ---------- P4 网页（opt-in） ----------
    console.log('\n== P4 网页 ==')
    if (!web) {
      skip('P4.web', 'P4', '需要 --web（启动本地 fixture 和服务端 isolated_new 浏览器）')
    } else {
      let tab = null
      const webApps = [...new Set([...allowedApps, DEFAULT_BROWSER_APP])]
      const webDetail = Object.fromEntries(webApps.map((app) => [app, 'full']))
      const webInput = Object.fromEntries(webApps.map((app) => [app, 'allow']))
      try {
        await check('P4.browser', 'P4', 'workspace.browser isolated_new', async () => {
          fixture = await startFixture()
          const created = await mint({
            mode: 'managed',
            apps: { allow: webApps },
            detail: webDetail,
            input: webInput,
            defaultInput: 'deny',
            web: { origins: [fixture.origin] },
            ttlMs: 120_000,
          })
          expect(created?.lease?.id, 'lease response has no id')
          const response = await client.call('workspace.browser', { mode: 'isolated_new' })
          expect(response?.target, 'workspace.browser returned no target')
          tab = response.target
          return { target: tab, origin: fixture.origin }
        })

        if (!tab) {
          skip('P4.navigate', 'P4', '浏览器未就绪')
          skip('P4.form', 'P4', '浏览器未就绪')
          skip('P4.screenshot', 'P4', '浏览器未就绪')
        } else {
          await check('P4.navigate', 'P4', 'web.navigate 到本地 fixture', async () => {
            const response = await client.call('web.navigate', { target: tab, url: fixture.url })
            expect(typeof response?.url === 'string' && response.url, 'navigate returned no url')
            return { url: response.url, title: response.title ?? '' }
          })

          await check('P4.form', 'P4', '本地表单输入与点击', async () => {
            const snap = await client.call('web.snapshot', { target: tab, detail: 'full', screenshot: false })
            const elements = Array.isArray(snap?.elements) ? snap.elements : []
            const field = elements.find((element) => /textbox|searchbox|text/i.test(String(element?.role)))
              ?? elements.find((element) => element?.ref)
            const button = elements.find((element) => /button/i.test(String(element?.role)))
              ?? elements.filter((element) => element?.ref)[1]
            expect(field?.ref, 'no form field ref')
            expect(button?.ref, 'no form button ref')
            const formText = `gui-kit-acceptance ${stamp}`
            await client.call('web.type', { target: tab, ref: field.ref, text: formText })
            await client.call('web.click', { target: tab, ref: button.ref })
            return { field: field.ref, button: button.ref, chars: formText.length }
          })

          await check('P4.screenshot', 'P4', '网页截图落盘', async () => {
            const snap = await client.call('web.snapshot', { target: tab, detail: 'full', screenshot: true })
            expect(snap?.image && typeof snap.image.path === 'string' && snap.image.path, 'web snapshot has no image path')
            const retained = await retainScreenshot(snap.image.path, 'P4-web.png')
            return {
              image: snap.image,
              evidence: retained.evidence,
              url: snap.url ?? '',
              elements: snap.elements?.length ?? 0,
            }
          })
        }
      } finally {
        if (fixture) await fixture.close().catch(() => {})
        fixture = null
      }
    }

    // ---------- P5 前台（opt-in） ----------
    console.log('\n== P5 前台 ==')
    if (!allowForeground) {
      skip('P5.foreground', 'P5', '需要 --allow-foreground（会抢焦点）')
      skip('P5.foreground-input', 'P5', '需要 --allow-foreground（会抢焦点）')
    } else {
      const focusTarget = actionTarget && typeof actionTarget === 'object' ? actionTarget : null
      await check('P5.foreground', 'P5', 'exclusive 租约 + workspace.focus', async () => {
        expect(focusTarget, '没有目标窗口')
        const created = await mint({
          mode: 'exclusive',
          apps: { allow: allowedApps },
          detail: fullDetail,
          input: allowInput,
          defaultInput: 'deny',
          ttlMs: 60_000,
        })
        expect(created?.lease?.id, 'lease response has no id')
        const response = await client.call('workspace.focus', { target: windowTargetOf(focusTarget) })
        expect(response?.ok === true, 'workspace.focus did not report ok')
        return { focused: true, lease: created.lease.id, note: '前台焦点已被改变' }
      })

      await check('P5.foreground-input', 'P5', '前台 type 标记', async () => {
        expect(focusTarget, '没有目标窗口')
        const foregroundMarker = `gui-kit-acceptance foreground ${stamp}`
        const response = await client.call('act.type', {
          target: windowTargetOf(focusTarget),
          text: foregroundMarker,
          delivery: 'foreground',
        })
        expect(response?.ok === true, 'foreground act.type did not report ok')
        return { chars: foregroundMarker.length, delivery: 'foreground' }
      }, { observedOn: (error) => codeOf(error) === 'BACKGROUND_UNAVAILABLE' })
    }
  } finally {
    for (const id of leasesToRevoke) {
      try {
        await client.revokeLease(id)
      } catch {
        // Cleanup is best effort; a failed revoke must not hide phase results.
      }
    }
    if (fixture) await fixture.close().catch(() => {})
  }

  return writeReport()

  async function writeReport() {
    const counts = results.reduce((accumulator, entry) => {
      accumulator[entry.status] = (accumulator[entry.status] ?? 0) + 1
      return accumulator
    }, {})
    const report = {
      // A skipped-only run is not acceptance success: require at least one
      // passed/observed phase before `ok` becomes true.
      ok: !results.some((entry) => entry.status === 'failed')
        && results.some((entry) => entry.status === 'passed' || entry.status === 'observed'),
      stamp,
      args,
      outDir: out,
      results,
      counts,
    }
    const reportPath = join(out, 'report.json')
    await fs.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`)
    console.log('\n== 汇总 ==')
    console.log(JSON.stringify(counts))
    console.log(`报告：${reportPath}`)
    if (args.allowForeground) console.log('前台阶段已执行：桌面焦点可能已改变。')
    const failed = results.filter((entry) => entry.status === 'failed')
    if (failed.length > 0) {
      console.log('\n失败项：')
      for (const entry of failed) {
        console.log(`  ${entry.id}: ${entry.actual?.code ?? ''} ${entry.actual?.message ?? ''}`)
      }
    }
    return { reportPath, results, report }
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function parseCliArgs(argv) {
  const options = {
    live: false,
    allowForeground: false,
    web: false,
    url: process.env.GUI_KIT_URL?.trim() || DEFAULT_URL,
    tokenFile: '',
    leaseFile: '',
    outDir: '',
    target: '',
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--live') options.live = true
    else if (argument === '--allow-foreground') options.allowForeground = true
    else if (argument === '--web') options.web = true
    else if (argument === '--url') options.url = argv[index += 1] ?? DEFAULT_URL
    else if (argument === '--token-file') options.tokenFile = argv[index += 1] ?? ''
    else if (argument === '--lease-file') options.leaseFile = argv[index += 1] ?? ''
    else if (argument === '--out') options.outDir = argv[index += 1] ?? ''
    else if (argument === '--target') options.target = argv[index += 1] ?? ''
    else if (argument === '--help' || argument === '-h') options.help = true
    else throw new Error(`unknown option: ${argument}`)
  }
  return options
}

/**
 * Resolve the control token: --token-file, GUI_KIT_TOKEN, then <root>/token.
 * The value is never printed.
 */
async function readControlToken(options) {
  if (options.tokenFile) {
    return (await fs.readFile(resolve(process.cwd(), options.tokenFile), 'utf8')).trim()
  }
  const fromEnv = typeof process.env.GUI_KIT_TOKEN === 'string' ? process.env.GUI_KIT_TOKEN.trim() : ''
  if (fromEnv) return fromEnv
  const root = typeof process.env.GUI_KIT_ROOT === 'string' && process.env.GUI_KIT_ROOT.trim()
    ? process.env.GUI_KIT_ROOT.trim()
    : createPaths().root
  try {
    return (await fs.readFile(createPaths(root).tokenFile, 'utf8')).trim()
  } catch {
    return ''
  }
}

async function main(argv) {
  let options
  try {
    options = parseCliArgs(argv)
  } catch (error) {
    console.error(String(error?.message ?? error))
    process.exitCode = 2
    return
  }
  if (options.help) {
    console.log([
      '用法：node scripts/gui-kit-acceptance/run.mjs --live [--web] [--allow-foreground]',
      '        [--url URL] [--token-file FILE] [--lease-file FILE] [--out DIR] [--target APP]',
      '',
      '控制 token 也可来自 GUI_KIT_TOKEN，或默认 ~/.gui-kit/token。',
      '服务地址默认取 GUI_KIT_URL，再退回 http://127.0.0.1:8791。',
      '不带 --live 时 CLI 拒绝执行；runAcceptance(live:false) 只写 skipped 报告。',
    ].join('\n'))
    return
  }
  if (!options.live) {
    console.error('拒绝执行：需要显式 --live（会读取服务、签发自建租约并操作真实窗口）')
    process.exitCode = 2
    return
  }

  let token = ''
  try {
    token = await readControlToken(options)
  } catch (error) {
    console.error(`无法读取控制 token：${String(error?.message ?? error)}`)
    process.exitCode = 2
    return
  }
  if (!token) {
    console.error('缺少控制 token：使用 --token-file、GUI_KIT_TOKEN 或 ~/.gui-kit/token')
    process.exitCode = 2
    return
  }

  let lease = ''
  if (options.leaseFile) {
    try {
      lease = (await fs.readFile(resolve(process.cwd(), options.leaseFile), 'utf8')).trim()
    } catch (error) {
      console.error(`无法读取 lease 文件：${String(error?.message ?? error)}`)
      process.exitCode = 2
      return
    }
  }

  const client = createClient({
    url: options.url,
    token,
    lease: lease || undefined,
  })
  const result = await runAcceptance({
    client,
    outDir: options.outDir ? resolve(process.cwd(), options.outDir) : undefined,
    live: true,
    allowForeground: options.allowForeground,
    web: options.web,
    target: options.target || null,
    url: options.url,
  })
  if (!result.report.ok) process.exitCode = 1
}

const entry = process.argv[1]
const inTestRunner = Boolean(process.env.NODE_TEST_CONTEXT)
if (!inTestRunner && entry && import.meta.url === pathToFileURL(entry).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`harness crashed: ${String(error?.stack ?? error)}`)
    process.exitCode = 3
  })
}
