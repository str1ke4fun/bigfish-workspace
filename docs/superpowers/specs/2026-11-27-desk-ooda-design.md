# Desk OODA-R：把宿主 CUA 从“工具”改成“桌面会话”（设计）

- 日期：2026-11-27
- 状态：待批准；未改产品代码
- 分支：`feat/gui-kit`
- 关联：
  - `docs/superpowers/specs/2026-11-26-gui-kit-design.md`
  - `docs/research/2026-11-26-gui-kit-handoff.md`
  - `docs/research/2026-11-27-desk-wakeup-evaluation.md`（DSH 定时唤醒能力）
  - `docs/research/2026-11-27-desk-scenario-profiles.md`（Assist / Worker / Pilot 拆分）
  - 现场问题：`look_window` 不给 windowId、`host_look` 要 id、需要 `load group host`；用户无法感知“哪块窗口被托管 / 哪个 dsh 会话在处理 / 桌宠是否在托管”。

## 1. 问题

当前的 5 个工具（`look_window` / `host_look` / `host_click` / `host_type` / `host_key`）是驱动适配层：

1. **模型要自己拼句柄**：先 `look_window` 列名字，再从名字猜 windowId；`host_look` 必须传 id，猜错就是 `WINDOW_NOT_ALLOWED`。
2. **要手动 load**：`host_*` 在 deferred group `host`，需要 `her_tools load group:"host"`，托管开了也不自动可见。
3. **没有按需的桌面状态**：她不知道前台是谁、哪些窗口被托管、屏幕流是否在跑、当前任务是哪个；也没有一个便宜的工具让她自己“现在看一眼”。
4. **没有归属**：租约只说 `actor:"workbench"`，不说是哪个 dsh 会话；工作台/桌宠看不出“谁在动手”。
5. **没有环**：一次请求一次工具调用，没有 Observe→Orient→Decide→Act→Reflect 的闭环，也没有长期任务队列。

结果：托管开了，但她不会用、用户也不敢用。

## 2. 目标与非目标

**目标**

1. 她能**按需**拿到一份桌面状态（前台/窗口/托管归属/会话/任务/屏幕流），不需要自己列、自己猜 id；默认不每回合注入，由她主动查（长任务用 DSH schedule 唤醒，见 P2/评估）。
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

### 2.1 场景拆分：Assist / Worker / Pilot

不是所有场景都适合“LLM 主动查”。按**谁拥有时钟**拆三档：

| Profile | 时钟 | 观察 | 决策 | 典型 |
| --- | --- | --- | --- | --- |
| **Assist** | 人/对话 | LLM 主动 `desk_state`/`desk_look` | LLM | 改文档、看 SaaS、点一下 |
| **Worker** | 任务/调度 | Worker 观察；叫醒后 LLM 主动查 | LLM（事件/60s 看门狗） | 多个长任务、巡检 |
| **Pilot** | 环境（游戏） | **循环推帧**，不是 LLM 查 | 本地快策略 + LLM 慢决策 | 自走棋、长决策 RTS |

- **Pull vs Push**：Assist/Worker 是 pull（LLM 主动查）；Pilot 是 push（循环拥有时钟，把帧/局面推给决策函数）。
- Pilot 的实时部分必须本地策略；DSH schedule 固定间隔最小 60s，不能当帧循环。LLM 只做慢决策/战略。
- 三档共用 gui-kit 的 observe/act/claim/audit，不共用“谁触发模型”。
- 详见 `docs/research/2026-11-27-desk-scenario-profiles.md`。

## 3. 核心概念

| 概念 | 含义 |
| --- | --- |
| **DeskSession** | 一次托管授权：`sessionId/sessionTitle`、租约、backend、应用策略、任务（P2）、开始/到期时间。工作台/桌宠/状态都读它。 |
| **DeskTarget** | 一个可操作的窗口：`{windowId,pid,app,title,bounds,display,minimized,managed,claimedBy,taskId,detail,input}`。 |
| **DeskTask**（P2） | 一个长期任务：目标、绑定窗口、允许动作、预算、停止条件、证据；同一窗口同一时刻只允许一个输入任务。 |
| **Claim** | gui-kit 现有的按目标输入归属；DeskTask 通过 claim 绑定窗口。 |
| **DeskDisplay** | 用户选定的托管屏：`{id,name,primary,bounds,workArea,scaleFactor}`；只有交集 ≥50% 的窗口在范围内。 |
| **Candidate** | 托管屏上新出现/被移入的窗口：`allowed|denied|out_of_scope` + 原因；交给 LLM 决定是否 `desk_claim`。 |
| **DeskState** | 她按需调用 `desk_state` 拿到的桌面快照；不常驻注入。 |

## 4. 架构

```text
桌宠（Windows） ── /pet/state ──┐
工作台 8788 ── /api/fish/host-cua/* ──┐
                                      ▼
                             dsh-fish 8710（Desk 层）
                               ├─ DeskSession（sessionId/title、租约、任务）
                               ├─ desk_state（按需；不注入）
                               ├─ desk_* 工具（目标解析、动作、验证）
                               └─ host-cua 适配（gui-kit / embedded）
                                      │
                                      ▼
                               gui-kit 8791（能力层）
                                 targets/observe/act/workspace/frames/claims/audit
```

- **gui-kit 不动能力边界**：它继续是“能看/能动”的执行层；Desk 层负责“知道看哪、为什么动、动完怎样”。
- **dsh-fish 是 Desk 层的属主**：DeskSession、目标解析、任务、`desk_state` 都在插件里；不把策略塞进 gui-kit。
- **桌宠是身体**：只显示状态/一个光标，不持有控制通道。

## 5. P1：感知 + 高层工具 + 可见性

### 5.1 DeskState（按需，不注入）

默认**不注册常驻 provider、不每回合注入**。她调用 `desk_state` 时返回结构化数据 + 一段短文本投影；托管开启的第一轮可以选择给一句“托管已开，可以 desk_state 看”的提示，但不算状态注入。

文本投影（工具结果里的 text，不是系统消息）：

```text
托管中 · 会话「home」· 剩 12 分钟 · gui-kit
前台：Code.exe「server.mjs — bigfish」
窗口（3）：Code.exe（托管/任务 2）、WindowsTerminal.exe、chrome.exe
屏幕流：work（前台 msedge，不采集）
```

`desk_state` 返回结构化数据：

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
- 文本投影上限约 800 字符；窗口最多 8 个；不塞截图。
- **为什么不用注入**：用户明确更希望她主动查看；每回合注入会占上下文、让“看什么”变成隐式；长任务的唤醒交给 DSH schedule（见 P2 和 `2026-11-27-desk-wakeup-evaluation.md`），不是靠每轮塞状态。
- **Pilot 不适用**：游戏/实时场景时钟在环境手里，LLM 不能每帧主动查；Pilot 用 `desk_pilot` 推帧 + 本地快策略，见 §2.1 和 P3。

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
| `desk_displays` | 无 | `[{ id, name, primary, bounds, workArea, scaleFactor }]` |
| `desk_claim` | `{ target?, app?, title?, mode:'observe'|'input' }` | `{ target, claim }` |
| `desk_dismiss` | `{ target?/windowId }` | `{ ok }` |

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
  "display": { "id": "\\\\.\\DISPLAY1", "name": "主屏", "primary": true, "bounds": {...} },
  "candidates": [
    { "windowId": 789, "pid": 790, "app": "notepad.exe", "title": "...",
      "display": "\\\\.\\DISPLAY1", "status": "allowed|denied|out_of_scope",
      "reason": "", "detail": "structure", "input": "deny", "claimed": false, "firstSeen": 179... }
  ],
  "tasks": []
}
```

`targets` 来自 gui-kit `targets.list` + claims；标题按 detail 隐藏。工作台/桌宠读同一份。`display` 是当前托管屏幕；`candidates` 是托管屏上新出现/被移入的窗口。

### 5.7 托管屏幕与应用白名单

**工作台选择托管屏幕**：

- `desk_displays` 返回显示器列表；来源：Windows PowerShell `System.Windows.Forms.Screen`（DPI-aware，物理像素），字段 `id/name/primary/bounds/workArea/scaleFactor`。
- `id` 用 `DeviceName`（如 `\\.\DISPLAY1`）+ bounds 校验；DISPLAY1 稳定，但拔插后要重新匹配。
- 工作台“托管屏幕”下拉：主屏 / 副屏 / 每块屏的名称+分辨率；默认主屏。
- 选择写入 `hostCua.display`；打开托管时作为 DeskSession/租约 metadata 传给 gui-kit。
- 目标在托管屏内：窗口矩形与屏幕 bounds 的交集 ≥ 50%（或中心点落在屏内）；否则 `out_of_scope`。
- 选中屏不存在/被拔掉 → `DISPLAY_NOT_FOUND`，managed 失败关闭；工作台提示重选。
- 整屏抓帧仍只支持主屏（gui-kit 现状）；副屏只能按窗口抓/看，覆盖层照常画屏幕边界。

**应用白名单**：

- 工作台“应用白名单”区：列出当前屏上的应用/已配置应用；勾选允许；每个应用可设 `detail`（full/structure/image/none）与 `input`（allow/deny）；另有 deny 列表。
- 配置写入 `hostCua.apps` / `hostCua.detail` / `hostCua.input` / `hostCua.deny`；默认空=不允许任何应用，必须显式勾选（实验期不给“全放行”）。
- 未在 allow 的应用：可出现在候选里，但状态 `denied`，LLM 不能接管；只能提示用户加入白名单。
- 已托管时改白名单：工作台“应用并重启托管”（off→on）让新策略生效；P2 再做 live 更新，避免中途改变 claim 语义。

**屏幕边界**：

- 覆盖层在托管屏四周画一条很细的黄线（或四角括号），即使没有窗口被托管也能看出“这块屏归她”。
- 窗口边框只画在托管屏上的 target；跨屏窗口按交集裁剪，标签画在交集最大的屏。

### 5.8 新应用候选闭环

**目标**：托管开始后，用户把新应用/新窗口移进托管屏，系统判断“能不能托管”，把候选交给 LLM；**接不接管由 LLM 决定**，系统不自动 claim。

**检测**：

- gui-kit/Desk 层在 managed 期间每 1s `list_windows`（可缓存 500ms），与每个租约的 baseline 比较。
- 新窗口，或窗口从别的屏移入托管屏（交集 ≥50%）→ 候选。
- 候选字段：
  ```json
  {
    "windowId": 789, "pid": 790, "app": "notepad.exe", "title": "...",
    "display": "\\\\.\\DISPLAY1", "bounds": {...},
    "status": "allowed|denied|out_of_scope",
    "reason": "不在白名单 / detail none / 不在托管屏 / 已接管",
    "detail": "structure", "input": "deny",
    "claimed": false, "firstSeen": 179..., "lastSeen": 179...
  }
  ```
- 评估顺序：托管屏 → allow/deny → detail/input；deny 优先；未配置走 `defaultDetail/defaultInput`。
- 标题：allowed 按 detail；denied/out_of_scope 显示 `[标题已隐藏]`，只给 app 名，避免把不在白名单的正文带进上下文。
- TTL 60s；`desk_dismiss` 或 `desk_claim` 后移除；窗口移出托管屏 → `out_of_scope`，释放 claim。

**交给 LLM**：

- `desk_state` 增加 `candidates`（最多 5 个）和一行文本：
  - `新窗口：notepad.exe「...」（允许，未接管；要接管用 desk_claim）`
  - `新窗口：Weixin.exe（不在白名单；要接管需你允许）`
- LLM 的决定：
  - `desk_claim({target, mode:'input'|'observe'})` → 接管/观察；input 需要 `input:allow`，否则 `INPUT_DENIED`。
  - `desk_dismiss({target})` → 忽略本次候选。
  - `desk_ask_user`（或直接问她）→ 让用户加入白名单/确认。
- 系统**从不自动 claim**；没有 LLM 调用就只是候选，60s 过期。
- denied 的应用不能被 claim（`APP_NOT_ALLOWED`），LLM 只能提示用户；用户在工作台加入白名单并“应用并重启托管”后，下一次候选状态变 allowed，LLM 可接管。
- 已 claim 的窗口移出托管屏 → `DISPLAY_OUT_OF_SCOPE`，释放 claim，边框消失。

### 5.9 工作台 UI

实验性卡片分四块：

1. **托管屏幕**：下拉选择；显示分辨率/主副屏；“这块屏归她”的边界预览。
2. **应用白名单**：当前屏应用 + 已配置应用；勾选/取消；每项 detail/input；deny 列表；保存按钮。
3. **候选**：新窗口列表（allowed/denied/out_of_scope）；每项“加入白名单”（denied 时）/“忽略”；**没有“直接接管”按钮**——接管由 LLM 决定。
4. **当前托管**：targets + claim + task + 最近动作；停止/刷新；屏幕陪伴状态。

- 保存配置后，如果托管正在运行，按钮变成“应用并重启托管”；点击 off→on。
- 所有写操作走 8788 BFF P2；屏幕/候选/目标读 P1。
- 桌宠/覆盖层只读同一份 `host-cua/status`/`visual`，不参与策略编辑。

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
DeskWorker（dsh-fish 进程内，不常驻 LLM）
  Observe  每 0.5–1s：gui-kit frames/visual（窗口、claim、候选、变化）
  Orient   任务目标 + 上次动作结果 + 阻塞原因 + 预算
  Decide   只在“值得叫醒”时：目标变化/新候选/动作失败/步骤完成/60s 兜底
  Wake     schedule.create(session, { prompt: "[desk tick] <一行原因>", after_seconds: 1 })
  Act      唤醒后的 LLM 自己 desk_state/desk_look/desk_act（不注入完整状态）
  Reflect  任务 JSONL + 证据；连续空转/失败降频或停任务
```

- **DSH 调度能力（已核实）**：`@deepseek-ai/dsh-schedule` 支持一次性 `after_seconds`（秒级）、固定间隔 `every_seconds`（**最小 60s**）、daily/weekly/cron（cron 最小 1 分钟）；到点作为 **user-role follow-up** 回到原会话，Host 重启会恢复冷会话；Host 必须在运行；活跃提醒阻止会话归档。
- 唤醒策略：
  - 事件唤醒用**一次性** `after_seconds: 1`；同一会话同一时刻最多一个 pending，事件合并/去抖（2s 窗口）；
  - 兜底用 `every_seconds: 60`（或一次性 60s 链）；**不做秒级固定轮询**；
  - 1–2fps 的帧流由 DeskWorker 本地消费，模型只在变化/决策点醒。
- 唤醒 prompt 只带“为什么叫醒你”，不带完整桌面状态；LLM 醒来后主动 `desk_state` 看全貌。
- 预算/停止：任务预算 + 租约 TTL + 用户暂停/停止 + 连续失败/空转 K 次；`maxWakesPerHour`（例如 20）。
- 会话：任务绑定原 desk 会话；任务结束/暂停/停托管/归档前删除 schedule，避免幽灵唤醒；不支持每次新会话。
- 多任务：按优先级轮转；不同窗口可并行看，输入按窗口串行；同一窗口不并发。
- 授权：P2 需要一个新的“长期托管”授权档（比 15 分钟长、可续、带停止按钮），仍由工作台显式开启；观察/输入策略不变。
- 证据：每个任务一份 JSONL + 关键截图；不写正文/秘密；可回放。
- 详见 `docs/research/2026-11-27-desk-wakeup-evaluation.md`。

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

1. `desk_state` 按需工具（不注册常驻 provider、不每回合注入）。
2. `desk_look` / `desk_act` / `desk_watch` / `desk_open` / `desk_place`；目标解析；托管后自动可见，无 load。
3. `desk_displays` / `desk_claim` / `desk_dismiss`；托管屏幕 + 应用白名单；候选检测/评估。
4. `host-cua/status` 的 session/targets/display/candidates/screen；`pet/state.hostCua` 的 session/target/task（task 为空）。
5. 工作台实验性卡片：屏幕选择、应用白名单、候选、当前托管、screen、pet 状态；停止/刷新/应用并重启。
6. 覆盖层：托管屏边界、target 边框、候选边框、动作点（见 `2026-11-27-desk-overlay-design.md`）。
7. 测试 + 真机验收：不用 id/不用 load，按前台/app/title 看和动；动作后有 after/evidence；关托管 fail closed。

验收脚本扩展：

- 托管开启 → `desk_state` 返回 session/targets/display/candidates/frontmost/screen。
- `desk_look {frontmost:true}` / `{app:'notepad.exe'}` 成功；多匹配返回 `TARGET_AMBIGUOUS`。
- `desk_act {app:'notepad.exe', action:'type', text:'...'}` 成功并回读；`{action:'click', x,y}` 自动 capture 并校验边界。
- 工作台选副屏 + 白名单只勾 Code；把 Notepad 移到副屏 → 候选 `denied`，`desk_claim` 返回 `APP_NOT_ALLOWED`；用户加入白名单并重启托管 → 候选 `allowed`，LLM `desk_claim` 成功。
- 把 Code 移出副屏 → `DISPLAY_OUT_OF_SCOPE`，claim 释放，边框消失。
- 工作台卡片显示 target/claim/session/display/candidates；桌宠状态显示托管/当前 target。
- `off` 后所有 Desk 工具 `HOST_CUA_OFF`，驱动停止。

### P2

- `desk_task` + `desk_worker`；长期授权档；多任务队列/claim/轮转；任务证据与回放；工作台任务面板。
- 验收：两个任务、两个窗口；同一窗口不并发；暂停/停止；TTL/预算/失败升级。

### P3（Pilot）

- `desk_pilot`：绑定窗口、start/stop/status、cadence、maxTicks、停止条件；快循环（本地策略）+ 慢循环（LLM 决策点）。
- 本地策略：JS 脚本/状态机/小模型；由插件循环执行，不每帧问 LLM。
- 慢循环：关键帧/局面推给 LLM，返回局部目标；一次性 schedule 只能秒级/决策点，不做帧循环。
- 前台/独占输入；不与人共用；反作弊/ToS 由用户判断；覆盖层在独占全屏可能不可见，保留桌宠状态。
- 桌宠单身体/光标；屏幕流统一；不做“真·实时 LLM”。

## 11. 未决问题

1. 工作台打开托管时，`sessionId` 取当前选中的会话还是最近 `say` 的会话；需要 UI 明确。
2. `desk_*` 与低层 `host_*` 共存多久；是否在 P1 就把 `host_*` 从模型可见面移除（只留内部）。
3. P2 的模型 tick 频率/成本；事件驱动 + 兜底的参数。
4. 覆盖层用 Electron 覆盖窗（已选型）；独占全屏/混合 DPI 的真机表现见 `2026-11-27-desk-overlay-design.md`。
5. 长期授权的上限（时长/续期/无人值守）与工作台/桌宠的停止入口。
6. 多任务注意力轮转策略（优先级/公平/打断）。
7. 显示器枚举的稳定性：`DeviceName` + bounds；拔插/改分辨率后的重匹配规则。
8. 候选检测频率/成本：1s `list_windows`，是否需要 WinEvent hook；候选 TTL/去重。
9. 白名单变更是否允许 live 更新（P2）还是必须重启托管（P1）；重启会丢 claim/task。
10. 候选标题在 denied 时隐藏；LLM 如何在不看正文的情况下问用户“要不要允许这个应用”。
11. P2 唤醒的实际最小延迟/定时器粒度；一次性 `after_seconds:1` 是否稳定在 1–2s。
12. 同会话高频一次性 schedule 的 durable 写/行数成本；事件合并/去抖参数、`maxWakesPerHour`。
13. 唤醒 prompt 的 framing（`[desk tick]`）如何避免被当成用户消息污染对话；是否需要独立的 desk 会话。
14. Pilot 本地策略的形态/注册/热更新；快循环 cadence 与驱动截图延迟。
15. Pilot 慢循环的关键帧选择（变化检测/固定间隔/局面分数）与模型调用预算。
16. Pilot 与 Worker 的边界：长决策 RTS 是否可直接用 60s Worker，而不是 Pilot。
