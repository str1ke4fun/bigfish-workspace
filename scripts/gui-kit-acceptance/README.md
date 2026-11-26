# gui-kit 真机验收脚本

`run.mjs` 是一个可重复的真机验收 harness：它连到一个已经在运行的 `gui-kit serve`，用控制 token **自建租约**，按 P0–P5 逐层验证读路径、授权边界和后台输入，最后把证据写到 `report.json` 和媒体路径。

它是脚本而不是核心库：只通过 `client.health()/state()/createLease()/revokeLease()/call()` 与服务交互，不 import 驱动、不改线上服务模式、不删除文件。

## 前置条件

- Node.js 20+（ESM，零第三方依赖）。
- 一个可用的 `gui-kit serve`，以及宿主上的 `cua-driver.exe`。服务默认 `http://127.0.0.1:8791`。
- 控制 token。按优先级读取 `--token-file` → `GUI_KIT_TOKEN` → `<GUI_KIT_ROOT>/token`（默认 `~/.gui-kit/token`）。token 不会打印。
- Windows 桌面可交互；P3 需要 `notepad.exe`。没有显式 `--target` 时，脚本会自己启动一个**最小化的新 Notepad 缓冲区**用于输入，不会往用户正在编辑的窗口里打字。
- 只有 `--web` 才需要浏览器驱动；只有 `--allow-foreground` 才会抢焦点。

## 命令

```bash
# 最常用：后台验收（不抢焦点，不开浏览器）
node scripts/gui-kit-acceptance/run.mjs --live

# 指定服务、token 文件和输出目录
node scripts/gui-kit-acceptance/run.mjs --live \
  --url http://127.0.0.1:8791 \
  --token-file ~/.gui-kit/token \
  --out ~/.gui-kit/acceptance/manual-$(date +%Y%m%d-%H%M)

# 指定窗口（应用名，或 pid:windowId；省略时脚本自己新开 Notepad）
node scripts/gui-kit-acceptance/run.mjs --live --target Code.exe
node scripts/gui-kit-acceptance/run.mjs --live --target 1234:5678

# 网页闭环（本地 127.0.0.1 fixture，isolated_new 浏览器）
node scripts/gui-kit-acceptance/run.mjs --live --web

# 前台闭环：会切换桌面焦点，只在明确需要时使用
node scripts/gui-kit-acceptance/run.mjs --live --allow-foreground
```

不带 `--live` 时 CLI 直接拒绝（退出码 2）；作为库调用 `runAcceptance({ live: false })` 时只写一份全部 `skipped` 的报告（`ok:false`，不是验收成功），不发任何请求。

`--url` 默认取 `GUI_KIT_URL`，再退回 `http://127.0.0.1:8791`。`--lease-file` 只是为了兼容已有调用方而接受：脚本仍会自建 observe/managed/exclusive 租约，不会拿一个已存在的 managed 租约去驱动输入。`--target` 指向的应用需要落在脚本的白名单里（Notepad、Code、Chrome、Windows Terminal、Explorer）；不在白名单的窗口不会被租约列出，显式目标不存在时 P3 会失败而不是改开别的窗口。

## 阶段含义

| 阶段 | 做什么 | 期望 |
| --- | --- | --- |
| P0 预检 | `/health`、`/control/state`（控制 token、端口、驱动） | 服务可达、token 有效、首个租约后驱动 `connected` 且有 version |
| P1 授权 | 自建 `observe` 租约；`targets.list`；用 observe 租约调用 `act.type` | 只读列表成功；observe 下输入是 `MODE_DENIED` |
| P2 读路径 | 选中白名单窗口（记录的窗口标题属于证据数据）；`observe.snapshot detail:'full'` 和 `detail:'structure'` | full 带 `snapshotId`/`captureId`/图片路径；structure 不带图片 |
| P3 后台输入 | `managed` 租约；没有显式 `--target` 时启动最小化 Notepad；后台 `act.type` 时间戳标记并快照读回；后台点击 element token | 输入与读回成功；Code/Chrome 等返回 `BACKGROUND_UNAVAILABLE` 记 `observed`，不算失败 |
| P3 矩阵 | 逐一触发 fail-closed 分支 | `LEASE_REQUIRED`、`DETAIL_NONE`、`INPUT_DENIED`、`CAPTURE_REQUIRED`、`TARGET_BUSY` |
| P4 网页（opt-in） | 起本地 HTTP fixture；`workspace.browser isolated_new`；navigate、snapshot、表单 type/click、截图 | 每个动作有明确结果，截图落盘 |
| P5 前台（opt-in） | 自建 `exclusive` 租约；`workspace.focus`；前台 `act.type` | 明确标记“焦点已改变” |

默认路径下 P3 永远把输入打到**新启动的最小化 Notepad 缓冲区**，不会写入用户正在编辑的现有窗口；P2 只读取现有窗口，不输入。`workspace.close` 只是所有权记账（驱动没有关闭窗口的工具），所以脚本启动的 Notepad / 浏览器不会被强制关闭，需要人工收尾。

`BACKGROUND_UNAVAILABLE` 是观察项：某些应用（Code、Chrome）的后台输入本来就不被驱动支持，验收记录该事实而不是判失败。真正判失败的是“预期成功的 Notepad 后台输入/读回失败”。

### fail-closed 矩阵

| 检查 | 构造 | 期望 code |
| --- | --- | --- |
| 无租约（服务侧） | 直接 `POST /call`，带伪造的 `Authorization: Bearer` | `LEASE_REQUIRED` |
| 无租约（客户端侧） | 撤销当前租约后调用 `act.type`，观察 client 本地拒发 | `LEASE_REQUIRED`（`observed`） |
| detail none | managed 租约 `detail:{app:'none'}` + input allow | `DETAIL_NONE` |
| 未授权输入 | managed 租约 `defaultInput:'deny'` 且没有 input allow | `INPUT_DENIED` |
| 坐标点击无 captureId | 有输入权限的租约调用 `act.click {x,y}` | `CAPTURE_REQUIRED` |
| 第二个租约同目标 | 再签一个允许输入的租约并对同一 target 输入 | `TARGET_BUSY` |

最后一项在单进程 harness 里不总能复现：真实服务只有在另一个调用**正持有 claim** 时才会返回 `TARGET_BUSY`。如果返回成功，报告会把该项记为 `observed`、`exercised:false` 并注明“多租约争用需人工并发”；只有真正收到 `TARGET_BUSY` 时 `exercised` 才为 `true`。

## 输出

`report.json` 形状：

```json
{
  "ok": true,
  "stamp": "2026-11-26T12-34-56-789Z",
  "args": { "live": true, "allowForeground": false, "web": false, "target": { "app": "notepad.exe", "pid": null, "windowId": null }, "outDir": "..." },
  "outDir": "...",
  "results": [
    { "id": "P2.snapshot-full", "phase": "P2", "expected": "...", "status": "passed", "ms": 123, "actual": { "snapshotId": "...", "captureId": "...", "image": { "path": "...", "width": 800, "height": 600 } } }
  ],
  "counts": { "passed": 18, "observed": 1, "skipped": 4 }
}
```

- `status` 只有 `passed` / `observed` / `skipped` / `failed`。`skipped` 项同时带 `reason`；没有 `--live` 的纯 `skipped` 报告 `ok:false`。
- `P2.target` 的 `actual` 会记录窗口标题（文档名）作为证据，这是报告里唯一的窗口内容元数据。
- 失败项会带 `evidence`，通常是最近一张 P2/P4 截图路径。脚本会把服务侧截图**尽力复制**到 `outDir`（`P2-full.png`、`P3-readback.png`、`P4-web.png`）；媒体路径在本进程不可读（例如 Windows 服务路径）时只记录原始服务路径，检查本身不因此失败。
- 报告不包含 lease secret、控制 token 或输入原文；后台标记只记录字符数，不记录文本。
- 脚本启动的 Notepad / 浏览器不会被关闭：`workspace.close` 只释放所有权，驱动没有关闭窗口的工具；请人工收尾。

## 人工边界

以下事情不可能（或不应该）由本脚本自动完成，需要人确认：

- **前台输入**：P5 会切换桌面焦点，可能影响正在进行的操作；只有 `--allow-foreground` 才执行。
- **真实浏览器 / 登录态**：P4 用本地 fixture 和隔离 profile 验证能力链；真实 SaaS 的登录、验证码、MFA 和账号风险仍要人在场。隔离 profile 的浏览器自有初始页（`about:blank`、`chrome://newtab` 或空 URL）按设计被放行，`web.navigate` 仍按 `web.origins` 校验目标；existing-profile 绑定不接受初始页。
- **真实游戏循环**：验收只验证观察/输入原语；具体游戏策略、反作弊、长时间稳定性不在本脚本范围。
- **真实模型 / 内容判断**：脚本不调用模型，也不判断页面语义是否正确，只验证 GUI 能力边界。
- **多租约争用**：`TARGET_BUSY` 需要另一个调用同时在操作同一目标；需要人工制造并发或由多 agent 同时跑。
- **多 driver / 副屏 / 驱动升级**：不在本验收范围，按独立技术验证处理。

## 安全约定

- 必须显式 `--live`；默认只读报告、零请求。
- 脚本只操作自己白名单内的窗口；坐标点击只用于 fail-closed 检查，且没有前台交付。
- 不保存 Notepad、不覆盖用户文档；输入内容是时间戳标记，不是凭据。
- 不打印 lease secret 或控制 token；报告里也不出现。
- 不删除 `outDir` 以外的任何文件；`outDir` 里只新增/覆盖 `report.json` 和证据截图。
