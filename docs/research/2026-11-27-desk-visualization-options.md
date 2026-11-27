# 宿主托管的可视化：黄色边框与虚拟焦点（评估）

- 日期：2026-11-27
- 状态：评估，已选型；详细设计见 `docs/superpowers/specs/2026-11-27-desk-overlay-design.md`
- 决策：**Electron 覆盖窗**（P1 不引入原生 helper；DWM 1px 边框作兜底）
- 关联：
  - `docs/superpowers/specs/2026-11-27-desk-ooda-design.md`
  - `docs/superpowers/specs/2026-11-27-desk-overlay-design.md`
  - `docs/superpowers/specs/2026-11-26-gui-kit-design.md`

## 1. 要解决的问题

用户要能**一眼看出**：

1. 哪块屏/哪个窗口正在被托管（类似 OBS 录屏/B 站直播的黄色边框）。
2. 她正在操作哪里（虚拟鼠标/焦点、点击位置、当前任务）。
3. 哪些是只读观察、哪些是可输入、哪些被阻塞。

目标不是“好看”，是**可感知、可打断、可追责**。

## 2. 约束

- Windows 11；gui-kit 在 WSL，驱动和桌宠是 Windows 进程。
- 不能抢焦点、不能拦输入、不能移动真实鼠标。
- 不能要求管理员权限、不能进 UAC/安全桌面。
- 多显示器、DPI 1.5、窗口移动/缩放/最小化。
- 独占全屏游戏不保证可见（DWM 叠加通常不可见）。
- 桌宠是 Electron portable；驱动自带一个 agent cursor overlay（`cua-cursor-theme.exe`）。

## 3. 边框方案对比

| 方案 | 效果 | 兼容性 | 成本/风险 | 结论 |
| --- | --- | --- | --- | --- |
| **A. 自绘透明覆盖窗**（Electron 或原生 helper，每屏一个，click-through + topmost，画黄色矩形/标签） | 最接近 OBS/B 站：可做粗边框、圆角、虚线、标签、呼吸动画 | 普通窗口/UWP/浏览器都行；独占全屏不行；多屏要每屏一个 | 中：透明窗、DPI、z-order、性能；原生 helper 最稳，Electron 最快验证 | **推荐主方案** |
| **B. DWM 边框着色**（`DwmSetWindowAttribute(DWMWA_BORDER_COLOR)`） | 原生 1px 边框染色，随窗口走，零覆盖窗 | 只对有 DWM 框的窗口有效；自定义框/UWP/无框窗口可能无效；不能做粗边框/标签 | 低：一个 Win32 调用；需保存/恢复原色 | **快速兜底/辅助**，不能替代 A |
| **C. 驱动 agent cursor overlay**（`cua-cursor-theme.exe`） | 已有虚拟光标、主题、glow/ripple；不能画窗口边框 | 驱动级；独占全屏通常不可见；每 session 一个光标 | 低：已经打包；只需启用一个 presence session | **虚拟鼠标首选**，边框另做 |
| **D. 修改窗口样式/边框**（`SetWindowLong`、DWM frame） | 改变目标窗口自身外观 | 风险高：可能破坏应用布局/自绘；不可逆 | 高 | 不采用 |
| **E. 系统“录屏边框”API** | 无 | Windows 没有公开的“正在录屏”边框 API；OBS 在 Windows 上也不画系统级边框 | — | 不存在，必须自绘 |
| **F. 全屏截图上画框再显示** | 视觉可以 | 会遮挡/延迟/耗性能；不是实时覆盖 | 高 | 不采用 |

### A 的两种实现

1. **Electron 桌宠覆盖窗**
   - `transparent:true, frame:false, alwaysOnTop:true, skipTaskbar:true, focusable:false, hasShadow:false`；`setIgnoreMouseEvents(true, { forward:true })`；每块显示器一个全屏 BrowserWindow，canvas 画边框/标签/光标。
   - 优点：复用桌宠，无新二进制；开发快。
   - 缺点：Electron 透明全屏窗在部分 GPU/驱动上会有合成问题；桌宠退出/最小化时覆盖窗要跟着处理；全屏游戏不可见。
2. **原生 Win32/C# helper**（`bigfish-overlay.exe`）
   - `WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TOPMOST`；`DwmGetWindowAttribute(DWMWA_EXTENDED_FRAME_BOUNDS)` 取真实边框；`SetWinEventHook(EVENT_OBJECT_LOCATIONCHANGE)` 跟窗口移动；Per-Monitor V2 DPI。
   - 优点：最稳、最省、最适合全屏/多屏；可同时画边框、标签、光标、点击 ripple。
   - 缺点：要新增二进制、构建/分发/签名；开发量比 Electron 大。

**建议**：先用 Electron 覆盖窗做原型验证（1–2 天），如果透明窗/全屏/多屏有硬问题，再收敛成原生 helper。DWM 边框着色作为“覆盖窗不可用时的 1px 兜底”。

## 4. 虚拟鼠标/焦点方案对比

| 方案 | 效果 | 风险 | 结论 |
| --- | --- | --- | --- |
| **驱动 agent cursor overlay**（`set_agent_cursor_enabled` / `move_cursor` / `set_agent_cursor_motion`） | 原生光标、主题、glow、ripple、dwell；可显示点击/移动 | 需要显式启用一个 presence session；`move_cursor` 现在被工具上限挡住（可由 Desk 层内部调用，不暴露给模型）；独占全屏不可见 | **首选** |
| **覆盖窗里自绘光标**（canvas） | 完全可控：黄色箭头、点击波纹、标签“正在点保存” | 与真实光标并存可能混淆；需要 click-through；性能略高 | 备选/补充（边框窗顺手画） |
| **移动真实鼠标**（`SetCursorPos`/`SendInput`） | 最直观 | **禁止**：抢鼠标、破坏用户操作，正是用户反感的行为 | 不采用 |
| **改系统光标**（`SetSystemCursor`） | 全局可见 | 影响用户所有应用，不可接受 | 不采用 |
| **焦点高亮（UIA/DrawFocusRect）** | 只在该窗口 DC 内 | 不能跨应用、不能覆盖 | 不采用 |

**建议**：虚拟光标用驱动 overlay（一个 presence session，一个光标），点击位置由 Desk 层在动作后内部 `move_cursor` 到动作点；边框/标签用覆盖窗。若驱动 overlay 不稳定，再在覆盖窗里画一个黄色光标作为 fallback。

## 5. 推荐架构

```text
gui-kit（能力层）
  ├─ targets/claims/lastAction（新增 visual 状态）
  ▼
dsh-fish DeskSession
  ├─ 托管目标 + claim + task + 最近动作
  ├─ GET /host-cua/visual（控制面，内容按 detail 脱敏）
  ▼
Overlay（Electron 或原生 helper，每屏一个，click-through）
  ├─ 黄实线：input-managed
  ├─ 黄虚线：observe-only
  ├─ 红：blocked/error
  ├─ 标签：app/title · 任务 · 剩余
  └─ 虚拟光标/ripple（或驱动 overlay）
```

### 视觉语义

- **黄实线 + 光标**：正在被输入/操作（`input:allow` 且已 claim）。
- **黄虚线**：只看（observe 或被 `desk_look`/`desk_watch` 观察）。
- **红**：被阻塞/失败/等待人工。
- **标签**：`Code.exe「server.mjs」· 任务 2 · 12:34`；`structure`/`none` 隐藏标题。
- **空闲**：无覆盖，不抢注意力；桌宠徽标仍显示“托管中”。

### 数据来源

- `desk_state` / `host-cua/status` 已有 targets/claims；新增 `visual`：
  ```json
  {
    "targets": [{ "windowId": 123, "app": "Code.exe", "title": "...", "bounds": {...}, "mode": "input|observe|blocked", "task": "task-2" }],
    "lastAction": { "windowId": 123, "x": 640, "y": 480, "action": "click", "at": 179... },
    "session": { "id": "...", "title": "home" },
    "screen": { "on": true, "mode": "work" }
  }
  ```
- 覆盖窗以 **10–20Hz 轮询** 这份状态；窗口移动/缩放可用 WinEvent hook 更顺滑；最小化/关闭立即隐藏边框。
- 动作点来自 gui-kit `act.click` 的坐标/元素 frame；`type` 可显示在目标窗口中心或光标处。

## 6. Windows 细节与风险

- **click-through / 不抢焦点**：覆盖窗必须 `WS_EX_TRANSPARENT`/`setIgnoreMouseEvents`、`WS_EX_NOACTIVATE`、`focusable:false`；绝不拦截用户点击。
- **topmost**：`SetWindowPos(HWND_TOPMOST)`；与 OBS/NVIDIA overlay 的 z-order 可能冲突，必要时用 `screen-saver` 级别。
- **独占全屏**：DWM 叠加通常不可见；游戏场景用无边框窗口，或接受“全屏时无边框”。
- **UAC/安全桌面**：覆盖窗不进安全桌面；正常。
- **DPI/多屏**：使用物理像素、Per-Monitor V2；每块显示器一个覆盖窗；gui-kit 的 desktop 坐标与显示器 bounds 要对齐。
- **UWP/自定义框**：DWM extended frame bounds 可能比视觉框大/小几像素；边框可接受，标签不要挡标题栏。
- **最小化**：隐藏边框；恢复时重新吸附。
- **性能**：边框轮询 10–20Hz + canvas 绘制很轻；驱动光标是原生；Electron 全屏透明窗要验证 GPU/耗电。
- **多会话/多光标**：桌面只能有一个“身体”；启用一个 presence session，禁用其它 session 的 cursor；覆盖窗只画一个边框集合。

## 7. 安全边界

- 覆盖层是**只读视觉**：不注入输入、不改窗口样式、不移动真实鼠标、不截屏上传。
- 不要求管理员；不进安全桌面；不读内容超出当前 detail。
- 用户可以随时隐藏覆盖层；隐藏不影响托管授权。
- 审计只记录“显示了哪个 target/动作点”，不记录正文。
- 失败时（覆盖窗崩溃/不可见）托管仍可用，只是少一层视觉；不 fail closed 到“不能操作”。

## 8. 分期

- **V1（边框 + 标签）**：Electron 覆盖窗原型；黄实线/虚线/红；app/title/任务/剩余；最小化隐藏；多屏/DPI；click-through 验收。
- **V2（虚拟焦点）**：驱动 agent cursor overlay 单 session；动作后内部 `move_cursor`；点击 ripple；`desk_act` 返回动作点。
- **V3（任务/多窗口）**：多任务不同颜色/标签；窗口托管边框；暂停/阻塞状态；桌宠单身体徽标。
- **兜底**：DWM `DWMWA_BORDER_COLOR` 1px 原生染色，覆盖窗不可用时至少有一个可见提示。

## 9. 验收

- 覆盖窗：不抢焦点、不拦点击；窗口移动/缩放/最小化跟随；多屏/DPI 正确；独占全屏明确记录“不可见”。
- 光标：只在动作点出现，不移动真实鼠标；同一时间只有一个光标；空闲自动隐藏。
- 语义：input/observe/blocked 三种颜色/线型；标题按 detail 隐藏。
- 性能：覆盖窗空闲 CPU 接近 0；动作时无明显卡顿；桌宠退出时覆盖窗清理。
- 回滚：隐藏覆盖层不影响托管；关闭托管后边框/光标立即消失。

## 10. 未决问题

1. Electron 覆盖窗 vs 原生 helper：先原型验证，还是直接做原生（更稳但更慢）？
2. 驱动 overlay 的 `move_cursor` 由谁调用（Desk 层内部 vs 覆盖窗）；能否在不暴露给模型的前提下用。
3. 多显示器每屏一个覆盖窗，还是一个大虚拟桌面窗？
4. 标签/边框在 4K/1.5 DPI 下的字号/线宽；深色/浅色主题对比。
5. 多任务时是否每个任务一种颜色，还是统一黄色 + 标签。
6. 独占全屏游戏是否需要“无边框窗口”提示，还是接受无覆盖。
