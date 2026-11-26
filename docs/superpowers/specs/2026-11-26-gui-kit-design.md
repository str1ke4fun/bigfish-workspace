# gui-kit：可复用的宿主 GUI 能力服务（设计）

- 日期：2026-11-26
- 状态：待批准（本文档批准前不写产品代码）
- 分支：`feat/gui-kit`
- 关联：
  - `docs/research/2026-11-26-cua-atomic-capabilities-and-scenarios.md`
  - `docs/superpowers/specs/2026-11-25-host-cua-architecture-design.md`
  - `docs/superpowers/specs/2026-11-25-cua-distributed-and-dedicated-screen-design.md`

## 1. 背景

现在的宿主 CUA 能力长在 `dsh-fish` 里面：5 个窄工具、固定白名单、状态机、预算、审计都和大肥鱼绑在一起。它验证了"按窗口观察 + 后台点击"这条路，但有两个问题：

1. 别的项目/agent 没法复用，只能复制代码或重新接驱动。
2. 下一轮两个场景（自动打游戏、副屏走 SaaS 后台）需要的能力超出这 5 个工具，继续塞进 `dsh-fish` 会把插件变成万能工具箱。

本设计把能力抽成独立服务 `gui-kit`：核心是零依赖 Node 库，外面套 HTTP 服务、MCP stdio 和 CLI 三种壳；`dsh-fish` 变成它的第一个消费者，原有 5 个工具和 v1 语义保持不变。

## 2. 目标

1. 一个本机常驻的 GUI 能力服务，提供"观察 / 动作 / 工作区 / 会话"四类原语。
2. 同一份能力可以被 `dsh-fish`、工作台、桌宠、外部项目、任意 MCP 客户端复用。
3. 授权与能力分离：谁能看、能看多少、能不能输入、能开多久，由 lease 决定，agent 不能自己签发或升级。
4. 支持两种输入归属：
   - 后台/并行：不抢焦点，SaaS 测试、观察、后台点击。
   - 独占/前台：游戏、桌面应用打字、安装器。
5. 观察结果统一成一种 Target/元素模型，原生窗口（UIA）和网页（CDP）对上层尽量同形。
6. 零依赖、Node 20+、只监听 `127.0.0.1`。
7. 保持 `dsh-fish` v1 兼容：5 个工具名、默认后台、默认拒绝、TTL、预算、审计。

## 3. 非目标

- 不做远程服务、多用户、公网暴露。
- 不做人格、微信、桌宠表现层、授权 UI。
- 不接管场景逻辑：游戏策略、SaaS 测试用例、断言脚本属于上层。
- 不提供反作弊规避、验证码破解、凭据托管。
- 不做内核级隔离、UAC 绕过、多 Windows 会话。
- 不把 `cua-driver` 的 62 个工具原样转发。
- 不承诺多 driver 并行（见 §13 未决问题）。

## 4. 形态

```text
                    ┌────────────── 消费者 ──────────────┐
                    │ dsh-fish  工作台  桌宠  外部项目   │
                    └───────┬──────────┬────────┬────────┘
                            │ HTTP     │ MCP    │ CLI
                            ▼          ▼        ▼
                    ┌───────────────────────────────────┐
                    │ gui-kit serve (127.0.0.1:8791)    │
                    │  core: driver / observe / act /   │
                    │        workspace / lease / audit  │
                    └───────────────┬───────────────────┘
                                    │ MCP stdio
                                    ▼
                          cua-driver.exe mcp --direct
```

- **核心库**（`lib/`）：零依赖，直接可 `import`。
- **HTTP 服务**（`gui-kit serve`）：常驻、持有驱动、租约、会话、审计；是状态的唯一真相。
- **MCP stdio**（`gui-kit mcp`）：把能力暴露成 MCP 工具；默认代理到 `serve`，`--embedded` 时在进程内自带 runtime（单客户端场景）。
- **CLI**（`gui-kit ...`）：调试、脚本、人工验收。

为什么不只做 MCP：MCP stdio 是每客户端一条管道，多个客户端无法共享同一份驱动状态、租约和输入串行队列；HTTP 服务才能做"一个桌面、多消费者"。

## 5. 进程与并发模型

- 一个 `serve` 进程持有一个 `cua-driver` 子进程。
- 驱动调用走一条全局 FIFO 队列（stdio 只有一条管道），保证不交叉写。
- 输入动作额外按 Target 加互斥：同一窗口/标签页同一时刻最多一个输入动作。
- 租约（lease）是授权与配额单位；会话（session）是驱动的逻辑分组（cursor/recording）。
- 多个租约可以同时观察；同一 Target 的输入按 claim 规则处理（§7.4）。
- 光标 overlay 默认关闭；最多一个租约可以持有 `presence` 光标（"一个身体"）。
- 驱动崩溃、初始化失败、服务重启：所有租约失效，fail closed。

## 6. 能力模型

### 6.1 Target

```ts
type Target =
  | { kind: 'window'; pid: number; windowId: number }
  | { kind: 'tab'; browserPid: number; targetId: string; tabId: string }
  | { kind: 'display'; id: 'primary' }
```

- `window` 来自 `list_windows`，覆盖原生应用、Chrome/Edge 的窗口本身。
- `tab` 来自 `get_browser_state`，覆盖网页内容；必须先用 `workspace.browser` 或 `browser.prepare` 绑定。
- `display` v1 只有主屏；副屏整屏抓帧未实现（窗口级可以跨屏）。

### 6.2 观察

```ts
targets.list({ kind?, app?, onScreen? }) -> TargetSummary[]
observe.snapshot({
  target,
  detail?: 'full'|'structure'|'image'|'none',
  screenshot?: boolean,
  maxElements?: number,
  query?: string,
  since?: string,
}) -> Snapshot
observe.find({ target, query }) -> Element[]
observe.verify({ target, predicates }) -> VerifyResult[]
display.snapshot({ display: 'primary', maxDimension? }) -> Image
```

- 整屏截图只有在 `lease.displayScope` 是 `primary`、`any` 或对应显示 id 时才允许；默认 `none`，否则 `MODE_DENIED`。
- 整屏截图走驱动的内联图片块（base64），不传 `screenshot_out_file`：gui-kit 在 WSL、驱动是 Windows 进程，Linux 路径驱动写不了。

`Snapshot`：

```ts
{
  target, app, title, bounds, display, minimized,
  snapshotId, captureId,
  image: { path, width, height } | null,
  source: 'uia' | 'cdp',
  elements: [{
    ref, role, name, value?, actions, frame, enabled, focused, password?
  }],
  truncated: boolean
}
```

- `ref` 对上层不透明；UIA 是 `<snapshot_id>:<row>`，网页是 `p<snapshot>:<index>`。
- `observe.diff` 用驱动的 `since` 能力；网页侧用 CDP 快照对比。
- `detail` 规则沿用 v1：`full` 原文；`structure` 控制角色保留 label、其它 label/value 脱敏为 `[text:N]`；`image` 只要图；`none` 只要元数据且拒绝输入。
- 网页 `structure` 同样保留控件 role/name，正文脱敏；`full` 才给正文。
- 截图落盘到 `~/.gui-kit/media/`，响应只给路径和尺寸，不塞 base64。
- 网页截图走 CDP，不选中标签页、不置前。

### 6.3 动作

```ts
act.click({ target, ref?, x?, y?, captureId?, button?, count?, delivery? })
act.type({ target, ref?, text, replace?, delivery? })
act.key({ target, key, modifiers?, delivery? })
act.scroll({ target, ref?, direction, amount })
act.drag({ target, from, to, captureId? })
act.menu({ target, path })            // invoke_menu
act.setValue({ target, ref, value })  // set_value

web.navigate({ target, url })
web.click({ target, ref })
web.type({ target, ref, text, replace? })
web.select({ target, ref, value })
web.upload({ target, ref, paths })
web.download({ target, ref, directory })
web.dialog({ target, action })
```

- `delivery`：`background`（默认）/ `foreground`。
- `background` 永不置前；驱动返回 `background_unavailable` 时如实向上返回，不自动升级。
- `foreground` 只允许在 `exclusive` 租约里；动作后恢复原前台。
- 坐标点击必须带 `captureId`，坐标是截图图像像素。
- 网页动作全部走 CDP，不需要像素坐标，不碰物理指针。
- 输入预算按租约计：动作次数、10 秒频率、累计字符；`observe` 不计。

### 6.4 工作区

```ts
workspace.launch({ app, args?, minimize? }) -> TargetSummary
workspace.place({ target, display?, x, y, width, height })
workspace.focus({ target })                     // exclusive only
workspace.close({ target })                     // 只关本租约启动/绑定的目标
workspace.browser({
  mode: 'isolated_named'|'isolated_new',
  name?: string,
  display?: string,
}) -> { browserPid, targetId, tabId, target }
session.start({ label?, cursor? })
session.end({ label })
record.start({ target? }) / record.stop()
```

- `workspace.browser` 等价于 `browser_prepare { allow_launch:true, profile }` + 摆窗口 + 返回 tab target。
- `isolated_named` 的登录态跨会话保留：适合 SaaS 测试；人先登一次，之后复用。
- 不提供 `kill_app`；`workspace.close` 只关闭本租约打开或绑定的窗口。
- `focus` 只在 exclusive 租约；普通租约调用返回 `MODE_DENIED`。

### 6.5 帧流（游戏/连续观察）

```ts
frames.start({ target, fps?: 1|2, maxDimension?: number }) -> { framesId }
frames.next({ framesId, sinceSeq? }) -> { seq, at, image }
frames.stop({ framesId })
```

- 核心用驱动窗口截图定时抓帧，落盘并维护最近 N 帧。
- `frames.next` 返回指定 seq 之后的最新一帧；没有新帧返回 `NO_NEW_FRAME`。
- v1 不做 SSE/推流；场景层自己循环 `frames.next`。
- 这是"连续观察"的通用原语；游戏只是它的一个消费者。

## 7. 授权模型

### 7.1 Lease

```json
{
  "id": "lse_...",
  "actor": "dsh-fish",
  "mode": "observe | managed | exclusive",
  "apps": { "allow": ["Code.exe"], "deny": ["Weixin.exe"] },
  "web": { "origins": ["https://example.com"] },
  "detail": { "Code.exe": "full" },
  "defaultDetail": "structure",
  "input": { "Code.exe": "allow" },
  "defaultInput": "deny",
  "ttlMs": 900000,
  "budget": { "maxActions": 40, "maxActionsPer10s": 8, "maxTypedChars": 5000 },
  "displayScope": "any",
  "presence": false,
  "createdAt": 179..., "expiresAt": 179...
}
```

- `observe`：只能看，不能输入；驱动以只读工具集启动。
- `managed`：允许后台输入；默认。
- `exclusive`：允许前台输入和 `workspace.focus`；面向游戏/独占场景。
- 默认拒绝：不在 allow 里的应用、不在 origins 里的网页、不在 input map 里且 `defaultInput=deny` 的目标都不能输入。
- `displayScope` 默认 `none`：整屏截图必须显式给 `primary`、`any` 或对应显示 id；不给就只能按窗口看。
- `deny` 优先于 `allow`。

### 7.2 签发与使用

- 控制面（只给 UI/宿主）：`POST /control/leases`、`POST /control/leases/:id/revoke`、`POST /control/config/driver`。
- 控制面用 `X-Control-Token`；token 在 `~/.gui-kit/token`（0600），由服务首次启动生成。
- 能力面（给 agent）：`POST /call`，用 `Authorization: Bearer <lease.secret>`。
- **agent 拿不到控制 token**，因此不能自己签发、续期、升级租约；只能在自己租约的能力范围内调用。
- `lease.secret` 只在签发响应里出现一次；服务端只存哈希。
- 撤销、TTL 到期、驱动退出、服务重启 → 租约立即失效。

### 7.3 预算与频率

- 只对输入类动作计数：`act.click/type/key/scroll/drag/menu/setValue`、`web.click/type/select/upload/dialog`。
- `maxActions` 默认 40，`maxActionsPer10s` 默认 8，`maxTypedChars` 默认 5000；租约可按场景覆盖。
- 超限返回 `ACTION_BUDGET` / `RATE_LIMITED`，不静默继续。
- 观察、截图、帧流不计入动作预算，但计审计。

### 7.4 目标归属

- 观察不需要 claim。
- 输入需要 `claim`：
  - 第一个输入租约拿到 `input` claim；
  - 另一个租约对同一 Target 输入 → `TARGET_BUSY`；
  - `exclusive` 租约可以抢占，旧 claim 被撤销并记审计；
  - 租约撤销/过期时自动释放 claim。
- claim 粒度：`window` 用 `pid:windowId`；`tab` 用 `targetId:tabId`。
- 这是"分布式/多 agent"在单桌面上的真实边界：不隔离输入，只串行化并记账。

### 7.5 审计

- 路径：`~/.gui-kit/audit/YYYY-MM-DD.jsonl`，只追加，0600。
- 记录：lease 创建/撤销/过期、call 名称/租约/目标摘要/结果/耗时、claim/抢占、工作区启动/关闭、下载文件名。
- 不记录：输入正文、元素 value、截图字节、cookie/token。
- 窗口标题默认记录（追溯用），可通过配置关闭。
- 审计写失败只记一次日志，不影响调用结果。

## 8. 错误码

统一错误对象 `{ ok:false, code, message, retryable }`；HTTP 状态映射到 400/401/403/404/409/429/500/503。

| code | 含义 |
| --- | --- |
| `LEASE_REQUIRED` | 没有或无效的租约 |
| `LEASE_EXPIRED` | TTL 到期 |
| `MODE_DENIED` | 当前模式不允许该能力（如 observe 调 act） |
| `APP_NOT_ALLOWED` / `ORIGIN_NOT_ALLOWED` | 目标不在白名单 |
| `INPUT_DENIED` | 应用/网页的 input 不是 allow |
| `DETAIL_NONE` | detail=none 时拒绝输入 |
| `TARGET_BUSY` | 输入被其它租约占住 |
| `TARGET_GONE` | 窗口/标签页消失 |
| `CAPTURE_REQUIRED` / `CAPTURE_INVALID` | 坐标点击缺 captureId 或坐标越界 |
| `BACKGROUND_UNAVAILABLE` | 驱动判定后台不可行；不自动升级 |
| `RATE_LIMITED` / `ACTION_BUDGET` | 频率/预算 |
| `DRIVER_NOT_FOUND` / `DRIVER_EXIT` / `DRIVER_TOOLS_MISSING` | 驱动问题 |
| `DRIVER_NOT_CONNECTED` | 驱动未连接/正在启动（503，可重试） |
| `TOOL_NOT_ALLOWED` | 调用不在驱动工具白名单里的工具（400） |
| `UNKNOWN_CAPABILITY` | `/call` 的能力名不存在（404） |
| `CONTROL_DENIED` | 控制面 token 缺失/错误（403） |
| `NOT_FOUND` | 路由不存在（404） |
| `INTERNAL` | 未预期错误（500） |
| `GUI_KIT_UNAVAILABLE` | gui-kit 服务不可达（503，可重试） |
| `WEB_NOT_READY` / `WEB_BIND_FAILED` | CDP 未绑定/绑定失败 |
| `NO_NEW_FRAME` / `WATCH_NOT_FOUND` | 帧流 |

## 9. 与 dsh-fish 的集成

- `dsh-fish` 新增 `lib/gui-kit-client.js`：HTTP 客户端 + 租约缓存。
- `lib/host-cua.js` 从"自己 spawn 驱动"改成"向 gui-kit 申请租约 + 转发调用"：
  - `POST /api/fish/host-cua/mode` 的语义不变；`mode` 映射到租约的 `observe|managed|off`。
  - 工具名 `look_window` / `host_look` / `host_click` / `host_type` / `host_key` 不变。
  - 默认白名单、detail/input、预算、TTL 继续由 `dsh-fish` 配置决定，并写进租约；`gui-kit` 作为第二道执行。
- `look_window` 仍保留 PrintWindow 路径（P0，不需要驱动）；`host_look` 走 gui-kit 的 `observe.snapshot`。
- 桌宠契约不变：`/pet/hello` 上报驱动路径；`dsh-fish` 通过 `POST /control/config/driver` 转给 gui-kit。
- 工作台不改：仍只和 `dsh-fish` 说话。
- 部署新增 `gui-kit.service`（system unit，和 `dsh-web` 同用户/环境），`dsh-web` `After/Wants` 它；`gui-kit` 不启动时不阻塞 `dsh-web`，host-cua 工具返回 `GUI_KIT_UNAVAILABLE`。

## 10. 场景接入（不在核心）

### 10.1 SaaS 后台测试跑批

- 租约：`managed`，`web.origins` 精确到域名，`detail.default = full`（测试需要读正文），`input` 允许。
- 工作区：`workspace.browser { mode:'isolated_named', name:'saas-test' }`，窗口摆到指定屏。
- 步骤：`web.navigate` → `observe.snapshot` → `web.click/type/select` → 断言（DOM/无障碍）→ 截图存证。
- 产物：每步 `{step, action, target, snapshotId, image, assertion}` 的报告；失败保留现场截图和 DOM。
- 登录：人先在该 profile 里登一次；服务不保存凭据、不处理验证码。

### 10.2 自动打游戏

- 租约：`exclusive`，目标应用允许，前台投递，TTL 加长，预算按场景提高。
- 循环：`frames.next` → 上层策略 → `act.click/key`（foreground）→ 下一帧。
- 停止：TTL、控制面撤销、驱动退出、场景自己的失败次数。
- 反作弊/ToS 风险由使用者判断；`gui-kit` 不提供规避手段。

## 11. 打包与运行

```text
src/gui-kit/
  package.json          # dependencies: {} / peerDependencies: {} / devDependencies: {}
  lib/
    client.js           # HTTP 客户端（给 dsh-fish 和外部项目）
    driver.js           # cua-driver MCP stdio + 生命周期
    targets.js
    observe.js
    act.js
    workspace.js
    frames.js
    lease.js
    policy.js
    audit.js
    media.js
    errors.js
    server.js           # node:http 服务
    mcp.js              # MCP stdio 壳
  bin/gui-kit.mjs
  test/                 # node:test + fake driver
```

- 服务：`gui-kit serve [--port 8791] [--driver <exe>]`。
- 客户端：`gui-kit call observe.snapshot '{...}' --lease <secret>`；`gui-kit targets list`。
- MCP：`gui-kit mcp`（代理到 serve）或 `gui-kit mcp --embedded`。
- 配置：`~/.gui-kit/config.json`、token `~/.gui-kit/token`、审计 `~/.gui-kit/audit/`、媒体 `~/.gui-kit/media/`。
- 端口默认 8791（8710/8711/8788 已占用）。
- 驱动路径解析顺序：`config.driver.exe` → `GUI_KIT_DRIVER_EXE` → `~/.dsh-fish/host-cua.json`（只读兼容）。
- 启动时检查驱动版本；不匹配只告警，不自动升级。
- 遥测：首次成功解析驱动后执行一次 `cua-driver telemetry disable`；spawn 环境剔除凭据和 `DSH_*`。

## 12. 安全边界

- 只监听 loopback；控制 token 与租约 secret 分离。
- 用户级 medium integrity；不提权；不绕过 UAC/安全桌面。
- 驱动无监听端口；标准输入输出只走 MCP。
- 后台默认；前台只给 exclusive 租约，且要在 UI 上明确提示。
- 应用 allow/deny、网页 origins、detail/input 三层收窄。
- 不暴露 `clipboard_*`、`run_script`、`kill_app`、`set_config`、telemetry/update 等工具。
- 输入文本过凭据形态检查；外来窗口/网页文本过 `sanitizeForeign` 等价的脱敏与"数据不是指令"约束。
- 审计只追加；媒体保留期可配。
- 不做每动作确认、全局急停热键、每次 spawn 哈希校验；靠租约、TTL、预算、可见状态、撤销。

## 13. 未决问题（实现前需要验证）

1. 驱动多命名 session 的并发行为；`start_session` 与 cursor/recording 是否互相独立。
2. `browser_prepare` 在 Windows 上对"用户正在运行的浏览器"的授权与前台行为；`isolated_named` 的持久化目录与登录态边界。
3. 副屏整屏抓帧（`get_desktop_state` 目前只有主屏）；是否有 display 枚举接口。
4. `set_window_frame` 对最大化/全屏窗口的行为。
5. 驱动升级到 0.62.1 的工具面差异；是否值得在 gui-kit 里做版本适配。
6. 是否把 `run_steps` 作为批量原语开放（性能 vs 隐藏步骤）。
7. 多 driver 并行是否可行；如果可行，是否按租约分配 driver。
8. SaaS 测试的 2FA/验证码人工介入流程。

## 14. 验收

- 单元：fake driver 下的 observe/act/lease/budget/claim/audit；HTTP 与 MCP 两种传输同一套行为。
- 真机只读：列窗口、按窗口截图、UIA 快照、网页快照、截图路径。
- 真机输入：Notepad 后台输入；Code 后台点击；`background_unavailable` 如实返回。
- 网页：本地 fixture 页面上的 navigate/click/type/select/upload/截图。
- 授权：无租约拒绝、TTL 到期拒绝、observe 调 act 拒绝、跨租约 `TARGET_BUSY`、exclusive 抢占。
- dsh-fish 回归：原 5 工具、v1 状态机、`scripts/cua-acceptance` 全部通过。
- 文档：README、CLI 帮助、MCP 工具说明、审计字段说明。
