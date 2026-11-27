# Desk Profiles Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把宿主 CUA 从 5 个底层工具升级为 Assist / Worker / Pilot 三档桌面 profile，共用 DeskState/Target/Display/Candidate/Claim 底座。

**Architecture:** gui-kit 继续做能力层（observe/act/frames/claims/visual）；dsh-fish 增加 Desk 层（profile、desk_* 工具、DeskWorker、Pilot loop）；workbench 做 profile/屏幕/白名单/候选/任务 UI；桌宠做覆盖窗与状态。

**Tech Stack:** Node 20+ ESM（gui-kit/dsh-fish 零依赖）、Electron + React + TS（桌宠）、Node `node:test`。

**Spec:** `docs/superpowers/specs/2026-11-27-desk-profiles-design.md`

**关联：** `2026-11-27-desk-ooda-design.md`、`2026-11-27-desk-overlay-design.md`、`2026-11-27-desk-wakeup-evaluation.md`、`2026-11-27-desk-scenario-profiles.md`

## Global Constraints

- `src/gui-kit` 与 `src/dsh-fish` 的 `dependencies`/`peerDependencies`/`devDependencies` 保持 `{}`。
- **不注册常驻 desk-state provider、不每回合注入**；`desk_state` 按需。
- 租约是上限：profile/display/apps/detail/input 不能放大；denied 候选不能 claim。
- Assist/Worker 后台；Pilot 前台/独占，显式确认；不与人共用输入。
- Claim：同一窗口一个 input；等锁后二次校验租约；撤销/过期失效。
- DSH schedule：一次性 `after_seconds` 秒级；固定间隔 `every_seconds` ≥60s；会话绑定；Host 必须运行；停止时删除。
- Pilot 不做每帧 LLM；本地快策略 + 决策点慢 LLM；不验收实时 RTS/动作游戏。
- 覆盖层 click-through、noactivate、不移动真实鼠标、不截屏上传。
- 每个任务结束提交；提交信息 `feat(desk): …` / `feat(worker): …` / `feat(pilot): …`。

## Review Focus

- Assist 是否真的不注入、无 load；`desk_state` 只在调用时返回。
- Worker 唤醒是否合并/去抖/有预算；停止/过期/归档是否删除 schedule；连续空转是否降频。
- Pilot 是否每帧只跑本地策略、只在决策点叫 LLM；超时/过期 submit 是否失败关闭。
- Display/DPI/窗口移动：托管屏边界、目标裁剪、换屏。
- Candidate：denied 不可 claim；用户加白名单后 allowed；移出托管屏释放 claim。
- 覆盖层：点击穿透/不抢焦点；桌宠退出/停托管清理。
- 切换 profile：停旧（schedule/loop/claim/overlay）再开新；不热切换。

---

## Phase 0：共享底座

### Task 1: gui-kit visual store 与 `/control/visual`

**Files:** `src/gui-kit/lib/visual.js`（new）、`lib/service.js`、`lib/server.js`、`test/visual.test.mjs`、`test/server.test.mjs`

**Interfaces:**
- `createVisualStore({ now, ttl })` → `{ observe({leaseId,target,app,title,bounds,detail,mode}), action({leaseId,target,action,point,at}), candidate({leaseId,target,...}), dismiss(windowId), snapshot({display}), sweep() }`
- `service.visual()` → `{ targets, lastAction, candidates, leases }`
- `GET /control/visual`（`X-Control-Token`）

- [ ] **Step 1: failing test**：observe 一个 target 后 `snapshot()` 含 target/lastAction；`sweep()` 后过期消失；candidate 保留 status。
- [ ] **Step 2: run** `cd src/gui-kit && node --test test/visual.test.mjs` → FAIL。
- [ ] **Step 3: implement** TTL：observe 30s、input 随 claim、blocked 15s、lastAction 5s；candidate 60s。
- [ ] **Step 4: wire** service/server；test `/control/visual` 401 without token。
- [ ] **Step 5: run** tests → PASS；commit `feat(desk): add gui-kit visual store`。

### Task 2: gui-kit 持久 claim 与候选 dismiss

**Files:** `lib/claims.js`、`lib/capabilities.js`、`test/claims.test.mjs`、`test/service.test.mjs`

**Interfaces:**
- `claims.claim({leaseId,target,mode:'observe'|'input'})` → `{ok, claim}`；`release(leaseId,target)`
- capabilities `targets.claim` / `targets.release` / `targets.dismiss`

- [ ] **Step 1: failing test**：lease A input claim 后 lease B input → `TARGET_BUSY`；observe claim 不阻塞；release 后可 claim；lease end 释放。
- [ ] **Step 2: run/implement/run** 同上。
- [ ] **Step 3: commit** `feat(desk): add persistent claims and candidate dismiss`。

### Task 3: dsh-fish 显示器枚举

**Files:** `src/dsh-fish/lib/displays.js`（new）、`test/displays.test.mjs`、`lib/observe.js`

**Interfaces:**
- `listDisplays({ exec, now, ttlMs })` → `[{id,name,primary,bounds,workArea,scaleFactor}]`
- `GET /host-cua/displays` → `{ok,displays}`

- [ ] **Step 1: failing test**：注入 PowerShell JSON（AllScreens）→ 解析 DeviceName/Bounds/Primary；缓存 5s。
- [ ] **Step 2: implement** `Add-Type -AssemblyName System.Windows.Forms` + `SetProcessDpiAwarenessContext(-4)`；`DeviceName` 作 id。
- [ ] **Step 3: route/test/commit** `feat(desk): enumerate displays`。

### Task 4: dsh-fish DeskState 与目标解析

**Files:** `lib/desk-state.js`（new）、`lib/desk-targets.js`（new）、`test/desk-state.test.mjs`、`test/desk-targets.test.mjs`

**Interfaces:**
- `buildDeskState({ hostCua, visual, displays, screen, tasks })`
- `resolveTarget({ visual, target, app, title, frontmost })` → `{target}|{code:'TARGET_AMBIGUOUS',choices}`

- [ ] **Step 1: failing test**：按 frontmost/app/title/windowId 解析；多匹配 ambiguous；display 50% 过滤；denied 标题隐藏。
- [ ] **Step 2: implement/run/commit** `feat(desk): build desk state and target resolution`。

### Task 5: dsh-fish `desk_*` 工具与状态

**Files:** `lib/desk-tools.js`（new）、`lib/host-cua.js`、`lib/index.js`、`test/desk-tools.test.mjs`、`test/host-cua.test.mjs`

**Interfaces:**
- 工具：`desk_state`、`desk_look`、`desk_watch`、`desk_act`、`desk_open`、`desk_place`、`desk_displays`、`desk_claim`、`desk_dismiss`
- `desk_act` 自动 capture（x/y 无 captureId 先 desk_look）；after/evidence；错误码照实。
- `host-cua/status` 增加 `profile/session/display/candidates/targets`；`pet/state.hostCua` 增加 `profile/session/target`。

- [ ] **Step 1: failing test**：托管后 `desk_state` 返回；`desk_look {frontmost}` 成功；`desk_act {app,type}` 转向 act.type；`off` 后 `HOST_CUA_OFF`；无 `load group`。
- [ ] **Step 2–5: implement/run/commit** `feat(desk): add high-level desk tools`。

### Task 6: 8788 BFF 路由

**Files:** `workbench/fish/routes.mjs`、`workbench/test/routes.test.mjs`

- [ ] **Step 1: failing test**：`host-cua/visual`、`host-cua/displays` GET P1；`host-cua/policy` POST P2（后）先在白名单。
- [ ] **Step 2–4: implement/run/commit** `feat(workbench): expose desk routes`。

### Task 7: 工作台 profile/屏幕/白名单/候选/当前托管

**Files:** `workbench/assets/pages/pet.js`、`workbench/test/pages.test.mjs`

- [ ] **Step 1: failing test**：源含 profile 选择、`host-cua/displays`、白名单编辑、候选、当前托管、`desk_*` 提示。
- [ ] **Step 2–4: implement/run/commit** `feat(workbench): desk profile and scope UI`。

### Task 8: 覆盖窗控制器与窗口

**Files:** `desktop-pet/electron/overlay.ts`（new）、`electron/main.ts`、`electron/settings.ts`、`test/overlay-controller.test.ts`

- [ ] **Step 1: failing test**：mode on → 创建托管屏窗口；off → 销毁；display 变化重建；poll 100ms；失败退避。
- [ ] **Step 2–4: implement/run/commit** `feat(pet): add desk overlay controller`。

### Task 9: 覆盖窗几何与渲染

**Files:** `electron/overlay-geometry.ts`、`electron/overlay-preload.ts`、`renderer/overlay.html`、`renderer/overlay.ts`、`renderer/overlay.css`、`vite.config.ts`、`test/overlay-geometry.test.ts`

- [ ] **Step 1: failing test**：物理→DIP、每屏裁剪、候选/目标模式、标签隐藏。
- [ ] **Step 2–4: implement/run/commit** `feat(pet): render desk borders and candidates`。

### Task 10: 覆盖层生命周期/开关/验收

**Files:** `electron/main.ts`、`electron/overlay.ts`、`test/overlay-controller.test.ts`、`scripts/desk-acceptance/README.md`

- [ ] **Step 1: failing test**：托盘开关、quit 清理、visual 断掉隐藏、off 清理。
- [ ] **Step 2–4: implement/manual acceptance/commit** `feat(pet): finish desk overlay lifecycle`。

## Phase 1：Assist

### Task 11: Assist profile 与工作台开关

**Files:** `src/dsh-fish/lib/host-cua.js`、`lib/desk-tools.js`、`workbench/assets/pages/pet.js`、tests.

- [ ] **Step 1: failing test**：profile=assist 创建 managed 租约；`desk_state.profile==='assist'`；无 wake/worker；工作台开始/停止。
- [ ] **Step 2–4: implement/run/commit** `feat(desk): add assist profile`。

### Task 12: Assist 验收

**Files:** `scripts/desk-acceptance/run.mjs`、`README.md`、`src/dsh-fish/test/desk-assist.test.mjs`

- [ ] **验收**：按前台/app/title 看/动；候选 claim/dismiss；denied 不可 claim；off fail closed；覆盖层跟随；无注入。
- [ ] **commit** `test(desk): assist acceptance`。

## Phase 2：Worker

### Task 13: 任务模型与存储

**Files:** `src/dsh-fish/lib/desk-tasks.js`（new）、`test/desk-tasks.test.mjs`

- [ ] **Interfaces:** `createTaskStore({root,now})` → `{create,list,get,update,claim,release,stop}`；状态机 queued/active/waiting/blocked/done；窗口唯一 active。
- [ ] **TDD/commit** `feat(worker): add desk task store`。

### Task 14: DeskWorker 观察与事件

**Files:** `lib/desk-worker.js`（new）、`test/desk-worker.test.mjs`

- [ ] **Interfaces:** `createDeskWorker({visual, tasks, now, scheduleWake})`；0.5–1s 观察；事件：target change/candidate/action fail/step done；2s 去抖。
- [ ] **TDD/commit** `feat(worker): add desk worker observation`。

### Task 15: DSH schedule 唤醒、看门狗、预算

**Files:** `lib/desk-worker.js`、`test/desk-worker-schedule.test.mjs`

- [ ] 一次性 `after_seconds:1`；同会话最多一个 pending；`every_seconds:60` 看门狗；`maxWakesPerHour`；停止删 schedule。
- [ ] **TDD/commit** `feat(worker): schedule desk wakes and watchdog`。

### Task 16: `desk_task` 工具

**Files:** `lib/desk-tools.js`、`test/desk-task-tools.test.mjs`

- [ ] create/list/update/claim/start/pause/stop；claim 绑定窗口；同窗口 `TASK_BUSY`。
- [ ] **TDD/commit** `feat(worker): add desk_task tools`。

### Task 17: 工作台任务面板

**Files:** `workbench/assets/pages/pet.js`、`test/pages.test.mjs`

- [ ] 任务列表/新建/暂停/停止/唤醒计数/证据；profile=worker。
- [ ] **TDD/commit** `feat(workbench): add worker task panel`。

### Task 18: Worker 验收

**Files:** `scripts/desk-acceptance/worker.mjs`、`test/desk-worker-acceptance.test.mjs`

- [ ] 两个任务/两个窗口；事件唤醒；60s 看门狗；同窗口不并发；停止清 schedule；Host 重启恢复（模拟）。
- [ ] **commit** `test(worker): acceptance`。

## Phase 3：Pilot（自走棋/回合制/长决策）

### Task 19: Pilot 状态与循环

**Files:** `lib/desk-pilot.js`（new）、`test/desk-pilot.test.mjs`

- [ ] **Interfaces:** `createPilot({frames, act, now, scheduleWake, strategy})`；state idle/running/waiting/paused/stopped；cadence 500–1000ms；decisionWhen round/turn/change/interval；maxDecisions/maxDuration。
- [ ] **TDD/commit** `feat(pilot): add pilot loop and state`。

### Task 20: 本地策略 API

**Files:** `lib/desk-pilot.js`、`test/desk-pilot-local.test.mjs`

- [ ] `strategy({frame,state,tick}) -> actions`；本地策略不调 LLM；动作走 act；失败记录；maxTicks。
- [ ] **TDD/commit** `feat(pilot): add local strategy runner`。

### Task 21: LLM 决策点与 `desk_pilot` submit

**Files:** `lib/desk-pilot.js`、`lib/desk-tools.js`、`test/desk-pilot-llm.test.mjs`

- [ ] 决策点 → 一次性 schedule `after_seconds:1`；`desk_pilot status` 返回 frame/pending；`submit` 接受/过期拒绝；超时 fallback。
- [ ] **TDD/commit** `feat(pilot): add LLM decision points`。

### Task 22: Pilot 授权/前台/独占

**Files:** `lib/host-cua.js`、`lib/desk-pilot.js`、`test/desk-pilot-auth.test.mjs`

- [ ] profile=pilot + exclusive 租约；前台输入；非 exclusive `MODE_DENIED`；启动确认文案；停止释放。
- [ ] **TDD/commit** `feat(pilot): add exclusive pilot authorization`。

### Task 23: 工作台 Pilot 面板

**Files:** `workbench/assets/pages/pet.js`、`test/pages.test.mjs`

- [ ] 目标/模式/节奏/最大决策/启停/状态/帧；反作弊提示；独占全屏覆盖层不可见提示。
- [ ] **TDD/commit** `feat(workbench): add pilot panel`。

### Task 24: 桌宠/覆盖层 Pilot 状态

**Files:** `desktop-pet/renderer/App.tsx`、`electron/main.ts`、`renderer/overlay.ts`、`test/*`

- [ ] 桌宠徽标 `Pilot · 回合 N · 决策中`；窗口化时边框；全屏无覆盖层。
- [ ] **TDD/commit** `feat(pet): show pilot status`。

### Task 25: Pilot 验收（自走棋/回合制）

**Files:** `scripts/desk-acceptance/pilot.mjs`、`README.md`、`test/desk-pilot-acceptance.test.mjs`

- [ ] 假回合游戏：本地策略跑 N 回合；LLM 决策点 submit/超时；停止/预算；真机窗口化自走棋手动验收。
- [ ] **commit** `test(pilot): acceptance`。

## 执行顺序

1. Phase 0（共享底座 + 覆盖层）→ 2. Assist → 3. Worker → 4. Pilot。
2. 每阶段结束跑 `gui-kit` + `dsh-fish` + `workbench` + `desktop-pet` 测试，并做一次真机验收。
3. Pilot 只做慢节奏；实时 RTS 另开设计。
