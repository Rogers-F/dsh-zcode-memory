# ZCode 记忆对照（插件 0.5.0）

源码基线：ZCode 4.0.0 `a4b4445141`；另有本机安装版 4.1.2（CLI 0.18.3）与 DSH Desktop 0.2.2-rc.5 黑盒对照。没有把 4.0.0 源码冒充 4.1.2。目标是上游公开的工作区项目记忆，而不是复刻整个 ZCode 应用，或保证不同模型总是做出同一判断。

| 上游入口 / 验收问题 | 插件状态 | 可复查证据 |
|---|---|---|
| 一条稳定事实怎样保存、找到、忘掉？ | Markdown 事实 + 单行索引；成功回合才自动提取。新会话拿到指针，再由前台读事实。删除事实和指针后，新会话不会继续获得它；不清除已经发生的聊天记录。 | `test/integration/clean-projects.mjs`：两个空项目、随机值、无手工植入记忆、真工具写读删。 |
| 宿主的提醒、工具返回算不算人说的话？ | 窗口统计只含用户和助手对话；已知隐藏时间、技能、索引提醒不重复计数；工具返回仍进入实际模型请求。 | `tests/memory-extraction.test.ts`（上游）；`test/engine-alignment.test.js`、`test/integration/clean-projects.mjs`。 |
| 中文没空格时会发生什么？ | `proseMode: zcode` 使用上游按空白切分至少三词的条件；0.4.0 默认 `zcode`；旧中文增强需显式开启。只决定是否检查，并非决定一定写文件。 | 上游 `core/src/memory/extraction.ts:268–312`；两个真实会话设置对照。 |
| 只跳过一轮，而不是关掉所有记忆？ | `/memory-skip <正文>` 跳过这一轮**结束时**的自动提取。仍能读已有记忆/前台写，下一轮正常。服务按实际提交的消息 ID 和实际接纳回合绑定。正文提到 `skip` 不算命令。跳过不删除消息、不推进游标，也不是隐私过滤。 | 上游 `core/src/runtime/methods/turn.ts:1006–1012`；`test/integration/turn-policy.mjs`。 |
| 如何确认本会话启用？后台完成不等于写了文件？ | `/memory-status` 报告会话开关、当前库顶层事实文件数（索引单列）及后台任务状态；`/memory-bench <正文>` 等本会话排空、分开报告主回合与提取结果；`settled` 可以是无需保存。普通原生 headless 一次性任务默认不自动提取、已有索引仍可读。 | 真 DSH Commands、HeadlessStartup、NativeToolExecutor 与脚本模型；未运行真实网络模型。 |
| 项目分身何时共享？ | DSH 受管 worktree 采用宿主归属记录并核实实际 Git 登记；未登记的手工作业树、同名无关项目都不自动共享。支持精确绝对路径的可信手工绑定。0.4.0 默认使用已确认的源库；副本旧库保留在目录中并报告诊断，不移动、删或合并文件。`legacyBindingPolicy: keep` 才选用旧行为。 | 上游 `core/src/runtime/helpers/project-memory.ts:9–26`；`test/identity.test.js`、`test/integration/identity.mjs`。 |
| 小助手如何选择和限制自己的笔记？ | 接受配置内联 Markdown，也可按精确目录、具名子助手、文件名和 SHA-256 授权加载现有项目/用户 agent 声明；同名已授权项目文件优先。`user/project/local` 分库；已有 DSH 工具名单与声明交集，明确禁用优先。0.5.0 也支持按物理用户/工程目录和作用域一次授权、自动发现同名子助手。不能自动授予跨项目用户记忆、执行 Markdown 正文或恢复禁用工具。此为功能适配，不是 ZCode 配置加载器的完整移植。 | `core/src/subagent/persistent-memory.ts:18–65`；真实子助手 guard、已存在目录及非法声明用例。 |
| 长聊压缩、并行提取、失败重试？ | 已有实现：成功压缩后刷新，读取失败保留旧索引；一项进行中 + 最新一项排队；失败/取消不推进游标。区分显式范围与自动截断：显式范围读完整时可整页 Write，自动截断不授写权限。 | `test/integration/compact-index.mjs`、`test/engine-extraction.test.js`、`test/bridge-regression.test.js`。 |
| 模型和提取日志？ | 后台沿用已完成回合的 provider/model 路由，使用宿主正常调用、取消与工具守卫。插件不复制后台模型请求到 Session；使用 PTC 时宿主记录内层工具参数及回执，笔记文字可能随调用保存在本地日志。插件自己的诊断保留计数。不删除旧版本已写日志。 | 上游 `core/src/runtime/helpers/project-memory-agent.ts:43–89` 的 `skipTranscript`；`test/integration/turn-policy.mjs` 与 `clean-projects.mjs`。 |
| 语义召回 / Dream 是否要自动开启？ | 不开启：ZCode v4.0.0 的语义分支默认关闭，Dream 没有产品自动入口。独立引擎测试不代表 DSH 线上具备原生结构化输出和跨会话 Dream 整理。 | `core/src/memory/project-memory-retrieval-branch.ts`；`test/engine-recall.test.js`、`test/engine-dream.test.js`。 |

## 与本机 4.1.2 新增黑盒对照

| 输入 | ZCode 4.1.2 CLI / DSH 插件默认行为 |
|---|---|
| 独立会话无空格中文，在 bench 中是否额外检查 | 安装版返回 0 次；候选默认也是 0，显式增强时才为 1。 |
| 文件共三行，显式 Read 第一行，再 Write 新的全文 | 在未并发修改时两端均实际替换成功。若要保留尾部，请用局部 Edit，而不是 Write。 |
| 大于 5 MiB 的笔记，显式仅读第一行 | 两端均得到首行；设置页的 5 MiB 预览限制保留。 |
| 最终文件是指向同库普通笔记的链接 | 两端可读回真实正文。插件仅对库内文件支持此读取，不授予越界访问、写入链接或对目录链接的访问。 |

## 例外和剩余宿主差异

1. **跨设备设置。** ZCode 桌面 `MemorySettingsSection.tsx:56–101,119–141` 可选择设备并访问对应服务。DSH rc.5 的 `connection` 指向当前获授权的 Host；`dsh-api-remotes` 并不提供配对设备的服务发现。插件可操作当前 Host 的开关，但没有多设备选择器、断线保留设备选中态或远端设置 attachment。没有新造未经授权的网络通道；未做真实两设备测试。
2. **后台模型访问代际 / Off-Peak。** DSH 只公开单次派发的 prepared handle，不暴露主回合可复用的模型对象。即便路由名一致，热替换适配器、账号轮换、一次性凭据后，也不能保证访问绑定完全相同。支持单轮 skip，不伪造 Off-Peak 任务派发。
3. **原生命令行 flag。** DSH 自身的参数表及单次任务退出逻辑不等于 ZCode。`/memory-bench` 是插件命令，`controller.runMemoryPrompt(agent, text, {mode: 'bench'})` 是受信宿主入口；**不是** `dsh --memory-bench`。另有 `dsh-zcode-memory --prompt ... --memory-bench` 使用插件随包 CLI；不会改写 DSH 的入口参数表。
4. **工具执行模式。** 原生工具、无状态 TypeScript 函数体 PTC 分别走现有 DSH 执行器。后者只接受受限的 read/write/edit 数据，再由插件提交固定程序；须有当前助手可执行的对应 SDK binding。明确禁权、未知/持久化运行器不走这条适配。外层与内层回执不确定时停止本次提取，不当成文件保存成功。
5. **宿主差异。** 项目/子助手目录使用 DSH 私有存储；不读 ZCode 真实用户库。可用原生 Desktop 路径/应用关联时能打开编辑器；Web 无受信原生入口故仍只读。普通 fork 没有明确父身份时按新会话处理。项目分身已有旧库时不静默迁移；非本库链接、宿主禁权、Windows 受限命令及让笔记高过系统指令的行为不照搬。不能从这些偏差推导出“完美对齐”。
