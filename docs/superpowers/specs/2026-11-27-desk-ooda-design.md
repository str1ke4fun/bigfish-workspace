# Desk OODA-R：把宿主 CUA 从“工具”改成“桌面会话”（设计）

- 日期：2026-11-27
- 状态：待批准；未改产品代码
- 分支：`feat/gui-kit`
- 关联：
  - `docs/superpowers/specs/2026-11-26-gui-kit-design.md`
  - `docs/research/2026-11-26-gui-kit-handoff.md`
  - 现场问题：`look_window` 不给 windowId、`host_look` 要 id、需要 `load group host`；用户无法感知“哪块窗口被托管 / 哪个 dsh 会话在处理 / 桌宠是否在托管”。

## 1. 问题

当前的 5 个工具（`look_window` / `host_look` / `host_click` / `host_type` / `host_key`）是驱动适配层：

1. **模型要自己拼句柄**：先 `look_window` 列名字，再从名字猜 windowId；`host_look` 必须传 id，猜错就是 `WINDOW_NOT_ALLOWED`。
2. **要手动 load**：`host_*` 在 deferred group `host`，需要 `her_tools load group:"host"`，托管开了也不自动可见。
3. **没有桌面状态**：她不知道前台是谁、哪些窗口被托管、屏幕流是否在跑、当前任务是哪个。
4. **没有归属**：租约只说 `actor:"workbench"`，不说是哪个 dsh 会话；工作台/桌宠看不出“谁在动手”。
5. **没有环**：一次请求一次工具调用，没有 Observe→Orient→Decide→Act→Reflect 的闭环，也没有长期任务队列。

结果：托管开了，但她不会用、用户也不敢用。

## 2. 目标与非目标

**目标**

1. 托管开启后，她每回合自动拿到一份**桌面状态**（前台/窗口/托管归属/会话/任务/屏幕流），不需要自己列、自己猜 id。
2. 工具面从“句柄”改成“意图”：按 `frontmost` / `app` / `title` / `task` 解析目标；不再需要 `load group host`。
3. 用户能感知三件事：哪块窗口/屏被托管、哪个 dsh 会话在处理、桌宠是否在托管。
4. 每个动作有 before/after/evidence，能回放能做到“她为什么点这里”。
5. 为长期多任务留出 `desk_task` + `desk_worker` 的环，P1 先不做自动循环。

**非目标（P1）**

- 不做无人值守的自动任务循环（P2）。
- 不做每窗口可见边框/overlay（P3）。
- 不改变租约的安全上限、claim、后台默认、capture 边界。
- 不替换低层 `host_*`（保留内部兼容，只是不再默认暴露给模型）。
- 不做多 driver、副屏整屏、前台游戏模式（沿用既有边界）。

## 3. 核心概念

| 概念 | 含义 |
| --- | --- |
| **DeskSession** | 一次托管授权：`sessionId/sessionTitle`、租约、backend、应用策略、任务（P2）、开始/到期时间。工作台/桌宠/状态都读它。 |
| **DeskTarget** | 一个可操作的窗口：`{windowId,pid,app,title,bounds,display,minimized,managed,claimedBy,taskId,detail,input}`。 |
| **DeskTask**（P2） | 一个长期任务：目标、绑定窗口、允许动作、预算、停止条件、证据；同一窗口同一时刻只允许一个输入任务。 |
| **Claim** | gui-kit 现有的按目标输入归属；DeskTask 通过 claim 绑定窗口。 |
| **DeskState** | 注入给她的桌面快照；`desk_state` 工具返回同一份。 |

## 4. 架构

```text
桌宠（Windows） ── /pet/state ──┐
工作台 8788 ── /api/fish/host-cua/* ──┐
                                      ▼
                             dsh-fish 8710（Desk 层）
                               ├─ DeskSession（sessionId/title、租约、任务）
                               ├─ desk-state provider（每回合注入）
                               ├─ desk_* 工具（目标解析、动作、验证）
                               └─ host-cua 适配（gui-kit / embedded）
                                      │
                                      ▼
                               gui-kit 8791（能力层）
                                 targets/observe/act/workspace/frames/claims/audit
```

- **gui-kit 不动能力边界**：它继续是“能看/能动”的执行层；Desk 层负责“知道看哪、为什么动、动完怎样”。
- **dsh-fish 是 Desk 层的属主**：DeskSession、目标解析、任务、provider 都在插件里；不把策略塞进 gui-kit。
- **桌宠是身体**：只显示状态/一个光标，不持有控制通道。

## 5. P1：感知 + 高层工具 + 可见性

### 5.1 DeskState provider

托管开启后，在 `web` 面注册一个 `desk-state` provider（类似 `screen-activity`），每回合注入一段短文本：

```text
托管中 · 会话「home」· 剩 12 分钟 · gui-kit
前台：Code.exe「server.mjs — bigfish」
窗口（3）：Code.exe（托管/任务 2）、WindowsTerminal.exe、chrome.exe
屏幕流：work（前台 msedge，不采集）
```

同时 `desk_state` 返回结构化数据：

```json
{
  "ok": true,
  "managed": true,
  "backend": "gui-kit",
  "session": { "id": "session-...", "title": "home" },
  "lease": { "remainingMs": 720000, "expiresAt": 179... },
  "frontmost": { "windowId": 123, "pid": 456, "app": "Code.exe", "title": "..." },
  "windows": [
    {
      "windowId": 123, "pid": 456, "app": "Code.exe", "title": "...",
      "bounds": { "x": 0, "y": 0, "width": 1200, "height": 900 },
      "minimized": false, "onScreen": true,
      "managed": true, "claimedBy": "task-2", "taskId": "task-2",
      "detail": "full", "input": "allow"
    }
  ],
  "screen": { "on": true, "mode": "work", "lastFrameAt": 179..., "lastError": "" },
  "tasks": []
}
```

- 来源：`targets.list`（gui-kit）或本地窗口列表（embedded）；前台来自现有 foreground watcher；屏幕流来自 presence 状态；任务来自 P2。
- **内容粒度**：`structure`/`none` 的应用标题显示 `[标题已隐藏]`；`detail` 越窄，状态里的标题/内容越少。
- 注入文本上限约 800 字符；窗口最多 8 个；不塞截图。

### 5.2 工具面

P1 注册以下工具到 `web` 面，**托管开启后自动可见，不需要 load**；未开启时返回 `HOST_CUA_OFF`。

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `desk_state` | 无 | 5.1 的结构 |
| `desk_look` | `{ target?, app?, title?, frontmost?, detail?, screenshot?, maxDimension?, query? }` | `{ target, detail, image, elements, snapshotId, captureId, text }` |
| `desk_watch` | `{ action:'start'|'next'|'stop', target?, app?, title?, fps?, sinceSeq? }` | `{ framesId, seq, at, image }` / `NO_NEW_FRAME` |
| `desk_act` | `{ target?, app?, title?, frontmost?, action, ... }` | `{ target, action, result, after, evidence, changed }` |
| `desk_open` | `{ app?, aumid?, path?, minimize?, display? }` | `{ target }` |
| `desk_place` | `{ target, display?, x, y, width, height }` | `{ target }` |

`desk_act` 的 `action`：

- `click`：`ref? | x,y?`；有 x,y 但没 `captureId` 时，自动先 `desk_look` 取 captureId 并校验边界。
- `type`：`ref?, text, replace?`；ref 来自最近一次 `desk_look`；过期则自动重拍一次，再失败返回 `TARGET_GONE`。
- `key`：`key, modifiers?`；沿用安全键白名单。
- `scroll` / `drag` / `menu` / `set_value`：沿用 gui-kit 参数。
- 默认 `delivery:'background'`；前台只在 `exclusive` 租约（P1 不暴露）。

低层 `host_*` 保留，但不默认可见；`her_tools` 不再需要 `load group:"host"` 才能用 Desk 工具。

### 5.3 目标解析

`desk_look` / `desk_watch` / `desk_act` / `desk_place` 统一：

1. 显式 `target.windowId`（+ 可选 pid）。
2. `pid` + `windowId`。
3. `app` 精确/片段匹配；多个匹配 → `TARGET_AMBIGUOUS`，返回候选（app/title/windowId）。
4. `title` 片段匹配；同样要求唯一。
5. `frontmost:true`：当前前台窗口，必须在 allowlist；否则 `TARGET_NOT_ALLOWED`。
6. 都不给：默认 `frontmost`；如果没有前台/不在 allowlist，`TARGET_REQUIRED`。

解析后仍走 `observe`/`act` 的 allow/deny、detail/input、claim、预算；Desk 层只是把“意图”翻译成 target，不放宽权限。

### 5.4 动作后的 Reflect

`desk_act` 在动作成功后自动做一次**轻量快照**（无图，`maxElements` 小）作为 `after`，并返回：

```json
{
  "ok": true,
  "target": {...},
  "action": "click",
  "result": {...},
  "after": { "snapshotId": "...", "elements": [...], "url": null },
  "evidence": { "image": null, "captureId": "..." },
  "changed": true
}
```

- `type` 后检查焦点元素的值/标题是否变化；`click` 后检查窗口/元素状态是否变化；变化不明显时 `changed:false`，不谎报。
- 失败时返回 `{ok:false, code, message, target?}`；`TARGET_GONE`/`BACKGROUND_UNAVAILABLE`/`WINDOW_MINIMIZED` 等照实返回。
- 每个动作仍进 gui-kit 审计和 dsh-fish 台账；不新增正文。

### 5.5 可见性

**工作台（实验性卡片）** 增加：

- `backend`、驱动版本/pid、**session（id/标题）**、租约剩余、动作计数。
- **托管目标列表**：`app「title」· 托管/claim · 任务`；没有则“还没有窗口被托管”。
- **屏幕流**：on/mode/lastFrameAt/lastError（解释“画面停了”是 work 模式前台不在白名单）。
- **桌宠状态**：在线/托管中/最后动作时间（从 `/pet/state` 读）。
- 按钮：开启/停止/刷新；“去屏幕陪伴”。

**桌宠 `/pet/state`** 的 `hostCua` 增加：

```json
{
  "mode": "managed", "phase": "on", "remainingMs": 720000,
  "driverConnected": true, "actionCount": 3, "lastActionAt": 179...,
  "sessionTitle": "home",
  "target": { "app": "Code.exe", "title": "..." },
  "taskTitle": "改 gui-kit 文档",
  "screenMode": "work"
}
```

- 桌宠显示一个状态徽标/气泡：`托管中 · 正在看 Code · 任务 2`；没有托管时恢复普通状态。
- **一个身体**：托管期间只有一个 agent 光标/一个状态，不按会话长多个光标。

**“哪个 dsh 会话在处理”**：

- 工作台打开托管时，`POST /api/fish/host-cua/mode` 增加 `sessionId`/`sessionTitle`（来自当前工作台会话）。
- dsh-fish 写进 DeskSession，并作为租约 metadata 传给 gui-kit；`status`/`pet/state` 返回。
- 缺省：使用当前 `web` 面活跃会话；再缺省 `title:"workbench"`。

### 5.6 状态接口

`GET /api/fish/host-cua/status` 增加：

```json
{
  "session": { "id": "session-...", "title": "home", "startedAt": 179... },
  "targets": [
    { "windowId": 123, "pid": 456, "app": "Code.exe", "title": "...",
      "managed": true, "claimedBy": "task-2", "taskId": "task-2",
      "detail": "full", "input": "allow", "lastActionAt": 179... }
  ],
  "screen": { "on": true, "mode": "work", "lastFrameAt": 179..., "lastError": "" },
  "tasks": []
}
```

`targets` 来自 gui-kit `targets.list` + claims；标题按 detail 隐藏。工作台/桌宠读同一份。

## 6. P2：DeskTask 与 OODA-R 循环

### 6.1 任务模型

```json
{
  "id": "task-2",
  "title": "把 gui-kit 文档里的验收段补完",
  "goal": "在 Code 里改 docs/...，保存并验证",
  "state": "queued|active|blocked|done",
  "target": { "app": "Code.exe", "title": "...", "windowId": 123 },
  "allowedActions": ["look", "type", "key", "click"],
  "budget": { "actions": 40, "chars": 5000 },
  "stopWhen": ["file saved", "user stop", "ttl"],
  "createdAt": 179..., "lastActionAt": 179..., "evidence": []
}
```

- 一个任务绑定一个窗口（claim）；同一窗口同一时刻最多一个 `active` 任务。
- 任务列表/claim/update/stop 通过 `desk_task`；工作台卡片显示队列、当前任务、暂停/停止。

### 6.2 DeskWorker 环

```text
tick:
  Observe  desk_state + target snapshot/frames（1–2fps，变化检测）
  Orient   任务目标 + 当前状态 + 上次动作结果
  Decide   模型只在这些点被调用：状态变化、动作失败、任务切换、每 N 秒兜底
  Act      desk_act（后台默认；claim 内串行）
  Reflect  after/evidence；更新任务；blocked 则 desk_ask 人
```

- 不是“每个 tick 都烧一次模型”：默认事件驱动（变化/失败/超时），加一个低频兜底 tick。
- 预算/停止：任务预算 + 租约 TTL + 用户暂停/停止 + 连续失败 K 次。
- 多任务：按优先级轮转；不同窗口可并行看，输入按窗口串行；同一窗口不并发。
- 授权：P2 需要一个新的“长期托管”授权档（比 15 分钟长、可续、带停止按钮），仍由工作台显式开启；观察/输入策略不变。
- 证据：每个任务一份 JSONL + 关键截图；不写正文/秘密；可回放。

## 7. P3：身体与屏幕统一

- 桌宠一个光标/一个徽标；托管时显示当前 target/task；不按会话多光标。
- 窗口“被托管”的可见边框/角标（Windows layered window 或 DWM 叠加）；多屏 DPI 单独验证。
- 屏幕流与 host 托管统一成一个 `desk_screen` 状态：什么时候有连续画面、什么时候只有按窗口快照。
- 前台游戏/独占模式作为 `exclusive` 租约的独立场景，不混进 P1/P2。

## 8. 安全与不变量

- 租约仍是上限：Desk 工具不能放大 detail/input/apps；`frontmost`/`app`/`title` 只是解析方式。
- 默认后台；前台只在 exclusive；P1 不提供前台。
- Claim：所有输入走 claim + 锁；等锁后二次校验租约；撤销/过期立即失效。
- Capture：像素点击必须有已知、同租约、同目标、边界内的 captureId；Desk 层自动取，但不放宽。
- 内容：DeskState/状态接口遵守 detail，`structure`/`none` 隐藏标题；审计不记正文/秘密；session 元数据不是秘密。
- 不做：clipboard、run_script、kill_app、每动作确认、全局急停热键、多 driver。

## 9. 错误码

新增/复用：

- `HOST_CUA_OFF`：托管没开。
- `TARGET_REQUIRED`：没有目标且前台不可用。
- `TARGET_AMBIGUOUS`：app/title 匹配多个，返回 `choices`。
- `TARGET_NOT_ALLOWED`：前台/目标不在 allowlist。
- `TARGET_GONE` / `WINDOW_MINIMIZED` / `BACKGROUND_UNAVAILABLE` / `CAPTURE_INVALID`：沿用。
- `TASK_BUSY`（P2）：窗口已被另一个 active 任务 claim。
- `TASK_NOT_FOUND` / `TASK_STATE`（P2）。

## 10. 分期与验收

### P1（先做）

交付：

1. `desk-state` provider + `desk_state`。
2. `desk_look` / `desk_act` / `desk_watch` / `desk_open` / `desk_place`；目标解析；托管后自动可见，无 load。
3. `host-cua/status` 的 session/targets/screen；`pet/state.hostCua` 的 session/target/task（task 为空）。
4. 工作台实验性卡片：session、targets、screen、pet 状态；停止/刷新。
5. 测试 + 真机验收：不用 id/不用 load，按前台/app/title 看和动；动作后有 after/evidence；关托管 fail closed。

验收脚本扩展：

- 托管开启 → `desk_state` 返回 session/targets/frontmost/screen。
- `desk_look {frontmost:true}` / `{app:'notepad.exe'}` 成功；多匹配返回 `TARGET_AMBIGUOUS`。
- `desk_act {app:'notepad.exe', action:'type', text:'...'}` 成功并回读；`{action:'click', x,y}` 自动 capture 并校验边界。
- 工作台卡片显示 target/claim/session；桌宠状态显示托管/当前 target。
- `off` 后所有 Desk 工具 `HOST_CUA_OFF`，驱动停止。

### P2

- `desk_task` + `desk_worker`；长期授权档；多任务队列/claim/轮转；任务证据与回放；工作台任务面板。
- 验收：两个任务、两个窗口；同一窗口不并发；暂停/停止；TTL/预算/失败升级。

### P3

- 桌宠单身体/光标；窗口托管边框；屏幕流统一；独占前台场景。

## 11. 未决问题

1. 工作台打开托管时，`sessionId` 取当前选中的会话还是最近 `say` 的会话；需要 UI 明确。
2. `desk_*` 与低层 `host_*` 共存多久；是否在 P1 就把 `host_*` 从模型可见面移除（只留内部）。
3. P2 的模型 tick 频率/成本；事件驱动 + 兜底的参数。
4. 窗口托管边框的 Windows 实现（layered/DWM）与多屏 DPI。
5. 长期授权的上限（时长/续期/无人值守）与工作台/桌宠的停止入口。
6. 多任务注意力轮转策略（优先级/公平/打断）。
