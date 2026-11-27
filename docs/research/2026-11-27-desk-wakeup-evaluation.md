# 长时任务的 LLM 唤醒与保活：DSH 能力评估

- 日期：2026-11-27
- 状态：评估，未实现
- 关联：
  - `docs/superpowers/specs/2026-11-27-desk-ooda-design.md`
  - `docs/superpowers/specs/2026-11-27-desk-overlay-design.md`

## 1. 问题

桌宠要长期观察桌面、推进多个任务，不能只靠“用户说话 → 一轮 → 结束”。需要回答：

1. DSH 能不能在没人说话时**定时唤醒 LLM**？
2. 能不能**保活/轮询**一个长任务？
3. 如果不能，替代方案是什么？
4. 是否还需要每回合注入 `desk_state`，还是让 LLM 主动查？

## 2. 已核实的 DSH 能力

来源：`/opt/dsh-x64/node_modules/@deepseek-ai/dsh-schedule`（`0.2.1-rc.5`）README、类型定义，以及 `src/dsh-fish/lib/remind.js` 的实际用法。

### 2.1 调度服务

- 包：`@deepseek-ai/dsh-schedule`；模型工具：`schedule_create` / `schedule_list` / `schedule_update` / `schedule_delete`（`@deepseek-ai/dsh-tool-schedule`）。
- 插件可直接用 `ctx.get('schedule')` 调用；现有 `remind.js` 就是这么用的：
  ```js
  sch.create(session, { title, prompt, after_seconds: minutes * 60 })
  ```
- 规则类型：
  - **一次性** `after_seconds`：正的安全整数秒（`remind` 包装为分钟，但服务本身支持秒）。
  - **固定间隔** `every_seconds`：安全整数，**最小 60 秒**，从创建时刻对齐。
  - **每日 / 每周 / cron**：cron 是五段 Vixie，**最小 1 分钟**；不支持秒级。
- 投递：到点作为 **user-role follow-up 消息**进入**原会话**；`followup()` 追加到 Session inbox，成功后写 `deliveryHistory`。
- 持久化：Host 重启后任务仍在；到点会**恢复冷会话**再投递；每个重复任务只补最近一次漏掉的 occurrence。
- 绑定：任务绑定创建时的 Session；不能暂停；删除即停；跨会话转发不支持。
- 限制：
  - **Host 必须在运行**；失败恢复/入队/持久化不会自动重试，依赖下一次管理操作/唤醒/重启。
  - 活跃提醒会让 Session **不允许归档**，直到停止/删除。
  - 固定间隔 <60s、cron 秒级都不支持。
  - 投递回执只证明进了 inbox，不证明模型执行完。

### 2.2 其他保活方式

| 方式 | 能力 | 局限 |
| --- | --- | --- |
| 单轮内循环调工具（LLM 自己反复 `desk_watch`/`desk_state`） | 一轮内可连续 OODA | 轮次时长/上下文/费用有上限；用户侧看起来“一直在跑”；不适合数小时 |
| `dsh-schedule` 一次性/固定间隔 | 真正的空闲唤醒；durable | 固定间隔 ≥60s；一次性可秒级但每次写一行 durable 任务；Host 必须运行 |
| 子会话/worker（`work-backend` subagents） | 独立上下文、可长时间跑一个 prompt | 仍是“跑完一轮”；长循环仍要调度器唤醒 |
| 工作台/桌宠客户端定时 `/say` | 简单 | 非 durable、依赖客户端、不是 DSH 能力；不推荐作为主路径 |

**结论**：DSH **支持定时唤醒 LLM**，durable、会话绑定、冷恢复；但**没有秒级固定轮询**。长任务应做“事件驱动的一次性唤醒 + 60s 兜底 watchdog”，而不是每秒叫模型。

## 3. 对 Desk 设计的影响

### 3.1 不做每回合注入

- `desk_state` 改成**按需工具**：LLM 想看时自己调；不再每回合注入 provider。
- 注入只在两种情况下保留（可选、默认关）：
  - 用户刚打开托管的第一轮，给一次“托管已开、可以 desk_state”的短提示；
  - 任务被唤醒时，schedule 的 prompt 里带一行极简状态（不是完整 desk_state）。
- 这样避免每轮都塞窗口列表，也符合“LLM 主动查看”。

### 3.2 长任务保活：DeskWorker + DSH schedule

```text
DeskWorker（dsh-fish 进程内）
  ├─ 每 0.5–1s 观察：gui-kit frames/visual（窗口、claim、候选、变化）
  ├─ 维护任务状态：当前步骤、上次动作、阻塞原因、预算
  ├─ 触发条件：
  │   ├─ 目标窗口变化/新候选/动作失败 → 事件
  │   ├─ 任务步骤完成/需要决策 → 事件
  │   └─ 60s 兜底 watchdog
  ├─ 触发时：schedule.create(session, { prompt: "desk tick: <极简状态>", after_seconds: 1 })
  └─ 同一时间最多一个 pending wake；合并/去抖
```

- LLM 被唤醒后：
  1. 调 `desk_state` / `desk_look` / `desk_watch` 主动看；
  2. 决定并 `desk_act` / `desk_claim` / `desk_dismiss` / 问用户；
  3. 返回；DeskWorker 继续观察，下一次事件再唤醒。
- **不注入完整桌面状态**；唤醒 prompt 只带一行“为什么叫醒你”（事件/看门狗），细节由 LLM 自己查。
- 唤醒频率：
  - 事件唤醒：`after_seconds: 1`（一次性）；同一会话同一时刻最多一个 pending；事件合并。
  - 兜底：`every_seconds: 60` 或一次性 60s 链；固定间隔最小 60s。
  - 不用秒级固定轮询；1–2fps 的帧流由插件/gui-kit 本地消费，模型只在变化/决策点醒。
- 费用/预算：
  - 每个任务 `maxWakesPerHour`（例如 20）、`maxWakesPerTask`；
  - 连续无变化不唤醒；同一事件去抖（例如 2s 窗口）；
  - 任务结束/暂停/停托管：删除 schedule 任务，避免继续唤醒。
- 会话与归档：
  - 任务绑定原 desk 会话；活跃 schedule 会阻止归档，任务结束必须删除；
  - 不支持“每次新会话”；P2 不做跨会话转发；
  - Host 重启后 due 任务会恢复冷会话；DeskWorker 启动时重建/校正。
- 失败：
  - Host 不在/投递失败不会自动重试；DeskWorker 在下一次管理操作/重启时补；
  - 唤醒后 LLM 不调用工具/不产出：DeskWorker 记录一次空转，连续 K 次降频/停任务。
- 子会话：DeskWorker 可跑在独立的 durable worker 会话（有自己的 schedule），但 P2 先用原会话，避免多会话/多身体。

### 3.3 与“多任务”的关系

- 多任务 = 多个 DeskTask，各自绑定窗口/claim；
- DeskWorker 统一观察，按优先级选“现在该叫醒哪个任务”；
- 唤醒 prompt 只说“任务 2 需要你：窗口变了/动作失败/步骤完成”，LLM 自己 `desk_state` 看全貌；
- 同一窗口不并发输入；不同任务可轮流看，输入按 claim 串行。

## 4. 推荐

1. **去掉每回合 desk_state 注入**；`desk_state` 按需。
2. **P2 用 DSH schedule**：一次性秒级事件唤醒 + 60s 兜底；固定间隔 ≥60s。
3. DeskWorker 在插件侧持续观察（0.5–1s），模型只在高价值点醒；预算/去抖/合并。
4. 任务结束/暂停/停托管/归档前删除 schedule，避免幽灵唤醒。
5. P1 不做自动唤醒；P1 只有按需 `desk_state` + 用户/任务触发的工具调用。

## 5. 风险与未验证

- `after_seconds` 的实际最小延迟/定时器粒度未实测；1s 可能实际 1–2s。
- 同会话高频一次性 schedule 的 durable 写成本/行数；需要合并，避免每 tick 一行。
- Host 重启/冷会话恢复的实际行为；P2 真机验收要覆盖。
- 会话归档被活跃提醒阻止；任务结束时必须清理。
- 唤醒后模型执行失败/不响应：需要空转计数/降频/停任务。
- schedule 的 prompt 是 user-role，可能被她当成“用户说话”；需要明确 framing（`desk tick`/系统提示），避免污染对话。
