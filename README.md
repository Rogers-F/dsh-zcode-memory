# DSH ZCode Memory

把 ZCode **v4.0.0**（`a4b44451`，2026-11-23）源码快照中的工作区记忆迁移为 DSH 0.2.2-rc.5 插件。不是只改提示词，也不是向量检索演示：包含文件协议、冻结索引、自动提取、受限工具循环、三种 agent scope、只读管理页，以及上游默认未启用的 recall/Dream 引擎。

**这是行为移植，不是两个宿主的二进制或模型输出完全相同保证。** 已知差异见下方。安装和升级请通过DSH插件页操作。Apache-2.0，独立项目，非 Z.ai/DeepSeek 官方插件。

## 0.5.0 子助手目录发现、受限模式记忆与本机打开

除了逐份固定 SHA-256，也可以**一次授权配置目录及记忆作用域**。仅在已注册的本地 DSH 子助手创建时匹配声明的 `name`；只读该目录顶层的普通 `.md` / `.markdown`，不读 ZCode 笔记、不执行正文、不创建新 preset。目录授权包括以后在这个目录新增或改动的声明，因此只给你信任的来源；不配置就不扫描。项目来源按会话最初的物理目录精确匹配，项目声明优先，`user` 跨项目记忆不会因为项目声明缺失而被偷偷启用。旧文件 pin 不会自动转换成目录授权。授权的是声明和指定的笔记库，不是目录链接指向的其他地方。库根不合格时，该会话不加载或写入记忆，声明中的明确禁权仍然生效。

```yaml
agentDirectoryDiscovery:
  projects:
    /absolute/trusted-project: [project, local]  # 读取该工程的 .zcode/agents 顶层
  user:
    directory: /absolute/trusted-user/agents
    scopes: [project, local]                     # 需要跨项目用户记忆时才明确加入 user
```

仅能调用 `run_code` 的会话：在已验证的无状态 TypeScript 函数体运行器里，记忆后台仅投影和派发该助手获准使用的 `read`、`write`、`edit`，限其自己的记忆目录。插件生成固定的一次文件调用，不执行模型给的程序，不改 DSH 权限。未授权、明确只读、被守卫拒绝、结果无法核实或运行器保留状态时，不宣称已保存。一次写操作已发生但外层回执失败时，请核对笔记再明确重试；本次提取不会重发这次调用或继续执行后续写入。失败不推进提取游标，后续新聊天回合仍按正常规则检查历史。

**受限模式的写权限来自宿主，不来自插件。** 若该会话的文件沙箱不允许写到笔记库，或宿主拒绝了这次文件修改，记忆后台就不写。前台程序内部读过但没有向模型展示的笔记，不给后台覆盖旧内容的依据；后台可以自己申请一次受限读取，再按同一文件版本提出修改。

**本地日志区别：**DSH 会为 `run_code` 的内层工具记录开始与结束，其中可能包括笔记正文和结果片段。插件不另存模型对话；关闭或降级插件不会抹除已有会话日志。

桌面验收：在真正的 DSH Desktop 窗口进入「设置 → 工作区记忆」，选一份笔记，点「用本机应用打开…」，再选择已注册的 Markdown 编辑器。验证打开的是所选原件，不是拷贝；不需要修改或保存。普通浏览器不会显示这个按钮。

## 0.4.0 本机 ZCode 4.1.2 对照

按要求继续使用 **DSH 独立笔记库**，**不做远端设备选择器**。默认改为原版按空白分词（`proseMode: zcode`）；旧版中文增强只有在配置 `enhanced-zh` 时启用。显式要求“记住”时前台仍可以立即写笔记，不受后台三词门槛影响。

用本机安装版和候选插件的真实工具验证了：显式读一行且该范围完整显示、文件未变时，可以整页 Write（会替换未读的尾部，和 ZCode 一样）；宿主自己截断、脱敏或文件已有新修改不能据此覆盖。5 MiB 限制只用于设置页预览；运行时能读超过 5 MiB 的笔记片段。可以读取指向同一本库内普通 Markdown 笔记的符号链接，不允许经链接越界写入或读取其他笔记库。具有多个硬链接的文件不作为独立笔记读取、写入或交给外部编辑器。

本地受信 Desktop 客户端可在笔记预览中选择「用本机应用打开…」，由 DSH 自带的原生文件接口打开已经核实的那一份笔记。其他客户端仍只读。没有向浏览器新增“执行本机程序”的接口。

已确认归属的工作副本，新会话默认总是使用源项目库，即使存在旧版副本库。旧笔记保留、绝不自动搬迁或覆盖。需要延续旧版绑定时显式配置 `legacyBindingPolicy: keep`。

新增独立命令入口 `dsh-zcode-memory --prompt "..." --memory-bench`，不是给 DSH 自己新增参数。bench 使用 DSH SDK profile，需要该 profile 安装并启用插件；普通 prompt 使用原有 headless profile。仅安装 Desktop 版不等于已配置 SDK 或全局终端命令。各入口以 `--help` 和 [对照表](<PARITY.md>) 为准。

若要复用现有 ZCode 子助手的记忆声明，可在 Host 配置按文件授权（不是读取 ZCode 笔记库）：

```yaml
agentProfileSources:
  userDirectory: /physical/user/agents
  users:
    reviewer: { file: review.md, sha256: "<该文件的64位SHA256>" }
  projects:
    /absolute/project:
      reviewer: { file: reviewer.markdown, sha256: "<该文件的64位SHA256>" }
```

在这个例子中，目标 DSH 子助手和 frontmatter 的名字都必须是 `reviewer`。项目文件在其 `.zcode/agents/` 下，已授权同名项目文件优先于用户文件；摘要或路径不匹配不会偷偷回退到另一库。插件只解释记忆作用域及工具名单，不执行正文或额外提权。详情及尚不能等价的宿主行为见[对照表](<PARITY.md>)。

## 0.3.0 源码对照与干净工作区验收（历史基线）

先用 `/memory-status` 查**这个聊天**的开关和当前库里实际有几个事实文件（索引单独算，不显示私有绝对路径）；插件启用不代表已打开的旧聊天会自动生效。使用 `/memory-skip <正文>` 只跳过一次成功回合后的自动提取；使用 `/memory-bench <正文>` 等这一轮处理完再返回。记住没有命令前缀的自然偏好仍走普通提取。`settled` 表示处理完毕，不表示一定有文件。

真实 DSH 受管 worktree 可复用源项目记忆，旧目录里已有记忆时不自动合并。可信管理员还可以在插件 Host 配置中提供精确绑定（下列绝对路径为示例，不能直接替换用户配置）：

```yaml
proseMode: zcode                  # 上游空白三词规则；0.4.0 默认值；需要增强时显式设 enhanced-zh
projectMemoryBindings:
  /absolute/source: { workspaceIdentity: my-project }
  /absolute/managed-copy: { projectDirectory: /absolute/source }
agentMemoryProfiles:
  reviewer: |-
    ---
    name: reviewer
    description: Review project conventions
    memory: project
    tools: [Read]
    disallowedTools: [Write]
    ---
```

这些内联声明**不扩大宿主权限**；只有另行通过 agentProfileSources 授权才读取具名文件。只需本地记忆时不必添加绑定。`zcode` 只控制正文门槛，不是全产品“严格模式”。详见[逐项对照、测试与未支持项](<PARITY.md>)。

## 0.2.1 本地工作区记忆修复（历史基线）

本版验收的是本地工作区记忆：主聊天结束后能后台保存，旧聊天不必关闭，新聊天能从磁盘找到事实；工具没有完整读到记忆时不能据此覆盖丢掉尾部；压缩成功后主会话重新读取索引。真实 DSH 集成验收使用隔离用户目录和脚本模型，不调用真实账户，不代表模型会自动保存每句话。

| 对照 ZCode v4.0.0 | 范围 |
|---|---|
| 一样 | Markdown 事实 + 项目索引、默认不开启、成功回合后的后台提取、已有记忆在新会话中可读；语义召回默认关闭，Dream 没有自动入口。 |
| 有意不同 | 使用 DSH 的独立数据目录，不触碰 ZCode 现有笔记；只读权限优先；查看用页内预览。中文原句也可按词参加提取，不必在汉字之间加空格。 |
| 未移植 | ZCode 桌面按设备独立切换远端记忆设置、CLI `--memory-bench` 和单轮 `memoryExtraction: "skip"`；没有把多个 worktree 自动归并为一个上游工作区。子代理使用 DSH preset/ID 配置，不解析 ZCode frontmatter，也不为受限 preset 增加工具。 |

## 0.2.0 上游基线对齐 ZCode v4.0.0

上游快照从 3.16.1 升到 v4.0.0，`package.json` 的 `engines.dsh` 与五个 peer 依赖同步到 `0.2.2-rc.5`。记忆核心改动逐项落地：

- **消息计数修正。** `~N messages` 不再把公告/指令这类隐藏记录算进对话窗口（DSH 侧按 `source.kind` 的 `runtime-context` / `agent-instructions` 判定），中断标记仍照常计入。3.16.1 会把两者一起算，数字偏大。
- **排空回调。** 提取调度器新增 `onDrained`，在排空那一刻通知宿主；`createMemoryEngine` 可直接透传。
- **循环结构对齐。** `runMemoryAgentLoop` 改成上游 v4.0.0 的 `entries` / `renderRequest` / `executeToolCalls` 形态：每轮从全部 entries 重新渲染请求，策略放行的 call 批量执行，结果按 call 声明顺序原位回填；被拒绝和始终没拿到结果的 call 补错误结果，保证每个 `tool_use` 都有 `tool_result`。新增 `createMemoryAgentRequest()` 把「基座消息 + 工具目录」装配成这一形态。
- **索引截断警告变具体。** 超出 200 行 / 25 KB 时不再只说「只加载了一部分」，而是给出被切掉的行数、起始行，以及被切掉第一行的预览（带词边界回退，不切断 UTF-16 代理对）。新增导出 `MEMORY_INDEX_FILE_NAME`。
- **检索分支独立成模块。** `project-memory-retrieval-branch.ts` 对应到 `src/engine/retrieval-branch.js`，`default-index` / `semantic-recall` 的判定只有这一个所有者；语义召回仍按上游硬编码关闭。
- **提示词标点。** Memory 段的三处破折号改成逗号/冒号，与上游 v4.0.0 一致。

一处有意的 DSH 差异：上游把「Edit 前必须先 Read」搬进了主执行器。DSH 的内存循环持有独立 `readState`，因此这道校验落在批量执行的派发边界上——仍发生在派发之后，所以 Dream 的 `filesTouched` 依旧把被拒的写尝试计入，与上游一致。回归用例见 `test/engine-alignment.test.js`。

## 0.1.4 设置页布局对齐 ZCode

「设置 → 工作区记忆」的视觉结构逐部位对齐 ZCode 3.16.1 的 Settings → Memory：设置卡片行（标题+描述+无文字拨动开关）、胶囊形工作区菜单（图标+下拉单选）、竖分隔线旁的「N 条记忆」计数、36px 内嵌图标搜索框、「文件」标题行+刷新图标按钮、圆角低饱和文件列表（图标方块+文件名+相对时间「刚刚/N 分钟前/今天/昨天/周X/日期」）、虚线空态与原文案。相对时间阈值与文案移植自上游 `memoryUpdatedAt.ts`。

保留三个有意的 DSH 差异：开关带视觉隐藏的状态文字（宿主设置可能加载中/失败/只读，绝不伪装成已关闭）；设置/目录错误就地展示并可重试；文件正文在页内只读预览卡片查看（DSH 没有可打开的外部编辑器），上游此处是「在编辑器打开」按钮组。颜色全部消费 DSH 主题令牌，随宿主明暗主题切换。本版本只改客户端，无 Host 变更，刷新页面即生效。

## 0.1.3 自有客户端传输修复

修复“此DSH传输未提供已授权的Fetch通道”：文件目录和正文读取现在优先使用DSH公开的`connection.rpc.call`，不再假设桌面/隔离客户端一定暴露Fetch。Web与自有载体共用原来的owner保护路由；RPC拒绝不会降级到HTTP或其他主机，路径校验和文件大小限制不变。

本版本同时更新客户端和Host路由，必须完整重启DSH让Host注册新的RPC请求处理，单独刷新页面不够。开关继续使用原生ConfigForms，无需配置地址、Token或API Key。

## 0.1.2 原生设置页与明确开关

新增 **设置 → 工作区记忆**，按工作区浏览索引与事实文件；插件详情页也保留同一个界面。开关通过DSH原生ConfigForms读写同一Host字段，遵循只读权限、revision和写入失败恢复，不另存浏览器状态。

真实关闭时显示蓝色“开启工作区记忆”操作；加载中显示“读取设置…”，失败时就地显示原因和“重新读取设置”，不再把未知状态伪装成“已关闭”。默认值仍为关闭，由用户明确开启以避免额外费用。

## 0.1.1 启用修复

修复0.1.0的 `TypeError: Invalid effect`：Cordis插件入口不能返回普通controller对象，现改为无返回值，控制器通过已有getter获取，清理由已注册effect负责。全部集成测试改为直接加载插件模块，并增加默认关闭、开启、带Connection及卸载的真实启用回归，避免旧包装测试吞掉返回值。

本补丁不改变记忆格式、存储目录、权限或开关设置。若正在运行的DSH已缓存旧模块，需完全退出并重开DSH，不只是刷新浏览器页面。

## 安装与启用

1. DSH 侧栏「插件」→「添加插件」→ 选择本插件交付的 `.tgz` 本地绝对路径。
2. 安装后启用组合包，打开 **设置 → 工作区记忆**（插件详情页也可进入）。
3. 点击 **开启工作区记忆**，然后**新建会话**，或完全退出 DSH 后冷恢复会话；已有会话保持创建时的开关；启用的主会话只在成功压缩后刷新索引。
4. 在新会话让Agent实际保存一条长期偏好，再到该设置页点击刷新，选择工作区和文件查看。尚未生成记忆文件时列表为空，不代表插件失效。
5. 如新插件配置页未出现，刷新当前 GUI；必要时完全退出并重开 DSH。不要另外启动一个 Web 服务来替代现有 GUI。

包安装只需要普通 JS 依赖，无原生模型、Embedding 下载、额外 API key 或依赖构建脚本。若使用原始源码目录安装，先完成 build；交付 `.tgz` 已带客户端 bundle。

## 使用

在对话中说「记住：本项目发布时必须先走 staging」或「忘掉刚才的发布约定」。主 agent 使用原有 read/write/edit 工具管理记忆；不是另加一套要求用户记忆的命令。

成功回合结束后，后台提取会检查最近增量内容，必要时调用同一回合的模型和受限工具写入文件。无值得保存的信息则无操作。记忆不是聊天记录全集，只有四类稳定信息：

| 类型 | 内容 |
|---|---|
| user | 用户角色、知识背景和稳定偏好 |
| feedback | 工作方式的纠正或确认，含 Why / How to apply |
| project | 无法从当前代码/git推导的目标、原因或约束 |
| reference | 外部资料和查找入口 |

已有代码、Git历史、指令文件和临时任务进度不重复存储。上下文压缩不等于长期记忆；记忆内容也不能覆盖更高优先级指令。

### 保留的上游细节

- 上游以空白切分至少 3 词判定用户正文。0.4.0 默认遵循这一门槛。如显式启用 enhanced-zh，则同时用中文分词识别含汉字的真实用户正文；例如「我喜欢用蓝色画图。」可进入后台检查，「好」不会。是否值得保存仍由该回合的模型判断。
- 窗口中出现过前台 Write/Edit 到记忆目录的尝试就跳过后台提取，即使那次工具失败；受限模式依据宿主记录的前台内层文件调用，不解析程序正文，也不把后台自己的写入算进去。
- 每会话最多一个running和一个latest pending，不堆积FIFO；成功/no-op/skip推进游标，失败和取消不推进。
- 默认提取最多5次模型请求，末次返回的工具仍执行；辅助请求最多5000输出token，并选择提供方支持的最低reasoning档位。
- 主对话不会等待提取。会话关闭/插件卸载取消背景工作；迟到结果不能继续写入。常规关闭等待上限60秒。
- 设置关闭只影响新建/冷恢复实例，不热改正在运行的会话。关闭组合包或销毁会话才取消当前实例。

## 存储与查看

默认路径（从DSH自己的home解析，不读取ZCode用户数据）：

```text
$DSH_HOME/zcode-memory/memories/projects/<slug>-<sha256前16位>/memory/
  MEMORY.md
  release-branch-policy.md
  user-preference.md
```

一个事实一个Markdown文件，索引一行一个链接。四类元数据、originSessionId补齐、去重/遗忘规则、完整源prompt均已迁移。索引创建/冷恢复时载入，正常回合不反复读盘，主会话成功压缩后会重新读取。大小限制为 200 行或 25000 个 JS 字符，超限给出明确警告。Windows路径大小写和短路径别名经过规范化处理。

插件页提供工作区列表、文件名搜索、只读Markdown预览和显式刷新；只列记忆目录顶层文件。单文件预览最多5MiB。远程连接的插件界面不请求本机文件；Host 路由要求 owner 身份及可访问本地存储，不是跨设备设置或同步服务。网页预览不执行 HTML，也不自动请求图片和链接。

默认项目记忆写入应用私有目录，不改变工作区项目文件。配置下面的custom project/local scope时，会在工作区的隐藏目录创建对应记忆，这是显式配置的例外。

## 自定义 agent 记忆

使用 profile 补丁为 DSH agent preset 名称指定 scope；也支持确切 agent id。普通子 agent 不会自动获得主 agent 的项目记忆。有明确创建者且父实例仍在运行时，子实例继承父实例冻结的开关。普通 fork 若没有父会话标识，就按新会话读取当前设置；真正冷恢复也读取当前设置。

```yaml
- id: zcode-memory
  config:
    enabled: true
    use: true
    extractionEnabled: true
    customAgents:
      reviewer: project
      architect: user
      private-helper: local
```

| scope | 路径 |
|---|---|
| user | `$DSH_HOME/zcode-memory/agent-memory/<agent-key>/` |
| project | `<workspace>/.dsh/agent-memory/<agent-key>/` |
| local | `<workspace>/.dsh/agent-memory-local/<agent-key>/` |

自定义agent获得完整Persistent Agent Memory提示词和自己的索引；不与主项目库混用。DSH的显式工具禁用/权限守卫仍优先，不为了记忆偷偷恢复被禁用的工具。原生 headless 一次性任务不自动提取；宿主可使用插件 bench 入口，DSH 命令行没有新增 `--memory-bench` 参数。

## 默认关闭的能力不是遗失功能

- **Semantic Recall**：完整manifest/selector/异步prefetch/consume/预算/失效逻辑保留，生产常量仍关闭（与源当前默认分支一致）。DSH 0.2.2-rc.5 的公开 LLM 接口没有已验证的原生 structured-output 合同，所以DSH Adapter明确报告不支持，不能把独立引擎测试误称为DSH语义召回端到端通过。
- **Dream**：完整24h/10min/5其他session gate、PID锁、50轮工具循环、合并整理prompt和一次性memory_update保留并测试；没有新增自动触发。源本身也未接产品触发点。DSH transcript归属/mtime Adapter未作为产品入口接线，未宣称它能从当前DSH历史自动整理。

## 安全、费用与有意差异

1. **本地保存不等于本地推理。** 记忆与提取所需上下文会发给该回合所选模型提供方；消耗token，依赖对应账户额度。未启用额外第三方记忆云服务。
2. 开启记忆授权插件在明确的私有存储目录维护Markdown。前台/后台都走DSH的tool policy与monotonic guards；read-only模式拒绝写入。workspace-write只为这个狭窄应用存储增加例外，不改变普通workspace路径策略。
3. 后台Windows命令使用有限的虚拟只读/窄删除解释器，不启动任意PowerShell。只接受单条literal-path Get-Content/Get-ChildItem/Get-Item/Test-Path和root内Remove-Item；拒绝管道、脚本、重定向、工作目录重定向和后台脱离任务。POSIX Bash保留移植的上游只读分类器；批准的只读Bash可由DSH原工具执行，未做macOS/Linux实机验收。
4. 设置页预览限 5 MiB；运行时读写不沿用此上限。已请求的显式范围完整返回且 revision 未变时可以整份 Write。自动截断的内容不授写权限；继续核验路径、链接和稳定句柄，以原子方式提交。
5. 截断的semantic recall被标记partial，不能凭不完整内容覆盖整个文件；源代码存在较宽松行为，本插件没有复制这个数据丢失风险。
6. 源中将索引包装成可覆盖默认行为的文案未照搬，索引按DSH背景上下文接入；完整上游文本仍保存在来源素材中供对照。
7. 工具名称按DSH的read/write/edit/pwsh适配；模型请求协议、custom scope的`.dsh`目录与原宿主不同。0.1.4 起本地设置页沿用 ZCode 的文件列表布局；没有 v4 桌面的远端设备开关，浏览器只读；本机有原生应用能力时可打开笔记原件。没有承诺模型每次作出同一记忆判断。
8. 0.3.0 不再向主会话重复写入提取请求、正文、用量和回执，已有旧日志不改动。本会话后台请求、响应、工具调用与失败计数可在 Host controller.inspect(sessionId).activity 查看。

## 开发和验收

```text
pnpm install --ignore-scripts
pnpm build
pnpm check
pnpm test
pnpm test:integration
```

默认测试入口会递归包含storage/prompts子目录，不只运行顶层文件。integration使用已安装Electron的Node模式加载真实DSH包，临时HOME/DSH_HOME与本地scripted provider隔离，不读真实凭据、不请求真实模型、不打开替代GUI服务器。非默认安装位置可设置`DSH_INTEGRATION_ELECTRON`和`DSH_INTEGRATION_ROOT`。

0.2.1 历史验收：macOS，DSH 0.2.2-rc.5 / Electron 44.7.0 / Node 24.21.0，157 项单元与组件测试、40 项隔离宿主集成测试全部通过。用受控模型说「我喜欢用蓝色画图。」，第一个聊天不关闭，第二个聊天从索引找到笔记并实际读取「蓝色」；还验证了原生工具截断时旧笔记末行保留、成功压缩才刷新、压缩失败/取消保留旧索引。没有联网测模型判断，也没有改真实用户设置。

## 卸载

在DSH插件页关闭/卸载本组合包；不会自动删除记忆数据。确认不再需要后，用户可自行备份并清理上述独立目录。没有迁移、删除或覆写ZCode已有记忆。

来源与许可：[NOTICE](<NOTICE.md>)、[Apache-2.0](<LICENSE>)、[上游NOTICE](<UPSTREAM-NOTICE.md>)、[逐文件来源hash](<assets/source-manifest.json>)、[Engine来源hash](<src/engine/source-manifest.json>)。
