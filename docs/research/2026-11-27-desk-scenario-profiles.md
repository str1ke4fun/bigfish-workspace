# Desk 场景拆分：Assist / Worker / Pilot（评估）

- 日期：2026-11-27
- 状态：评估，未实现
- 关联：
  - `docs/superpowers/specs/2026-11-27-desk-ooda-design.md`
  - `docs/research/2026-11-27-desk-wakeup-evaluation.md`
  - `docs/superpowers/specs/2026-11-27-desk-overlay-design.md`

## 1. 为什么要拆

“LLM 主动查”只在**人/任务拥有时钟**时成立。游戏/实时场景里时钟在环境手里：一帧 200–1000ms，模型一轮 1–10s，不能等模型先调 `desk_state` 再决定——那样一帧已经过去了。

按**谁拥有时钟 + 人在不在 + 输入归谁**拆成三个 profile：

| Profile | 时钟 | 人 | 输入 | 观察方式 | 决策者 | 典型 |
| --- | --- | --- | --- | --- | --- | --- |
| **Assist** | 人/对话 | 在 | 后台，可共用 | **LLM 主动查** `desk_state`/`desk_look` | LLM | 改文档、看 SaaS、点一下 |
| **Worker** | 任务/调度 | 不在/忙 | 后台 | Worker 观察；**叫醒后 LLM 主动查** | LLM（事件/看门狗唤醒） | 多个长任务、巡检、等结果 |
| **Pilot** | 环境（游戏） | 不在/只看 | 前台/独占 | **循环推帧**，不是 LLM 查 | 本地策略（快）+ LLM（慢） | 自走棋、长决策 RTS |

同一套底层（gui-kit 观察/动作/claim/审计）不变，变的是**谁触发观察、谁做决策、谁拥有输入**。

## 2. Assist（协助，人在）

**流程**

```text
用户说话
  → LLM 主动 desk_state / desk_look（按需，不注入）
  → 决定 desk_act / desk_claim / desk_dismiss
  → 返回用户
```

- **不注入**：没有常驻 provider；`desk_state` 只是一个便宜工具。
- 没有自动唤醒：人说话就是唤醒。
- 后台输入；人在用同一台机器；claim/预算/审计照旧。
- 结束：用户停止/租约 TTL。
- 覆盖层：边框/动作点；人能看到她在做什么。

**DSH 能力**：不需要 schedule；普通工具调用即可。

## 3. Worker（长任务，人不在/忙）

**流程**

```text
DeskWorker（插件内，0.5–1s 观察）
  → 事件/60s 看门狗
  → schedule 一次性唤醒 LLM（after_seconds:1，或 every_seconds:60）
  → LLM 主动 desk_state / desk_look
  → desk_act / desk_claim / 问用户
  → 继续观察
```

- **观察是 Worker 做的，决策是 LLM 做的**；LLM 醒来后仍主动查，不塞完整状态。
- DSH schedule 事实（已核实）：
  - 一次性 `after_seconds` 秒级；固定间隔 `every_seconds` **最小 60s**；cron 最小 1 分钟。
  - 到点作为 user-role follow-up 回原会话；Host 重启恢复冷会话；Host 必须在运行。
  - 会话绑定；活跃提醒阻止归档；失败不自动重试。
- 事件唤醒用一次性 `after_seconds:1`；同一会话最多一个 pending，事件合并/去抖；兜底 60s。
- 预算：`maxWakesPerHour`、连续空转/失败降频/停任务。
- 多任务：任务队列 + claim；按优先级轮转；同一窗口不并发输入。
- 覆盖层：边框/候选/动作点；人可以暂停。

**结论**：Worker 适合“秒到分钟级反应”的长任务；不适合每秒烧模型。

## 4. Pilot（游戏/实时，独占）

**核心区别：循环推帧，不是 LLM 主动查。** 游戏不会等模型调 `desk_state`。

### 4.1 两层决策

```text
快循环（本地/脚本，10–60Hz 或每帧）
  帧 → 本地策略（规则/状态机/小模型）→ 动作 → 下一帧
慢循环（LLM，1–10s 或按决策点）
  关键帧/局面摘要 → LLM 战略决策 → 局部目标/参数 → 快循环
```

- **实时 RTS/动作游戏**：快循环必须是本地策略；LLM 只做开局/战略/暂停时的慢决策。模型不在帧循环里。
- **自走棋/回合制/长决策 RTS**：可以没有快循环，LLM 每回合/每几秒决策；但要用“推帧/推局面”，不是让 LLM 自己调 `desk_state`。
- 无论哪种，**LLM 不能拥有时钟**；循环拥有时钟，把 `{frame, state, reason}` 推给决策函数。

### 4.2 工具面

Pilot 不是“每个 tick 调 `desk_state`”：

| 工具 | 作用 |
| --- | --- |
| `desk_pilot` | `start/stop/status`：绑定目标窗口、策略（本地脚本或 LLM）、cadence、maxTicks、停止条件 |
| `desk_pilot_strategy` | 本地策略注册/更新（脚本/参数）；快循环用 |
| `desk_pilot_decide`（可选） | 慢循环把关键局面推给 LLM，返回局部目标；不是每帧 |
| `desk_act` | 仍由循环调用，不暴露给 LLM 每帧 |

- LLM 侧只看到 `desk_pilot` 的启动/状态/慢决策；快循环的动作由本地策略通过 gui-kit 执行。
- 如果策略是 LLM：循环在决策点调用模型（不是每帧）；模型收到帧/局面，返回动作；循环执行。模型调用频率/预算受控。
- 如果策略是本地：不调模型；LLM 只在用户问/战略点介入。

### 4.3 DSH 能力评估（Pilot）

| 需求 | DSH 支持 | 结论 |
| --- | --- | --- |
| 每帧唤醒 LLM | ❌ 固定间隔最小 60s；一次性可秒级但每 tick 一行 durable 任务 | 不可行 |
| 每 1–5s 唤醒 LLM | ⚠️ 只能链一次性 `after_seconds:1`，durable 写 + 调度粒度 | 自走棋可试，实时不行 |
| 本地快循环（无 LLM） | ✅ 插件/进程内循环可跑 | **推荐** |
| 慢循环 LLM（决策点） | ✅ 一次性 schedule / worker prompt（秒级，非每帧） | 推荐 |
| 长轮内工具循环 | ⚠️ 一轮内可反复调工具，但轮次时长/上下文/费用有上限 | 仅短局/调试 |
| Host 重启 | ⚠️ schedule 能恢复；本地循环/快循环要自己重建 | 需要 supervisor |

**结论**：Pilot 的实时部分必须本地策略；LLM 是慢循环/战略层。DSH schedule 不适合当游戏帧循环；一次性秒级唤醒只适合“回合/决策点”，不适合 1–2fps。

### 4.4 输入与安全

- 前台/独占：游戏通常需要真实输入；不抢前台不可能，必须显式 `exclusive` 授权。
- 不与人共用输入；人不在或只看。
- 反作弊/ToS：合成输入可能被判定；用户自负；不提供规避。
- 覆盖层：独占全屏通常不可见；只保留桌宠状态/HUD；无边框不承诺。
- 停止：`desk_pilot.stop`、TTL、用户暂停、连续失败、游戏结束。
- 预算：动作频率/总动作/时长；不按“每回合 40 次”限制，而是按游戏 cadence 单独配置。

## 5. 对原设计的影响

1. **Assist/Worker**：`desk_state` 按需；不注入；Worker 用 DSH schedule 事件/60s 唤醒。原 OODA 设计保留。
2. **Pilot**：新增 `desk_pilot` profile；不适用“LLM 主动查”；循环推帧；本地快策略 + LLM 慢决策；`exclusive` 授权；覆盖层可能不可见。
3. **工具面**：Assist/Worker 用 `desk_state`/`desk_look`/`desk_act`；Pilot 用 `desk_pilot` + 本地策略，不把 `desk_state` 塞进帧循环。
4. **观察**：Assist/Worker 是 pull；Pilot 是 push。两者共用 gui-kit 的 frames/observe/act，不共用触发模型。
5. **覆盖层**：Assist/Worker 正常；Pilot 全屏可能不可见，只保留桌宠状态。

## 6. 分期

- **P1 Assist**：按需 `desk_state`/`desk_look`/`desk_act`；屏幕/白名单/候选；覆盖层；无自动唤醒。
- **P2 Worker**：DeskWorker + DSH schedule（一次性秒级 + 60s 兜底）；任务队列/claim/预算；工作台任务面板。
- **P3 Pilot**：`desk_pilot` 快循环 + 本地策略；慢循环 LLM 决策点；exclusive/前台；反作弊边界；覆盖层不可见时的桌宠状态。
- P3 的“真·实时 LLM”不做；只做本地快策略 + 慢 LLM。

## 7. 未决问题

1. Pilot 本地策略的形态：JS 脚本/状态机/小模型；如何注册、热更新、审计。
2. 慢循环 LLM 的调用频率/预算；关键帧如何选（变化检测/固定间隔/局面分数）。
3. `desk_pilot` 是否复用 gui-kit `frames`（1–2fps 够不够）还是需要更高帧率；驱动截图延迟实测。
4. 独占全屏的输入/截图/覆盖层；无边框窗口建议。
5. 游戏结束/失败/反作弊的停止与责任边界。
6. Pilot 与 Worker 的边界：长决策 RTS 是否可以直接用 Worker（60s 唤醒）而不是 Pilot。
