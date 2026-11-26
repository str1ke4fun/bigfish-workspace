# gui-kit 交接（2026-11-26）

## 一句话

`gui-kit` 已按 21 个任务实现并通过单元/集成测试（`feat/gui-kit`，HEAD `aef35b1`）；宿主窗口路径（P0–P3）真机验收通过，网页路径（P4）已定位并修复 5 个真实驱动适配问题，但**最后一次 `--web` 全链路复跑尚未完成**（运行挂起被手动停止）。分支未推送、未合并、未部署，`main` 未动。

## 位置

- 工作区：`/home/str1k3/src/bigfish-workspace-gui-kit`
- 分支：`feat/gui-kit`
- 起点：`ea5153c`（main）；当前 HEAD：`aef35b1`
- 设计：`docs/superpowers/specs/2026-11-26-gui-kit-design.md`
- 计划：`docs/superpowers/plans/2026-11-26-gui-kit.md`
- 执行台账（每个任务的审查、修复、ruling）：`.superpowers/sdd/2026-11-26-gui-kit/progress.md`
- 最终修复报告：`.superpowers/sdd/2026-11-26-gui-kit/final-fix-report.md`

## 测试状态

- `cd src/gui-kit && node --test` → **479 pass / 0 fail**（HEAD aef35b1）。
- `cd src/dsh-fish && node --test` → **1367 pass / 0 fail**（最后一次全量在 6865e73；之后的提交只改 gui-kit/README，未再跑 dsh-fish）。
- 两个包 `dependencies`/`peerDependencies`/`devDependencies` 仍为 `{}`。

## 真机验收状态

临时服务：`gui-kit serve` 于 `127.0.0.1:8791`，root `/tmp/gui-kit-live-1795689318`，驱动 `cua-driver 0.55.0` 稳定目录。验收脚本：`scripts/gui-kit-acceptance/run.mjs`。

- **`accept3`（P0–P3）通过**：`passed 18 / observed 3 / skipped 3`。覆盖：健康/控制面、observe 租约、窗口列表、full/structure 截图、Notepad 后台输入与回读、后台点击、lease-required/detail-none/input-denied/capture-required 失败矩阵。
- **`accept5`/`accept6`（`--web`）**：P0–P3 + `P4.browser` 通过；`P4.navigate/form/screenshot` 失败。逐层定位并修复：
  1. Win11 记事本必须用 AUMID 后台启动（`name`/`path` 返回 `background_unavailable`）。
  2. AUMID 会把新窗口开进已有 Notepad 进程，不能用返回 pid 找窗口 → 改为启动前后窗口差分。
  3. 0.55.0 的 `browser_prepare` 返回 `prepared_pid`，bind 的 tab 在 `tabs[]`，snapshot 无 `title`。
  4. `set_window_frame` 会重发 CDP target/tab id → 摆窗口后重新 bind 并更新 registry。
  5. 浏览器调用必须带显式 `session`，否则驱动返回 `authorization_host_failed`。
- **`accept7`（最后一次 `--web`）挂起**：300s 无输出，被手动停止；未定位。可能相关：gui-kit 核心 HTTP 客户端没有请求超时（最终审查列为 deferred minor），一个卡住的调用会拖住整个运行。服务与驱动已停止。

`accept3` 的报告仍在 `/tmp/gui-kit-live-1795689318/accept3/report.json`；`accept5/6` 在相邻目录。临时目录未删除。

## 已实现的边界

- 凭证分离：控制 token（`X-Control-Token`）与租约 secret（Bearer）不交叉；secret 32 字节、只存 SHA-256、只返回一次。
- 租约是上限：`detail` 只能收窄不能放大；`structure`/`none` 不带截图；`query` 在 `full` 以下不转发给驱动。
- 网页策略在服务端：`targetId:tabId -> {app, origins, leaseId, session}`，调用方传的 `app` 不参与授权；未知 tab 失败关闭。
- observe 租约不能改桌面/写文件：启动/摆位/导航/上传/下载/对话框/录音/工作区变更都被 `MODE_DENIED`。
- 输入串行：按目标 claim + 锁；等锁后再次校验租约；被撤销的等待者不会执行。
- 坐标点击：必须有已知、同租约、同目标、在图像边界内的 `captureId`；`drag` 也必须带 capture。
- 帧流：有背压（最多一个排队抓帧）、按租约归属、租约结束停止、媒体按保留期清理。
- 工作区：exclusive 才能 `focus`（`bring_to_front`）；`close` 只释放所有权（驱动无关闭工具，`kill_app` 不暴露）。
- 网页：isolated 初始页（about:blank/newtab）允许，导航目的地与后续每次动作都按 origin 校验。
- 验收脚本：默认不前台、不 web；`--live` 才动；默认启动新的最小化 Notepad，并拒绝往启动前已存在的窗口输入。

## 主要取舍 / rulings

- 详细 ruling 全在台账；这里只列会影响后续判断的：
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
# 用 GUI_KIT_ROOT 下生成的 token

# P0–P3
node scripts/gui-kit-acceptance/run.mjs --live \
  --url http://127.0.0.1:8791 --token-file "$ROOT/token" --out "$ROOT/accept"

# P4（去掉 tail/管道，先写文件再看；给核心 client 加超时前建议 timeout 包裹）
timeout 180 node scripts/gui-kit-acceptance/run.mjs --live --web \
  --url http://127.0.0.1:8791 --token-file "$ROOT/token" --out "$ROOT/accept-web" \
  > "$ROOT/accept-web.log" 2>&1
```

P5 前台只在明确允许时加 `--allow-foreground`（会抢焦点）。

## 下一步（建议顺序）

1. **定位 `--web` 挂起**：先给 `src/gui-kit/lib/client.js` 的 `request` 加 `AbortSignal.timeout`（dsh-fish 客户端已有），再复跑；挂起时看 `accept-web.log` 停在哪一步。
2. 复跑 P4，确认 `P4.navigate/form/screenshot` 通过，把 `report.json` 留档。
3. dsh-fish 真机接入验证：临时把 `hostCua.backend` 设为 `gui-kit`，走工作台 `POST /api/fish/host-cua/mode` 的 observe/managed/off，确认 5 个工具与 v1 一致。
4. 部署：把 `src/gui-kit/systemd/gui-kit.service.example` 按实际用户/路径落到 `scripts/systemd/`（不要直接启用），`dsh-web` 可加 `After/Wants`；再决定是否默认 `backend:'gui-kit'`。
5. 推送 `feat/gui-kit`、合并前处理最终复审的 deferred 项（尤其是 `web.download` 的 registry/observe 检查、tab registry 单 owner、核心客户端超时）。
6. 未验证的边界：真实 SaaS 登录/2FA、真实游戏前台、副屏整屏、多 driver、驱动 0.62.1 升级。

## 现场副作用

- 验收/探针创建了若干**新的未命名 Notepad 窗口/标签**（都在已有 Notepad 进程里），没有修改或关闭任何已有文档（包括 `资产.txt`）。请手动检查并关闭不需要的窗口。
- 临时目录 `/tmp/gui-kit-live-1795689318`（含 accept3/5/6/7 报告、日志、token）保留；探针 daemon 与临时服务已停止，无 `cua-driver` 进程。
- 没有推送、没有合并、没有改线上服务；`main` 工作区仍是线上插件指向。

## 交接时的工作区状态

- 分支干净：`git status` 无改动。
- 最后一次代码提交：`aef35b1 fix(gui-kit): carry an explicit driver session for browser calls`。
- 未提交：无；台账/报告在 `.superpowers/sdd/2026-11-26-gui-kit/`（git 忽略，属本计划的临时工作区）。
