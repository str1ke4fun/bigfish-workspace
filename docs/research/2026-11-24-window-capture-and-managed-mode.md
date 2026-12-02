# 按窗口采集与桌宠托管模式调研（2026-11-24）

- 状态：调研稿，未改产品代码
- 问题：
  1. 采集流能不能按窗口截，而不是只截前台窗口的矩形？白名单能不能放开？被遮挡时能不能强制置顶？
  2. 如果给桌宠一个“托管模式”，允许在白名单应用里模拟点击、给某些 agent 发提示词，接桌宠工作面，技术上怎么走、边界在哪？

## 1. 现在的采集到底怎么工作

`look_screen` 不自己截屏，它读陪伴采集流的 `state.lastFrame`：

- `src/dsh-fish/lib/look-screen.js` → `screen.captureNow()`
- `src/dsh-fish/lib/screen.js:422` `captureNow()`：取最新帧；太旧就等下一帧（`look_screen` 等 1.5 秒，帧上限 15 秒）；落 `media/look-*.jpg`，返回路径
- `src/dsh-fish/lib/screen.js:519` `startCapture()`：Windows `ffmpeg.exe` 的 `ddagrab`（DXGI Desktop Duplication），可选 `crop`，缩到 1280 宽，MJPEG q4
- `src/dsh-fish/lib/host-capture.js:24`：`ddagrab=output_idx=…:framerate=…` → `hwdownload,format=bgra` → `crop` → `scale=1280:-2` → `signalstats` → MJPEG
- `src/dsh-fish/lib/screen.js:364` `onFrame()`：每帧都更新 `lastFrame`，不管它是不是候选、会不会评论

三种模式：

| 模式 | 抓什么 | 限制 |
| --- | --- | --- |
| `event` | 主屏整屏（`output_idx=0`），1fps | 只截主屏；不是按窗口 |
| `ambient` | 主屏整屏，0.2fps | 同上 |
| `work` | 前台窗口矩形，裁到窗口 | 只在前台是白名单应用时开流；前台切到微信等立刻 `stopStream()`；跟的是前台窗口所在显示器 |

所以“按窗口”目前只是 **work 模式前台窗口的 crop**，不是真正的窗口捕获。窗口被遮挡时，crop 里看到的是遮挡它的窗口；work 模式靠“必须前台”回避这个问题，代价是不能看后台窗口。

## 2. 按窗口截的可行路径

### A. `PrintWindow`（已做只读探针）

Windows `PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT=2)` 可以把指定窗口画到内存位图，不要求它在前台。2026-11-24 在宿主 Windows 11 26200 上只读探测：

| 窗口 | 尺寸 | PrintWindow | 平均亮度 | 方差 |
| --- | --- | --- | --- | --- |
| VS Code (`Code.exe`) | 1721×1033 | true | 48.3 | 896.9 |
| Windows Terminal | 1721×1033 | true | 52.5 | 1589.5 |

两个都不是黑图，方差也说明有内容；当时 Code 不是前台（前台是微信），所以它至少能在后台/被遮挡时拿到内容。**但这只是像素统计，不是视觉验收**：下一步要保存一张缩略图，确认抓到的是目标窗口本身，而不是黑色/旧合成/遮挡物。minimized、DRM、部分 GPU 窗口仍可能黑。

优点：单帧便宜，不需要 D3D/WGC，PowerShell + `Add-Type` 就能做；适合 `look_screen` 的按需一帧。
缺点：不是所有应用都支持；长时间逐帧抓的 CPU/内存要测；要有一个常驻或按次启动的 Windows helper。

### B. Windows Graphics Capture（WGC）

Windows 11 26200 上 WinRT 类型可加载（只读探针：`Windows.Graphics.Capture.GraphicsCaptureSession` 类型加载成功）。WGC 能按窗口或显示器捕获，通常能抓被遮挡的非最小化窗口，也能处理多显示器；比 `PrintWindow` 更“正”。

代价：需要 C#/C++/PowerShell + D3D11 的 helper 或独立采集进程；ffmpeg 的 `ddagrab` 不走 WGC，现有采集后端不能直接复用。适合“持续按窗口流”，不适合先做最小验证。

### C. `gdigrab -i hwnd=` / DWM thumbnail

现有代码注释已记录：`gdigrab -i hwnd=` 对 Windows Terminal / Electron 是全黑；DWM thumbnail 不是捕获 API。否决。

### D. 强制置顶

`SetWindowPos(hwnd, HWND_TOPMOST, …, SWP_NOACTIVATE)` 可以把目标窗口抬到最上层而不抢焦点；`SetForegroundWindow` 会抢焦点。置顶能让 `ddagrab` 的 crop 看到窗口，但会改变用户屏幕的 Z 序、可能盖住用户正在看的窗口；不适合“安静地看一眼”。建议：

- 先走 `PrintWindow`/WGC，能抓被遮挡窗口就不置顶；
- 只有某些应用两种都黑、且用户显式进入托管模式时，才允许“临时置顶 + 可见提示 + 限时恢复”；
- 不做隐式置顶。

### E. G1 视觉验收（2026-11-25，已做）

`PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT=2)` 按 HWND 抓了三个 Windows Terminal 窗口，保存 PNG 后人工查看：

| 窗口 | 尺寸 | PrintWindow | 耗时 | 结果 |
| --- | --- | --- | --- | --- |
| Terminal A（当前 Claude Code 会话） | 1168×624 | true | 23ms | 内容正确，能读到会话正文 |
| Terminal B（另一个 Claude Code 会话） | 1168×624 | true | 7ms | 内容正确，能读到工作区进度 |
| Terminal C（WSL shell） | 1168×624 | true | 9ms | 内容正确 |

关键点：

- 抓取时前台不是这三个窗口，仍然拿到了各自内容；**PrintWindow 不要求目标在前台**。
- 这三个窗口位于**副屏**（x 为负），`event/ambient` 的主屏采集看不到；按 HWND 抓不受显示器影响。
- 单帧 7–23ms，PNG 1.3–1.4MB；给 `look_screen` 用时可以缩到 1280 宽/JPEG，落盘体积会小很多。
- 这次没有测到 VS Code（检查时 Code 进程已退出）；Code/Terminal 的 UIA 树都很稀，但 PrintWindow 抓的是画面，不依赖 UIA。
- 未测：最小化、DRM、锁屏、不同 DPI 缩放；这些仍是 P0 的验收项。

结论：**按窗口抓一帧可行，且不需要置顶**。先做 P0 的 `look_window` 比上 WGC 便宜得多。

### 推荐

先做一个 **按需按窗口抓一帧** 的 P0：对白名单窗口用 `PrintWindow`，抓到就落 `look-*.jpg`；抓黑/失败再降级到 WGC helper。它不改现有采集流，也不需要置顶；如果两个 agent 在两个窗口，返回两个路径或一张拼图（需要定“选哪些窗口”的规则：最近活跃/前台/全部白名单）。

## 3. 托管模式：点击与发提示词

### 3.0 宿主侧现成的跨平台 CUA 驱动

`@trycua/cua-driver` 0.38.0（本机 `~/cu-test` 里，`dsh-wx` 的微信 CUA 已经在用）不是只支持 Linux：

- `package.json` 的 `optionalDependencies` 同时有 `cua-driver-win32-x64-msvc` / `win32-arm64-msvc`、macOS、Linux 原生包；
- SDK 暴露 `listApps` / `listWindows` / `getWindowState` / `getDesktopState` / `click` / `typeText` / `pressKey` / `moveCursor` / `screenshot` / `startSession` / `endSession`；
- 有一版“按 app/window/element token 操作、显式 background delivery、点击后重新截图验证”的原生窗口 API；
- 自带 `cua-driver mcp`，可以给任何有 MCP 客户端的 agent 用；Electron 有 `/electron` 入口和 copy-mode N-API 兼容层。

这比手写 user32/UIA 更接近“通用托管模式”的底座。可行路径：

1. **Windows 侧独立 helper**：在一个 Windows Node 进程里 `npm install @trycua/cua-driver`（会装 win32 native 包），启动后只暴露窄 HTTP/IPC：listWindows、windowState、screenshot、click、type、key；dsh-fish 经 interop/本地端口调用。
2. **桌宠 Electron 内嵌**：桌宠壳本来就是 Windows 上的长驻 Electron；用 `/electron` 入口在 main 进程里跑 driver，再暴露同样的窄接口。代价是桌宠从“纯表现层”变成“宿主代理”，边界要重新画。
3. **MCP**：在 Windows 上跑 `cua-driver mcp`，DSH 的 MCP client 连接；需要验证跨 WSL/Windows 的进程与传输方式。

注意：本机 WSL 的 `~/cu-test` 只装了 `cua-driver-linux-x64-gnu`，Windows native 包还没装；**Windows 上能否实际跑通、能否在 Electron/VS Code/Terminal 上按窗口操作，是 P1 的硬 Gate**，不能拿 Linux 侧的可用性代替。

### 3.1 给 agent 发提示词：优先 CLI，不要先做 UI 打字

宿主 Claude Code 2.1.266 已有非交互控制面：

- `claude agents --json --all`：列出顶层交互/后台会话（不含 subagent）
- `claude logs <id>`：读后台会话最近终端输出
- `claude stop <id>`：停后台会话，保留会话可 `claude attach <id>`
- `claude --bg` / `--resume <session-id>`：启动/继续后台会话；帮助里写明“已在运行时继续同 ID，或启动副本并说明”

这意味着“给某些 agent 发提示词”可以做成 **host-claude work backend**：她通过 CLI 启动/继续宿主后台 Claude Code agent，状态用 `agents --json`/`logs` 读，停止用 `stop`。这比往 TUI 里模拟打字稳定得多。

边界：
- 当前那两个是 `openfilm-db` 会话里的 **subagent**，不是顶层后台 agent；外部没有文档化的“给某个 subagent 发一句”的入口。要推进它们，只能让父会话做（`claude --resume e6cf187e -p …` 或用户在 UI 里说），或者她启动自己的新后台 agent。
- 后台 agent 继承宿主权限；必须显式选 permission mode/allowlist，不能默认 bypass；要有独立审计和用户确认。
- `--bg`/`--resume` 在 busy 会话上的行为、ID 映射、日志格式都还没真机验证。

### 3.2 模拟点击：能做，但不能做成通用 CUA

只读探针（Windows 11 26200，UIAutomationClient）：

| 应用 | UIA 元素数 | 主要控件 |
| --- | --- | --- |
| Chrome | 398 | 191 Button、115 Text、27 TreeItem、20 Pane、16 StatusBar |
| Feishu | 55 | 28 Pane、13 Button、8 TabItem |
| Edge | 40 | 19 Pane、13 Button、3 ToolBar、2 Edit |
| VS Code | 13 | 10 Pane、3 Button |
| Windows Terminal | 15–16 | 5 Button、2 Pane、2 Text、1 List、1 ScrollBar |
| OpenFilm Electron | 9 | 9 Pane |
| 微信 Windows | 2 | 2 Pane |

结论：

- 传统/Win32/Chrome 类应用 UIA 很富，`InvokePattern` / `ValuePattern` 可以直接点/填，不需要模拟鼠标；
- Electron/Terminal/微信 Windows 的 UIA 树很稀，编辑器/终端内容不是标准可点击控件；
- Windows OCR 类型可用，识别语言是 `zh-Hans-CN`，可以作为“截图 → 文字/坐标”的兜底；
- `SendInput`/`SendKeys` 能给前台窗口打字，但必须抢焦点；`PostMessage` 对 Electron/Terminal 不可靠。

所以托管模式应该是 **两条 lane**：

1. **host-cua（通用）**：优先 UIA 语义操作；UIA 不支持时，用按窗口截图 + OCR/视觉定位 + 显式 focus + `SendInput` 点击/输入；`cua-driver` 如果能跑通 Windows，则优先用它原生的 window/element/background delivery，而不是自己拼 user32。
2. **host-claude（agent 专用）**：用 Claude Code CLI 发提示词/查状态/停；Claude 只是其中一个适配器，不是整个托管模式。

不建议把“任意白名单应用里模拟点击”做成一套无差别 CUA；按应用写窄适配器，并且只在显式托管模式里开放。

## 4. 与桌宠工作面的关系

- 桌宠仍是桌宠：工作摘要走 `bossSummary`，不显示 worker 原始内容；屏幕上的其他 agent 仍先用 `look_screen`/`look_window` 看。
- 托管模式是新的两层能力：
  - **host-cua（通用）**：列窗口、按窗口截图、UIA/OCR/视觉定位、点击/输入/按键；优先 `@trycua/cua-driver`，UIA 作为语义补充。
  - **host-claude（agent 专用）**：用 Claude Code CLI 发提示词/查状态/停。
- 它不改变现有 DSH worker 的 `work` 面，也不接管 `openfilm-db` 里的现有 subagent。
- 需要新增的边界：显式托管开关、应用/目录白名单、可见状态、审计、超时、失败降级；所有外部文本仍过 `guard.js`；`cua-driver` 的 background delivery 不能自动回退到前台抢焦点。

## 5. 建议的分期与 Gate

| 阶段 | 内容 | 进入条件 |
| --- | --- | --- |
| G1 | `PrintWindow` 按窗口抓一帧：Terminal 已通过；补 Code、最小化、DRM、多显示器、不同 DPI | 已做 Terminal |
| P0 | 按需 `look_window`（或 `look_screen` 的窗口模式）：白名单窗口、`PrintWindow`、失败降级 WGC；不置顶 | G1 通过 |
| G2 | Windows 侧 `@trycua/cua-driver`：装 win32 native，测 `listWindows`/`getWindowState`/`click`/`typeText`/background delivery，覆盖 Notepad、Chrome、VS Code、Terminal | 决定做通用 CUA 前 |
| P1 | host-cua 通用 lane：窗口白名单 + 截图 + UIA/OCR/视觉 + 点击/输入；优先 cua-driver，UIA 语义补充 | G2 通过 |
| G3 | `claude --bg`/`--resume`/`logs`/`stop` 真机：启动、ID 映射、busy 会话、权限模式、失败语义 | 决定做 host-claude 后端 |
| P2 | host-claude lane：发提示词、查状态、停；接桌宠工作面；不碰现有 subagent | G3 通过 |
| P3 | 按应用窄 CUA：VS Code 命令面板/终端、Windows Terminal、微信 Windows；显式托管模式、可见指示、审计 | P1 有明确应用 |

当前不做：通用 UI 点击、隐式置顶、OCR 猜 agent 状态、接管父会话里的现有 subagent。

## 6. 证据与未验证

- Windows 11 26200；WGC WinRT 类型、UIA 程序集、Windows OCR（`zh-Hans-CN`）均可加载。
- **G1 已做视觉验收**：按 HWND 用 `PrintWindow` 抓了 3 个 Windows Terminal 窗口（两个 Claude Code 会话 + 一个 WSL shell），PNG 人工查看内容正确；抓取时目标不在前台，窗口在副屏，仍能抓到；单帧 7–23ms，PNG 1.3–1.4MB。未测 VS Code（检查时 Code 进程已退出）、最小化、DRM、锁屏、不同 DPI。
- **UIA 矩阵**：Chrome 398 元素、Feishu 55、Edge 40、VS Code 13、Windows Terminal 15–16、OpenFilm Electron 9、微信 Windows 2。UIA 适合 Chrome/传统应用；Electron/Terminal/微信 Windows 需要截图 + OCR/视觉 + 键盘。
- **CUA 驱动**：`@trycua/cua-driver` 0.38.0 有 win32-x64/arm64 原生包，SDK 有 `listApp/listWindows/getWindowState/click/typeText/pressKey` 和 background delivery；本机 WSL 只装了 linux-x64，Windows 侧还没跑过。`dsh-wx` 的 Linux 微信 CUA 已在用它。
- 宿主 Claude Code 2.1.266；`agents --json --all`、`logs --help`、`stop --help`、`--bg`/`--resume` 帮助已读；`--bg`/`--resume` 未实际启动。
- 当前 `openfilm-db`（PID 23384，`D:\openfilm`）里两个 subagent：`Mechanical init gaps research`、`Semantic gaps and options research`；检查时都还是 `tool_use`，不是完成态。父会话的 `Agent` tool_result 是启动回执，不是完成。屏幕上另有两个可见的 Claude Code 终端会话，G1 已按窗口抓到；它们是终端会话，不是这两个 subagent。
- 现有 `work` 模式前台是微信时会停流；`event/ambient` 只看主屏，副屏窗口不在画面里；`PrintWindow` 按 HWND 抓不受这两个限制。
