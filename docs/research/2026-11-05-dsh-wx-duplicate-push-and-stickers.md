# dsh-wx：重复推送与表情工具不可用排查

日期：2026-11-05　状态：只读排查完成；未改源码、配置或服务

代码行号以 dev 工作区 `src/dsh-wx`（`dev@483b8c8`）为准。下文时间均为本地时间（UTC+8）；
原始日志 `~/.dsh-wx/inbound.jsonl` 里是 UTC，引用时已换算。

## 0. 结论先行

1. **重复推送不是模型重复回答，是耳朵把同一条消息投了多次。**
   16:41–18:13 在 `我需要重新集结部队` 一个会话里投了 16 次，对应 5 条真人消息；
   另外 2 次是她自己的回复被当成入站投了回去。重复来自四层：侧栏 `@` 与
   `capture:` 两条 key 通道、`seen` 被采集清未读后清空、回滚采集给同一条消息换了
   msgId、以及她自己的长回复被树截断导致回声判断反向失效。

2. **她不会发表情，是因为表情工具根本没进她的工具表。**
   插件注册了 7 个 `wx_sticker_*`，提示词也在介绍它们，但 `~/.dsh-fish/config.json`
   的 `tools.restrict` 允许名单只有 10 个微信工具，没有表情工具。当前会话 139 次
   模型请求里，0 次包含任何 `wx_sticker_*`，也 0 次包含 `wx_history`。

## 1. 重复推送

### 1.1 数据来源

- `~/.dsh-wx/inbound.jsonl`：`detected` / `delivered` 记录。
- `~/.dsh-wx/ledger/*.jsonl`：各会话台账，含 `source`（tree / capture / preview / sent）与 `direction`。
- `~/.dsh/sessions/--home-str1k3-.dsh-fish-home--/session-2d758dc0-…/session.v4.jsonl.zstd`：
   会话事件流（1206 个 zstd 帧，逐帧解码后 2646 行）。
- `/home/str1k3/dsh-web.log`：宿主日志。

### 1.2 实测：16 次投递

`我需要重新集结部队`，2026-11-05 本地时间：

| 时间 | key | 内容 | 判定 |
| --- | --- | --- | --- |
| 16:41:01 | 侧栏 `@` | 你什么段位… | 首次 |
| 16:42:21 | `capture:m_aea8…` | 同一句 | 重复 |
| 16:43:28 | `capture:m_605e…` | 同一句 | 重复（又换了 id） |
| 17:01:53 | 侧栏 `@` | 开什么学… | 首次 |
| 17:02:58 | `capture:m_0fcb…` | 你什么段位… | 旧消息重投 |
| 17:02:58 | `capture:m_3ec9…` | 开什么学… | 重复 |
| 17:32:58 | 侧栏 `@` | 星际争霸… | 首次 |
| 17:34:23 | `capture:m_21d1…` | 同一句 | 重复 |
| 17:45:08 | `capture:m_21d1…` | 同一句 | **同 key 再投** |
| 17:59:13 | `capture:m_21d1…` | 同一句 | **同 key 再投** |
| 18:06:18 | 侧栏 `@` | wsl 能截图吗… | 首次 |
| 18:07:28 | 侧栏 `@` | 那能控鼠标不… | 首次 |
| 18:07:28 | `capture:m_24de…` | **她自己的回复** | 回声误投 |
| 18:08:38 | `capture:m_fa34…` | **她自己的回复** | 回声误投 |
| 18:09:18 | `capture:m_3b64…` | 那能控鼠标不… | 重复 |
| 18:13:01 | `capture:m_fc95…` | wsl 能截图吗… | 重复 |

同一句「你什么段位」投了 4 次（17:01 前那次侧栏 + 16:42 / 16:43 / 17:02 三次采集），
「星际争霸」投了 4 次，「wsl 截图」「那能控鼠标」各 2 次。

### 1.3 根因（按触发顺序）

1. **侧栏与采集两条 key 通道各投一次。**
   侧栏 key 是 `会话|@|预览`，采集 key 是 `capture:<msgId>`。`lib/index.js:2009`
   的 `mergedHits` 只按 key 去重，同一条消息以两种 key 进来就会各投一次。
   证据：18:06 侧栏 `@` 与 18:13 capture；18:07 侧栏 `@` 与 18:09 capture。

2. **投递记忆被采集自己清掉。**
   `lib/ear-seen.js:42-55` 的 `forgetReadChats`：侧栏里 `unread=0` 就清掉该会话的
   投递记录。但后台采集点开会话本身会清未读（README 已写明这是接受的行为），
   于是「投递 → 下一轮 unread=0 清 key → 采集再次扫到同一句 @ → 重投」。
   `capture:m_21d1…` 以**完全相同的 key** 在 17:34、17:45、17:59 投了三次。

3. **msgId 不稳定，`dropped` 还会再发射。**
   回滚采集在不同滚动位置会给同一条物理消息算出不同 msgId。台账里她自己的那段
   「能，但靠的是 interop…」出现过 `m_24de` / `m_fbabb` / `m_bbbb` / `m_448e` 四份。
   `lib/capture-run.js:177-195` 的 `onMention` 会扫描 `records + dropped` 并再次
   发射 @；`lib/index.js:1805` 直接 push 到 `pendingCaptureHits`，没有跨轮去重。
   `dropped` 是已入账的预览副本，被反复当成新 @ 发射。

4. **她自己的长回复被截断，回声判断反向失效。**
   `lib/speaker.js:117` 的出站匹配只认「屏上文字以 outbox 原文开头」。实测她发的是
   138 字，树里只读到前 79 字，实际是 outbox 原文以屏上文字开头，匹配失败，
   方向被标成 `in`。
   然后 `lib/index.js:1997` 的 `openChatHit` 没有经过 `freshHits` 的 `ownEcho` 闸，
   直接进了投递池；群里她自己的消息又没有「发送者:」前缀，`looksDM` 把群当成了单聊，
   于是 18:07:28、18:08:38 把她自己的两条回复投了回去。

### 1.4 建议的修法（未实施）

- 合并阶段按 `(会话, 规范化正文, 时间窗)` 去重，不再只按 key；`capture:` key 用
  「会话 + 正文 + 时间桶」的稳定指纹，不用会随滚动变化的 msgId。
- `capture:` 的投递记忆不要跟着 `unread=0` 清；或者让采集查台账里是否已有同文同时
  的已投记录，而不是只依赖内存里的 `seen`。
- `dropped` 不再发射 @，或发射前先确认它没有对应的已投记录。
- `openChatHit` 也要过 `ownEcho`；群聊判定用 directory 的 `kind`，不要用预览前缀；
  outbox 匹配支持「截断/双向前缀」。
- 兜底：同一会话同一句正文 N 分钟内只投一次。

## 2. 表情工具不可用

### 2.1 现状

- 插件注册的 `wx_*` 工具共 18 个，其中表情 7 个：
  `wx_sticker_scan`、`wx_sticker_list`、`wx_sticker_find`、`wx_sticker_tag`、
  `wx_sticker_send`、`wx_sticker_collect`、`wx_sticker_search`。
  `lib/index.js` 的 `promptText()` 也在系统提示里逐条介绍它们。
- 但她的屋子配置 `/home/str1k3/.dsh-fish/config.json`（2026-11-05 09:54 修改）：
  `tools.restrict: true`，`tools.allow` 只有 10 个：
  `wx_see`、`wx_peek`、`wx_click`、`wx_type`、`wx_context`、`wx_task_done`、
  `wx_task_snooze`、`wx_ocr`、`wx_key`、`wx_send`。
  没有表情工具，也没有 `wx_history`。
- `dsh-fish/lib/restrict.js:122` 的最终允许集是 `HER_TOOLS + config.tools.allow`，
  在 agent 创建时收窄；名字不在名单里的工具连 schema 都不会出现。

### 2.2 实测证据

- 当前会话 139 次 `request/header`：90 次是她的 agent（22 个工具），49 次是微信
  子会话（12 个工具）；**0 次包含任何 `wx_sticker_*`，0 次包含 `wx_history`**。
- 她的 22 个工具：10 个鱼工具 + `read_image` + `subagent` + 上述 10 个微信工具。
- 280 次 `tool/call` 里没有任何表情工具调用。
- 索引本身没问题：`~/.dsh-wx/stickers/index.json` 8 条，7 条有描述和标签，
  1 条（`st_00316c…`）为空；收藏面板、发送面板、搜索面板截图都在。

补充：`dsh-web.log` 里的 `[dsh-wx] mounted (… tools=2 …)` 是注册开始前打印的
（`lib/index.js:2165` 在第一个 `reg()` 之前），不是实际工具数，不能据此判断。

### 2.3 建议的修法（未实施）

往 `tools.allow` 里加：

- 最小集：`wx_sticker_find`、`wx_sticker_list`、`wx_sticker_send`
  （索引为空时再加 `wx_sticker_scan`）。
- `wx_sticker_search` 是盲选即发，建议保持关闭。
- `wx_history` 是否给她，单独决定。

改完重启 `dsh-web.service`，让 agent 重新创建时套用新名单。提示词里的
「15 个工具」与实际数量也不一致，建议顺手改成实际数字，避免介绍她看不见的工具。

## 3. 验证边界

- 本次只读：没有改 `src/dsh-wx`、`~/.dsh-fish/config.json`，没有重启服务。
- 会话时间线来自逐帧解码的 `session.v4.jsonl.zstd`；`inbound.jsonl` 是耳朵自己的
  投递记录，两者一致。
- 重复投递的统计只覆盖 `inbound.jsonl` 里记录的投递；如果某次投递在日志写入前
  就失败，不会体现在计数里。
- 表情工具是否加进名单后即时生效，按 `restrict.js` 的注册时机推断为「agent 创建时」，
  需要改配置并重启后实测确认。

## 4. 待办

- [ ] 决定重复推送的修法范围（只加去重兜底，还是连 `seen`/msgId/回声一起改）。
- [ ] 改 `~/.dsh-fish/config.json` 的 `tools.allow`，重启后确认表情工具出现在
      她的 `request/header` 里。
- [ ] 实机验证一次「她发一张收藏表情」的完整链路。
