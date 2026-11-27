# 桌宠 Electron 覆盖窗：托管边框与焦点可视化（详细设计）

- 日期：2026-11-27
- 状态：待批准；未改产品代码
- 决策：**走 Electron 覆盖窗**，P1 不引入原生 helper；DWM 1px 边框只作为兜底
- 关联：
  - `docs/superpowers/specs/2026-11-27-desk-ooda-design.md`
  - `docs/research/2026-11-27-desk-visualization-options.md`
  - `desktop-pet/electron/window.ts`（桌宠已有的透明/置顶/穿透模式）

## 1. 目标

托管开启后，用户能在桌面上直接看到：

1. 哪个窗口正在被托管：黄色实线（可输入）/ 黄色虚线（只看）/ 红色（阻塞）。
2. 她正在操作哪里：动作点上的虚拟焦点（光环/小光标/波纹）+ 动作标签。
3. 当前会话和剩余时间：主屏顶部一条很轻的 HUD（`托管中 · home · 12:34`）。
4. 她能看见的这些提示**不抢焦点、不拦点击、不移动真实鼠标**。

## 2. 非目标

- 不替代 OBS/直播；不做系统级录屏提示。
- 不修改目标窗口样式（不用 `SetWindowLong`/DWM 边框染色做主线）。
- 不改变托管授权/输入策略；覆盖层只是视觉。
- P1 不做多任务分色、不做原生 helper、不做屏幕流录制。
- 不保证独占全屏游戏上可见（明确记录为边界）。

## 3. 视觉语义

| 状态 | 边框 | 标签 | 说明 |
| --- | --- | --- | --- |
| 托管屏边界 | 细黄线/四角括号 | 屏名 + `托管中` | 用户选中的屏幕；即使没有窗口也显示 |
| 输入托管 | 黄色实线，3px，8px 外发光 | `Code.exe「server.mjs」· 任务 2` | 有 lease + claim + `input:allow` |
| 只读观察 | 黄色虚线，3px | 同上 + `只看` | 最近 `desk_look`/`desk_watch`；N 秒后淡出 |
| 候选（可接管） | 蓝色虚线，2px | `新窗口：notepad.exe「...」` | 在托管屏、白名单允许、未被 claim；等 LLM 决定 |
| 候选（不在白名单） | 灰红虚线，2px | `新窗口：weixin.exe（不在白名单）` | 标题隐藏；只能由用户加入白名单 |
| 阻塞/失败 | 红色实线 | `需要你：窗口最小化 / 无权限` | 最近动作失败或需要人工 |
| 空闲 | 无 | 无 | 没有托管目标时只保留屏幕边界/HUD |
| HUD | 托管屏顶部居中 | `托管中 · home · 12:34` | 只在 managed 时显示 |

- 颜色：`#FFC400`（黄）、`#3B9EFF`（候选蓝）、`#FF4D4F`（红/阻塞）、`#8C8C8C`（不在白名单）；深色/浅色主题都保证对比度。
- 标签：圆角 pill，深色半透明底，白字；最长 60 字符，标题超长省略。
- `structure`/`none` 的目标标题由后端返回 `[标题已隐藏]`，覆盖层不自行补全；候选 denied 时只用 app 名。
- 观察虚线在 `observeFadeMs`（8000ms）后淡出；输入/claim 边框一直显示，直到 claim 释放或托管停止。
- 覆盖层只画**托管屏**：其他屏上的窗口不画边框；用户换屏后整组边框迁移。
- 候选只提示，不自动变实线；LLM `desk_claim` 后才变黄实线，`desk_dismiss`/TTL 后消失。

## 4. 体系与数据流

```text
gui-kit 8791
  ├─ observe/act 记录 recentTargets + lastAction（内存，TTL）
  └─ GET /control/visual（控制 token）
        ▼
dsh-fish 8710
  ├─ DeskSession（sessionId/title、租约、backend）
  ├─ GET /host-cua/visual（本地只读）
  └─ 合并 targets/lastAction/session/screen
        ▼
workbench 8788 BFF
  └─ GET /api/fish/host-cua/visual（P1）
        ▼
桌宠 Electron main（OverlayController）
  ├─ 100ms 轮询 visual（仅 managed + 覆盖层开启）
  ├─ 每屏一个透明覆盖窗
  ├─ 物理坐标 → DIP → 本屏局部坐标
  └─ IPC 推给覆盖窗 canvas
```

- 桌宠只读 visual，不拿 lease secret；覆盖层不可用时托管照常。
- dsh-fish 读 gui-kit `/control/visual` 用控制 token（`~/.gui-kit/token`，已有）。
- 不新增端口；沿用 8710/8788。

## 5. 数据契约

### 5.1 gui-kit `GET /control/visual`

头：`X-Control-Token`；只读；本地。

```json
{
  "ok": true,
  "targets": [
    {
      "windowId": 123, "pid": 456, "app": "Code.exe", "title": "...",
      "bounds": { "x": 0, "y": 0, "width": 1200, "height": 900 },
      "minimized": false, "onScreen": true,
      "leaseId": "lse_...", "mode": "input|observe|blocked",
      "claimedBy": "lse_...", "taskId": null,
      "detail": "full", "at": 179..., "lastActionAt": 179...
    }
  ],
  "lastAction": {
    "windowId": 123, "action": "click", "x": 640, "y": 480,
    "screenX": 640, "screenY": 480, "at": 179...
  },
  "display": { "id": "\\\\.\\DISPLAY1", "name": "主屏", "primary": true, "bounds": {...} },
  "candidates": [
    { "windowId": 789, "pid": 790, "app": "notepad.exe", "title": "...",
      "bounds": {...}, "display": "\\\\.\\DISPLAY1",
      "status": "allowed|denied|out_of_scope", "reason": "...",
      "detail": "structure", "input": "deny", "claimed": false,
      "firstSeen": 179..., "lastSeen": 179... }
  ],
  "leases": [{ "id": "lse_...", "mode": "managed", "remainingMs": 720000 }]
}
```

- `bounds`/`screenX/Y` 是**物理桌面像素**；由服务端从窗口 bounds + 动作坐标换算。
- `targets` 只包含**最近被看/被操作**的目标（例如 30s 内 observe，或仍被 claim），不列整个 allowlist；没有动作就没有边框。
- `mode`：
  - `input`：有本租约的 claim 且 `input:allow`。
  - `observe`：最近 `observe.snapshot` / `web.snapshot` / `frames`。
  - `blocked`：最近动作失败且需要人（窗口最小化、权限拒绝、target gone）。
- `title` 按租约 detail 隐藏；不返回元素值/正文。
- 内存 TTL：observe 30s；input 随 claim；blocked 15s；`lastAction` 5s。

### 5.2 dsh-fish `GET /host-cua/visual`

本地只读，BFF P1。形状：

```json
{
  "ok": true,
  "managed": true,
  "backend": "gui-kit",
  "session": { "id": "session-...", "title": "home" },
  "lease": { "remainingMs": 720000, "expiresAt": 179... },
  "targets": [ ... ],
  "lastAction": { ... },
  "display": { "id": "\\\\.\\DISPLAY1", "name": "主屏", "primary": true, "bounds": {...} },
  "candidates": [ ... ],
  "screen": { "on": true, "mode": "work", "lastFrameAt": 179..., "lastError": "" },
  "overlay": { "enabled": true, "cursor": true, "reducedMotion": false }
}
```

- `session`/`lease` 来自 DeskSession；`targets`/`lastAction`/`candidates`/`display` 来自 gui-kit visual；`screen` 来自 presence；`overlay` 来自配置。
- `managed:false` 时 `targets:[]`、`candidates:[]`，覆盖层只隐藏（不画屏幕边界）。
- 候选 TTL 60s；`desk_claim`/`desk_dismiss` 或移出托管屏后消失；denied 候选的标题为 `[标题已隐藏]`。

### 5.3 动作点

- `act.click`：
  - `element_token` → 最近快照里该元素的 `frame` 中心 + 窗口原点。
  - `x,y` + `captureId` → capture 图像像素 → 窗口本地（按截图尺寸/窗口 bounds）→ 屏幕。
  - `x,y` 无 capture → 服务端自动取快照再加 capture；点仍可算。
- `act.type` / `press_key`：元素 `frame` 中心；没有元素用窗口中心。
- `drag`：起点/终点两个点；visual 只保留最后一点 + `action:'drag'`。
- `scroll`：窗口中心。
- 记录在 gui-kit `act` 结果里，服务端写入 `lastAction`；不写输入正文。

## 6. Electron 覆盖窗实现

### 6.1 窗口

每个显示器一个 `BrowserWindow`：

```ts
{
  transparent: true,
  frame: false,
  alwaysOnTop: true,
  skipTaskbar: true,
  focusable: false,
  hasShadow: false,
  resizable: false,
  movable: false,
  fullscreenable: false,
  show: false,
  backgroundColor: '#00000000',
  webPreferences: {
    preload: join(app.getAppPath(), 'dist-electron', 'overlay-preload.cjs'),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
  },
}
```

- `win.setBounds(display.bounds)`（DIP）；`win.setAlwaysOnTop(true, 'screen-saver')`；每 15s/失焦重申，沿用 `window.ts` 的 `reassertTop` 模式。
- `win.setIgnoreMouseEvents(true, { forward: true })`；`win.showInactive()`（**不要 `show()`**，避免抢焦点）。
- `win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })`（Windows 上无效，保留兼容）。
- 显示器 `display-added/removed/metrics-changed`：重建/更新对应覆盖窗。
- 桌宠退出：`app.quit` 前销毁所有覆盖窗；不留在任务栏/托盘。

### 6.2 几何/DPI

- 后端 `bounds` 是物理像素；Electron `screen` 是 DIP。
- 只为**托管屏**创建/启用覆盖窗（其他屏不画；换屏时重建）；托管屏由 `visual.display.id` 指定。
- main 对每个目标：
  1. `const dip = screen.screenToDipRect(overlayWin, physicalRect)`；
  2. 与托管屏 `display.bounds` 求交；
  3. 减去 `display.bounds.x/y` 得到本屏局部 DIP 坐标。
- 托管屏边界：在 `display.bounds` 内缩 2px 画细黄线/四角括号；没有目标也画。
- 渲染层 canvas：
  - CSS 尺寸 = 窗口 DIP 尺寸；
  - `canvas.width = Math.round(cssW * devicePixelRatio)`；
  - `ctx.setTransform(dpr, 0, 0, dpr, 0, 0)`，绘制用 DIP。
- 跨屏窗口：只画与托管屏的交集；标签只画在托管屏。
- 候选：只画在托管屏；allowed 蓝虚线，denied 灰红虚线；out_of_scope 不画。
- 最小化/离屏：`minimized || !onScreen` → 隐藏该目标边框。
- 物理→DIP 转换若 API 不可用，退化为按 `display.scaleFactor` 与 `display.bounds` 计算；在验收里记录 1.0/1.5/混合 DPI 的实际结果。

### 6.3 渲染

- `renderer/overlay.html` + `overlay.ts` + `overlay.css`；无 React。
- 只接收 `overlay:state` IPC；每次状态变化重绘；有动作脉冲时才开 `requestAnimationFrame`，静止时不开。
- 绘制顺序：
  1. 清空；
  2. 托管屏边界（细黄线/四角）；
  3. 候选：蓝虚线（allowed）/ 灰红虚线（denied）→ 标签；
  4. 每个目标：外发光 → 边框（实/虚/红）→ 标签；
  5. `lastAction`：光环 + 小光标 + 动作标签（`点击`/`输入`/`按键`/`拖拽`），1.5s 淡出；
  6. 托管屏顶部 HUD。
- `prefers-reduced-motion` 或配置 `reducedMotion`：关闭脉冲/呼吸，只保留静态边框与标签。
- 光标不是系统箭头：黄色圆环 + 小菱形/短箭头 + `AI` 字样；避免与真实鼠标混淆。
- 点击波纹：半径 6→22px，200ms 淡出；`type` 显示一个小键盘点/输入标签。

### 6.4 IPC / preload

- `overlay-preload.ts` 用 `contextBridge` 暴露：
  ```ts
  overlay.onState(cb)   // ipcRenderer.on('overlay:state', ...)
  overlay.ready()       // 通知 main 可以接收状态
  ```
- main 轮询一次，`webContents.send('overlay:state', payload)` 广播到每个覆盖窗；不在渲染层各自 fetch。
- 覆盖窗 `did-finish-load` 后标记 ready；未 ready 的状态缓存到下一帧。

### 6.5 生命周期

- `OverlayController.start()`：managed 且 `overlay.enabled` 时启动；为 `visual.display` 创建覆盖窗、启动 100ms 轮询。
- `OverlayController.stop()`：停止轮询、销毁窗口。
- 输入：`/pet/state.hostCua.mode` 变化（2s 轮询）→ start/stop；`/pet/config` 的 `overlay` 变化（可选）→ 更新开关。
- 托管屏变化（用户在 workbench 换屏）→ 销毁旧屏覆盖窗、在新屏重建；期间隐藏边框，不阻塞托管。
- 显示器拔插/分辨率变化 → 重新匹配 `visual.display`；找不到 → 隐藏覆盖层并在工作台提示 `DISPLAY_NOT_FOUND`。
- 失败退避：visual 请求失败 1s→2s→4s→8s（封顶），成功恢复 100ms；失败时覆盖层隐藏，不阻塞托管。
- 桌宠窗口隐藏到托盘不影响覆盖层；桌宠退出必须清理。
- 同一时间只有一个 OverlayController；多会话不新增覆盖层/光标。

## 7. 虚拟光标（P1 覆盖层版）

- P1 默认用覆盖层画“AI 焦点”：`lastAction` 点上的黄色光环 + 小光标 + 动作标签；不移动真实鼠标。
- 点击显示波纹；输入显示输入标签；拖拽显示起点→终点短线（保留 1.5s）。
- 空闲 1.5s 后消失；不常驻，避免干扰。
- **V2 可选**：改用驱动 agent cursor overlay（`set_agent_cursor_enabled`/`move_cursor`，由 Desk 层内部调用）；启用时关闭覆盖层光标，保证同一时间只有一个光标。
- 不采用：`SetCursorPos`/`SendInput` 移动真实鼠标；`SetSystemCursor`。

## 8. 配置与开关

- 桌宠本地设置（`settings.ts`/`overlay.json`）：
  ```json
  { "enabled": true, "cursor": true, "reducedMotion": false, "observeFadeMs": 8000 }
  ```
- 托盘菜单增加“显示托管边框”勾选项；默认开。
- 工作台实验卡显示“边框由桌宠显示”；V2 可远程开关（`/pet/config` 增加 `overlay`）。
- 关闭覆盖层不影响托管授权；重新打开立即恢复。

## 9. 失败与降级

| 情况 | 行为 |
| --- | --- |
| visual 接口 404/超时 | 覆盖层隐藏，退避重试；托管照常 |
| 覆盖窗创建失败 | 记录一次日志；工作台卡片显示“覆盖层不可用”；托管照常 |
| 覆盖窗崩溃 | 重建一次；连续失败则关闭并提示 |
| 桌宠退出 | 销毁覆盖窗；无孤儿窗口 |
| 独占全屏 | 覆盖层通常不可见；README/验收记录边界 |
| UAC/安全桌面 | 不显示；正常 |
| 多屏拔插 | 重建对应窗口；目标重新分配 |
| DWM bounds 偏差 | 边框按 extended frame 画；允许几像素误差；不崩 |

## 10. 安全

- 覆盖窗：`WS_EX_TRANSPARENT`/`setIgnoreMouseEvents`、`noactivate`、`focusable:false`、`showInactive`；**不拦截输入、不抢焦点**。
- 不移动真实鼠标、不改系统光标、不截屏上传、不要求管理员、不进安全桌面。
- 只显示 `targets`/`lastAction`/`candidates`/`display`；标题按 detail 隐藏；denied 候选只显示 app 名；不显示元素值/正文。
- visual 接口本地只读、无 lease secret；BFF P1；覆盖层不是授权边界。
- 用户随时可隐藏；隐藏不影响托管。
- 审计只记“显示了哪个 target/动作”，不记正文。

## 11. 文件与模块

**desktop-pet**

- `electron/overlay.ts`：OverlayController（窗口、轮询、IPC、生命周期）。
- `electron/overlay-geometry.ts`：纯函数（物理→DIP、每屏裁剪、标签布局、模式映射）；可单测。
- `electron/overlay-preload.ts`：contextBridge。
- `renderer/overlay.html` / `renderer/overlay.ts` / `renderer/overlay.css`：canvas 渲染。
- `electron/main.ts`：接入 `lastHostCua` 变化、托盘开关、quit 清理。
- `electron/settings.ts`：overlay 设置读写。
- `vite.config.ts`：新增 overlay 页面/preload 入口。
- `test/overlay-geometry.test.ts`、`test/overlay-state.test.ts`：纯逻辑测试。

**workbench**

- `fish/routes.mjs`：`host-cua/visual`、`host-cua/displays` GET P1（displays 也可并进 visual，但保留独立便于屏幕选择器）。
- `assets/pages/pet.js`：实验卡增加屏幕选择/白名单/候选/当前托管。
- `test/routes.test.mjs`、`test/pages.test.mjs`。

**dsh-fish**

- `lib/displays.js`：PowerShell `System.Windows.Forms.Screen` 枚举（DPI-aware，物理像素），缓存 5s。
- `lib/observe.js`：`/host-cua/visual`、`/host-cua/displays` 路由。
- `lib/host-cua.js`：合并 DeskSession + gui-kit visual + screen + candidates + display。
- `lib/host-cua-tools.js`：动作后记录 `lastAction`（点/动作/目标）。
- `lib/gui-kit-client.js`：`visual()`（控制 token）。
- `test/host-cua-visual.test.mjs`、`test/gui-kit-client.test.mjs`、`test/displays.test.mjs`。

**gui-kit**

- `lib/service.js`：`visual()`（recentTargets/claims/candidates/lastAction）；候选检测循环。
- `lib/server.js`：`GET /control/visual`（控制 token）。
- `lib/displays.js` 或 lease 内 `display`：目标过滤/交集判断（若枚举放 dsh-fish，则这里只按 lease display bounds 过滤）。
- `lib/capabilities.js`：`desk.displays` / `desk.claim` / `desk.dismiss`（或 dsh-fish Desk 层实现，gui-kit 只给 claim/recent）。
- `lib/claims.js`：`claim` 支持 `observe`/`input` 两种模式，claim 持久到 release/lease end。
- `lib/act.js`：返回动作点（元素 frame 中心 / 像素点）。
- `lib/observe.js`：记录 recentTargets（30s TTL）。
- `test/service.test.mjs`、`test/server.test.mjs`、`test/act.test.mjs`、`test/claims.test.mjs`。

## 12. 分期与验收

### V1（P1）

- gui-kit `/control/visual`；dsh-fish `/host-cua/visual`；BFF；桌宠覆盖窗（托管屏边界/候选/边框/标签/HUD/动作点）；托盘开关。
- 验收：
  - managed 后在副屏托管：副屏四周出现细黄线；其他屏没有边框。
  - 对 Notepad/Code 执行 `desk_look`/`desk_act` → 对应窗口出现黄框；click 后动作点出现光环/波纹。
  - 把新应用移入副屏 → 候选蓝虚线/灰红虚线；LLM `desk_claim` 后变黄实线；`desk_dismiss`/TTL 后消失。
  - 点击/拖动边框区域**穿透到目标应用**；不抢焦点。
  - 窗口移动/缩放/最小化：边框跟随/隐藏。
  - 多屏 + 1.5 DPI：位置正确；HUD 只在托管屏。
  - `off` 后覆盖层立即消失；桌宠退出无孤儿窗口。
  - visual 断掉：覆盖层隐藏，托管仍可用。
  - 独占全屏：记录“不可见”，不崩。

### V2

- 驱动虚拟光标（单 presence session）或覆盖层光标增强；observe 淡出；DWM 1px 兜底；工作台远程开关。

### V3

- 多任务分色/任务标签；窗口托管边框常驻；屏幕流/托管统一 HUD；多 agent 单身体；候选常驻/催办。

## 13. 风险与未决

1. Electron 透明全屏窗在部分 GPU/驱动上的合成问题；需要 1.0/1.5/混合 DPI 真机验证。
2. `screen.screenToDipRect` 在 Electron 43/Windows 的行为；若不可用，按 scaleFactor 退化。
3. 10Hz visual 轮询 + `list_windows` 的成本；是否需要 SSE/长轮询；gui-kit recentTargets 缓存。
4. 全屏（无边框/独占）覆盖可见性；是否在 README 提示用无边框窗口。
5. 虚拟光标用覆盖层还是驱动 overlay；同一时间只能一个；与桌宠自身窗口的 z-order。
6. 标签在窗口顶部被遮挡/标题栏冲突；标签位置策略（左上/右上/内侧）。
7. 多任务是否分色；观察虚线淡出时长。
8. 覆盖层崩溃/桌宠退出后的清理与重试上限。
