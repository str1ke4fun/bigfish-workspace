# CUA 原子能力与使用场景记录（2026-11-26）

- 环境：Windows 11 / WSL2；驱动 `cua-driver 0.55.0`（`%LOCALAPPDATA%\bigfish\host-cua\0.55.0`）
- 方法：`cua-driver describe / list-tools / config show`；临时 `serve --no-overlay` 做只读查询后 `stop`；复用 2026-11-25 验收报告
- 范围：只记录能力边界与场景映射，不改产品代码，不改变 host-cua v1 策略
- 关联：`docs/superpowers/specs/2026-11-25-cua-distributed-and-dedicated-screen-design.md`

## 1. 原子能力矩阵

实测环境：主屏 2560×1600 @1.5；桌面坐标空间 x 从 `-1920` 到 `2560`（副屏在左，宽 1920）；`list_windows` 当次 19 个屏上窗口。

| 能力 | 后台（不抢焦点） | 证据 |
| --- | --- | --- |
| 列窗口 | 可以，全桌面坐标，含副屏 | 19 个窗口；副屏窗口 x 为负 |
| 按窗口截图 | 可以，最小化/副屏都行 | Code 1600×960；最小化 Terminal 只抓到 237×39 标题条 |
| 全屏截图 | **只有主屏** | `get_desktop_state` 返回 2560×1600，`display:"primary"` |
| UIA 树 | 可以 | Code 175 行；编辑器正文仍读不到 |
| 元素点击 | 可以，UIA Invoke，无光标无焦点 | Code 后台 click `ok` |
| 像素点击 | 部分：先 UIA hit-test，再 PostMessage | Chrome `CALL_FAILED` |
| 后台打字/按键 | 基本只对传统 Win32 | Notepad 成功；Code / Terminal / Chrome `background_unavailable` |
| 前台打字/按键 | 可以，但抢焦点、动物理鼠标 | `SetForegroundWindow` + `SendInput`，动作后恢复原前台 |
| 启动应用 | 隐藏/最小化，不抢焦点 | `launch_app` 用 `SW_SHOW(NO)ACTIVATE` |
| 摆放窗口 | 可以，按桌面坐标跨屏 | `set_window_frame` |
| 多会话 | 一个 daemon 可挂多个 session，各有 cursor/recording | 不隔离输入，共享同一桌面 |
| 光标 overlay | 可关 | 配置项 `agent_cursor.enabled`；`serve --no-overlay`；`set_agent_cursor_enabled` |

结论：**"看"几乎全能；"点"大部分能；"打字"只对老式 Win32 成立。** 她真正要用的 Code / Chrome / Terminal 恰好都在后台打不了字这一档。

## 2. "多鼠标"的解释

- 驱动有按会话的 agent cursor overlay，是画在屏幕上的假光标，带主题（`signature_arc`、`magnetic`、glow/ripple 等）。
- 2026-11-25 临时目录里的 `cua-multi3.png` 同时出现蓝、黄绿两个彩色光标，符合两个 overlay 会话的特征；物理鼠标通常是白色箭头。
- 可控：daemon 级 `serve --no-overlay`，会话级 `set_agent_cursor_enabled {enabled:false}`；`~/.cua-driver/config.json` 当前为 `agent_cursor.enabled:false`。
- 真正会"抢鼠标"的是前台投递：`SendInput` 会移动物理指针并短暂切走焦点。`move_cursor` 的 `scope:"desktop"` 才会动物理指针，当前 5 个工具不暴露它。

## 3. 屏幕观察能力（桌宠侧）

| 路径 | 能看什么 | 限制 |
| --- | --- | --- |
| `look_window`（web 面） | 任一白名单窗口一帧，含副屏、最小化 | 按需，不抢焦点 |
| `look_screen`（screen 面） | 陪伴流一帧（ddagrab） | 1fps、事件驱动；陪伴模式只抓主屏 |
| 工作模式抓帧 | 前台白名单窗口所在屏 + 窗口矩形 | 前提是目标窗口在前台 |
| 驱动 `get_window_state` | 窗口截图 + UIA 树 | 托管模式下可用 |

缺口：**没有连续的副屏画面**。现有流是"看你在干嘛"，不是"看她在副屏上干嘛"。

## 4. 三个场景

| 场景 | 谁占输入 | 真正需要的通道 | 现有可复用 | 主要缺口 |
| --- | --- | --- | --- | --- |
| 帮她打游戏（自走棋/长决策 RTS） | 她独占，人不在/只看 | 驱动窗口截图 + 前台输入 | 截图与输入能力都有 | 产品 v1 只开后台；独占全屏抓帧；TTL/预算不适合打一局；反作弊风险 |
| 控副屏 4 个 agent 终端 | 人机都在，输入分流 | tmux/CLI/API + 显示面板 | `her_work` 工头/worker；WSL 侧可走 tmux | 用像素驱动 TUI 是最慢最脆的路；Windows Terminal 后台打字不可用 |
| 无人值守办事（找 PRD 并回微信） | 她短暂独占，人不在 | 现有微信通道 + 文件检索 | Linux AT-SPI + `wx_type`；`rg`/读文件 | 缺无人值守的授权策略，不缺工具 |

## 5. 结论

1. **同屏能共享的是显示，不是输入。** Windows 的焦点和输入队列按桌面/会话，不按显示器；窗口可以摆到副屏，焦点不能分到副屏。
2. **接口的归接口。** 有控制面（CLI/API/PTY/tmux/DSH worker）的目标就不该用 CUA；CUA 只在目标只有 GUI 时上场。
3. **"分布式 CUA"实际是"每个 agent 一个控制通道 + 一份授权上下文"**，不是多开驱动；驱动的 per-session cursor 不是隔离单位。
4. **"专用副屏"实际是"共享显示面"**，不是输入隔离边界；它解决的是"人能看到她在干嘛"，不解决"人机同时输入"。
5. 三种使用状态：人不在（前台可用）、人在旁观（观察全开，输入受限）、人机同时输入（对 Code/Chrome/Terminal 不成立）。

## 6. 未验证 / 待调研

- 游戏独占全屏 / DirectX 的抓帧效果；反作弊对合成输入的态度。
- 副屏整屏连续抓帧（现有 `get_desktop_state` 只有主屏）。
- 多个 daemon / 多 driver 并行的行为与输入竞争。
- 超过 15 分钟的无人值守授权（TTL、预算、失败后的停止策略）。
- 驱动的 `bounded` 权限模式与 capability manifest 能否替代插件侧窄工具过滤。
- 4 个 agent 终端的实际形态（WSL tmux / Windows Terminal / DSH worker）未确认。

## 7. 探针产物

- 临时 daemon 已 `stop`，未留后台进程。
- `C:\Users\ASUS\AppData\Local\Temp\cua-desktop-probe.png`（2560×1600 主屏截图）保留，未删除。
- `C:\Users\ASUS\AppData\Local\Temp\cua-multi3.png` 为 2026-11-25 的双光标现象证据。
