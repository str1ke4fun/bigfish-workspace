# 成熟 Agent / Bot 的工具聚合与渐进式披露

- 日期：2026-11-06
- 状态：独立调研；未实施

## 结论

成熟的 agent 框架面对大量工具时，主流做法不是把所有工具改成一个 `action + args` 弱类型入口，而是在模型请求运行时保留少量高频工具，把低频工具放在可搜索的命名空间或工具集后面，只有发现相关能力时才把该工具的完整 schema 交给模型。执行层仍调用原来的类型化 handler，工具是否可见也不替代权限校验。

对大肥鱼而言，完整的渐进式披露需要 DSH 在每次模型请求中动态构造可见 schema。现有 `dsh-tools 0.2.1-rc.5` 插件接口提供固定注册与按 agent 收窄，没有已确认的逐轮 schema 延迟加载能力。因此，现阶段可以用类别聚合减少入口，但这只是折中；如果要接近成熟平台的工具搜索架构，需要在 DSH 的模型请求 / 工具运行层增加 provider-neutral 的动态工具目录和 schema 装载。

## 调研范围

这里的“成熟 bot”聚焦于有正式工具调用、运行时编排和工具治理能力的 agent 框架，而不是聊天平台的消息机器人 SDK。核对了 Anthropic Claude Platform 的 Tool Search / Context Management、OpenAI Responses API / Agents SDK 的 Tool Search，以及 Microsoft Agent Framework 的运行时工具增删与 agent-as-tool 文档。资料均为平台官方文档；厂商公布的 token 节省和准确率结果按厂商内部测试数据看待，不当作对大肥鱼效果的保证。

## 成熟方案共同采用的结构

### 1. 工具目录与工具执行分离

系统维护完整、可信的工具注册表，但初始模型请求不必携带所有工具的完整定义。工具搜索返回少量匹配工具，模型随后用这些工具各自的名称和严格参数 schema 正常发起调用。OpenAI 区分 hosted search（候选工具已知，由 provider 查找）和 client-executed search（应用按项目状态、权限或内部目录查找）；Anthropic 允许内置 regex / BM25 搜索，也允许应用实现自定义发现。两者都是“延迟呈现原工具定义”，不是要求应用把所有执行路由编码进一个通用 dispatcher。

这点对大肥鱼最重要：搜索 / 目录是“找到该用哪个能力”，原工具是“用有清楚参数和语义的能力”。目录检索不应变成绕开现有工具执行路径的第二套实现。

### 2. 高频工具常驻，低频工具按需加载

Anthropic 建议把少数最关键、常用的工具留在初始请求，其余工具设为 deferred；其文档以 10 个以上工具作为考虑 tool search 的信号，并指出搜索会增加一步延迟。OpenAI 同样支持同一命名空间中混合即时可用和延迟加载的工具。

OpenAI 特别建议按用户意图把工具放进短而清楚的 namespace / MCP server，而不是维护长平铺清单；每组尽量少于 10 个函数，分组描述只说清用途，细节放在延迟加载的工具定义里。按工具数而非用户意图分组，会让工具名变短，却没有帮助模型判断什么时候该用。

Anthropic 报告 Tool Search 在其内部测试中把某些多服务器任务的工具 token 使用降低 85%，并报告部分 MCP 评测准确率改善。这是 Anthropic 指定模型、工具库和评测下的内部结果，只能说明该架构值得测试，不能推导为大肥鱼会有相同收益。

### 3. 动态可见性由模型请求运行时管理

OpenAI 的 API 通过 `defer_loading` 和 `tool_search` 在请求过程中加载 schema；Agents SDK 负责将发现的工具放进后续模型上下文。Microsoft Agent Framework 提供运行期间 `add_tools()` / `remove_tools()` 控制可用工具，也提供按每次 run 附加工具的入口。

这些能力放在模型调用与工具编排层，而不只靠插件安装时的注册表。它们能根据当轮意图构造 schema 集合；插件级静态 `register()` 仍适合定义稳定的业务工具和执行函数，但不负责解决每轮上下文大小。

### 4. 聚合应发生在职责边界，不是把人格也拆碎

Microsoft Agent Framework 将有界职责的 agent 包装成一个普通工具，让主 agent 只看见专长名称、短描述和输入参数；官方也提示，子 agent 会增加完整模型调用延迟、不会自动继承主 agent 的上下文，路由质量依赖工具描述。

这适合隔离清楚、能独立完成的子任务，不适合作为大肥鱼微信入口的默认方案。把微信全部转给一个子 agent，可能让消息、身份上下文和回复口吻在委托边界丢失，也会增加额外推理轮次。对这个需求，优先做工具 schema 的发现与延迟加载，保持大肥鱼本人负责理解和说话；只有确实形成独立业务角色时，才考虑 agent-as-tool。

### 5. 上下文优化要按来源分别处理

工具搜索只减少尚未使用的工具定义，不会清除已返回的工具结果、长对话历史或重复的人设提示。Anthropic 将工具搜索、程序化工具调用、提示缓存和上下文编辑作为针对不同压力源的独立手段：搜索减少初始工具 schema；程序化调用减少多步调用产生的中间结果；上下文编辑处理过时结果；提示缓存降低重复输入成本，但不减少上下文 token 本身。

对本任务应先量当前请求的 WX schema / prompt token；若长对话真正占用来自历史工具结果，单做工具聚合不会解决全部问题。

## 对照大肥鱼现状

- 核对过的源码快照中，main 有 14 个 WX 注册入口，dev `483b8c8` 有 18 个，dev 的 WX system prompt 写着 15。工具数量和说明有版本漂移，后续工具发现目录应从注册元数据生成或测试校验，避免再手工维护不一致清单。
- `src/dsh-wx/lib/index.js` 将工具通过 `ctx.tools.register()` 注册；`dsh-fish` 在 agent 创建时使用 `tools.restrict()` 收窄工具集合。现有调用约束是静态注册 / agent 范围过滤，不等同于按每条用户消息动态装载 schema。
- WX 界面通过同一 GUI 锁串行操作。把几个低层入口聚合时仍需调用同一套内部业务函数，保持锁、校验、回执和错误路径；不应在另一个入口中模拟或绕过这些保障。
- 当前 `dsh-wx` prompt 详细列出多个 UI 操作步骤和边界，同时每个工具 description 也带有用途与约束。说明应有清晰的唯一来源：模型要做选择时留下短而有辨识度的描述；确切参数留在 schema；代码强制执行的策略以执行层为准；只在特定流程需要的教程按需返回。
- 大肥鱼需要保留一条稳定的对话身份和 WX 流程边界。为了减少 schema，不能让一般主机对话默认触发微信目录查询或把所有日常回答变成“选工具—读手册—再回答”。

## 建议的目标架构

### 请求可见层

在 host / provider adapter 处新增动态可见工具集合。它读取当轮触发来源和请求类型，构造最小 schema 集合；模型如果遇到未预装的低频需求，可调用搜索工具，从已审核目录中发现相应工具并把完整 schema 加入本轮后续请求。

可采用以下初始披露策略作为待验证的假设：

- 普通主机对话：只带大肥鱼自身的记忆、提醒等能力；WX 工具不因“她能看见”就默认常驻。
- 微信通知 / 被明确要求查看会话：按流程提供 `wx_peek`、`wx_send`、必要的上下文 / 任务能力。
- 只有界面异常或用户明确要求操作时，才发现并加载截图、点击、OCR、键盘等 `wx_ui` 能力。
- 表情作为独立 `wx_stickers` 能力组；表情查找与发送的工具说明分别明确，维护索引的低频能力按需加载。

触发来源比让一个分类器猜普通消息意图更可靠；“普通主机对话不暴露 WX 工具”的策略必须先验证是否与大肥鱼现有工作流相容，不能直接把工具隐藏导致她无法处理微信通知。

### 工具目录与 schema

工具定义由一份可信目录维护，字段至少包含：稳定名称、短用途描述、精确参数 schema、所属意图 / namespace、是否默认加载、效果类别（只读 / 本地写入 / GUI 动作 / 对外发送）、执行 handler。发现器只返回目录中已审核的定义，不接受模型自行提供可执行代码或自由路由名称。

可优先沿用原子工具的独立 schema，并按意图分组为 `wx_conversation`、`wx_ui`、`wx_stickers` 等 namespace。普通读取与对外发送不要为了减少 schema 合成一个无差别的 `wx` 操作；类别边界要匹配模型的真实选择问题。

### 执行与安全层

可见性、工具选择、权限检查分三层：

1. 目录 / tool search 决定哪些审核过的工具可以进入候选 schema。
2. 模型选择要调用哪个具体工具及其参数。
3. 原业务 handler 在执行时再次验证会话、当前状态、白名单、主机意图、@ 条件、频率、permit 绑定与一次性消费，并产生原有回执。

工具被发现不代表调用被授权；工具未在本轮 schema 中出现时也不能通过 dispatcher 任意执行。特别是提醒 permit 的绕过范围不能因新入口而扩大。

## 分阶段实现判断

1. **近期兼容现有宿主**：减少 WX prompt 与工具 descriptions 的重复教程；保留高意图直达工具，把低频 UI 原语与索引维护聚合为少量类别入口。此法降低当前 schema 个数，但不会达到真正 deferred schema 的效果，应按先前方案文档的“类别聚合”定位。
2. **完整渐进披露**：为 DSH 工具层增加 request-scoped 的 schema 过滤 / 按需工具搜索，并在模型协议适配器中支持加载原注册工具的定义。注册目录仍稳定，per-agent allowlist 是上限，动态加载只能在其交集内工作。
3. **不要先做通用 dispatcher**：除非宿主协议只能暴露一个工具，否则不推荐 `wx({action, args})` 取代所有原子 schema。它会把精确参数校验移到运行时、扩大动作分发面，并令每个调用都依赖模型正确拼写 action。若短期只能 dispatcher 化，按高内聚小类拆分、使用枚举 action 和严格分支校验，并对每个 action 跑与旧 handler 相同的安全检查。

## 验证方法

在 main/dev 固定提交上分别记录模型实际收到的 WX schema token 数、WX prompt token 数和每个请求携带的工具清单。用代表性样本比较：普通主机闲聊、微信通知回复、查历史上下文、提醒到点发送、收藏表情查找 / 发送、界面故障排查。

记录工具选择准确率、调用成功率、错误参数、无必要搜索次数、工具往返数、总延迟和自然度盲评。还要覆盖拒绝越权会话、permit 会话 / 原文不匹配、permit 重复使用、GUI 操作并发等安全回归。上下文下降但常见任务多一轮搜索，或大肥鱼说话更像工具说明书，都不算通过。

## 来源

- Anthropic，**Introducing advanced tool use on the Claude Developer Platform**（2025-11-24）：Tool Search、deferred tools、常用工具常驻与内部评测。https://www.anthropic.com/engineering/advanced-tool-use
- Anthropic Claude Platform，**Tool search tool**：搜索匹配与 schema 加载、内置和自定义搜索、参数与限制。https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool
- Anthropic Claude Platform，**Manage tool context**：工具定义、工具结果、提示缓存、上下文编辑对应不同上下文压力。https://platform.claude.com/docs/en/agents-and-tools/tool-use/manage-tool-context
- OpenAI API，**Tool search**：hosted / client-executed 两种搜索、延迟 schema、namespace 分组和工具缓存。https://developers.openai.com/api/docs/guides/tools-tool-search
- OpenAI API，**Deployment checklist**：按用户意图分组、namespace 描述与规模建议。https://developers.openai.com/api/docs/guides/deployment-checklist
- OpenAI Agents SDK，**Tools**：namespace、Deferred loading 与 tool search 的 SDK 行为。https://openai.github.io/openai-agents-python/tools/
- Microsoft Learn，**Using function tools with an agent**：运行期间通过 `add_tools()` / `remove_tools()` 控制工具。https://learn.microsoft.com/en-us/agent-framework/agents/tools/function-tools
- Microsoft Learn，**Agents as Tools**：专长 agent 委托模式及延迟、上下文隔离、路由风险。https://learn.microsoft.com/en-us/agent-framework/journey/agents-as-tools

## 边界

本调研比较官方公开的 agent 工具架构能力，不代表这些 provider 的 API 适配器能直接接入当前大肥鱼宿主或模型账户。OpenAI 当前 tool search 的支持范围受 Responses API / 模型限制；Anthropic 文档中的效果数据是厂商内部结果。当前项目最相关的约束仍是 DSH host 的工具 schema 生命周期，需在实施前重新核对目标运行时版本。
