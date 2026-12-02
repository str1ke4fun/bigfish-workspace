# 微信无障碍树健壮性设计

- 日期：2026-11-24
- 状态：设计待评审
- 范围：`src/dsh-wx` 的树读取、健康判定、导航、滚动、恢复、观测与测试
- 关联：`src/dsh-wx/lib/{tree,index,directory,send-gate,capture-run,wx.sh,wx-elements.mjs}`；`src/dsh-wx/AGENTS.md` 的零依赖/测试约定

## 0. 摘要

微信的无障碍树不是"要么好、要么坏"，而是经常处于**截断、过期、只读了一页、名字被截断**的状态。
现有代码有 `treeHealth`、`treeAction`、OCR 回退、像素对账等局部防线，但消费者普遍假设
`parsed.ok` 等于"可以信"，于是出现误拒、误点、把树滚坏后再也读不回来。

本次审计确认了一个**高杠杆根因**：`wx-elements.mjs` 调用 cua-driver 时没有传 `timeoutMs`，
继承默认 **1000 ms**；冷遍历/目录扫描后一次读取经常超过 1 秒，cua-driver 返回
`truncated=true, truncationReason=timeout`，会话列表（`Chats`）整个缺失。
现场复测：1000 ms → 56 元素、无 `Chats`；3000/8000 ms → 78 元素、15 个会话行、完整。

因此设计顺序是：**先把读层修对并让"截断"可见，再修导航与自伤，最后才考虑受控重启和搜索导航。**

## 1. 审计证据

### 1.1 代码审计（13 个缺口，摘录）

- `lib/tree.js:118-134`：导航只做 `sameName` 精确匹配当前可见行；目标滚出视口或显示为截断名就判 `missing`。
- `lib/index.js:1148,1362,1453,1516`：发送/表情路径只拒绝 `!parsed.ok`，不要求 `source==='tree'`、`currentVerified` 或树完整。
- `lib/ocr.js:65-90`：OCR 快照的 `ok=true`、`current=''`，却可能被当成可导航快照。
- `lib/directory.js:486-505`：滚动扫描每页只检查 `parsed.ok`，不检查 `treeHealth`；树冻结时同一页会被当成"到底"，`complete:true`。
- `lib/index.js:1809-1837`：扫描后无条件 `fresh.reset`，抹掉自己滚动造成的落后证据；不验证侧栏回到顶部。
- `lib/index.js:2287-2297`：nudge 取 `parsed.chats[2]` 的坐标滚动；实测 8 次 0 成功，且可能滚消息区/弹窗。
- `lib/index.js:2614-2645, 2895-2908`：`wx_click`/`wx_key` 在 stale/OCR/partial 时仍可执行；只有警告。
- `lib/tree.js:87-101`：`treeHealth` 只看 `chats===0`；截断但有少量行、或只读了一页，都算 `ok`。
- `lib/wx-elements.mjs:45-47`：`getWindowState` 未传 `timeoutMs`/`maxElements`；默认 1000 ms / 250。
- `lib/wx.sh`：`tree` 输出 `head -c 200000`；clickables 60 条、消息 12 条、预览 80 字等上限都可静默截断。
- 测试缺少 partial/stale/truncated/scrolled/scroll-broken 的端到端 fixture。

### 1.2 运行证据（2026-11-24 16:06–16:45，约 39 分钟）

| 指标 | 数量 | 备注 |
|---|---|---|
| `partial` 告警 | 16 | 短的 11–28 秒；最长连续 368 秒 |
| stale | 1 | 持续 558 秒，靠树内容变化恢复 |
| nudge | 8 | 0 成功 |
| 采集暂停 | 74 | tree-partial 30、stale 15、pending-hits 20 等 |
| 目录扫描 | 2 | 两次扫描后约 59 秒都进入 partial |
| tree restart | 0 | 观察窗内没有；历史仅 2026-11-04 的 5 次 init/down |
| 当前状态 | ok | 78 元素、9 会话 |

**日志保留是硬伤**：`dsh-web.service` 每次启动 `cp dsh-web.log dsh-web.prev.log; truncate dsh-web.log`，
只保留两份，且 `health.json` 每次轮询覆盖。历史 partial 频率无法重建，必须先补持久化观测。

### 1.3 环境

- WeChat **4.1.13.26**，实际是 **Chromium/CEF 栈**，仓库里"Qt 无障碍桥"的注释可能过时。
- cua-driver **0.38.0**；最新 0.61.2。0.38 的 `getWindowState` 支持 `timeoutMs`、`maxElements`、
  `truncated`/`truncationReason`/`elementsComplete`；上游 issue #4356（冷遍历 1 秒截断）仍开。
- AT-SPI bus/socket 健康；`wechat-fish` 有 bus-before-WeChat 与 env drop-in；`QT_ACCESSIBILITY=1` 等已设。
- Xvfb :99，1440×900；WeChat 夜间会被有意停止，观测窗口偏白天。

## 2. 根因分层

1. **读层截断（主导）**：默认 1000 ms 遍历超时；目录扫描/冷启动/大列表时返回截断树，`Chats` 缺失。
   `treeHealth` 把它归为 `partial`，但代码无法区分"桥没连上"和"这次没读完"。
2. **导航假设（用户可见）**：只搜当前可见行、精确名字、不滚动/不搜索；截断名与目录全名对不上。
3. **自伤**：扫描/nudge/采集滚动后不复核健康；树冻结时把重复页当"到底"；扫描后重置 freshness。
4. **来源混淆**：OCR 快照的 `ok=true/current=''` 被发送路径接受；stale 时 click/key 仍可执行。
5. **错误语义**：截断/不可见/真缺失都落 `WX_CHAT_NOT_FOUND`，模型理解成"名单拒绝"。
6. **观测缺失**：状态迁移、OCR 回退、nudge、扫描、读取延迟都不落持久记录；日志随重启丢失。

## 3. 目标与非目标

### 目标

- 截断树能被识别、重试并显式上报，不再伪装成 `partial/ok`。
- 导航在"树完整但目标不在当前页"时能有限度地找；找不到时给出可重试/可行动的提示。
- 任何点击/按键/滚动前都验证来源、完整性和新鲜度；不把 OCR 当导航依据。
- 扫描/nudge/采集滚动不再制造或掩盖树损坏。
- 持久化观测，能回答"partial 多频繁、多久、什么触发、是否恢复"。
- 所有改动可在零依赖、`node --test` 下验证。

### 非目标

- 不追求消除微信 CEF/AT-SPI 的桥问题；只做可观测、可降级、可恢复。
- 不在 P0 引入自动重启微信、搜索式导航或 cua-driver 升级；这些放 P1/P2。
- 不改变发送闸的名单/频率语义，不放宽任何允许发送的会话。
- 不自动登录微信。

## 4. 分阶段设计

### P0-A：读层加固（最高优先级，先做）

**改动**

1. `lib/wx-elements.mjs`
   - `timeoutMs` 默认 5000（可用 `WX_TREE_TIMEOUT_MS` 覆盖）；若 `truncated`，自动用 8000 ms 重试一次。
   - `maxElements` 默认 4000（可用 `WX_TREE_MAX_ELEMENTS` 覆盖）。
   - 头部增加机器可读字段：
     `完整=${elementsComplete ? '是' : '否'} 截断=${truncated ? truncationReason : '无'} 元素=${els.length}`
   - 不要因为截断而丢弃已有内容；输出仍可解析，但必须带完整度标记。
2. `lib/tree.js`
   - `parseTree` 解析完整度头，返回 `complete`、`truncated`、`truncationReason`。
   - `treeHealth`：`truncated` 或 `elementsComplete=false` 一律 `ok:false`，新增 `reason: 'truncated'|'timeout'|'empty'|'down'|'login'`。
   - 保留 `status` 兼容旧消费者；新增 `complete` 字段。
3. `lib/index.js` 的 `look()`
   - 侧栏为空/截断时先重读一次（现有 350 ms 逻辑扩展为"截断也重试"）；仍不完整再 OCR。
   - 返回 `s.tree.complete`，供导航/扫描/采集/点击判断。

**为什么先做**：现场复测 1000 ms → 无 `Chats`、3000 ms → 完整；这是最便宜、最可能消除大部分 `partial` 的改动。

**测试**：截断头 fixture；`treeHealth` 完整度；`parseTree` 兼容旧头；`look()` 重试路径。

### P0-B：导航与来源安全

1. **名字对账**：`look()` 对树行也应用 `reconcileChatName`（只认唯一前缀，撞名不猜），与 OCR 路径一致。
2. **`planChatNavigation` 扩展**：
   - `current` / `navigate` / `not-visible`（树完整但目标不在当前页）/ `truncated`（树不完整）/ `missing`（完整且确认没有）。
   - `not-visible` 只由"树完整 + 列表非空 + 名字对账后仍无"触发。
3. **发送/表情导航兜底（P0 只做有限滚动）**：
   - `not-visible` 时，在树完整、无草稿、无发送中时向上滚一页（5 格）+ 重读 + 重规划；最多 2 页。
   - 仍找不到 → `WX_CHAT_NOT_VISIBLE`，模型文案"侧栏里没看到这个会话"，可重试/可求助。
   - 不使用 OCR 坐标点击；搜索导航放 P2。
4. **来源/新鲜度闸**：
   - 发送/表情路径要求 `source==='tree'` 且 `currentVerified`；OCR-only 快照只能读，不能导航。
   - `wx_click`/`wx_key` 在 `fresh.stale`、`source==='ocr'` 或 `treeHealth.ok===false` 时拒绝（除非显式允许坐标调试）。
   - `captureCurrent` 只在树完整且不 stale 时写台账。
   - `scanDirectoryNow`：任一页不完整/树丢失就不 merge、不 `complete`、不 `reconcile`；扫描后验证回顶。
5. **nudge 默认关闭**：实测 0/8 成功且可能滚错区域；保留为显式调试开关，不再作为自动恢复手段。
6. **错误码**：`WX_TREE_TRUNCATED`、`WX_TREE_PARTIAL`、`WX_CHAT_NOT_VISIBLE`、`WX_CHAT_NOT_FOUND`；
   前三个可重试，最后一个才是"确认没有"。
7. **工具级小重试**：只对 `WX_TREE_TRUNCATED/WX_WINDOW_UNAVAILABLE` 在点击/打字前重试 1 次（500 ms）；
   进入输入/回车后绝不重试，避免重复发送。

**测试**：截断名、滚出视口、树完整但缺失、OCR 快照、stale 点击、扫描中途树丢失、滚动回顶失败。

### P0-C：观测与日志保留

1. 新增 `~/.dsh-wx/tree-events.jsonl`（只追加）：
   `ts,status,complete,truncated,reason,elements,chats,treeMs,source,phase,current,digest,pid,busState`。
   在状态变化、截断、OCR 回退、nudge、扫描开始/结束、发送导航决策时写入。
2. `health.json` 增加：`partialSince/partialCount/staleCount/ocrFallbackCount/lastRecovery/lastTreeMs`。
3. 修正 `look()` 与 `observeTree()` 的顺序：当前 `look()` 先更新 `treeStatus`，导致"树恢复"日志被抑制。
4. 日志保留：把 `dsh-web.service` 的 `cp+truncate` 改为**带时间戳轮转**（保留最近 N 份）或写 journald；
   需要改 systemd unit，单独评审/审批。
5. 工作台：树健康卡片（状态、完整度、最近迁移、是否可发），只读为主；恢复按钮放 P1。

### P1：受控自愈（需要用户拍板）

前提：P0-A 上线并把 `partial` 大幅压下去后，用 `tree-events.jsonl` 评估剩余真实故障。

1. **活动互锁**：把 `sendBusy` 扩展到 `wx_type`/`wx_click`/`wx_key`/搜索输入；有草稿、发送中、主机对话、
   登录页、policy 关闭时，禁止滚动/点击/重启。
2. **软恢复阶梯**：
   - 0）长超时重读（P0-A 已内置）；
   - 1）`clean` 清浮层/弹出会话窗；
   - 2）活动互锁下聚焦/点当前会话行/nudge；
   - 3）只有在 AT-SPI socket 缺失时才 `bus-start`（它不能让已运行的微信重新连接）；
   - 4）只有 `down`（元素约 1、无窗口/列表）才重启微信；`partial/truncated` 不重启。
3. **重启安全**：重启前记录 `parsed.current`；重启后等树完整，尝试点回原会话并 `sameName` 验证；
   失败就留在当前页并通知。沿用 2 次上限、45 秒冷却、90 秒确认、300 秒登录保护；登录页永不重启。
4. **策略**：`partial` 持续超过 60 秒且长超时重读仍失败，才进入软恢复；单次截断不触发。
   先在 shadow 模式记录"本来会做什么"，观察一周再启用。

### P2：结构性增强（研究/实验）

1. **搜索式导航**：侧栏搜索框存在（`SetFocus`），但 `wx-elements` 当前不输出它；搜索结果结构未知。
   先做受控实验（维护窗口、无草稿/发送、非生产群）：点搜索框→输入→树/OCR 读结果→精确点击→验证 current→清空；
   覆盖中文、标点、emoji、无结果、取消。可行后用于 `not-visible` 和目录扫描替代。
2. **树+OCR 融合**：保持树为主；OCR 只用于 staleness 复核、@ 标记、名字对账；绝不点 OCR 坐标。
   增加 OCR 覆盖率/置信度字段，用于识别"树非空但缺行"。
3. **减少滚动依赖**：搜索或目录缓存；扫描只在登录后/按需；观察 P0-A 后扫描是否仍触发截断。
4. **cua-driver 升级评估**：在 `~/cu-test2` 隔离安装 0.61.2，跑只读对比（完整性/延迟/API 兼容）；
   上游 #4874 在 0.38 之后修复，#4356 仍开（超时是主要矛盾）。
5. **文档修正**：WeChat 4.1.13.26 是 CEF 栈，更新"Qt 桥"相关注释与设计说明。
6. **工作台恢复入口**：树健康卡片 + 受控"恢复树"按钮，必须复用 P1 的互锁与阶梯，不直接暴露重启。

## 5. 接口与兼容

- `treeHealth` 保持 `status/ok`，新增 `complete/truncated/reason`；旧调用方按 `ok` 继续工作，但 P0-B 会逐步改用 `complete`。
- `parseTree` 对旧头部保持兼容：没有完整度字段时 `complete` 默认 `true`（旧输出视为完整）。
- `planChatNavigation` 新增动作，旧调用方需处理 `not-visible/truncated`；未处理时按 `missing` 兜底。
- 发送闸、名单、频率、事件流 schema 不变；只改微信适配层与错误码/文案。

## 6. 验证与发布

1. 单元测试：`cd src/dsh-wx && node --test` 全绿；新增 fixture 覆盖截断/partial/stale/truncated-name/scrolled/scroll-broken。
2. 现场只读基准：100 次 `tree` 读取，记录 `complete/truncated/elements/chats/treeMs`；目标 truncated < 1%。
3. 观察指标（24–48 小时）：partial 次数/时长、发送成功/可重试/真缺失比例、OCR 回退率、nudge/扫描触发率。
4. 回滚：`WX_TREE_TIMEOUT_MS=1000` 可恢复旧行为；P0-B 的导航/来源闸可用配置关闭。
5. 发布顺序：P0-A → 观察 → P0-B/C → 观察 → P1 shadow → 启用 → P2 实验。
6. 边界：Windows 真机与微信客户端版本差异不在本设计验证范围；所有实测以当前 WSL/8710 为准。

## 7. 待用户决定

1. 是否接受 P1 的"受控重启微信"策略（带草稿/发送/主机/登录互锁，shadow 一周后再启用）。
2. 是否允许修改 `dsh-web.service` 的日志轮转（带时间戳、保留 N 份）。
3. 是否立即关闭 nudge（0/8 成功，且会造成滚动副作用）。
4. P2 搜索导航实验需要一个维护窗口；是否安排。
