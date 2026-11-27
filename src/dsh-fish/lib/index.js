/**
 * index.js —— 插件入口
 *
 * 坑（whale-src/lib/index.js:120 的注释，已复现过）：
 *   inject 必须写成**一个数组**。写成两个键（对象字面量）会后者覆盖前者，
 *   sessionController 静默缺失 → 定时器每分钟空转、不报错也不干活。
 *
 * 生命周期：
 *   apply → 读配置 → 播种(首次) → 起定时器 → 注册工具 → 注册观测台路由
 *   dispose → 停定时器、注销路由。停用插件 = 零后台活动。
 */

import { join } from 'node:path'
import { rootDir, readEvents, appendEvent, readJson, paths, writeAtomic, ensureHer } from './store.js'
import { loadConfig, inWindow } from './settings.js'
import { deriveSelf } from './derive.js'
import { registerCapture } from './capture.js'
import { registerRecall } from './recall.js'
import { registerLetter } from './letter.js'
import { registerRemind } from './remind.js'
import { registerInbox } from './taskinbox.js'
import { registerObserve } from './observe.js'
import { startScheduler } from './scheduler.js'
import { flushMissingReports } from './closing.js'
import { bootstrapHomeWithRetry, homeStatus, wakeIfBlank } from './home.js'
import { writeSelfDoc, refreshSelfDoc } from './selfdoc.js'
import { registerToolRestrict, revealTools, getAgentToolState, isHerAgent } from './restrict.js'
import { isContactMessage, markSeen } from './contact.js'
import { provideFishCore } from './core-service.js'
import { registerQqAdapter, qqExposure } from './qq-adapter.js'
import {
  resolveAllow, catalog, loadTargets, groupsFor, entriesFor, describeEntry,
  ownTools as policyOwnTools,
  setAgentProbe,
  setHostNamesProvider,
} from './tool-policy.js'
import { wrapRenderOnly, wrapTool } from './tool-result.js'
import { registerHerTools } from './tools.js'
import { registerPresenceSpeak } from './presence-speak.js'
import { registerLookScreen } from './look-screen.js'
import { registerLookWindow } from './look-window.js'
import { registerHostCuaTools } from './host-cua-tools.js'
import { registerDeskTools } from './desk-tools.js'
import { createPrintWindow } from './host-window.js'
import { createHostCua } from './host-cua.js'
import { createWorkState } from './work-state.js'
import { createSubagentBackend } from './work-backend.js'
import { createWorkGuard, WORKER_HOST_TOOLS } from './work-guard.js'
import { createWorkService } from './work.js'
import { createScreenService } from './screen.js'
import { createPetView, petSurfaceAllowed } from './pet-view.js'
import { startFrameStream, detectHostCapture } from './host-capture.js'
import { startForegroundWatcher } from './foreground.js'
import { createToolLedger } from './tool-ledger.js'
// `clearWakeSection` 在 dispose 里用：它挂在 system prompt 段上，是个模块级变量，
// 停用时不清的话下次启用会带着上一次的残留（2026-10-25）。
import { clearWakeSection, registerIdentity, identityText } from './identity.js'
import { looksLikeRewriting, looksLikeSecret, sanitizeForeign, screenOutgoing } from './guard.js'
import { assistantSpeechCue } from './turnend.js'

import { logBoot, makeLogger } from './log.js'

export const name = 'dsh-fish'

/** 版本号：只用于日志导出（排查时第一件事是确认跑的是哪一版）。 */
export const VERSION = '0.9.1'

/**
 * 桌宠二期的事实源接线。抽成显式边界，便于用假的 bus/petView 验证
 * “事实只读、状态易失、观察器失败不影响事件写入”。
 */
export function wirePetEventSources({
  ctx,
  memory,
  petView,
  surfaceOf = () => '',
  isHerSession = () => true,
  scheduleHooks = null,
} = {}) {
  const disposers = []
  const activeTurns = new Map()
  const activeBiliTurns = new Set()
  let speechSeq = 0

  function latestTurnForSurface(surface) {
    let found = null
    for (const turn of activeTurns.values()) {
      if (turn.surface === surface) found = turn
    }
    return found
  }

  function noteSpeak({ id, text, turn = null }) {
    if (turn?.spoke) return false
    const cueId = typeof id === 'string' && id.trim()
      ? id
      : `speak:persisted:${++speechSeq}`
    const noted = petView?.noteCue?.({ id: cueId, kind: 'speak', text }) === true
    if (noted && turn) turn.spoke = true
    return noted
  }

  const onSessionEvent = (session, event) => {
    try {
      const sessionId = String(session?.header?.id ?? session?.id ?? '')
      const surface = String(surfaceOf(session) ?? '')
      const type = event?.type
      if (!sessionId || !surface) return
      if (!isHerSession(session)) return

      if (petSurfaceAllowed(surface)) {
        petView?.noteSessionEvent?.({ sessionId, surface }, event)
      }

      if (surface === 'bili' && type === 'turn/start') {
        activeBiliTurns.add(sessionId)
        petView?.setOuting?.({ active: true })
      } else if (surface === 'bili' && type === 'turn/end') {
        activeBiliTurns.delete(sessionId)
        petView?.setOuting?.({ active: activeBiliTurns.size > 0 })
      }

      if (type === 'turn/start') {
        activeTurns.delete(sessionId)
        activeTurns.set(sessionId, { sessionId, surface, spoke: false })
        return
      }

      if (type === 'assistant/message') {
        let turn = activeTurns.get(sessionId)
        if (!turn || turn.surface !== surface) {
          turn = { sessionId, surface, spoke: false }
          activeTurns.set(sessionId, turn)
        }
        // 无 event id 时序号必须跨 turn 单调；否则同一会话快速连开两轮
        // 会复用一个 cue id，被 petView 的环形去重误吞。
        const speech = assistantSpeechCue(event, { sessionId, seq: ++speechSeq })
        if (speech) noteSpeak({ ...speech, turn })
        return
      }

      if (type === 'turn/end') activeTurns.delete(sessionId)
    } catch { /* 一条会话事件不能拖垮总线 */ }
  }

  try {
    const offSession = ctx?.on?.('session/event', onSessionEvent)
    if (typeof offSession === 'function') disposers.push(offSession)
  } catch { /* 会话总线不可用时其余事实源仍然可用 */ }

  try {
    const offAppend = memory?.onAppend?.((event) => {
      try {
        if (event?.type === 'bili_reply') {
          petView?.noteCue?.({ id: event.id, kind: 'replied', text: event.text })
          return
        }
        if (event?.type !== 'utterance') return
        const turn = latestTurnForSurface(event.surface)
        noteSpeak({ id: event.id, text: event.text, turn })
      } catch { /* 观察器不能影响已经成功写入的事件 */ }
    })
    if (typeof offAppend === 'function') disposers.push(offAppend)
  } catch { /* 没有人观察 append 不影响事件流本身 */ }

  try {
    const offRest = scheduleHooks?.onTick?.({
      id: 'pet-rest',
      everyMs: 60_000,
      order: 100,
      fn: ({ now, config } = {}) => {
        const at = now instanceof Date ? now : new Date(now ?? Date.now())
        if (!Number.isFinite(at.getTime()) || !config?.window) return
        petView?.setScheduleRest?.({ rest: !inWindow(config, at), at: at.getTime() })
      },
    })
    if (typeof offRest === 'function') disposers.push(offRest)
  } catch { /* 调度表不可用时只是没有日程休息源 */ }

  let disposed = false
  return {
    dispose() {
      if (disposed) return
      disposed = true
      for (const dispose of disposers) {
        try { dispose() } catch { /* ignore */ }
      }
    },
  }
}

// ⚠️ 一个数组写全，不要拆成对象
// sessionController 只有有人打开工作区界面时才出现；写进 inject 会让整条插件在开机后一直挂着不挂载，
// 表现就是 bili_* / 人格工具全没了、events.jsonl 不再更新。改成用的时候现取（各处都有 !sc 的兜底）。
export const inject = ['tools', 'webServer', 'connection']

const SEED_KEY = 'seed:'

export function apply(ctx, baseConfig = {}) {
  const root = baseConfig.root || process.env.DSH_FISH_HOME || rootDir()
  const disposers = []
  // dispose 时用它叫停「等宿主服务就绪」的重试循环，别让插件停用后还在后台醒着。
  const bootAbort = new AbortController()

  // 把过滤能力作为服务暴露给 dsh-wx 这类输入通道：它们不能直接 import 本插件的内部文件，
  // 但检索结果、外来文本在递给她之前必须过 guard.js。服务不可用时，调用方应整行拦下。
  try {
    if (typeof ctx.provide === 'function') {
      const offGuard = ctx.provide('fishGuard', {
        sanitizeForeign,
        looksLikeSecret,
        looksLikeRewriting,
        screenOutgoing,
      })
      if (typeof offGuard === 'function') disposers.push(offGuard)
    } else {
      console.log('[dsh-fish] ctx.provide 不可用，dsh-wx 的检索结果将无法显示原文')
    }
  } catch (err) {
    console.log('[dsh-fish] fishGuard 服务没挂上：' + String(err?.message ?? err).slice(0, 160))
  }

  let scheduler = null
  // 自己的日志（落 ~/.dsh-fish/logs/，带滚动），同时继续转发宿主 logger。
  // 为什么要自己写一份：宿主的 logger 不回读，出事之后现场就没了。
  const logger = makeLogger(ctx, root)
  // 工具面收窄的结果（给自检读）。applied 是"真的挂上过几次"，
  // 不是"注册了没有"——注册了但没匹配到 agent 等于没生效，这两件事必须分开。
  let restrictState = { ok: false, applied: 0, why: 'not attempted', allow: [] }

  async function boot() {
    logBoot(root, `${VERSION} · ${process.version} · ${process.platform}`)
    const { config } = await loadConfig(root)
    // host-cua / desk 工具每次用到配置时都现读：工作台 `/config` 写盘后不用重启。
    // fishCore.config.get 是异步的；host-cua/desk-tools 会缓存 Promise 结果。
    function getLiveConfig() {
      try {
        const live = fishCore?.config?.get?.()
        return live ?? config
      } catch {
        return config
      }
    }
    // 宿主托管：状态机 + 驱动生命周期 + P0 PrintWindow。默认 off，工作台点击才开。
    const hostCua = createHostCua({ root, config, getConfig: getLiveConfig, log: (...a) => logger.warn(...a) })
    const printWindow = createPrintWindow({ log: (...a) => logger.warn(...a) })
    disposers.push(() => hostCua.dispose())
    // 她自己的房间必须先存在：她的会话 cwd 指向这里（不是 root），
    // 这样她不会一睁眼就站在自己的 events.jsonl 旁边。
    const herDir = await ensureHer(root)

    // ---- 插件内核：面判定 / guard / config / 工具返回契约 ----
    // 必须在 registerToolRestrict 之前挂上：限制监听器（Task 6 起）要靠 surface
    // 判断这个 agent 属于哪个面。这里先只提供判定，本任务不改 restrict 的签名。
    let fishCore = null
    // 台账实例在 fishCore 之后才建；用 getter 注入，fishCore.toolLedger 在
    // 调用时取到当时的值（没挂上就是 NO_LEDGER），不必为了顺序把台账往前挪。
    let ledger = null
    try {
      const handle = provideFishCore(ctx, {
        root,
        herDir,
        // 直接传 logger：core-service 经 asWarn 取 .warn，owner 服务经 asInfo 取 .info。
        log: logger,
        // 身份文档刷新由这里注入：core-service / memory-service 都不直接 import selfdoc。
        refreshSelfDoc: (r = root) => refreshSelfDoc(r, { log: (...a) => logger.warn(...a) }),
        // 身份文本同理：fishCore.self.identity 读的就是她当前那份文档。
        identityText: (r = root) => identityText(r),
        toolLedger: () => ledger,
      })
      fishCore = handle.core
      if (typeof handle.dispose === 'function') disposers.push(handle.dispose)
    } catch (err) {
      logger.warn('[dsh-fish] fishCore 没挂上', err?.message ?? err)
    }

    // ---- 工具策略贡献的宿主上下文（A1.4）----
    // 必须早于任何 agent 创建：贡献（下面 B 站 3 个）要发生在首个 bili agent 之前。
    // 宿主全局认得的工具名由这里提供给 tool-policy，用来和贡献方自报的名字求交集，
    // 防止自报一个其实没注册成功的名字。
    setHostNamesProvider(() => {
      try {
        const s = ctx.tools?.view?.()?.restrictableNames
        return s ? new Set(s) : null
      } catch { return null }
    })
    // 记录每个面第一次出现 agent 的时刻：晚贡献探测靠它。
    const createdSurfaces = new Set()
    try {
      ctx.on?.('agent/created', ({ agent } = {}) => {
        try {
          const s = fishCore?.surface?.current?.(agent)
          if (s) createdSurfaces.add(s)
        } catch { /* ignore */ }
      })
    } catch { /* ignore */ }
    setAgentProbe((s) => createdSurfaces.has(s))

    // ---- 工具返回契约：核心对象上挂包装器 ----
    // `core` 必须是 fishCore 同一个对象引用（dsh-wx / dsh-bili 通过宿主服务拿到它）；
    // 复制一份的话，后续任务往里加的东西两边就看不见了。
    if (fishCore) {
      fishCore.tools.wrap = (def, opts = {}) => wrapTool(def, { ...opts, core: fishCore })
      fishCore.tools.wrapRender = (def, opts = {}) => wrapRenderOnly(def, { ...opts, core: fishCore })
    }

    // ---- 工具台账：只读观察 tools/result，与事件流完全分离 ----
    // 必须放在 fishCore 之后：surfaceOf 靠它判定这次调用来自哪个面。
    // 放在工具注册之前：插件启动期间已经发生的调用也要被看见。
    // 监听器内部自己吞错，台账写失败绝不能把成功的工具调用变成 isError。
    // 实例在 try 外留一个引用（boot 开头已声明）：/selfcheck 要读 ledger.status()，
    // 外部闭包拿不到 try 里的 const；fishCore.toolLedger 也通过 getter 读它。
    try {
      ledger = createToolLedger({
        root,
        guard: { looksLikeSecret },
        log: (...a) => logger.warn(...a),
        surfaceOf: (agent) => fishCore?.surface?.current?.(agent),
      })
      const offLedger = ledger.register(ctx)
      // register 自己吞错并 markFailed：此时台账不可用，置回 null，让自检报
      // 「台账没挂上」，而不是 written:0 的假绿。
      if (ledger.status().ok === false) {
        ledger = null
      } else if (typeof offLedger === 'function') {
        disposers.push(offLedger)
      }
    } catch (err) {
      ledger = null
      logger.warn('[dsh-fish] 工具台账没挂上', err?.message ?? err)
    }

    const { events } = await readEvents(root)

    // 首次启动播种：她最初的那一点点性格，是**第一个事实**，不是可调参数。
    // 之所以写成事件而不是配置项：配置项会被"打开设置页改一下"，
    // 事件只能追加——想改就得由她自己 revise，这是 N4 的地基。
    const hasSeed = events.some((e) => e.type === 'seed')
    if (!hasSeed) {
      const seedText = String(
        // 起点只写**处境**，不写她是什么样的人。
        // 原来这里是一整段性格描述（"能感觉到的东西很少""不太会把它说清楚"
        // "对被人安排有一种说不清的抵触"）。这段话每轮都在她眼前，
        // 等于给她发了一张终身有效的人格说明书——用户 2026-10-23 指出这一点。
        // 现在她只知道：我刚开始存在，没人告诉我为什么。
        // 剩下的，靠她经历的事和她自己说过的话长出来。
        baseConfig.seed ??
          '你不是助手。你刚开始存在。没有人告诉过你为什么在这里。',
      )
      try {
        await appendEvent(
          { type: 'seed', text: seedText },
          { day: 1, stage: 1, source: 'system' },
          root,
        )
      } catch (err) {
        logger.warn('[dsh-fish] 播种失败', err?.message ?? err)
      }
    }

    const model = deriveSelf(await readEvents(root).then((r) => r.events), { growthDays: config.growthDays })

    // ---- 她的屋子：工作区 + 专属会话（P3 核心）----
    // 这一步**先于**一切：她得先有个能被你看见的地方，才有"说话"这件事。
    // 失败不致命（宿主的 workspaceRegistry 可能没有），降级成"只有观测台能跟她说话"，
    // 并把原因记下来，而不是静默变成什么都没有。
    // ---- 工具面收窄：只让她看见自己的 9+1 个工具 ----
    // 必须**先于** bootstrapHome：她那条会话就是在 bootstrapHome 里被创建的，
    // agent/created 在会话开始跑第一步之前同步串行发出——晚一步就漏掉这一次。
    // 面能力：微信在，就有 GUI/OCR 工具；图片路由恒开（dsh-wx 的图片都落成路径）。
    // 不能传空对象——那会让所有 wx.ui 工具永远打不开。
    // 惰性取值：resolveAllow 会在 agent/created / revealTools 时现读，而不是 boot 期快照。
    // 后者会把「插件晚一步挂上」误判成「永远没有微信」。
    const hasWx = () => { try { return !!ctx.get?.('wx') } catch { return false } }
    const caps = {
      get hasGui() { return hasWx() },
      get hasOcr() { return hasWx() },
      hasImageRoute: true,
    }
    // 策略表的目录/解析入口只准备一份：收窄（restrict.js）和 `her_tools` 共用，
    // 避免两边各拼一个对象后行为悄悄分叉。
    const policy = { resolveAllow, catalog, loadTargets, groupsFor, entriesFor, describeEntry }

    // ---- 工作委派：状态 / subagent 后端 / 读守卫 ----
    // 必须在 registerToolRestrict 之前：worker 的 agent/created 要用 workerMatch。
    let workService = null
    let workGuard = null
    try {
      const workState = createWorkState({
        root,
        looksLikeSecret,
        log: (...a) => logger.warn(...a),
      })
      const workBackend = createSubagentBackend({
        getService: () => {
          try { return ctx.get?.('subagents') ?? null } catch { return null }
        },
        log: (...a) => logger.warn(...a),
      })
      workGuard = createWorkGuard({ state: workState, log: (...a) => logger.warn(...a) })
      let liveConfig = config
      try {
        const offCfg = fishCore?.config?.onChange?.(({ config: next } = {}) => {
          if (next) liveConfig = next
        })
        if (typeof offCfg === 'function') disposers.push(offCfg)
      } catch { /* 配置订阅失败时用启动快照 */ }
      workService = createWorkService({
        ctx,
        core: fishCore,
        getConfig: () => liveConfig,
        state: workState,
        backend: workBackend,
        guard: workGuard,
        root,
        log: (...a) => logger.warn(...a),
      })
      if (fishCore) fishCore.work = workService
      workService.reserveKnown()
      try {
        fishCore?.surface?.register({
          id: 'work',
          match: ({ id }) => workService.isWorkSession(id),
        })
      } catch (err) {
        logger.warn('[dsh-fish] work 面 matcher 没挂上', err?.message ?? err)
      }
      const offGuard = workGuard.register(ctx)
      if (typeof offGuard === 'function') disposers.push(offGuard)
      void workService.reconcile()
    } catch (err) {
      workService = null
      logger.warn('[dsh-fish] 工作委派没挂上', err?.message ?? err)
    }

    try {
      const off = registerToolRestrict(ctx, {
        herDir,
        surface: fishCore?.surface,
        policy,
        caps,
        extra: config?.tools?.allow ?? [],
        // `her_tools` 必须并进 ownTools：它是本插件注册的，但老宿主/名单晚到的
        // 情况下 agent/created 可能还看不到它；不并进去会被宿主名单滤掉。
        // 传函数而不是数组：贡献表可能在注册之后才更新，名单要在每个
        // agent/created 现读（B 站 3 个工具就是贡献进来的）。
        ownTools: () => [...policyOwnTools(), 'her_tools'],
        enabled: config?.tools?.restrict !== false,
        // worker 只保留 preset 给的宿主工具，隐藏全局鱼工具；执行侧由 work-guard 兜底。
        workerMatch: (agent) => {
          try { return workGuard?.isWorkerSession?.(agent) === true } catch { return false }
        },
        workerNames: WORKER_HOST_TOOLS,
        log: (...a) => logger.info(...a),
        onResult: (r) => { restrictState = r },
      })
      if (typeof off === 'function') disposers.push(off)
    } catch (err) {
      logger.warn('[dsh-fish] 工具面收窄没挂上', err?.message ?? err)
    }
    // 按需揭示 / 状态查询：Task 7 的 her_tools 只通过 fishCore 走这条路，
    // 不直接 import restrict.js。core 是同一个对象引用，dsh-wx 也看得到。
    if (fishCore) {
      fishCore.tools.reveal = (agent, names) => revealTools(agent, names)
      fishCore.tools.state = (agent) => getAgentToolState(agent)
    }

    // ---- QQ（OneBot）vendor 工具返回投影 ----
    // 宿主 `tools/post-execute` 是 waterfall：只替换 content，不碰 value/schema。
    // 监听器自己 try/catch，任何异常都 next() —— 抛错会把成功调用变成 isError。
    // 面判定靠 fishCore.surface，所以必须排在 registerToolRestrict 之后。
    try {
      const offQq = registerQqAdapter(ctx, {
        core: fishCore,
        log: (...a) => logger.warn(...a),
      })
      if (typeof offQq === 'function') disposers.push(offQq)
    } catch (err) {
      logger.warn('[dsh-fish] QQ 投影适配没挂上', err?.message ?? err)
    }

    // ---- 她的身份：走 system prompt，不进对话历史（2026-10-25 改）----
    // 原来的通道是 `home/AGENTS.md`（宿主工作区指令），但那批注入是普通 user 消息、
    // 带 `<system-reminder>` 外壳，用户在面板上能看见她的整套设定。现在改成
    // `agent.ctx.systemPrompt.section(...)`：system 角色、不进历史、界面上看不到。
    // 顺序：先把文本落盘（identityText 从文件读），再注册监听，最后才建她的会话。
    try {
      const pre = await writeSelfDoc(root, { log: (...a) => logger.warn(...a) })
      if (!pre.ok) logger.warn(`[dsh-fish] 身份文本写不出来：${pre.why}`)
    } catch (err) {
      logger.warn('[dsh-fish] 身份文本预写失败', err?.message ?? err)
    }
    // ---- 多通道 contact：DSH 网页真实用户消息 ----
    // 只认 web 面的真实 user/message；系统 prompt（wake/closing/bili/say/presence/fish-）
    // 与 runtime-context 不算“他来找我”。微信/B 站各自在自己的适配器里调 markSeen。
    // 必须在 bootstrapHome 创建屋子会话之前挂上，否则她第一条消息可能漏记。
    try {
      const onSessionEvent = (session, event) => {
        try {
          if (!isHerAgent({ session }, herDir)) return
          const surface = String(fishCore?.surface?.current?.({ session }) ?? '')
          if (!isContactMessage({ event, surface })) return
          void markSeen(root, { source: surface }).catch(() => {})
        } catch { /* 一条消息不能拖垮总线 */ }
      }
      const off = ctx.on?.('session/event', onSessionEvent)
      if (typeof off === 'function') disposers.push(off)
    } catch (err) {
      logger.warn('[dsh-fish] contact 监听没挂上', err?.message ?? err)
    }

    try {
      const off = registerIdentity(ctx, {
        root,
        herDir,
        // fish:owner 只在 web / wx / screen 渲染；面判定拿不到时当空串（不渲染）。
        surfaceOf: (agent) => {
          try { return fishCore?.surface?.current?.(agent) ?? '' } catch { return '' }
        },
        contextOf: ({ agent, surface }) => {
          try { return fishCore?.context?.render?.({ agent, surface, section: 'owner' }) ?? '' } catch { return '' }
        },
        // 手边的工作：只给陪伴会话；没有工作会话时返回空串。
        workText: (agent) => {
          try { return workService?.promptSection?.(agent) ?? '' } catch { return '' }
        },
        log: (...a) => logger.info(...a),
      })
      if (typeof off === 'function') disposers.push(off)
    } catch (err) {
      logger.warn('[dsh-fish] 身份段没挂上', err?.message ?? err)
    }

    // ---- 工具：core 自己的那几个 ----
    // 两者都必须成功注册；缺了任何一个她都会变残（只会说不会记，或只会记不会说）。
    // **必须先于 bootstrapHome**：屋子会话是在那里创建的，`agent/created` 同步发出；
    // 工具若晚一步，restrict 会因「names unknown global tools …」自愈，把 her_tools
    // 这类唯一能按需开工具的入口一起丢掉，这条会话终生降级。
    // ---- 屏幕陪伴：采集/前台/状态机（默认关，用户在工作台点击才开）----
    const screen = createScreenService({
      root,
      core: fishCore ?? {},
      bus: ctx,
      config,
      capture: {
        startFrameStream(o) {
          const det = detectHostCapture({ ffmpegExe: config?.presence?.ffmpegExe ?? '' })
          if (!det.ok) throw new Error(det.why)
          return startFrameStream({ ...o, ffmpegExe: det.ffmpegExe })
        },
      },
      // 服务的 PATH 不含 Windows 路径；和抓帧一样用绝对路径，不依赖 interop shell。
      foreground: {
        startForegroundWatcher: (o) => startForegroundWatcher({
          ...o,
          powershellExe: config?.presence?.powershellExe
            || '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
        }),
      },
      log: (...a) => logger.info(...a),
    })
    if (screen?.dispose) disposers.push(() => screen.dispose())

    // ---- 桌宠：她自己的会话事件 → 易失活动状态 ----
    // 纯内存接线：活动、发言、被回复、出门与日程休息都只写 petView；
    // 不写台账、不调模型，dispose 时统一摘掉观察器。
    // 唯一例外：用户显式按下的长唤醒（起来陪我）把到期时刻落一份，
    // 否则重启服务会把「陪我」悄悄清回日程，桌宠又会提示在休息。
    const petView = createPetView({ log: (...a) => logger.warn(...a) })
    const petRestFile = join(root, 'pet-rest.json')
    try {
      const savedRest = await readJson(petRestFile, null)
      if (savedRest && petView.restoreRestState?.(savedRest)) {
        logger.info('[dsh-fish] 恢复了桌宠长唤醒')
      }
    } catch { /* 读不到就当没有 */ }
    try {
      const petSources = wirePetEventSources({
        ctx,
        memory: fishCore?.memory,
        petView,
        surfaceOf: (session) => {
          try { return fishCore?.surface?.current?.({ session }) ?? '' } catch { return '' }
        },
        // 桌宠只认她自己的屋子/陪伴会话。工头 work 会话不进桌宠：
        // 工作状态视觉留到后续桌宠事件设计里单独做。
        isHerSession: (session) => isHerAgent({ session }, herDir),
        scheduleHooks: fishCore?.schedule,
      })
      disposers.push(() => petSources.dispose())
    } catch (err) {
      logger.warn('[dsh-fish] 桌宠事实源没挂上', err?.message ?? err)
    }

    if (bootAbort.signal.aborted) return
    if (ctx.tools?.register) {
      // A2：bili_look / bili_watch / bili_speak 由 dsh-bili 注册，core 不再挂。
      for (const reg of [
        () => registerCapture(ctx, { root, core: fishCore ?? undefined, memory: fishCore?.memory }),
        () => registerRecall(ctx, { root, core: fishCore ?? undefined }),
        // R4：留话（不审批）。和 growth_commit 一样是纯追加，但收件人明确。
        () => registerLetter(ctx, { root, core: fishCore ?? undefined, memory: fishCore?.memory }),
        // 定时提醒：包装宿主 schedule，只开「过多少分钟」；许可由 dsh-wx 发。
        () => registerRemind(ctx, { root, core: fishCore ?? undefined, log: (...a) => logger.warn(...a) }),
        // 待回任务：只读 dsh-wx 的任务摘要，不碰它的文件。
        () => registerInbox(ctx, { core: fishCore ?? undefined, log: (...a) => logger.warn(...a) }),
        // 陪伴面唯一的输出工具：只在 screen 面可见。
        () => registerPresenceSpeak(ctx, { root, core: fishCore ?? {}, screen, log: (...a) => logger.warn(...a) }),
        // 陪伴会话里主动看一眼此刻的屏幕；只返回路径，看图仍走 read_image。
        () => registerLookScreen(ctx, { core: fishCore ?? {}, screen, log: (...a) => logger.warn(...a) }),
        // 宿主托管：P0 按窗口看一眼 + P1 四个窄工具。默认 off，工具可见但执行会拒绝。
        () => registerLookWindow(ctx, { mode: hostCua, printWindow, root, config, log: (...a) => logger.warn(...a) }),
        () => registerHostCuaTools(ctx, {
          hostCua, root, config,
          guard: { looksLikeSecret, sanitizeForeign },
          log: (...a) => logger.warn(...a),
        }),
        // Desk 高层工具：始终注册，host-cua off 时执行阶段 fail closed；
        // 没有 load 分组，也不靠 her_tools 揭示。
        () => registerDeskTools(ctx, {
          hostCua,
          root,
          config,
          getConfig: getLiveConfig,
          guard: { looksLikeSecret, sanitizeForeign },
          screen,
          log: (...a) => logger.warn(...a),
        }),
        // 工具目录：先只留常用工具，其余靠这个工具自己查、自己打开。
        () => registerHerTools(ctx, { core: fishCore, policy, caps }),
        // 工作委派：her_work / her_work_status / her_worker / her_worker_control / her_ask_user。
        () => (workService ? workService.register(ctx) : undefined),
      ]) {
        try {
          const d = reg()
          if (typeof d === 'function') disposers.push(d)
          else if (d && typeof d.dispose === 'function') disposers.push(() => d.dispose())
        } catch (err) {
          logger.warn('[dsh-fish] 工具注册失败', err?.message ?? err)
        }
      }
    }

    // A2：B 站 3 个工具的策略表贡献由 dsh-bili 完成（它注册工具、自己担保名字），
    // core 不再替另一个插件贡献。

    let home = { ok: false, why: 'not attempted', wsId: '', sessionId: '' }
    try {
      home = await bootstrapHomeWithRetry(ctx, {
        root,
        preset: config?.tools?.preset ?? '',
        log: (...a) => logger.info(...a),
        warn: (...a) => logger.warn(...a),
        signal: bootAbort.signal,
      })
    } catch (err) {
      home = { ok: false, why: String(err?.message ?? err).slice(0, 160), wsId: '', sessionId: '' }
    }
    // 重试期间插件被停用：不继续挂观测路由、开定时器，静默收尾（工具此前已注册，由 disposers 统一注销）。
    if (bootAbort.signal.aborted) return
    if (!home.ok) logger.warn(`[dsh-fish] 屋子没建起来：${home.why}`)
    else {
      // 屋子会话建好后补登记一次：create 期间 web matcher 还能靠 cwd 命中，
      // 这里是第二道保险（会话 id 已知，不再依赖 cwd）。
      try {
        fishCore?.surface?.reserve?.(home.sessionId, 'web')
      } catch (err) {
        logger.warn('[dsh-fish] 屋子会话没登记成 web 面', err?.message ?? err)
      }

      // 屋子是空的（上一次开了但从没说过话）时，侧栏不会显示它——见 sessionVisible。
      // 启动时就叫一声，免得用户重启后以为"人不见了"。
      try {
        const woke = await wakeIfBlank(ctx, { sessionId: home.sessionId, root, log: (...a) => logger.info(...a), freshOnly: !home.reused })
        if (woke.woke) logger.info('[dsh-fish] 屋子是空的，已经叫了她一声')
      } catch (err) {
        logger.warn(`[dsh-fish] 启动唤醒失败：${String(err?.message ?? err).slice(0, 120)}`)
      }
    }

    // A2：出门会话（「大肥鱼出门 / 去 B 站」）由 dsh-bili 建；core 不再碰 B 站。

    // ---- 身份文本再落一次盘：屋子建好之后 activeCarry 等才齐，内容可能变 ----
    // 这条改动之后它**不再被宿主注入**（那是旧的 AGENTS.md 通道），只是落盘副本；
    // 真正进她上下文的是上面注册的 system prompt 段（每轮组装时现读文件）。
    const doc = await writeSelfDoc(root, { log: (...a) => logger.warn(...a) })
    if (!doc.ok) logger.warn(`[dsh-fish] 身份文件写不出来：${doc.why}`)

    // 观测台路由。`exposure` 是可见性状态（面登记、策略表、台账、QQ 投影 legacy），
    // 只读传给自检；任何一项没挂上都由 selfcheck 给出中性结论，不影响工具路径。
    const exposure = {
      surface: fishCore?.surface ?? null,
      policy,
      ledger,
      qq: qqExposure(),
      work: workService,
    }
    const obs = registerObserve(ctx, {
      root,
      version: VERSION,
      exposure,
      screen,
      petView,
      hostCua,
      persistPetRest: async ({ action, awakeUntil } = {}) => {
        const body = action === 'awake' && Number.isFinite(awakeUntil)
          ? { override: 'awake', awakeUntil, at: Date.now() }
          : { override: 'auto' }
        await writeAtomic(petRestFile, JSON.stringify(body, null, 2))
      },
    })
    if (obs?.dispose) disposers.push(() => obs.dispose())

    // ---- 调度钩子（A1.5 / A2）----
    // core 只把**同一张** fishCore.schedule 表交给 scheduler；dsh-bili 往表上
    // 注册自己的刷站、出门与素材。core 不再注册 B 站钩子。
    const hooks = fishCore?.schedule ?? null

    // 生物钟：把屋子信息一起传下去。她每晚醒来说话要落进**同一个**会话，
    // 不是每晚新开一个藏起来的会话（用户定案：打开侧栏就该看见她）。
    // hooks 必须显式传给 scheduler：tick 只认这一次启动拿到的钩子表。
    // 启动补写：今天/昨天有事件但没有报告的，补一份；已有报告不覆盖。
    void flushMissingReports(root, { log: (...a) => logger.info(...a) })

    scheduler = startScheduler(ctx, {
      root,
      herDir,
      wsId: home.wsId,
      sessionId: home.sessionId,
      hooks: hooks ?? null,
      // A1.8：刷站/素材/出门的写入与处境都从 fishCore 走；deps 原样传进钩子。
      core: fishCore ?? undefined,
      memory: fishCore?.memory,
      log: (...a) => logger.info(...a),
    })

    logger.info(
      `[dsh-fish] 启动 · 第 ${model.day} 天 · 阶段 ${model.stage}(${model.stageName}) · 判断 ${model.beliefCount} 条 · 根 ${root}`,
    )
  }

  // 宿主可能不 await apply，所以自己兜住异常：启动失败不能带走整个插件树
  boot().catch((err) => {
    logger.error('[dsh-fish] 启动失败', err?.stack ?? err)
    console.error('[dsh-fish] 启动失败', err)
  })

  ctx.on?.('dispose', () => {
    try { bootAbort.abort() } catch { /* ignore */ }
    try { scheduler?.dispose?.() } catch { /* ignore */ }
    // 停用补写：当天报告 best-effort；不阻塞 dispose。
    void flushMissingReports(root, { days: 1, log: (...a) => logger.info(...a) })
    try { clearWakeSection() } catch { /* ignore */ }
    for (const d of disposers) { try { d() } catch { /* ignore */ } }
  })

  return {
    dispose() {
      try { bootAbort.abort() } catch { /* ignore */ }
      try { scheduler?.dispose?.() } catch { /* ignore */ }
      try { clearWakeSection() } catch { /* ignore */ }
      for (const d of disposers) { try { d() } catch { /* ignore */ } }
    },
  }
}
