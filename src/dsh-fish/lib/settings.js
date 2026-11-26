/**
 * settings.js —— 唯一配置入口
 *
 * 设计要点（对应用户 m00497 的要求）：
 *   1. **可扩展**：DEFAULTS 是唯一默认值的来源，读配置时按 DEFAULTS 递归补全。
 *      以后想加新项，只在这里加一个键 + 在 settings.html 加一行，不用改别处。
 *   2. **她不认识这个文件的位置**：配置在 ~/.dsh-fish，不在她的 cwd，也没写进她的提示。
 *   3. **错误不静默**：配置坏了不覆盖，改名备份后用默认值，并在 status 里报出来。
 */

import { readConfig, writeConfig, paths, readJson } from './store.js'
import { DEFAULT_HOST_APPS, DEFAULT_HOST_DENY } from './host-window.js'
import { HOST_CUA_DETAILS, HOST_CUA_INPUTS, normalizeAppKey } from './host-cua-detail.js'

/** gui-kit 控制面的唯一默认地址；host-cua.js 也复用它，避免两处漂移。 */
export const DEFAULT_GUI_KIT_URL = 'http://127.0.0.1:8791'

/** 所有可调项。加新项就在这里加，下面读配置会自动补全。 */
export const DEFAULTS = {
  // 成长
  growthDays: 30,          // 7–180
  wakesPerDay: 1,          // 0–4：每天最多主动醒来几次（0 = 只在你找她时才在）
  window: ['20:00', '23:00'],  // 醒来的时间段

  // 每日事件配额（用户 m00497 要的自定义项）
  // 注意：原来还有 daily.proactive，与 wakesPerDay 语义重复且调度器根本不读它，
  // 属于"两个旋钮管一件事"，已删除。**唤醒次数只认 wakesPerDay**。
  daily: {
    // 2026-10-25：原来配额是"写得有、数不到"（见 scheduler todayCounts 的修复），
    // 修好之后 1 条/天会让 18 张卡里的大多数一辈子轮不上，默认放到 2。
    events: 2,          // 每天最多推几条成长事件
    questions: 1,       // 其中"她向你提问"最多几条 —— 防退化成问答机器
  },

  // 日记
  diary: {
    enabled: true,          // 她每天写不写日记
    visible: false,         // **默认不给看**：用户 m00497 明确要一个开关决定
    keepDays: 0,            // 0 = 永久保留
  },

  // 冷落：他多少天不出现才算"冷落"
  absenceAfterDays: 2,      // 1–30

  // 她的工具面（2026-10-24 用户批准）
  // 为什么限制：别的插件 / skill 一装上，就会把自己的工具定义塞进她的上下文。
  // 她会莫名其妙多出一堆「能做什么」，然后真的去做。**保持原生成长状态**是目的。
  //
  // ⚠️ 现状（2026-10-24 实测）：宿主按会话收窄工具要靠 agent preset。我们在
  // profile patch 里声明了 `fish-home`（行能激活、create 也接受 agentPreset），
  // 但首轮马上把会话的 preset 改回 `standard`——`presets.resolve('fish-home')`
  // 回落到默认值，工具面仍然是全量 37 个。所以这里**默认关闭**（空字符串），
  // 不写一个假装生效的名字。等宿主那侧打通再把默认值改回来。
  //   preset  ：她那条会话用的 agent preset（宿主支持时生效；现在留空）
  //   restrict：工具面收窄开关（2026-10-24 起用 agent.ctx.tools.restrict()，
  //             agent/created 里只关她一个 agent，不碰全局、不影响你自己的窗口）
  //   allow   ：额外放行的宿主工具名（白名单；空 = 只给她自己的那 7 个）
  tools: {
    preset: '',
    restrict: true,
    allow: [],
  },

  // 她"不想看"的东西（可追加，用户说以后还会加）
  avoid: {
    keywords: ['恐怖', '血腥', '鬼畜', '政治'],
    upMids: [],             // 屏蔽的 UP 主 mid
    minDuration: 60,        // 秒，太短的不看
  },

  // 刷站（P2）
  // 注意：这里**没有任何一项是"她喜欢什么"**。这些全是环境参数——
  // 她看什么、信不信、想不想写，是她自己的事，不是旋钮。
  browse: {
    enabled: true,          // 装好就能用；不想让她上网就关掉
    perDay: 1,              // 每天最多刷几次（0 = 从不）
    topN: 4,                // 一次看几条
    // 阶段 1 每次轮换几个不同的分区排行（2026-10-27，用户 m00763：首批别只吃固定片单）
    rankingTids: 2,
    deepRead: 6,            // 每条深读几条热评
    danmaku: 6,             // 每条抽几条弹幕（0 = 不抽）
    keywords: [],           // 额外的搜索词（可追加；空 = 只看首页/排行）
    // 她什么时候能上网（2026-10-23 加，用户要求单独可调）
    // 和"什么时候醒来"是两件事：醒着不一定要上网，上网只在醒着时发生。
    window: ['08:00', '23:00'],
    // 评论区里别人的话（2026-10-24，用户 m02454）
    // 打开后每次浏览最多留 1 条评论给她读（跨视频重复 > 高赞短句 > 25% 随机）。
    // 关掉也能正常上网——只是她再也读不到别人的说法。
    voices: true,
  },

  // 看画面（2026-10-23 加）
  // 她看一条视频的**画面**：抽 9 帧拼成一张图，她 read_image 看。
  // 为什么单独一个开关而不跟 browse 绑死：抽帧要十秒、要 ffmpeg、占带宽，
  // 有人只想让她读文字。默认开，但每天只给 2 条——一条 9 帧 ≈ 一张图的时间，
  // 再多就变成"以看图为主"了，那不是她该有的生活。
  video: {
    enabled: true,
    perDay: 2,              // 每天最多看几条视频的画面（0 = 从不）
    frames: 9,              // 每条取几帧（9 = 3×3 拼图）
    ocr: true,              // 取高清帧并用 tesseract 认画面里的字（她的模型读不了图）；没装 tesseract 自动退回拼图
  },

  // 桌面提醒（P3-3）
  // **默认关闭**：用户讨厌被弹窗打断，这个开关必须由他自己打开。
  // 打开后也一天最多一次，且只在她真的开口之后弹（见 lib/notify.js）。
  notify: {
    enabled: false,
    lastShown: '',          // 内部用：上次弹通知的日期键，防一天多次
  },

  // 在 B 站说话（P4）
  // **默认关闭**。这是唯一会改动她账号上东西的功能：
  // 发评论留痕、别人能看见、删了也有通知。所以默认关，由用户自己打开。
  // 这些仍然是环境参数（能不能说、说几句、什么时候说），不是"她想说什么"。
  comment: {
    enabled: false,         // 总开关：不发任何评论
    perDay: 1,              // 每天最多发几条评论（0 = 不发）
    replyPerDay: 2,         // 每天最多回几条楼中楼
    replyToReplies: true,   // 有人回她时，允不允许她回一句
    scanEveryMin: 30,       // 多久去看一眼有没有人回她（分钟）
    window: ['20:00', '23:00'], // 只在这个时段说话（与她的作息分开，可单独调）
    atOwner: true,          // 发评论时在最前面 @ 主人（需要有昵称，见「主人在哪」）
    lastScanAt: '',         // 内部用：上次扫回复的时间戳
  },

  // 对话与会话（2026-10-23 加）
  // 一个侧栏会话聊到几百轮，上下文必然撑爆——不是"变慢"，是每轮为几十万字付费，
  // 最后直接失败。所以到点上换新会话，旧的改名留档（不删），原话搬几句过去。
  chat: {
    rotateAfter: 40,        // 聊满多少轮换新会话（0 = 永不换）
    // 单轮回复字数预算（2026-10-25 加）。
    //
    // 为什么这条不算「人格设置」：它描述的是**这一轮产出的预算**，不是「她是什么样的人」。
    // 和 wakesPerDay（一天醒几次）、daily.events（一天经历几件事）同级，都是环境参数。
    // 写 0 就完全不提这件事——她的长短由她自己决定。
    //
    // 起因：如果某个用户就是想要她写长一点（也不在乎 token），原来没有任何入口：
    // 身份文档里既不许写「你话少」，也没有反向的「可以长」。
    // 有这个数，用户能明确「这一轮最多写多少」，而不必去改她的性格。
    //
    // 2026-11-03：默认 0 → 800。用户要「整体变长：闲聊 3–6 句，正经话题 300–800 字」；
    // 身份文档负责按话题定长短，这个数只兜一个硬上限，防止写飞。
    replyChars: 800,        // 单轮最多写多少字（0 = 不限，提示词里不出现任何长度要求）
  },

  // 记忆与上下文（2026-10-23 加）
  // docBudget 是她身份文档的字数上限：超了不是报错，是**按优先级丢可选段**
  // （四条黑名单与"你是谁"永远不丢）。她记得越多，文档越该只留最要紧的。
  memory: {
    docBudget: 1800,        // 身份文档字数预算（600–4000）；2026-10-25 从 1200 提到 1800：
                            // 认知重构 + 矛盾 + 疤 + 别人的说法进来之后，可选段明显变多，1200 会把其中几段挤掉。
    sleepEveryDays: 7,      // 每几天让她"想一想"一次（0 = 不主动想）
    sleepKeep: 12,          // 她总共留多少条自述（超出后最早的折进「更早以前」）
    beliefsShown: 3,        // 她一轮里逐条摆出来的判断数（1–8，默认 3）；其余折成一行
    // 收盘任务（2026-11-13）：每天固定时刻写日报；没写日记时轻唤醒一次。
    // 不占 wakesPerDay / daily.events，不写 seen:。
    closing: {
      enabled: true,
      time: '18:00',
      wake: true,
      diaryOnly: true,
    },
                            // 2026-10-25 用户问「想让她记住更多能不能调」——原来写死在
                            // persona.js 的 BELIEF_SHOWN，docBudget 调多大都不会多摆一条。
  },

  // 规则与解禁（R3，2026-10-24）
  // 这里的开关约束的是**申请通道**，不是规则本身：
  // 关掉只是"最近别来跟我要东西"，已有的授权不会被撤销。
  rules: {
    offers: true,           // 允许她在某次醒来里提出「我想改一条规矩」
    holdDays: 3,            // 一张申请几天不处理 = 搁置（不算驳回、不加重冷却）
    cooldownDays: 3,        // 被驳回后至少隔几天才能再提
  },

  // 屏幕陪伴（2026-11-13）：默认全关；开关只能由用户在工作台点击。
  presence: {
    enabled: true,
    mode: 'event',
    ffmpegExe: '',
    // sceneThreshold 2.0：本机实测静态菜单/待机动画的 scdet 分数在 0.05–1.1
    // 之间抖动；0.12 会把同一屏 30 秒一帧地重复送模型。2.0 只让真正的切屏通过。
    event: { fps: 1, sceneThreshold: 2, freezeSeconds: 4, cooldownSec: 30, maxCandidatesPerHour: 20, maxCommentsPerHour: 6 },
    ambient: { fps: 0.2, cooldownSec: 20, maxCandidatesPerHour: 40, maxCommentsPerHour: 40 },
    work: {
      fps: 0.2,
      cooldownSec: 900,
      maxCommentsPerHour: 6,
      allow: ['Code.exe', 'WindowsTerminal.exe', 'powershell.exe', 'pwsh.exe'],
      deny: ['Feishu.exe', 'Lark.exe', 'Weixin.exe', 'WeChat.exe', 'KeePass.exe', '1Password.exe', 'Bitwarden.exe'],
    },
    retentionHours: 24,
    rotateAfter: 30,
  },

  // 观测台
  observe: {
    enabled: true,
    port: 0,                // 0 = 用宿主 webServer 的端口
  },

  // 桌宠窗口（2026-11-14）：只是窗口自己的外观，与她的成长无关。
  // 不进提示词、不写事件；工作台/桌宠经 BFF 读写。
  pet: {
    size: 400,              // 窗口边长（240–560）
    skin: '',               // '' = 内置默认；否则 [a-z0-9-]{1,32}
    bubbleOpacity: 90,      // 气泡不透明度 %（40–100）
    bubbleWidth: 0,         // 气泡最大宽度 px（220–420）；0 = 跟随桌宠大小
    // 壳上报的默认环境策略；revision 由壳自增，这里只是持久化的起点。
    ambient: { version: 1, revision: 0, quietHours: null, modes: {} },
  },

  // 界面（2026-10-25 加）
  // 只放「这一版界面怎么显示」的偏好，与她的成长无关。
  ui: {
    ownerHintDismissed: false, // 用户手动关掉「B 站登录还没存」提示卡后记为 true
  },

  // 工作委派（2026-11-24）
  // 只放环境/权限参数，不是“她喜不喜欢干活”。worker 的工具上限由 preset 决定。
  work: {
    wx: {
      // 只有名单里的私聊能派活和收汇总；空 = 微信派活关闭（fail closed）。
      dispatchChats: [],
      // 汇总固定发这里，不跟随最后一次派活来源。
      ownerChat: '',
    },
    delegation: {
      bossKind: 'fish',              // fish | agent（agent 为 P3，v1 不启用）
      backend: 'subagent',           // fish = subagent；agent = team
      structuredOutput: 'inspect-only', // inspect-only | all | none
      maxActive: 2,
      maxBuild: 1,
      runTimeoutMs: 1_800_000,       // 30 分钟
    },
  },

  // 宿主托管（2026-11-25）
  // detail 管看多少，input 管能不能点/输入；终端/浏览器是显式接受可输入的。
  hostCua: {
    // 宿主托管后端：embedded = 插件自己 spawn 驱动（旧行为）；gui-kit = 走
    // 独立的 loopback 服务。默认保持 embedded，升级后行为不变，由用户显式切换。
    backend: 'embedded',
    guiKit: {
      url: DEFAULT_GUI_KIT_URL,
      // 控制 token 不再接受写进配置（配置会被原样读出/展示）。只保留
      // tokenFile 和环境变量 GUI_KIT_TOKEN；`token` 键仅为旧配置兼容保留，
      // 读取时永远抹成空串。
      token: '',
      tokenFile: '',
    },
    ttlMs: 15 * 60_000,
    exe: '',
    apps: [...DEFAULT_HOST_APPS],
    deny: [...DEFAULT_HOST_DENY],
    maxTextChars: 2000,
    defaultDetail: 'structure',
    detail: {
      'Code.exe': 'full',
      'WindowsTerminal.exe': 'full',
      'notepad.exe': 'full',
      'chrome.exe': 'full',
    },
    defaultInput: 'deny',
    input: {
      'Code.exe': 'allow',
      'WindowsTerminal.exe': 'allow',
      'notepad.exe': 'allow',
      'chrome.exe': 'allow',
    },
    budget: { maxActions: 40, maxActionsPer10s: 8, maxTypedChars: 5000 },
  },
}

/**
 * `fishCore.config.patch` 允许写的顶层键（A1.7）。
 * 与观测台 `/config` 的白名单同源；`persona` 永远不在其中——人格不是配置项。
 * 新增可调项时这里和 DEFAULTS 一起加，漏了会被 patch 整次拒绝而不是静默写坏。
 */
export const CONFIG_PATCH_KEYS = [
  'growthDays', 'wakesPerDay', 'window', 'daily', 'diary', 'absenceAfterDays',
  'avoid', 'browse', 'video', 'comment', 'notify', 'chat', 'memory',
  'tools', 'observe', 'ui', 'presence', 'pet', 'work', 'hostCua',
]

/** hostCua 后端只有这两个值；拼错不能静默生效，也不能悄悄退回旧后端。 */
export const HOST_CUA_BACKENDS = Object.freeze(['embedded', 'gui-kit'])

/**
 * 写盘前的强校验（纯函数）。与 normalizeConfig 的分工：
 *   - normalizeConfig 负责“读的时候永远给一份可用的配置”，坏枚举回落默认；
 *   - 这个函数负责“写的时候拒绝明显写错的键”，返回明确的错误而不是静默存下
 *     一个永远不会生效的幽灵配置。
 * 只检查确实提供的字段；未提供的字段沿用默认值。
 */
export function validateConfig(config = {}) {
  const hc = config?.hostCua
  if (hc === undefined || hc === null) return
  if (typeof hc !== 'object' || Array.isArray(hc)) {
    throw new Error('hostCua 必须是对象')
  }
  if (hc.backend !== undefined && !HOST_CUA_BACKENDS.includes(hc.backend)) {
    throw new Error(
      `hostCua.backend 只接受 ${HOST_CUA_BACKENDS.join(' 或 ')}，收到 ${JSON.stringify(hc.backend)}`,
    )
  }
  const gk = hc.guiKit
  if (gk === undefined || gk === null) return
  if (typeof gk !== 'object' || Array.isArray(gk)) {
    throw new Error('hostCua.guiKit 必须是对象')
  }
  if (gk.url !== undefined && (typeof gk.url !== 'string' || !gk.url.trim())) {
    throw new Error('hostCua.guiKit.url 必须是非空字符串')
  }
  for (const key of ['token', 'tokenFile']) {
    if (gk[key] !== undefined && typeof gk[key] !== 'string') {
      throw new Error(`hostCua.guiKit.${key} 必须是字符串`)
    }
  }
}

const LIMITS = {
  growthDays: [7, 180],
  wakesPerDay: [0, 4],
  'daily.events': [0, 6],
  'daily.questions': [0, 6],
  'diary.keepDays': [0, 3650],
  absenceAfterDays: [1, 30],
  'browse.topN': [1, 20],
  'browse.rankingTids': [0, 4],
  'browse.deepRead': [0, 40],
  'browse.danmaku': [0, 30],
  'browse.perDay': [0, 4],
  'video.perDay': [0, 6],
  'video.frames': [4, 16],
  'avoid.minDuration': [0, 3600],
  'comment.perDay': [0, 5],
  'comment.replyPerDay': [0, 10],
  'comment.scanEveryMin': [5, 720],
  'chat.rotateAfter': [0, 500],
  'chat.replyChars': [0, 2000],
  'memory.docBudget': [600, 4000],
  'memory.sleepEveryDays': [0, 60],
  'memory.sleepKeep': [0, 100],
  'memory.beliefsShown': [1, 8],
  'rules.holdDays': [1, 30],
  'hostCua.ttlMs': [60_000, 3_600_000],
  'hostCua.maxTextChars': [32, 4000],
  'hostCua.budget.maxActions': [1, 200],
  'hostCua.budget.maxActionsPer10s': [1, 60],
  'hostCua.budget.maxTypedChars': [0, 20_000],
  'rules.cooldownDays': [1, 30],
  // presence 的 fps / sceneThreshold 是小数，不能进这个 Math.round 的循环；
  // 这里只放整数项，小数项由 normalizeConfig 原样保留。
  'presence.event.cooldownSec': [5, 7200],
  'presence.event.maxCandidatesPerHour': [0, 200],
  'presence.event.maxCommentsPerHour': [0, 200],
  'presence.event.freezeSeconds': [1, 60],
  'presence.ambient.cooldownSec': [5, 7200],
  'presence.ambient.maxCandidatesPerHour': [0, 200],
  'presence.ambient.maxCommentsPerHour': [0, 200],
  'presence.work.cooldownSec': [5, 7200],
  'presence.work.maxCommentsPerHour': [0, 200],
  'presence.retentionHours': [1, 168],
  'presence.rotateAfter': [0, 200],
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

function getPath(obj, dotted) {
  return dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj)
}

function setPath(obj, dotted, val) {
  const parts = dotted.split('.')
  const last = parts.pop()
  let cur = obj
  for (const p of parts) {
    if (typeof cur[p] !== 'object' || cur[p] === null || Array.isArray(cur[p])) cur[p] = {}
    cur = cur[p]
  }
  cur[last] = val
}

function clampNum(v, [lo, hi], dflt) {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.max(lo, Math.min(hi, n))
}

/** detail/input 映射：key 归一、value 必须在白名单里，坏条目直接丢掉。 */
function normalizePolicyMap(map, allowed) {
  const out = {}
  if (!map || typeof map !== 'object' || Array.isArray(map)) return out
  for (const [key, value] of Object.entries(map)) {
    const norm = normalizeAppKey(key)
    if (!norm || !allowed.includes(value)) continue
    out[norm] = value
  }
  return out
}

/**
 * 按 DEFAULTS 的形状补全（新增键自动出现，旧配置不会缺字段）。
 * 同时**保留 actual 里 DEFAULTS 没有的键**：用户自己往后加的自定义项不能因为
 * 插件版本没跟上就被吃掉（这是「配置可扩展」的底线）。
 */
function fillDefaults(defaults, actual) {
  if (Array.isArray(defaults)) {
    return Array.isArray(actual) ? actual.filter((x) => typeof x === 'string').map((s) => s.trim()).filter(Boolean) : [...defaults]
  }
  if (defaults && typeof defaults === 'object') {
    const out = {}
    const act = actual && typeof actual === 'object' && !Array.isArray(actual) ? actual : {}
    for (const [k, v] of Object.entries(defaults)) {
      out[k] = fillDefaults(v, act[k])
    }
    for (const [k, v] of Object.entries(act)) {
      if (!(k in out)) out[k] = v
    }
    return out
  }
  return actual === undefined || actual === null ? defaults : actual
}

/** 规范化 + 夹值。永远返回一个可用的完整配置。 */
export function normalizeConfig(raw = {}) {
  const cfg = fillDefaults(DEFAULTS, raw || {})

  for (const [key, range] of Object.entries(LIMITS)) {
    const cur = getPath(cfg, key)
    setPath(cfg, key, Math.round(clampNum(cur, range, getPath(DEFAULTS, key))))
  }

  // 时间窗：两个合法 HH:MM 且 起 != 止；跨零点（22:00–02:00）也允许
  cfg.window = validWindow(cfg.window, DEFAULTS.window)

  cfg.growthDays = Math.round(cfg.growthDays)
  cfg.diary = { ...DEFAULTS.diary, ...cfg.diary }
  cfg.diary.visible = Boolean(cfg.diary.visible)
  cfg.diary.enabled = Boolean(cfg.diary.enabled)

  // 黑名单：去重、去空、保序（用户以后往数组里 push 就行，加一条不用改代码）
  cfg.avoid = { ...DEFAULTS.avoid, ...cfg.avoid }
  cfg.avoid.keywords = dedupe(cfg.avoid.keywords)
  cfg.avoid.upMids = dedupe(cfg.avoid.upMids)

  // 刷站：布尔严格化 + 关键词去重（同上，可追加）+ 上网时段自校验
  cfg.browse = { ...DEFAULTS.browse, ...cfg.browse }
  cfg.browse.enabled = Boolean(cfg.browse.enabled)
  cfg.browse.voices = cfg.browse.voices !== false
  cfg.browse.keywords = dedupe(cfg.browse.keywords)
  cfg.browse.window = validWindow(cfg.browse.window, DEFAULTS.browse.window)

  // 看画面：布尔严格化。界面/插件都可能把 "yes"、0 之类的值直接塞进来，
  // 留成字符串会让 `if (cfg.video.enabled)` 把 "false" 当成真的。
  cfg.video = { ...DEFAULTS.video, ...cfg.video }
  cfg.video.enabled = Boolean(cfg.video.enabled)
  cfg.video.ocr = Boolean(cfg.video.ocr)

  // 提醒：布尔严格化 + lastShown 只收字符串（它的值是日期键，不是数字）
  cfg.notify = { ...DEFAULTS.notify, ...cfg.notify }
  cfg.notify.enabled = Boolean(cfg.notify.enabled)
  cfg.notify.lastShown = String(cfg.notify.lastShown ?? '')

  // 说话（写操作）：布尔严格化 + 时段自校验（坏值回退到自己的默认，不跟着 window 变）
  cfg.comment = { ...DEFAULTS.comment, ...cfg.comment }
  cfg.comment.enabled = Boolean(cfg.comment.enabled)
  cfg.comment.replyToReplies = Boolean(cfg.comment.replyToReplies)
  cfg.comment.atOwner = cfg.comment.atOwner !== false
  cfg.comment.lastScanAt = String(cfg.comment.lastScanAt ?? '')
  {
    const cw = Array.isArray(cfg.comment.window) ? cfg.comment.window : DEFAULTS.comment.window
    cfg.comment.window = validWindow(cw, DEFAULTS.comment.window)
  }

  // 记忆：closing 是新增的嵌套组，必须逐字段补全 + 布尔严格化 + HH:MM 校验。
  // fillDefaults 会把坏字符串原样带过，不能只靠 DEFAULTS。
  cfg.memory = { ...DEFAULTS.memory, ...cfg.memory }
  cfg.memory.closing = { ...DEFAULTS.memory.closing, ...(cfg.memory.closing && typeof cfg.memory.closing === 'object' ? cfg.memory.closing : {}) }
  cfg.memory.closing.enabled = Boolean(cfg.memory.closing.enabled)
  cfg.memory.closing.wake = Boolean(cfg.memory.closing.wake)
  cfg.memory.closing.diaryOnly = Boolean(cfg.memory.closing.diaryOnly)
  cfg.memory.closing.time = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(cfg.memory.closing.time ?? ''))
    ? String(cfg.memory.closing.time)
    : DEFAULTS.memory.closing.time

  // 屏幕陪伴：嵌套组逐层补全 + 布尔严格化 + allow/deny 去重。
  cfg.presence = { ...DEFAULTS.presence, ...(cfg.presence && typeof cfg.presence === 'object' ? cfg.presence : {}) }
  cfg.presence.enabled = Boolean(cfg.presence.enabled)
  cfg.presence.ffmpegExe = String(cfg.presence.ffmpegExe ?? '').trim()
  for (const mode of ['event', 'ambient', 'work']) {
    cfg.presence[mode] = { ...DEFAULTS.presence[mode], ...(cfg.presence[mode] && typeof cfg.presence[mode] === 'object' ? cfg.presence[mode] : {}) }
  }
  cfg.presence.work.allow = dedupe(cfg.presence.work.allow)
  cfg.presence.work.deny = dedupe(cfg.presence.work.deny)

  // 宿主托管：嵌套组补全 + 名单去重 + detail/input 映射校验。
  cfg.hostCua = { ...DEFAULTS.hostCua, ...(cfg.hostCua && typeof cfg.hostCua === 'object' && !Array.isArray(cfg.hostCua) ? cfg.hostCua : {}) }
  // backend 只接受两个明确值；读配置时坏值安全回落到 embedded（写配置时由
  // validateConfig 先拒绝，见 updateConfig）。不把未知字符串带进 host-cua.js。
  cfg.hostCua.backend = cfg.hostCua.backend === 'gui-kit' ? 'gui-kit' : 'embedded'
  cfg.hostCua.guiKit = {
    ...DEFAULTS.hostCua.guiKit,
    ...(cfg.hostCua.guiKit && typeof cfg.hostCua.guiKit === 'object' && !Array.isArray(cfg.hostCua.guiKit) ? cfg.hostCua.guiKit : {}),
  }
  cfg.hostCua.guiKit.url = typeof cfg.hostCua.guiKit.url === 'string' && cfg.hostCua.guiKit.url.trim()
    ? cfg.hostCua.guiKit.url.trim()
    : DEFAULTS.hostCua.guiKit.url
  // Never surface an inline control token: config reads (and the workbench
  // `/config` surface) must not echo a secret. Existing files that still carry
  // one are normalized to empty on read and therefore rewritten clean.
  cfg.hostCua.guiKit.token = ''
  cfg.hostCua.guiKit.tokenFile = String(cfg.hostCua.guiKit.tokenFile ?? '').trim()
  cfg.hostCua.exe = String(cfg.hostCua.exe ?? '').trim()
  cfg.hostCua.apps = dedupe(cfg.hostCua.apps)
  cfg.hostCua.deny = dedupe(cfg.hostCua.deny)
  cfg.hostCua.defaultDetail = HOST_CUA_DETAILS.includes(cfg.hostCua.defaultDetail) ? cfg.hostCua.defaultDetail : 'structure'
  cfg.hostCua.defaultInput = HOST_CUA_INPUTS.includes(cfg.hostCua.defaultInput) ? cfg.hostCua.defaultInput : 'deny'
  cfg.hostCua.detail = normalizePolicyMap(cfg.hostCua.detail, HOST_CUA_DETAILS)
  cfg.hostCua.input = normalizePolicyMap(cfg.hostCua.input, HOST_CUA_INPUTS)
  cfg.hostCua.budget = { ...DEFAULTS.hostCua.budget, ...(cfg.hostCua.budget && typeof cfg.hostCua.budget === 'object' ? cfg.hostCua.budget : {}) }

  // 她的工具面：preset 名 trim（空 = 用宿主默认组合），allow 去重去空
  // 不改 allow 的语义——它只是"额外放行"，真正的收窄由 preset 完成。
  cfg.tools = { ...DEFAULTS.tools, ...cfg.tools }
  cfg.tools.preset = String(cfg.tools.preset ?? '').trim()
  cfg.tools.restrict = cfg.tools.restrict !== false
  cfg.tools.allow = dedupe(cfg.tools.allow)

  // 对话与界面（2026-10-25）：replyChars 由 LIMITS 夹值，这里只补布尔严格化
  cfg.chat = { ...DEFAULTS.chat, ...cfg.chat }
  cfg.ui = { ...DEFAULTS.ui, ...cfg.ui }
  cfg.ui.ownerHintDismissed = Boolean(cfg.ui.ownerHintDismissed)

  // 桌宠窗口：只补全 pet 段，保留用户已存的 size / skin / 气泡设置。
  // ambient 必须是普通对象；坏值回落到默认空策略，避免把字符串带进策略层。
  // 用深拷贝而不是展开：`modes` 是嵌套对象，浅拷贝会让默认配置和 DEFAULTS 共用同一份。
  const rawPet = cfg.pet && typeof cfg.pet === 'object' && !Array.isArray(cfg.pet) ? cfg.pet : {}
  cfg.pet = { ...DEFAULTS.pet, ...rawPet }
  if (!cfg.pet.ambient || typeof cfg.pet.ambient !== 'object' || Array.isArray(cfg.pet.ambient)) {
    cfg.pet.ambient = structuredClone(DEFAULTS.pet.ambient)
  }

  // 工作委派：嵌套组逐层补全；名单去重；枚举/数值只接受明确值。
  cfg.work = { ...DEFAULTS.work, ...(cfg.work && typeof cfg.work === 'object' ? cfg.work : {}) }
  cfg.work.wx = { ...DEFAULTS.work.wx, ...(cfg.work.wx && typeof cfg.work.wx === 'object' ? cfg.work.wx : {}) }
  cfg.work.wx.dispatchChats = dedupe(cfg.work.wx.dispatchChats)
  cfg.work.wx.ownerChat = String(cfg.work.wx.ownerChat ?? '').trim()
  cfg.work.delegation = { ...DEFAULTS.work.delegation, ...(cfg.work.delegation && typeof cfg.work.delegation === 'object' ? cfg.work.delegation : {}) }
  cfg.work.delegation.bossKind = cfg.work.delegation.bossKind === 'agent' ? 'agent' : 'fish'
  cfg.work.delegation.backend = cfg.work.delegation.backend === 'team' ? 'team' : 'subagent'
  cfg.work.delegation.structuredOutput = ['inspect-only', 'all', 'none'].includes(cfg.work.delegation.structuredOutput)
    ? cfg.work.delegation.structuredOutput
    : DEFAULTS.work.delegation.structuredOutput
  cfg.work.delegation.maxActive = Math.max(1, Math.min(8, Math.round(Number(cfg.work.delegation.maxActive) || DEFAULTS.work.delegation.maxActive)))
  cfg.work.delegation.maxBuild = Math.max(0, Math.min(4, Math.round(Number(cfg.work.delegation.maxBuild) || 0)))
  cfg.work.delegation.runTimeoutMs = Math.max(60_000, Math.min(24 * 3600_000, Math.round(Number(cfg.work.delegation.runTimeoutMs) || DEFAULTS.work.delegation.runTimeoutMs)))

  return cfg
}

/**
 * 时段校验：两个合法 HH:MM 且起止不同。
 * 坏值一律回退到**它自己的默认**，不跟着别的时段走
 * （否则把"醒来时间"改坏会顺手把"上网时间"也改掉）。
 */
function validWindow(w, fallback) {
  const a = Array.isArray(w) ? w : fallback
  const ok = a.length === 2 && TIME_RE.test(String(a[0])) && TIME_RE.test(String(a[1])) && String(a[0]) !== String(a[1])
  return ok ? [String(a[0]), String(a[1])] : [...fallback]
}

function dedupe(arr) {
  const seen = new Set()
  const out = []
  for (const x of Array.isArray(arr) ? arr : []) {
    const s = String(x ?? '').trim()
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

/**
 * 白名单输入 → 名字数组（纯函数）。
 * 分隔符与界面一致：半角/全角逗号、空格、换行都算，去重保序。
 */
export function parseToolNames(input) {
  // 数组也要再拆一次：界面偶尔会把「一项里带逗号」的东西整条提上来，
  // 拼错的名字就这样混过形状校验，最后整条收窄失效。
  const raw = (Array.isArray(input) ? input : [input]).flatMap((x) => String(x ?? '').split(/[,，\s]+/))
  const seen = new Set()
  const out = []
  for (const x of raw) {
    const s = String(x ?? '').trim()
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
  }
  return out
}

/**
 * 白名单校验（纯函数）：拼错的字母、根本不存在的工具 → unknown，**不许保存**。
 *
 * 为什么必须挡（2026-10-24 查明）：宿主 `tools.restrict({ allow })` 遇到不认识的名字会
 * 抛错，整条收窄当场不生效——她会退回全量工具面。所以这里宁可不让存。
 *
 * `known` 传 null（拿不到名单）时只做形状校验，返回 checked:false，
 * 不把「不知道」当成「不存在」。
 */
export function validateToolNames(input, known) {
  const names = parseToolNames(input)
  const list = Array.isArray(known) ? known.map((x) => String(x)) : null
  const knownSet = list && list.length ? new Set(list) : null
  const unknown = []
  for (const n of names) {
    // 工具名一律小写 + 数字 + 下划线（宿主注册名就是这个形状）
    if (!/^[a-z][a-z0-9_-]*$/.test(n)) { unknown.push(n); continue }
    if (knownSet && !knownSet.has(n)) unknown.push(n)
  }
  return { ok: unknown.length === 0, names, unknown, checked: Boolean(knownSet) }
}

/** 读配置（文件不存在时返回默认值，不写盘） */
export async function loadConfig(root) {
  const raw = await readConfig(root)
  if (raw === null) return { config: normalizeConfig({}), fresh: true, broken: false }
  let broken = false
  try {
    return { config: normalizeConfig(raw), fresh: false, broken }
  } catch {
    broken = true
    return { config: normalizeConfig({}), fresh: false, broken }
  }
}

/** 合并式更新：只改你传的键，其余保持。传未知键会原样存下（向前兼容）。 */
export async function updateConfig(patch, root) {
  const { config: cur } = await loadConfig(root)
  const merged = deepMerge(cur, patch && typeof patch === 'object' ? patch : {})
  // 先拒绝明显写错的枚举，再归一落盘。否则 backend: 'gui-klt' 会被 normalize
  // 悄悄改成 embedded，用户以为切了后端、实际什么都没发生。
  validateConfig(merged)
  // pet.ambient 是**替换单元**，不参与深合并：氛围策略的操作会删除某个 mode 的覆盖，
  // 深合并会把旧配置里的键又捡回来（写成功但读回旧值）。
  if (patch && typeof patch === 'object' && patch.pet && typeof patch.pet === 'object'
    && !Array.isArray(patch.pet) && patch.pet.ambient !== undefined) {
    if (!merged.pet || typeof merged.pet !== 'object' || Array.isArray(merged.pet)) merged.pet = {}
    merged.pet.ambient = patch.pet.ambient
  }
  const next = normalizeConfig(merged)
  await writeConfig(next, root)
  return next
}

function deepMerge(base, patch) {
  const out = { ...base }
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v)
    } else if (v !== undefined) {
      out[k] = v
    }
  }
  return out
}

/** 当前是否落在今天的活跃时间窗内 */
export function inWindow(cfg, now = new Date()) {
  const [sh, sm] = cfg.window[0].split(':').map(Number)
  const [eh, em] = cfg.window[1].split(':').map(Number)
  const cur = now.getHours() * 60 + now.getMinutes()
  const start = sh * 60 + sm
  const end = eh * 60 + em
  return start <= end ? cur >= start && cur <= end : cur >= start || cur <= end
}

/** 今天的日期键（本地时区，YYYY-MM-DD） */
export function dateKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 时间窗内随机一个落点（同一个 seed 稳定，便于测试） */
export function pickWakeTime(cfg, seed = Math.random()) {
  const [sh, sm] = cfg.window[0].split(':').map(Number)
  const [eh, em] = cfg.window[1].split(':').map(Number)
  const start = sh * 60 + sm
  let end = eh * 60 + em
  if (end <= start) end += 24 * 60
  const t = start + Math.floor(seed * (end - start))
  return ((t % 1440) + 1440) % 1440
}

export async function configFileInfo(root) {
  const p = paths(root)
  const raw = await readJson(p.config, null)
  return { path: p.config, exists: raw !== null, keys: raw ? Object.keys(raw) : [] }
}
