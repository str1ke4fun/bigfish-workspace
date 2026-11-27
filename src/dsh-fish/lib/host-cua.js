/**
 * host-cua.js —— 托管模式的服务层：授权、驱动生命周期、预算、审计
 *
 * 职责：
 *   - 解析桌宠上报的驱动路径，spawn cua-driver mcp --direct；
 *   - 只允许 5 个驱动工具名，别的名字在客户端拒绝；
 *   - 输入动作预算/频率限制；
 *   - 驱动退出/TTL/停止都 fail closed；
 *   - 写 host-cua/audit-YYYY-MM-DD.jsonl（不记正文）。
 *
 * 不碰 UI、不碰事件流；工作台路由和桌宠状态由上层接。
 */

import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync, promises as fs, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { createGuiKitClient as createGuiKitHttpClient } from './gui-kit-client.js'
import { createHostCuaMode } from './host-cua-mode.js'
import { createMcpStdioClient } from './mcp-stdio.js'
import { listDisplays as defaultListDisplays } from './displays.js'
import {
  DEFAULT_HOST_APPS, DEFAULT_HOST_DENY, isHostAppAllowed, winPathToWsl,
} from './host-window.js'
import {
  resolveDetail, resolveInput, isStableDriverPath,
} from './host-cua-detail.js'
import { DEFAULT_GUI_KIT_URL } from './settings.js'
import { readJson, writeAtomic } from './store.js'

export const ALLOWED_DRIVER_TOOLS = Object.freeze([
  'list_windows', 'get_window_state', 'click', 'type_text', 'press_key',
])

/**
 * gui-kit 的只读能力：observe 租约也能调用。desk 工具把这张表当作
 * `callCapability(..., { allowObserve: true })` 的许可；其余能力必须 managed。
 * 这张表和 `ALLOWED_DRIVER_TOOLS` 是两件事——后者是低层驱动工具白名单，
 * 不因为 desk 工具需要读视觉/帧流而放大。
 */
export const OBSERVE_CAPABILITIES = Object.freeze([
  'targets.list',
  'observe.snapshot',
  'observe.find',
  'observe.diff',
  'observe.verify',
  'frames.start',
  'frames.next',
  'frames.stop',
  'web.state',
  'web.snapshot',
])

const OBSERVE_CAPABILITY_SET = new Set(OBSERVE_CAPABILITIES)

/** 空视觉快照：embedded/off 时绝不伪造窗口或候选。 */
export function emptyVisual() {
  return { targets: [], candidates: [], lastAction: null, leases: [] }
}

const INPUT_TOOLS = new Set(['click', 'type_text', 'press_key'])
const DEFAULT_BUDGET = Object.freeze({ maxActions: 40, maxActionsPer10s: 8, maxTypedChars: 5000 })
const RATE_WINDOW_MS = 10_000

/** gui-kit 的三个模式与本地状态机同名；能力名映射只在这张表里。 */
const GUI_KIT_CAPABILITIES = Object.freeze({
  list_windows: 'targets.list',
  get_window_state: 'observe.snapshot',
  click: 'act.click',
  type_text: 'act.type',
  press_key: 'act.key',
})

const DETAIL_VALUES = new Set(['full', 'structure', 'image', 'none'])
const INPUT_VALUES = new Set(['allow', 'deny'])

/**
 * 这些错误保持 reject：调用方（host-cua-tools / 工作台）需要看到明确的
 * MANAGED_OFF / 预算 / 服务不可达，而不是一个驱动风格的结果对象。
 */
const GUI_THROW_ERRORS = new Set([
  'TOOL_NOT_ALLOWED', 'MANAGED_OFF', 'DISPOSED', 'GUI_KIT_UNAVAILABLE',
  'LEASE_REQUIRED', 'LEASE_EXPIRED', 'RATE_LIMITED', 'ACTION_BUDGET',
])

/** 服务状态最多缓存 2 秒：驱动退出/重启/服务挂掉要能被工作台看到。 */
const SERVICE_STATE_TTL_MS = 2_000
/** 撤销租约的硬上限：off 不能被一个卡住的 HTTP 请求拖住。 */
const REVOKE_TIMEOUT_MS = 2_000

/** 剔除可能带凭据的环境变量；保留 Windows/interop 必需变量。 */
export function scrubEnv(env = process.env) {
  const out = {}
  for (const [key, value] of Object.entries(env ?? {})) {
    if (/KEY|PASSWORD|SECRET|TOKEN|COOKIE|CREDENTIAL/i.test(key)) continue
    if (/^DSH_/.test(key)) continue
    out[key] = value
  }
  return out
}

function budgetOf(config) {
  const raw = config?.hostCua?.budget ?? {}
  const pick = (v, d, lo, hi) => {
    const n = Number(v)
    if (!Number.isFinite(n)) return d
    return Math.max(lo, Math.min(hi, Math.round(n)))
  }
  return {
    maxActions: pick(raw.maxActions, DEFAULT_BUDGET.maxActions, 1, 200),
    maxActionsPer10s: pick(raw.maxActionsPer10s, DEFAULT_BUDGET.maxActionsPer10s, 1, 60),
    maxTypedChars: pick(raw.maxTypedChars, DEFAULT_BUDGET.maxTypedChars, 0, 20_000),
  }
}

function dayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10)
}

/**
 * @param {object} opts
 * @param {string} opts.root
 * @param {object} [opts.config]
 * @param {Function} [opts.log]
 * @param {Function} [opts.now]
 * @param {Function} [opts.spawn]
 * @param {Function} [opts.exists]
 * @param {Function} [opts.createClient]
 * @param {Function} [opts.createGuiKitClient]
 * @param {Function} [opts.listDisplays] 显示器枚举（deskStatus 用；测试可注入）
 * @param {Function} [opts.getConfig] 每次取当前配置；同步对象或 Promise 都可。
 *   工作台 `/config` 写盘后无需重启，下一次状态/租约就会读到新值。
 */
export function createHostCua({
  root,
  config = {},
  log = () => {},
  now = Date.now,
  spawn = nodeSpawn,
  exists = existsSync,
  createClient = createMcpStdioClient,
  createGuiKitClient = createGuiKitHttpClient,
  listDisplays: listDisplaysFn = defaultListDisplays,
  getConfig = null,
} = {}) {
  const bootCfg = config?.hostCua ?? {}
  const backend = bootCfg.backend === 'gui-kit' ? 'gui-kit' : 'embedded'
  const ttlMs = Number.isFinite(Number(bootCfg.ttlMs)) && Number(bootCfg.ttlMs) > 0 ? Number(bootCfg.ttlMs) : 15 * 60_000
  const budget = budgetOf(config)
  const guiKitSettings = bootCfg.guiKit && typeof bootCfg.guiKit === 'object' && !Array.isArray(bootCfg.guiKit) ? bootCfg.guiKit : {}
  const guiKitUrl = String(
    guiKitSettings.url ?? bootCfg.guiKitUrl ?? process.env.GUI_KIT_URL ?? DEFAULT_GUI_KIT_URL,
  ).trim()

  // ---- 实时配置（工作台 /config 写盘后不用重启） ----
  // 注入的 getConfig 可能是同步对象（测试）也可能是 Promise（fishCore.config.get）。
  // 同步值立刻用；Promise 在后台刷新，下一次读取就拿到；读失败/返回 null 时
  // 保留上一份配置（初始就是启动配置）。
  let liveConfig = config && typeof config === 'object' && !Array.isArray(config) ? config : {}
  let configRefreshing = false

  function asConfigObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) && typeof value.then !== 'function'
      ? value
      : null
  }

  function refreshConfigNow() {
    if (typeof getConfig !== 'function') return liveConfig
    if (configRefreshing) return liveConfig
    let value
    try { value = getConfig() } catch { return liveConfig }
    const direct = asConfigObject(value)
    if (direct) {
      liveConfig = direct
      return liveConfig
    }
    if (value && typeof value.then === 'function') {
      configRefreshing = true
      Promise.resolve(value)
        .then((next) => {
          const picked = asConfigObject(next)
          if (picked) liveConfig = picked
        })
        .catch(() => { /* 保留上一份配置 */ })
        .finally(() => { configRefreshing = false })
    }
    return liveConfig
  }

  async function refreshConfig() {
    if (typeof getConfig !== 'function') return liveConfig
    let value
    try { value = getConfig() } catch { return liveConfig }
    const direct = asConfigObject(value)
    if (direct) {
      liveConfig = direct
      return liveConfig
    }
    if (value && typeof value.then === 'function') {
      try {
        const next = await value
        const picked = asConfigObject(next)
        if (picked) liveConfig = picked
      } catch { /* 保留上一份配置 */ }
    }
    return liveConfig
  }

  function cfgNow() {
    const rootConfig = refreshConfigNow()
    const hc = rootConfig?.hostCua
    return hc && typeof hc === 'object' && !Array.isArray(hc) ? hc : {}
  }
  // 控制 token 只在 gui-kit 后端真正用到时才读盘，避免 embedded 模式也去碰用户主目录。
  // 优先级：环境变量 GUI_KIT_TOKEN → 显式 tokenFile → ~/.gui-kit/token。
  // 配置里的内联 `token` 不再支持：配置会被原样读出/展示，不能当秘密存放。
  let tokenFileWarned = false
  function readTokenFile(file) {
    const path = String(file ?? '').trim()
    if (!path) return ''
    const expanded = path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
    try {
      return readFileSync(expanded, 'utf8').trim()
    } catch (err) {
      // 读不到 token 文件不是致命错误（服务可能还没首次启动），但静默会把
      // 拼错的 tokenFile 路径变成难查的 CONTROL_DENIED，所以只记一次。
      if (!tokenFileWarned) {
        tokenFileWarned = true
        log(`[host-cua] gui-kit token 文件读取失败（${String(err?.code ?? err?.message ?? err)}）：${path}`)
      }
      return ''
    }
  }
  function guiKitToken() {
    const fromEnv = String(process.env.GUI_KIT_TOKEN ?? '').trim()
    if (fromEnv) return fromEnv
    return readTokenFile(guiKitSettings.tokenFile)
      || readTokenFile(join(homedir(), '.gui-kit', 'token'))
  }

  let phase = 'off'
  let client = null
  let driver = null
  let lastError = ''
  let disposed = false
  let telemetryTried = false
  let actionTimes = []
  let actions = { count: 0, typedChars: 0, lastAt: 0 }
  let callTail = Promise.resolve()
  let auditTail = Promise.resolve()
  // gui-kit 后端状态：租约 id 和不含 secret 的服务快照。
  let guiKit = null
  let activeLeaseId = ''
  let serviceState = null
  let serviceStateAt = 0
  let serviceOutage = false
  let stateRefreshing = false
  let stateTail = Promise.resolve()
  let revokeTail = Promise.resolve()
  /** 最近一次 desk look/act/claim 的目标；只给状态展示，不参与授权。 */
  let lastTarget = null

  function guiKitClient() {
    if (!guiKit) guiKit = createGuiKitClient({ url: guiKitUrl, token: guiKitToken() })
    return guiKit
  }

  function codeOf(error) {
    return typeof error?.code === 'string' && error.code ? error.code : 'CALL_FAILED'
  }

  /** 真正的 HTTP 客户端会包成 GUI_KIT_UNAVAILABLE；注入的假客户端未必。 */
  function guiKitCode(error) {
    if (codeOf(error) === 'GUI_KIT_UNAVAILABLE') return 'GUI_KIT_UNAVAILABLE'
    return /unreachable|econnrefused|enotfound|fetch failed|connection refused|socket hang up|network/i
      .test(String(error?.message ?? ''))
      ? 'GUI_KIT_UNAVAILABLE'
      : codeOf(error)
  }

  /** 只复制 gui-kit 认可的取值，坏配置 fail closed 到默认。 */
  function enumMapOf(map, allowed) {
    const out = {}
    if (!map || typeof map !== 'object' || Array.isArray(map)) return out
    for (const [key, value] of Object.entries(map)) {
      if (typeof key === 'string' && key.trim() && allowed.has(value)) out[key.trim()] = value
    }
    return out
  }

  /** 把 dsh-fish 的授权配置原样写进租约；observe 不带 input。 */
  function buildLeaseSpec({ leaseMode, actor, ttlMs: leaseTtl }) {
    const cfg = cfgNow()
    const allow = Array.isArray(cfg.apps) ? cfg.apps : [...DEFAULT_HOST_APPS]
    const deny = Array.isArray(cfg.deny) ? cfg.deny : [...DEFAULT_HOST_DENY]
    const spec = {
      mode: leaseMode,
      actor: String(actor ?? '').slice(0, 200),
      ttlMs: leaseTtl,
      profile: profileOf(),
      display: cfg.display ?? null,
      apps: { allow: [...allow], deny: [...deny] },
      detail: enumMapOf(cfg.detail, DETAIL_VALUES),
      defaultDetail: DETAIL_VALUES.has(cfg.defaultDetail) ? cfg.defaultDetail : 'structure',
      budget: { ...budget },
    }
    if (leaseMode !== 'observe') {
      spec.input = enumMapOf(cfg.input, INPUT_VALUES)
      spec.defaultInput = INPUT_VALUES.has(cfg.defaultInput) ? cfg.defaultInput : 'deny'
    }
    return spec
  }

  /** 服务快照作废：off/到期/撤销后不能继续展示上一条驱动的状态。 */
  function clearServiceState() {
    serviceState = null
    serviceStateAt = 0
    serviceOutage = false
  }

  /** 读 gui-kit 状态；不可达只记成 GUI_KIT_UNAVAILABLE，不冒充驱动错误。 */
  function refreshServiceState() {
    if (stateRefreshing) return stateTail
    stateRefreshing = true
    const run = (async () => {
      try {
        const state = await guiKitClient().state()
        if (state && typeof state === 'object') {
          serviceState = state
          serviceStateAt = now()
          if (serviceOutage) {
            serviceOutage = false
            if (mode.status().mode !== 'off' && phase === 'error' && lastError === 'GUI_KIT_UNAVAILABLE') {
              phase = 'on'
              lastError = ''
            }
          }
        }
      } catch (err) {
        if (guiKitCode(err) === 'GUI_KIT_UNAVAILABLE') {
          serviceState = null
          serviceStateAt = 0
          serviceOutage = true
          lastError = 'GUI_KIT_UNAVAILABLE'
          if (mode.status().mode !== 'off') phase = 'error'
        } else {
          log(`[host-cua] gui-kit 状态读取失败：${guiKitCode(err)}`)
        }
      } finally {
        stateRefreshing = false
      }
    })()
    stateTail = run.then(() => undefined, () => undefined)
    return run
  }

  /** 撤销请求无论客户端多不配合都要在 REVOKE_TIMEOUT_MS 左右结束。 */
  async function revokeWithDeadline(id) {
    let attempt
    try {
      attempt = guiKitClient().revokeLease(id, { timeoutMs: REVOKE_TIMEOUT_MS })
    } catch (err) {
      return guiKitCode(err)
    }
    // Race 的超时分支可能先落；先挂一个 noop 防止迟到的 rejection 变成
    // unhandled。
    attempt.catch(() => {})
    let timer = null
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), REVOKE_TIMEOUT_MS + 250)
      if (typeof timer?.unref === 'function') timer.unref()
    })
    const outcome = await Promise.race([
      attempt.then(() => 'done', (err) => ({ code: guiKitCode(err) })),
      timeout,
    ])
    if (timer !== null) clearTimeout(timer)
    if (outcome === 'timeout') {
      log(`[host-cua] gui-kit 撤销租约超时（${REVOKE_TIMEOUT_MS}ms）`)
      return 'GUI_KIT_UNAVAILABLE'
    }
    if (outcome && typeof outcome === 'object') return outcome.code
    return ''
  }

  /**
   * 撤销当前租约。重复调用共享同一个 promise：显式 off 会等 onChange 里
   * 触发的撤销跑完，而不是提前返回。
   */
  function revokeActiveLease(reason = 'manual') {
    const id = activeLeaseId
    activeLeaseId = ''
    if (!id) return revokeTail
    const run = (async () => {
      const code = await revokeWithDeadline(id)
      if (code === 'GUI_KIT_UNAVAILABLE') lastError = 'GUI_KIT_UNAVAILABLE'
      else if (code) log(`[host-cua] gui-kit 撤销租约失败（${reason}）：${code}`)
    })()
    revokeTail = run.then(() => undefined, () => undefined)
    return run
  }

  const mode = createHostCuaMode({
    now,
    ttlMs,
    onChange: (status, why) => {
      if (status.mode !== 'off') return
      if (backend === 'gui-kit') {
        phase = why === 'expired' ? 'off' : phase === 'starting' ? 'error' : 'off'
        clearServiceState()
        // TTL 到期或系统停用：释放服务端租约（失败只是让它按 TTL 自然过期）。
        void revokeActiveLease(why === 'expired' ? 'ttl' : 'mode-change')
        if (why === 'expired') void audit({ kind: 'mode', mode: 'off', action: 'stop', actor: 'ttl', reason: 'expired' })
        return
      }
      stopClient()
      phase = why === 'expired' ? 'off' : phase === 'starting' ? 'error' : 'off'
      if (why === 'expired') void audit({ kind: 'mode', mode: 'off', action: 'stop', actor: 'ttl', reason: 'expired' })
    },
  })

  function appStatus() {
    const cfg = cfgNow()
    const allow = Array.isArray(cfg.apps) ? cfg.apps : [...DEFAULT_HOST_APPS]
    const deny = Array.isArray(cfg.deny) ? cfg.deny : [...DEFAULT_HOST_DENY]
    return allow
      .filter((app) => isHostAppAllowed(app, { allow, deny }))
      .map((app) => {
        const detail = resolveDetail(app, cfg)
        return {
          app,
          detail,
          input: detail === 'none' ? 'deny' : resolveInput(app, cfg),
        }
      })
  }

  function embeddedDriverStatus() {
    return driver && client && !client.closed ? {
      connected: true,
      exe: driver.exe,
      version: driver.version,
      pid: client.pid,
    } : null
  }

  /** gui-kit 后端只报服务端实际连上的驱动；服务不可达时是 null。 */
  function guiKitDriverStatus() {
    const d = serviceState?.driver
    if (!d || d.connected !== true) return null
    return {
      connected: true,
      exe: String(d.exe ?? ''),
      version: String(d.version ?? ''),
      pid: Number(d.pid) || 0,
    }
  }

  /** 服务端有动作计数就照抄；没有就用本进程的展示计数（不参与预算）。 */
  function actionsStatus() {
    if (backend !== 'gui-kit') return { ...actions }
    const mirrored = serviceState?.actions
    if (mirrored && typeof mirrored === 'object' && Number.isFinite(Number(mirrored.count))) {
      return {
        count: Math.max(0, Number(mirrored.count) || 0),
        typedChars: Math.max(0, Number(mirrored.typedChars) || 0),
        lastAt: Number(mirrored.lastAt) || 0,
      }
    }
    return { ...actions }
  }

  function status() {
    mode.tick()
    const ms = mode.status()
    if (backend === 'gui-kit') {
      if (ms.mode === 'off') {
        clearServiceState()
      } else if (now() - serviceStateAt >= SERVICE_STATE_TTL_MS) {
        // 异步刷新；本次先返回缓存，下一次轮询就能看到驱动/服务变化。
        void refreshServiceState()
      }
    }
    const out = {
      ok: true,
      mode: ms.mode,
      phase,
      since: ms.since,
      expiresAt: ms.expiresAt,
      remainingMs: ms.remainingMs,
      driver: backend === 'gui-kit' ? guiKitDriverStatus() : embeddedDriverStatus(),
      apps: appStatus(),
      actions: actionsStatus(),
      profile: profileOf(),
      session: sessionOf(),
      lastError,
    }
    if (backend === 'gui-kit') out.backend = 'gui-kit'
    return out
  }

  function profileOf() {
    const profile = cfgNow().profile
    return typeof profile === 'string' && profile.trim() ? profile.trim() : 'assist'
  }

  function sessionOf() {
    const raw = cfgNow().session
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return { id: String(raw.id ?? ''), title: String(raw.title ?? '') }
    }
    return { id: '', title: '' }
  }

  /**
   * 当前托管屏：配置里的 `display`（对象或 id 字符串）优先，否则主屏。
   * `known` 是调用方已经枚举好的列表（desk_state 复用一次枚举），空数组
   * 表示「已经枚举过但拿不到」，不能再偷偷枚举第二次。
   */
  async function displayOf(known) {
    const wanted = cfgNow().display
    if (wanted && typeof wanted === 'object' && !Array.isArray(wanted)) return wanted
    const id = typeof wanted === 'string' ? wanted.trim() : ''
    let list
    if (Array.isArray(known)) {
      list = known
    } else {
      try {
        list = await listDisplaysFn()
      } catch (err) {
        log(`[host-cua] 显示器枚举失败：${String(err?.message ?? err).slice(0, 200)}`)
        return null
      }
    }
    const rows = Array.isArray(list) ? list : []
    if (id) {
      const matched = rows.find((entry) => String(entry?.id ?? '') === id)
      if (matched) return matched
    }
    return rows.find((entry) => entry?.primary === true) ?? null
  }

  /**
   * 只读视觉快照。embedded 或 off 永远返回空快照；gui-kit 不可达时也返回
   * 空快照并记一次日志——状态接口不该因为画不了边框而整体失败。
   */
  async function visual() {
    if (backend !== 'gui-kit' || mode.status().mode === 'off') return emptyVisual()
    try {
      const data = await guiKitClient().visual()
      const source = data && typeof data === 'object' ? data : {}
      return {
        targets: Array.isArray(source.targets) ? source.targets : [],
        candidates: Array.isArray(source.candidates) ? source.candidates : [],
        lastAction: source.lastAction ?? null,
        leases: Array.isArray(source.leases) ? source.leases : [],
      }
    } catch (err) {
      log(`[host-cua] gui-kit 视觉快照读取失败：${guiKitCode(err)}`)
      return emptyVisual()
    }
  }

  /**
   * Desk 状态：在 status() 之上补 profile/session/display/视觉/最近目标。
   * 异步只因为显示器枚举和 /control/visual 是 I/O；授权判断仍走同步 status()。
   * 调用方传入 `displays` 时复用那份列表，避免 desk_state 一次调用枚举两次。
   */
  async function deskStatus({ displays } = {}) {
    // 先取一次最新配置：status/display/visual 都基于同一份快照。
    await refreshConfig()
    const base = status()
    const [display, view] = await Promise.all([displayOf(displays), visual()])
    const remainingMs = Number(base.remainingMs)
    const expiresAt = Number(base.expiresAt)
    const lease = backend === 'gui-kit' && base.mode !== 'off' && Number.isFinite(remainingMs)
      ? {
        remainingMs: Math.max(0, remainingMs),
        expiresAt: Number.isFinite(expiresAt) ? Math.max(0, expiresAt) : 0,
      }
      : null
    return {
      ...base,
      backend,
      profile: profileOf(),
      session: sessionOf(),
      display,
      candidates: view.candidates,
      targets: view.targets,
      lastAction: view.lastAction ?? null,
      lease,
      lastTarget,
    }
  }

  function noteTarget(target) {
    if (!target || typeof target !== 'object') return
    lastTarget = {
      windowId: target.windowId ?? null,
      pid: target.pid ?? null,
      app: String(target.app ?? ''),
      title: String(target.title ?? ''),
    }
  }

  function petState() {
    const s = status()
    return {
      mode: s.mode,
      phase: s.phase,
      remainingMs: s.remainingMs,
      driverConnected: Boolean(s.driver?.connected),
      actionCount: s.actions.count,
      lastActionAt: s.actions.lastAt,
      profile: profileOf(),
      session: sessionOf(),
      target: lastTarget,
    }
  }

  function resetActions() {
    actions = { count: 0, typedChars: 0, lastAt: 0 }
    actionTimes = []
  }

  function stopClient() {
    const current = client
    client = null
    driver = null
    try { current?.dispose?.() } catch { /* ignore */ }
  }

  async function resolveDriverExe() {
    const explicit = String(bootCfg.exe ?? '').trim()
    if (explicit) return winPathToWsl(explicit)
    const reg = await readJson(join(root, 'host-cua.json'), null)
    const reported = String(reg?.exe ?? '').trim()
    if (reported && isStableDriverPath(reported)) return winPathToWsl(reported)
    return ''
  }

  async function refreshRegistration({ version, exe } = {}) {
    const raw = String(exe ?? '').trim()
    if (!raw || !isStableDriverPath(raw)) {
      log(`[host-cua] 忽略非稳定路径的驱动注册：${raw.slice(0, 160) || '(empty)'}`)
      return false
    }
    const body = {
      version: String(version ?? '').slice(0, 64),
      exe: raw,
      at: now(),
    }
    let persisted = true
    try {
      await writeAtomic(join(root, 'host-cua.json'), JSON.stringify(body, null, 2))
    } catch (err) {
      persisted = false
      log(`[host-cua] 写 host-cua.json 失败：${String(err?.message ?? err).slice(0, 200)}`)
    }
    if (backend === 'gui-kit') {
      try {
        await guiKitClient().setDriver(winPathToWsl(raw))
      } catch (err) {
        log(`[host-cua] gui-kit 驱动注册转发失败：${codeOf(err)}`)
      }
    }
    return persisted
  }

  function telemetryDisable(exe) {
    if (telemetryTried) return
    telemetryTried = true
    try {
      const child = spawn(exe, ['telemetry', 'disable'], {
        cwd: dirname(exe),
        env: { ...scrubEnv(process.env), CUA_DRIVER_TELEMETRY_ENABLED: '0' },
        windowsHide: true,
        stdio: 'ignore',
      })
      child?.on?.('error', () => { /* ignore */ })
      child?.unref?.()
    } catch (err) {
      log(`[host-cua] telemetry disable 没跑成：${String(err?.message ?? err).slice(0, 200)}`)
    }
  }

  async function startManaged() {
    phase = 'starting'
    lastError = ''
    const exe = await resolveDriverExe()
    if (!exe || !exists(exe)) {
      lastError = 'DRIVER_NOT_FOUND'
      mode.setMode({ mode: 'off', actor: 'system' })
      phase = 'error'
      return { ok: false, code: 'DRIVER_NOT_FOUND', status: status() }
    }

    telemetryDisable(exe)
    let created = null
    try {
      created = createClient({
        command: exe,
        args: ['mcp', '--direct'],
        cwd: dirname(exe),
        env: { ...scrubEnv(process.env), CUA_DRIVER_TELEMETRY_ENABLED: '0' },
        onExit: (err) => {
          if (disposed || client !== created) return
          client = null
          driver = null
          mode.setMode({ mode: 'off', actor: 'system' })
          phase = 'error'
          lastError = `driver-exit: ${String(err?.message ?? err).slice(0, 200)}`
          void audit({ kind: 'mode', mode: 'off', action: 'error', reason: lastError })
        },
        log: (...args) => log(...args),
      })
      client = created
      const init = await created.initialize({ clientInfo: { name: 'dsh-fish-host-cua', version: '0.9.1' } })
      const tools = await created.listTools()
      const names = new Set((Array.isArray(tools) ? tools : []).map((t) => String(t?.name ?? '')))
      const missing = ALLOWED_DRIVER_TOOLS.filter((name) => !names.has(name))
      if (missing.length) {
        throw Object.assign(new Error(`驱动缺少工具：${missing.join(',')}`), { code: 'DRIVER_TOOLS_MISSING' })
      }
      driver = {
        exe,
        version: String(init?.serverInfo?.version ?? ''),
        pid: created.pid,
      }
      phase = 'on'
      resetActions()
      return { ok: true, status: status() }
    } catch (err) {
      stopClient()
      mode.setMode({ mode: 'off', actor: 'system' })
      phase = 'error'
      lastError = String(err?.message ?? err).slice(0, 300)
      void audit({ kind: 'mode', mode: 'off', action: 'error', reason: lastError })
      return { ok: false, code: err?.code ?? 'DRIVER_START_FAILED', status: status() }
    }
  }

  /** 本机状态机的剩余 TTL；gui-kit 再用它做第二道到期闸。 */
  function leaseTtlNow() {
    const remaining = Math.floor(Number(mode.status().remainingMs))
    return Number.isFinite(remaining) && remaining > 0 ? remaining : ttlMs
  }

  /**
   * 签发租约；签发期间用户可能已经切走/关掉模式，所以回来时必须复核。
   * 竞态下新租约立即撤销，不写成 activeLeaseId。
   */
  async function mintGuiKitLease({ leaseMode, actor }) {
    // 租约是配置上限的应用点：先读最新配置，避免白名单/档位/屏幕停在启动快照。
    // 没注入 getConfig 时不额外让出一个 tick，保持旧的签发时序。
    if (typeof getConfig === 'function') await refreshConfig()
    // observe -> managed 不能原地升级；先撤掉旧租约，再签新的。
    if (activeLeaseId) await revokeActiveLease('restart')
    const created = await guiKitClient().createLease(
      buildLeaseSpec({ leaseMode, actor, ttlMs: leaseTtlNow() }),
    )
    const lease = created?.lease ?? created
    const id = String(lease?.id ?? '')
    if (!id) {
      throw Object.assign(new Error('gui-kit did not return a lease id'), { code: 'GUI_KIT_UNAVAILABLE' })
    }
    if (disposed || mode.status().mode !== leaseMode) {
      const code = await revokeWithDeadline(id)
      if (code && code !== 'GUI_KIT_UNAVAILABLE') log(`[host-cua] 撤销竞态租约失败：${code}`)
      return { ok: false, code: 'MODE_CHANGED' }
    }
    activeLeaseId = id
    phase = 'on'
    resetActions()
    await refreshServiceState()
    return { ok: true }
  }

  /** managed：签不下来就回 off，fail closed。 */
  async function startManagedGuiKitLease(actor) {
    phase = 'starting'
    lastError = ''
    try {
      const out = await mintGuiKitLease({ leaseMode: 'managed', actor })
      if (!out.ok) {
        phase = mode.status().mode === 'off' ? 'off' : 'error'
        return { ok: false, code: out.code, status: status() }
      }
      return { ok: true, status: status() }
    } catch (err) {
      activeLeaseId = ''
      clearServiceState()
      const code = guiKitCode(err)
      lastError = code === 'GUI_KIT_UNAVAILABLE'
        ? 'GUI_KIT_UNAVAILABLE'
        : String(err?.message ?? code).slice(0, 300)
      // 本地授权闸门必须回到 off；不能把不可用的服务当成已授权。
      mode.setMode({ mode: 'off', actor: 'system' })
      phase = 'error'
      void audit({ kind: 'mode', mode: 'off', action: 'error', reason: lastError })
      return { ok: false, code, status: status() }
    }
  }

  /**
   * observe：授权在本地（look_window 走 PrintWindow）。租约只是 best-effort；
   * 服务不可达时保持 observe，不让本地看窗口的能力被 gui-kit 拖死。
   */
  async function startObserveGuiKitLease(actor) {
    phase = 'starting'
    lastError = ''
    try {
      const out = await mintGuiKitLease({ leaseMode: 'observe', actor })
      if (!out.ok) {
        phase = mode.status().mode === 'off' ? 'off' : 'on'
        return { ok: false, code: out.code, status: status() }
      }
      return { ok: true, status: status() }
    } catch (err) {
      activeLeaseId = ''
      clearServiceState()
      const code = guiKitCode(err)
      serviceOutage = code === 'GUI_KIT_UNAVAILABLE'
      lastError = code === 'GUI_KIT_UNAVAILABLE'
        ? 'GUI_KIT_UNAVAILABLE'
        : String(err?.message ?? code).slice(0, 300)
      phase = 'error'
      void audit({ kind: 'mode', mode: 'observe', action: 'degraded', reason: lastError })
      return { ok: true, status: status() }
    }
  }

  async function setModeGuiKit({ next, actor }) {
    const changed = mode.setMode({ mode: next, actor })
    if (!changed.ok) return changed

    if (next === 'off') {
      phase = 'off'
      resetActions()
      clearServiceState()
      const pending = revokeActiveLease('manual')
      void audit({ kind: 'mode', mode: 'off', action: 'stop', actor, reason: 'manual' })
      await pending
      return { ok: true, status: status() }
    }
    if (next === 'observe') {
      void audit({ kind: 'mode', mode: 'observe', action: 'start', actor })
      return startObserveGuiKitLease(actor)
    }
    void audit({ kind: 'mode', mode: 'managed', action: 'start', actor })
    return startManagedGuiKitLease(actor)
  }

  function targetOf(args = {}) {
    return {
      kind: 'window',
      pid: Number(args.pid) || 0,
      windowId: args.window_id ?? args.windowId ?? args.id ?? '',
    }
  }

  /** v1 的四个工具只投后台；显式 foreground 直接拒绝，不静默降级。 */
  function deliveryOf(args = {}) {
    if (args.delivery_mode === 'foreground') {
      throw Object.assign(new Error('foreground delivery is not supported'), { code: 'MODE_DENIED' })
    }
    return 'background'
  }

  /** 驱动风格入参 → gui-kit 能力名/参数。 */
  function mapGuiKitCall(tool, args = {}) {
    const name = GUI_KIT_CAPABILITIES[tool]
    if (!name) throw Object.assign(new Error('TOOL_NOT_ALLOWED'), { code: 'TOOL_NOT_ALLOWED' })

    if (tool === 'list_windows') {
      return { name, args: { onScreen: Boolean(args.on_screen_only ?? args.onScreen) } }
    }
    if (tool === 'get_window_state') {
      const payload = { target: targetOf(args), screenshot: args.include_screenshot === true }
      if (args.max_elements !== undefined) payload.maxElements = Number(args.max_elements)
      if (args.max_image_dimension !== undefined) payload.maxDimension = Number(args.max_image_dimension)
      if (args.query !== undefined) payload.query = String(args.query)
      return { name, args: payload }
    }
    const payload = { target: targetOf(args), delivery: deliveryOf(args) }
    if (typeof args.element_token === 'string' && args.element_token.trim()) {
      payload.ref = args.element_token.trim()
    }
    if (tool === 'click') {
      if (Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y))) {
        payload.x = Number(args.x)
        payload.y = Number(args.y)
      }
      if (args.capture_id !== undefined) payload.captureId = String(args.capture_id)
      if (args.button !== undefined) payload.button = String(args.button)
      if (Number.isFinite(Number(args.count))) payload.count = Math.max(1, Math.round(Number(args.count)))
    } else if (tool === 'type_text') {
      payload.text = String(args.text ?? '')
    } else if (tool === 'press_key') {
      payload.key = String(args.key ?? '')
      if (Array.isArray(args.modifiers) && args.modifiers.length) payload.modifiers = [...args.modifiers]
    }
    return { name, args: payload }
  }

  function driverWindow(target = {}) {
    return {
      window_id: target.windowId ?? target.window_id ?? target.id ?? '',
      pid: Number(target.pid) || 0,
      app_name: String(target.app ?? target.app_name ?? ''),
      title: String(target.title ?? ''),
      minimized: target.minimized === true,
      is_on_screen: Boolean(target.onScreen ?? target.on_screen),
      bounds: target.bounds ?? null,
    }
  }

  function renderElementRows(elements) {
    const rows = []
    for (const el of elements) {
      const f = el.frame || {}
      const x = Math.round(Number(f.x ?? f.left ?? 0)) || 0
      const y = Math.round(Number(f.y ?? f.top ?? 0)) || 0
      const w = Math.round(Number(f.w ?? f.width ?? 0)) || 0
      const h = Math.round(Number(f.h ?? f.height ?? 0)) || 0
      rows.push(`[${el.element_token || '-'}] ${el.role} ${el.label || ''} @ ${x},${y} ${w}x${h}`)
    }
    return rows.join('\n').slice(0, 12_000)
  }

  /** gui-kit 快照/窗口列表 → host-cua-tools 认得的驱动结果形状。 */
  async function translateGuiKitResult(tool, value) {
    if (tool === 'list_windows') {
      const targets = Array.isArray(value)
        ? value
        : Array.isArray(value?.targets) ? value.targets : []
      const windows = targets.map(driverWindow)
      return {
        content: [{ type: 'text', text: JSON.stringify(windows) }],
        structuredContent: { windows },
      }
    }
    if (tool !== 'get_window_state') return value
    if (!value || typeof value !== 'object') return value

    const elements = (Array.isArray(value.elements) ? value.elements : []).map((el) => ({
      element_token: String(el?.ref ?? el?.element_token ?? ''),
      role: String(el?.role ?? ''),
      label: String(el?.name ?? el?.label ?? ''),
      value: String(el?.value ?? ''),
      frame: el?.frame ?? null,
    }))
    const tree = renderElementRows(elements)
    const content = []
    if (tree) content.push({ type: 'text', text: tree })

    const imagePath = typeof value.image?.path === 'string' ? value.image.path : ''
    if (imagePath) {
      try {
        const buffer = await fs.readFile(imagePath)
        if (buffer.length > 0) {
          content.push({ type: 'image', mimeType: 'image/png', data: buffer.toString('base64') })
        }
      } catch {
        // 图片只是可选载荷；媒体路径过期不能把一次观察变成失败。
      }
    }

    return {
      content,
      structuredContent: {
        snapshot_id: String(value.snapshotId ?? value.snapshot_id ?? ''),
        capture_id: String(value.captureId ?? value.capture_id ?? ''),
        elements,
        tree_markdown: tree,
        width: Number(value.image?.width) || 0,
        height: Number(value.image?.height) || 0,
      },
    }
  }

  /** 驱动级失败转成 host-cua-tools 认识的 isError 结果；管理级错误继续抛。 */
  function driverErrorResult(code) {
    if (GUI_THROW_ERRORS.has(code)) return null
    const wire = code.toLowerCase()
    return {
      isError: true,
      content: [{ type: 'text', text: code }],
      structuredContent: { error_code: wire, errorCode: wire, code: wire },
    }
  }

  function callGuiKit(tool, args = {}, { timeoutMs } = {}) {
    if (!ALLOWED_DRIVER_TOOLS.includes(tool)) {
      return Promise.reject(Object.assign(new Error('TOOL_NOT_ALLOWED'), { code: 'TOOL_NOT_ALLOWED' }))
    }
    if (mode.status().mode !== 'managed' || !activeLeaseId) {
      return Promise.reject(Object.assign(new Error('托管模式没开'), { code: 'MANAGED_OFF' }))
    }

    const isInput = INPUT_TOOLS.has(tool)
    const started = now()
    const run = async () => {
      const mapped = mapGuiKitCall(tool, args)
      const value = await guiKitClient().call(mapped.name, mapped.args, { timeoutMs })
      // gui-kit 已经在服务端记预算；这里只更新展示计数，不再拦一次。
      if (isInput) {
        actions.count += 1
        if (tool === 'type_text') actions.typedChars += String(args?.text ?? '').length
        actions.lastAt = now()
      }
      return translateGuiKitResult(tool, value)
    }
    const result = callTail.then(run, run)
    callTail = result.then(() => undefined, () => undefined)
    return result.then(
      (value) => {
        void audit({ kind: 'call', tool, ok: true, code: '', ms: now() - started })
        return value
      },
      (err) => {
        const code = guiKitCode(err)
        void audit({ kind: 'call', tool, ok: false, code, ms: now() - started })
        if (code === 'GUI_KIT_UNAVAILABLE' || code === 'LEASE_REQUIRED' || code === 'LEASE_EXPIRED') {
          // 服务不可达或租约已死：本地授权立即 fail closed。
          activeLeaseId = ''
          serviceState = null
          serviceStateAt = 0
          serviceOutage = code === 'GUI_KIT_UNAVAILABLE'
          lastError = code
          try { mode.setMode({ mode: 'off', actor: 'system' }) } catch { /* ignore */ }
          phase = 'error'
        }
        const converted = driverErrorResult(code)
        if (converted) return converted
        throw err
      },
    )
  }

  /**
   * 直接调用一个 gui-kit 能力。desk_* 工具用它，而不是把高层需求硬塞进
   * 五个驱动工具白名单。
   *
   * 闸门：
   *   - 只有 gui-kit 后端；embedded 明说 BACKEND_UNSUPPORTED，不假装有 lease；
   *   - 模式 off → HOST_CUA_OFF；没有活动租约 → LEASE_REQUIRED；
   *   - `allowObserve` 只对 `OBSERVE_CAPABILITIES` 生效；其余能力（act/claim/
   *     workspace/release）必须 managed；
   *   - 每次调用写审计；服务不可达/租约死亡仍 fail closed。
   */
  function callCapability(name, args = {}, { allowObserve = false, timeoutMs } = {}) {
    const capability = String(name ?? '').trim()
    if (!capability) {
      return Promise.reject(Object.assign(new Error('BAD_ARGS'), { code: 'BAD_ARGS' }))
    }
    if (backend !== 'gui-kit') {
      return Promise.reject(Object.assign(new Error('gui-kit backend required'), { code: 'BACKEND_UNSUPPORTED' }))
    }
    const currentMode = mode.status().mode
    if (currentMode === 'off') {
      return Promise.reject(Object.assign(new Error('托管模式没开'), { code: 'HOST_CUA_OFF' }))
    }
    if (!activeLeaseId) {
      return Promise.reject(Object.assign(new Error('没有活动租约'), { code: 'LEASE_REQUIRED' }))
    }
    const observeRead = allowObserve === true && OBSERVE_CAPABILITY_SET.has(capability)
    if (!observeRead && currentMode !== 'managed') {
      return Promise.reject(Object.assign(new Error('这个能力要托管模式'), { code: 'MODE_DENIED' }))
    }

    const isInput = /^act\./.test(capability)
      || /^web\.(click|type|select|upload|dialog)$/.test(capability)
    const started = now()
    const run = async () => {
      const value = await guiKitClient().call(capability, args ?? {}, { timeoutMs })
      if (isInput) {
        actions.count += 1
        if (capability === 'act.type') actions.typedChars += String(args?.text ?? '').length
        actions.lastAt = now()
      }
      return value
    }
    const result = callTail.then(run, run)
    callTail = result.then(() => undefined, () => undefined)
    return result.then(
      (value) => {
        void audit({ kind: 'call', tool: capability, ok: true, code: '', ms: now() - started })
        return value
      },
      (err) => {
        const code = guiKitCode(err)
        void audit({ kind: 'call', tool: capability, ok: false, code, ms: now() - started })
        if (code === 'GUI_KIT_UNAVAILABLE' || code === 'LEASE_REQUIRED' || code === 'LEASE_EXPIRED') {
          activeLeaseId = ''
          serviceState = null
          serviceStateAt = 0
          serviceOutage = code === 'GUI_KIT_UNAVAILABLE'
          lastError = code
          try { mode.setMode({ mode: 'off', actor: 'system' }) } catch { /* ignore */ }
          phase = 'error'
        }
        throw err
      },
    )
  }

  async function setMode({ mode: next, actor = '' } = {}) {
    if (disposed) return { ok: false, code: 'DISPOSED', status: status() }
    if (backend === 'gui-kit') return setModeGuiKit({ next, actor })
    const changed = mode.setMode({ mode: next, actor })
    if (!changed.ok) return changed

    if (next === 'off') {
      stopClient()
      phase = 'off'
      resetActions()
      void audit({ kind: 'mode', mode: 'off', action: 'stop', actor, reason: 'manual' })
      return { ok: true, status: status() }
    }
    if (next === 'observe') {
      stopClient()
      phase = 'on'
      resetActions()
      void audit({ kind: 'mode', mode: 'observe', action: 'start', actor })
      return { ok: true, status: status() }
    }
    void audit({ kind: 'mode', mode: 'managed', action: 'start', actor })
    return startManaged()
  }

  function audit(entry) {
    const line = JSON.stringify({
      at: now(),
      ...entry,
    }) + '\n'
    const file = join(root, 'host-cua', `audit-${dayKey(now())}.jsonl`)
    auditTail = auditTail.then(async () => {
      await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 })
      await fs.appendFile(file, line, { encoding: 'utf8', mode: 0o600 })
    }).catch((err) => {
      log(`[host-cua] 审计写入失败：${String(err?.message ?? err).slice(0, 200)}`)
    })
    return auditTail
  }

  function call(tool, args = {}, { timeoutMs } = {}) {
    if (backend === 'gui-kit') return callGuiKit(tool, args, { timeoutMs })
    if (!ALLOWED_DRIVER_TOOLS.includes(tool)) {
      return Promise.reject(Object.assign(new Error('TOOL_NOT_ALLOWED'), { code: 'TOOL_NOT_ALLOWED' }))
    }
    if (mode.status().mode !== 'managed' || !client || client.closed) {
      return Promise.reject(Object.assign(new Error('托管模式没开'), { code: 'MANAGED_OFF' }))
    }

    const isInput = INPUT_TOOLS.has(tool)
    const ms = now()
    if (isInput) {
      actionTimes = actionTimes.filter((at) => ms - at < RATE_WINDOW_MS)
      if (actionTimes.length >= budget.maxActionsPer10s) {
        void audit({ kind: 'call', tool, ok: false, code: 'RATE_LIMITED', ms: 0 })
        return Promise.reject(Object.assign(new Error('RATE_LIMITED'), { code: 'RATE_LIMITED' }))
      }
      if (actions.count >= budget.maxActions) {
        void audit({ kind: 'call', tool, ok: false, code: 'ACTION_BUDGET', ms: 0 })
        return Promise.reject(Object.assign(new Error('ACTION_BUDGET'), { code: 'ACTION_BUDGET' }))
      }
      const textLen = tool === 'type_text' ? String(args?.text ?? '').length : 0
      if (actions.typedChars + textLen > budget.maxTypedChars) {
        void audit({ kind: 'call', tool, ok: false, code: 'ACTION_BUDGET', ms: 0 })
        return Promise.reject(Object.assign(new Error('ACTION_BUDGET'), { code: 'ACTION_BUDGET' }))
      }
      actionTimes.push(ms)
      actions.count += 1
      actions.typedChars += textLen
      actions.lastAt = ms
    }

    const started = now()
    const run = () => client.callTool(tool, args, { timeoutMs })
    const result = callTail.then(run, run)
    callTail = result.then(() => undefined, () => undefined)
    return result.then(
      (value) => {
        void audit({ kind: 'call', tool, ok: true, code: '', ms: now() - started })
        return value
      },
      (err) => {
        void audit({ kind: 'call', tool, ok: false, code: String(err?.code ?? 'CALL_FAILED'), ms: now() - started })
        throw err
      },
    )
  }

  function dispose() {
    disposed = true
    stopClient()
    if (backend === 'gui-kit') {
      clearServiceState()
      void revokeActiveLease('dispose')
    }
    try { mode.dispose() } catch { /* ignore */ }
    phase = 'off'
  }

  return {
    status,
    deskStatus,
    setMode,
    authorize: (need) => mode.authorize(need),
    call,
    callCapability,
    visual,
    noteTarget,
    refreshRegistration,
    petState,
    dispose,
  }
}
