# Desk 三档 Profile：Assist / Worker / Pilot（详细设计）

- 日期：2026-11-27
- 状态：待批准；未实现
- 关联：
  - `docs/superpowers/specs/2026-11-27-desk-ooda-design.md`
  - `docs/superpowers/specs/2026-11-27-desk-overlay-design.md`
  - `docs/research/2026-11-27-desk-wakeup-evaluation.md`
  - `docs/research/2026-11-27-desk-scenario-profiles.md`

## 1. 背景

当前 host-cua 的 5 个工具是驱动适配层：模型要 `load group host`、自己列窗口、猜 windowId；没有桌面状态、没有会话/窗口归属、没有长任务循环。按“谁拥有时钟”拆三档：

- **Assist**：人/对话拥有时钟，LLM 主动查。
- **Worker**：任务/调度拥有时钟，Worker 观察，叫醒 LLM 后再主动查。
- **Pilot**：环境（游戏）拥有时钟，循环推帧；本地快策略 + LLM 慢决策。

三档共用 gui-kit 的 observe/act/workspace/frames/claim/audit；差异在触发、决策、输入归属和保活。

## 2. 目标与非目标

**目标**

1. 三档共用一套 Target/Display/Candidate/Claim/审计模型；用户能在工作台选择 profile、屏幕、应用白名单。
2. Assist/Worker 不注入桌面状态；LLM 按需 `desk_state`/`desk_look`。
3. Worker 用 DSH schedule 做事件唤醒 + 60s 看门狗，支持多任务队列。
4. Pilot 走自走棋/回合制/长决策：循环推帧，本地策略/LLM 决策点；不做实时 LLM。
5. 用户能感知：profile、托管屏、被托管窗口/claim、候选、会话、桌宠状态、覆盖层。

**非目标**

- 不做真·实时 LLM 帧循环；实时 RTS 不做（Pilot 只覆盖慢节奏）。
- 不做多 driver、副屏整屏、跨机器。
- 不替代 OBS/录屏。
- 不改变租约的安全上限、claim、后台默认、capture 边界。
- 不做无人值守的自动升级/自我扩权。

## 3. 三档总览

| | Assist | Worker | Pilot |
| --- | --- | --- | --- |
| 时钟 | 人/对话 | 任务/调度 | 环境（游戏） |
| 观察 | LLM 主动 `desk_state`/`desk_look` | Worker 观察；叫醒后 LLM 主动查 | 循环推帧/局面 |
| 决策 | LLM | LLM（事件/60s 唤醒） | 本地快策略 + LLM 慢决策 |
| 输入 | 后台，可与人共用 | 后台 | 前台/独占，不与人共用 |
| 唤醒 | 无自动唤醒 | 一次性秒级 + 60s 看门狗 | 决策点一次性；快循环本地 |
| 授权 | managed 15min | worker 2h（可续） | pilot/exclusive 2h |
| 典型 | 改文档、看 SaaS | 多任务巡检、等结果 | 自走棋、回合制、长决策 RTS |

## 4. 共享底座

### 4.1 DeskSession

```json
{
  "id": "desk_...",
  "profile": "assist|worker|pilot",
  "sessionId": "session-...",
  "sessionTitle": "home",
  "backend": "gui-kit|embedded",
  "leaseId": "lse_...",
  "startedAt": 179...,
  "expiresAt": 179...,
  "display": { "id": "\\\\.\\DISPLAY1", "bounds": {...}, "primary": true },
  "apps": { "allow": [...], "deny": [...] },
  "detail": {...}, "input": {...},
  "wake": { "event": true, "watchdogMs": 60000, "maxWakesPerHour": 20, "pending": false, "lastWakeAt": 0 } | null,
  "tasks": [...],
  "currentTaskId": null,
  "pilot": {...} | null
}
```

- `profile` 在租约/session/status/桌宠状态里都可见。
- 工作台切换 profile 时，先停旧 profile，再开新 profile；不热切换。
- `display/apps/detail/input` 由工作台配置；租约是上限，Desk 层不能放大。

### 4.2 DeskState（按需，不注入）

`desk_state` 返回：

```json
{
  "ok": true, "profile": "assist|worker|pilot", "managed": true,
  "backend": "gui-kit",
  "session": { "id": "...", "title": "home" },
  "lease": { "remainingMs": 720000 },
  "display": { "id": "...", "name": "主屏", "bounds": {...} },
  "frontmost": { "windowId": 123, "pid": 456, "app": "Code.exe", "title": "..." },
  "windows": [
    { "windowId": 123, "app": "Code.exe", "title": "...", "bounds": {...},
      "minimized": false, "onScreen": true, "managed": true,
      "claimedBy": "task-2", "taskId": "task-2", "detail": "full", "input": "allow" }
  ],
  "candidates": [ { "windowId": 789, "app": "notepad.exe", "title": "...",
      "status": "allowed|denied|out_of_scope", "reason": "...", "claimed": false } ],
  "tasks": [], "pilot": null,
  "screen": { "on": true, "mode": "work", "lastFrameAt": 179..., "lastError": "" },
  "wake": { "pending": false, "lastWakeAt": 0, "wakesThisHour": 0 }
}
```

- 不注册常驻 provider；不每回合注入；LLM 主动调用。
- 文本投影 ≤800 字符；窗口 ≤8；标题按 detail 隐藏。

### 4.3 Target / Display / Candidate

- **Display**：`{id(DeviceName), name, primary, bounds, workArea, scaleFactor}`；`desk_displays` 返回；PowerShell `System.Windows.Forms.Screen`（DPI-aware，物理像素）缓存 5s。
- **Target**：在托管屏内（交集 ≥50%）的窗口；`managed/claimedBy/taskId`。
- **Candidate**：托管屏上新出现/移入的窗口；status `allowed|denied|out_of_scope`；denied 标题隐藏；TTL 60s。
- 解析顺序：`windowId` → `pid+windowId` → `app` → `title` → `frontmost`；多匹配 `TARGET_AMBIGUOUS` 返回候选。

### 4.4 工具面

Assist/Worker：

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `desk_state` | 无 | §4.2 |
| `desk_look` | `{target?,app?,title?,frontmost?,detail?,screenshot?,query?}` | 图+元素+snapshot/capture |
| `desk_watch` | `{action:'start'|'next'|'stop',target?,fps?,sinceSeq?}` | 帧 |
| `desk_act` | `{target?,app?,title?,frontmost?,action,...}` | `{target,action,after,evidence,changed}` |
| `desk_open` / `desk_place` | 启动/摆位 | target |
| `desk_displays` | 无 | 显示器列表 |
| `desk_claim` / `desk_dismiss` | 接管/忽略候选 | `{target,claim}` / `{ok}` |

Pilot：

| 工具 | 参数 | 返回 |
| --- | --- | --- |
| `desk_pilot` | `{action:'start'|'status'|'submit'|'stop', ...}` | pilot 状态/决策 |
| `desk_pilot` start | `{target?,app?,mode:'llm'|'local'|'hybrid',cadenceMs?,decisionWhen?,maxDecisions?,maxDurationMs?}` | `{pilotId}` |
| `desk_pilot` status | `{pilotId}` | `{state,tick,pendingDecision,lastFrame,actions}` |
| `desk_pilot` submit | `{pilotId,decisionId,actions}` | `{accepted}` |

- Assist/Worker 不暴露低层 `host_*`；`desk_*` 托管后自动可见，无 load。
- Pilot 不把 `desk_state` 塞进帧循环；`desk_pilot status` 返回当前帧/局面。

### 4.5 Claim / 授权

- `desk_claim({mode:'observe'|'input'})`：observe 记录 recent；input 持久 claim（到 release/lease end）。
- 同一窗口同一时刻最多一个 input claim；`TARGET_BUSY`。
- 租约是上限：profile/display/apps/detail/input 都不能放大。
- Assist/Worker 后台；Pilot 前台/独占，显式确认，不与人共用。

### 4.6 可见性

- 工作台：profile 选择、托管屏、应用白名单、候选、当前托管、任务/ pilot 面板、屏幕陪伴状态、桌宠状态。
- 桌宠 `/pet/state.hostCua`：`profile/session/target/task/pilot/wake`；徽标 `托管中 · Assist/Worker/Pilot · 正在看 X`。
- 覆盖层：托管屏边界、target 边框、候选、动作点（见 overlay 设计）；Pilot 独占全屏可能不可见。

## 5. Assist

**流程**

```text
用户说话 → LLM desk_state/desk_look（按需）→ desk_act/claim/dismiss → 返回
```

- 不注入、不自动唤醒；用户驱动。
- 后台输入，可与人共用；15 分钟 managed；claim/预算/审计。
- 候选：新窗口移入托管屏；LLM 可 claim/dismiss；denied 只能用户加白名单。
- 工作台：profile=Assist；屏幕/应用白名单；候选/当前托管；覆盖层。
- 验收：按前台/app/title 看/动；无 load；候选闭环；`off` fail closed；覆盖层跟随。

## 6. Worker

### 6.1 任务模型

```json
{
  "id": "task-2",
  "title": "等 CI 并修失败",
  "goal": "看 Terminal/Code，失败就改，通过就汇报",
  "state": "queued|active|waiting|blocked|done",
  "target": { "app": "WindowsTerminal.exe", "title": "..." },
  "allowedActions": ["look","type","key","click"],
  "budget": { "actions": 40, "chars": 5000, "wakes": 20 },
  "stopWhen": ["passed", "user stop", "ttl"],
  "createdAt": 179..., "lastActionAt": 179..., "evidence": []
}
```

- `desk_task`：create/list/update/claim/start/pause/stop；claim 绑定窗口；同一窗口一个 active task。
- 任务绑定原 desk 会话；不新建会话；归档前必须停止。

### 6.2 DeskWorker

```text
每 0.5–1s Observe：visual/frames（窗口、claim、候选、变化）
Orient：任务目标/上步结果/阻塞/预算
触发：目标变化/新候选/动作失败/步骤完成/60s 兜底
Wake：schedule.create(session,{prompt:"[desk tick] task 2: <原因>", after_seconds:1})
LLM 醒后：desk_state/desk_look → desk_act/claim/dismiss → 更新任务
Reflect：任务 JSONL/证据；连续空转/失败降频或停
```

- DSH schedule 事实：一次性秒级；固定间隔最小 60s；cron 最小 1 分钟；user-role follow-up 回原会话；Host 重启恢复冷会话；Host 必须运行；活跃提醒阻止归档。
- 事件唤醒一次性 `after_seconds:1`；同一会话最多一个 pending；2s 去抖/合并；`maxWakesPerHour`。
- 兜底 `every_seconds:60`；不做秒级固定轮询。
- 预算/停止：任务预算 + 租约 TTL + 暂停/停止 + 连续失败 K 次。
- 多任务：优先级轮转；不同窗口可并行看，输入按窗口串行。
- 长期授权：`worker` profile，TTL 2h（可续），工作台显式开启；停止/到期删 schedule。
- 工作台：任务队列、当前任务、唤醒次数、暂停/停止、证据。
- 验收：两个任务/两个窗口；事件唤醒；60s 看门狗；同窗口不并发；停止清理 schedule；Host 重启恢复。

## 7. Pilot（自走棋/回合制/长决策）

### 7.1 原则

- **循环拥有时钟**；LLM 不能每帧主动查。
- 实时部分本地策略；LLM 只在决策点。
- 不做真·实时 LLM；Pilot 只覆盖慢节奏。

### 7.2 循环

```text
fast loop（本地/插件，500ms–1s）：
  frames.next → 状态检测（回合/商店/局面变化/超时）
  → 决策点：mode=local 调本地策略；mode=llm/hybrid 创建一次性 wake
  → 执行动作（前台）→ 验证 → 下一帧

slow loop（LLM，决策点）：
  一次性 schedule after_seconds:1，prompt="[desk pilot] decision N; 调 desk_pilot status"
  LLM：desk_pilot status（拿帧/局面）→ 决策 → desk_pilot submit(actions)
  循环执行；超时 fallback（本地策略/跳过）
```

- 决策点检测：`decisionWhen:'round'|'turn'|'change'|'interval'`；P3 先做 generic `change|interval` + 自走棋 `round` 适配。
- 帧率：gui-kit frames 1–2fps 足够自走棋/回合制；长决策 RTS 用 change 检测；不做 10fps。
- 决策超时：默认 30s；超时记录并 fallback；不挂死。
- `maxDecisions`、`maxDurationMs`、`maxTicks`；停止条件（游戏结束/失败/用户停）。

### 7.3 `desk_pilot`

- `start`：目标/模式/cadence/decisionWhen/预算；返回 pilotId；需要 `pilot` profile + exclusive 租约。
- `status`：`{state,tick,pendingDecision:{id,round,at,frame:{path,seq},state},lastAction,actions,lastError}`。
- `submit`：`{pilotId,decisionId,actions:[{click|key|type}]}`；循环执行；过期决策拒绝。
- `stop`：停止循环、释放 claim、删 schedule。
- 本地策略：插件内 JS 模块（函数 `strategy({frame,state,tick}) -> actions`）；注册/热更新/审计。
- LLM 策略：慢循环；每次决策点一次模型调用；不每帧。
- 前台输入：`exclusive`/`delivery:'foreground'`；不与人共用；反作弊/ToS 用户自负。
- 覆盖层：独占全屏可能不可见；桌宠显示 pilot round/状态；窗口化时边框。

### 7.4 验收

- 本地策略模拟自走棋：假帧/回合 → 动作；不调 LLM；maxDecisions 停止。
- LLM 策略：假 schedule/假模型调用 → `desk_pilot submit`；超时 fallback；过期决策拒绝。
- 真机：窗口化自走棋/回合制，前台；停止/失败/游戏结束；覆盖层边界；桌宠状态。
- 不验收实时 RTS/动作游戏。

## 8. 生命周期与可见性

- 工作台 profile 切换：停旧 → 开新；不热切换。
- Assist 15min TTL；Worker 2h（可续）；Pilot 2h（可续）；到期 fail closed。
- 停止：工作台/桌宠 `off`；Worker/Pilot 删 schedule、停循环、释放 claim、停驱动（无 lease）。
- 桌宠：profile 徽标、当前 target/task、pilot round；一个身体。
- 覆盖层：Assist/Worker 正常；Pilot 全屏可能不可见。

## 9. 安全与不变量

- Profile 是授权档：Assist/Worker 后台；Pilot 前台/独占，显式确认。
- 租约上限：profile/display/apps/detail/input 不能放大；denied 候选不能 claim。
- Claim：同一窗口一个 input；等锁后二次校验租约；撤销/过期失效。
- Capture：像素点击必须已知、同租约、同目标、边界内。
- 审计：动作/候选/唤醒/任务/pilot 决策；不含正文/秘密。
- 不做：每帧 LLM、clipboard、run_script、kill_app、多 driver、跨机器。
- 反作弊：Pilot 合成输入可能被判定，用户自负；不提供规避。

## 10. 错误码

- `PROFILE_MISMATCH`：工具/profile 不匹配。
- `DISPLAY_NOT_FOUND` / `DISPLAY_OUT_OF_SCOPE`。
- `TARGET_REQUIRED` / `TARGET_AMBIGUOUS` / `TARGET_NOT_ALLOWED`。
- `CANDIDATE_NOT_FOUND` / `CANDIDATE_DENIED`。
- `TASK_BUSY` / `TASK_NOT_FOUND` / `TASK_STATE`。
- `WAKE_BUDGET` / `WAKE_PENDING` / `WAKE_FAILED`。
- `PILOT_NOT_RUNNING` / `PILOT_DECISION_EXPIRED` / `PILOT_BUDGET` / `PILOT_UNSUPPORTED`。
- 沿用 `HOST_CUA_OFF` / `TARGET_GONE` / `WINDOW_MINIMIZED` / `BACKGROUND_UNAVAILABLE` / `CAPTURE_INVALID`。

## 11. 分期与验收

### Phase 0（共享底座）

- Display 枚举、DeskSession/profile、DeskState/target resolution、claims、`desk_*` 工具、status/visual、BFF、工作台 profile/屏幕/白名单/候选、覆盖层。
- 验收：无 load；按前台/app/title 看/动；候选闭环；屏幕边界/目标边框；`off` fail closed。

### Phase 1（Assist）

- Assist profile、后台 15min、候选/claim/dismiss、工作台、覆盖层。
- 验收：见 §5。

### Phase 2（Worker）

- 任务模型/队列、DeskWorker、schedule 事件/60s、预算、任务 UI、长期授权。
- 验收：见 §6。

### Phase 3（Pilot，慢节奏）

- `desk_pilot` loop、本地策略、LLM 决策点、前台/exclusive、pilot UI、桌宠/覆盖层状态。
- 验收：见 §7；不验收实时。

## 12. 未决问题

1. `desk_state`/`desk_*` 与低层 `host_*` 共存多久；P1 是否直接撤掉低层可见面。
2. Display 枚举的 `DeviceName` 稳定性/拔插重匹配；DPI-aware PowerShell 实测。
3. Worker 唤醒的最小延迟/调度粒度；一次性 1s 的真实延迟；schedule durable 写成本。
4. 唤醒 prompt framing 如何不污染对话；是否独立 desk 会话。
5. Pilot 自走棋的决策点适配（回合/商店/血量/经济）与帧率；本地策略 API 形态。
6. Pilot 反作弊/ToS 边界；用户确认文案。
7. 多任务 Worker 的优先级/公平/打断；任务与 claim 的释放时机。
8. 覆盖层全屏/混合 DPI/多屏；见 overlay 设计。
