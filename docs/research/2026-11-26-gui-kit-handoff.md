# gui-kit 交接（2026-11-26）

## 一句话

`gui-kit` 已按 21 个任务实现并通过单元/集成测试（`feat/gui-kit`，HEAD `fc53c6c`）；真机验收 **P0–P4 全部通过**（`--web`，22 passed / 3 observed / 2 skipped，exit 0），P5 前台按设计未跑；dsh-fish 的 `host-cua` gui-kit 后端也做了只读真机联调（managed 租约、9 窗口、full 快照带 captureId+图片、off 撤销）。分支**未推送、未合并、未部署**，`main` 未动。

## 位置

- 工作区：`/home/str1k3/src/bigfish-workspace-gui-kit`
- 分支：`feat/gui-kit`
- 起点：`ea5153c`（main）；当前 HEAD：`fc53c6c`
- 设计：`docs/superpowers/specs/2026-11-26-gui-kit-design.md`
- 计划：`docs/superpowers/plans/2026-11-26-gui-kit.md`
- 执行台账（每个任务的审查、修复、ruling）：`.superpowers/sdd/2026-11-26-gui-kit/progress.md`
- 最终修复报告：`.superpowers/sdd/2026-11-26-gui-kit/final-fix-report.md`

## 测试状态（最后一遍）

- `cd src/gui-kit && node --test` → **487 pass / 0 fail**。
- `cd src/dsh-fish && node --test` → **1367 pass / 0 fail**（`update.test.mjs` 包含在内）。
- 两个包 `dependencies`/`peerDependencies`/`devDependencies` 仍为 `{}`。

## 真机验收状态

临时服务：`gui-kit serve` 于 `127.0.0.1:8791`，root `/tmp/gui-kit-live-1795702521`，驱动 `cua-driver 0.55.0` 稳定目录；验收后服务与驱动均已停止。

最终报告：`/tmp/gui-kit-live-1795702521/accept3/report.json`（`{"passed":22,"observed":3,"skipped":2}`，exit 0）。

- **P0 预检**：health / control 通过；driver 在租约前为 observed（惰性启动）。
- **P1 授权**：observe 租约、驱动连接、窗口列表、observe 输入拒绝。
- **P2 读路径**：full 快照含 `snapshotId`、`captureId`、媒体图片；structure 快照无图。
- **P3 后台输入**：managed 租约、新开 Notepad（不最小化、不抢焦点）、后台输入与回读、后台点击；失败矩阵 lease-required/detail-none/input-denied/capture-required 通过；local-lease-guard 与 target-busy 记为 observed（未真正制造竞争）。
- **P4 网页**：isolated_new 浏览器、导航到本地 fixture、表单输入/点击、网页截图落盘。
- **P5 前台**：按设计跳过，需要显式 `--allow-foreground`（会抢焦点）。

真机过程中修复的 6 个真实驱动适配问题（都有回归测试）：

1. Win11 记事本必须用 AUMID 后台启动（`name`/`path` 返回 `background_unavailable`）。
2. AUMID 会把新窗口开进已有 Notepad 进程，不能用返回 pid 找窗口 → 启动前后窗口差分。
3. 0.55.0 `browser_prepare` 返回 `prepared_pid`，bind 的 tab 在 `tabs[]`，snapshot 无 `title`。
4. `set_window_frame` 会重发 CDP target/tab id → 摆窗口后重新 bind 并更新 registry。
5. 浏览器调用必须带显式 `session`，否则驱动返回 `authorization_host_failed`。
6. `get_window_state` 的 `elements`/`snapshot_id` 在 `structuredContent`，`capture_id`/`screenshot_*` 在顶层；`stateOf` 现在合并缺失字段；snapshot 的 `refs[]` 也归一化为元素。

另外补了核心 HTTP 客户端 30s 请求超时（此前挂起会无限等待）。

## dsh-fish 门面真机联调（只读）

用真实 `createHostCua({ backend:'gui-kit', guiKit:{url, tokenFile} })` 对同一临时服务：

- `setMode managed` → `mode:'managed'`、driver connected、`backend:'gui-kit'`。
- `list_windows` → 9 个白名单窗口。
- `get_window_state`（detail full）→ `snapshotId:"s00000001"`、`captureId:"capture_..."`、27 个元素、250×458 图片块。
- `setMode off` → `mode:'off'`、driver null（租约已撤销）。

## 已实现的边界

- 凭证分离：控制 token（`X-Control-Token`）与租约 secret（Bearer）不交叉；secret 32 字节、只存 SHA-256、只返回一次。
- 租约是上限：`detail` 只能收窄不能放大；`structure`/`none` 不带截图；`query` 在 `full` 以下不转发给驱动。
- 网页策略在服务端：`targetId:tabId -> {app, origins, leaseId, session}`，调用方传的 `app` 不参与授权；未知 tab 失败关闭。
- observe 租约不能改桌面/写文件：启动/摆位/导航/上传/下载/对话框/录音/工作区变更都被 `MODE_DENIED`。
- 输入串行：按目标 claim + 锁；等锁后再次校验租约；被撤销的等待者不会执行。
- 坐标点击：必须有已知、同租约、同目标、在图像边界内的 `captureId`；`drag` 也必须带 capture。
- 帧流：有背压（最多一个排队抓帧）、按租约归属、租约结束停止、媒体按保留期清理。
- 工作区：exclusive 才能 `focus`（`bring_to_front`）；`close` 只释放所有权（驱动无关闭工具，`kill_app` 不暴露）。
- 网页：isolated 初始页（about:blank/newtab）允许，导航目的地与后续每次动作都按 origin 校验；所有 browser 调用带绑定 session。
- 验收脚本：默认不前台、不 web；`--live` 才动；默认启动新的 Notepad（不最小化）并拒绝往启动前已存在的窗口输入。

## 主要取舍 / rulings

- 完整 ruling 在台账；这里只列会影响后续判断的：
  - observe 模式本地授权；observe 租约尽力申请，gui-kit 挂了 `look_window` 仍可用；managed 仍失败关闭。
  - 网页输入按绑定时的浏览器 app 解析；tab claim/lock key 为 `targetId:tabId`（不含调用方可控的 browserPid）。
  - `diff` 必须显式传 `since`，无隐式缓存基线。
  - `find`/`verify` 只对已脱敏行生效；`structure` 不能探测正文。
  - `record.start` 必须给显式、存在的驱动侧目录（驱动 schema 要求 `output_dir`）。
  - `workspace.close` 只释放所有权，不真正关闭窗口。
  - `mcp --embedded`、全局 driver FIFO、驱动版本检查、audit 标题、presence 光标、副屏整屏、多 driver、驱动升级都按后续项处理。
  - 网页 `web.download` 仍不查 tab registry（最终复审的 out-of-scope，受 managed 限制；后续建议补）。
  - tabs registry 单 owner：第二个租约绑定同一个 tab 会覆盖第一个（失败关闭，不泄露，但影响多租约共享 tab 的观察）。

## 如何复跑

```bash
# 单元/集成
cd /home/str1k3/src/bigfish-workspace-gui-kit/src/gui-kit && node --test
cd /home/str1k3/src/bigfish-workspace-gui-kit/src/dsh-fish && node --test

# 临时服务
ROOT=/tmp/gui-kit-live-$(date +%s); mkdir -p "$ROOT"
cd /home/str1k3/src/bigfish-workspace-gui-kit/src/gui-kit
GUI_KIT_ROOT="$ROOT" \
GUI_KIT_DRIVER_EXE=/mnt/c/Users/ASUS/AppData/Local/bigfish/host-cua/0.55.0/cua-driver.exe \
nohup node bin/gui-kit.mjs serve --port 8791 > "$ROOT/serve.log" 2>&1 &

# 全量 P0–P4
timeout 240 node scripts/gui-kit-acceptance/run.mjs --live --web \
  --url http://127.0.0.1:8791 --token-file "$ROOT/token" --out "$ROOT/accept" \
  > "$ROOT/accept.log" 2>&1

# P5 前台只在明确允许时加 --allow-foreground（会抢焦点）
```

## 下一步（建议顺序）

1. 推送 `feat/gui-kit`；合并前处理最终复审的 deferred 项（`web.download` 的 registry/observe 检查、tab registry 单 owner、可选 P5 前台验收）。
2. dsh-fish 正式接入：把 `hostCua.backend` 设为 `gui-kit`，走工作台 `POST /api/fish/host-cua/mode` 的 observe/managed/off，确认 5 个工具与 v1 一致。
3. 部署：把 `src/gui-kit/systemd/gui-kit.service.example` 按实际用户/路径落到 `scripts/systemd/`（不要直接启用），`dsh-web` 可加 `After/Wants`；再决定是否默认 `backend:'gui-kit'`。
4. 未验证的边界：真实 SaaS 登录/2FA、真实游戏前台、副屏整屏、多 driver、驱动 0.62.1 升级。

## 现场副作用

- 真机验收创建了若干**新的未命名 Notepad 窗口/标签**（都在已有 Notepad 进程里），没有修改或关闭任何已有文档（包括 `资产.txt`）。请手动检查并关闭不需要的窗口。
- 临时目录 `/tmp/gui-kit-live-1795702521`（含 `accept3` 报告、日志、token、媒体）保留；临时服务、驱动、探针 daemon 均已停止，无 `cua-driver` 进程。
- 没有推送、没有合并、没有改线上服务；`main` 工作区仍是线上插件指向。

## 交接时的工作区状态

- 分支干净：`git status` 无改动。
- 最后一次代码提交：`fc53c6c fix(gui-kit): merge top-level capture metadata into snapshots`。
- 本交接文档会再提交一次。
- 台账/报告在 `.superpowers/sdd/2026-11-26-gui-kit/`（git 忽略，属本计划的临时工作区）。
