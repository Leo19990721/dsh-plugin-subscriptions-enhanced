# Subscriptions Enhanced

## 0.4.39

- Codex 对话请求采用官方 CLI 使用的 Zstd 无损压缩，减少长对话和连续工具调用的上传量。历史消息、工具结果和图片仍按原有规则完整发送。
- 订阅流正常结束后，短暂接收剩余的 HTTP 数据，让后续请求可以复用连接。停止或解析失败时立即取消；已完成的响应不会因为收尾断线而重发。

## 0.4.38

- 修复非 Antigravity 根会话（如 Codex）在可信原生唤醒下跨模型派发或续派 Antigravity 子代理时误报 `AGY_CHAT_ONLY` 的问题：
  - `agy-local-lineage` 在 `agent/pre-step` 中不再把 `plugin:<name>` 事件提醒、已校验的原生定时任务（`schedule`）及已预留的原生 `/goal` 轮次的可信来源认定局限于 Antigravity 根会话，使 Codex 等普通根会话在收到可信原生唤醒后，通过 `subagent`、`subagent_fork` 或 `send_message` 派发及续派 Antigravity（如 Gemini 4 Neon）子代理时能正确传递信任链。
  - 将插件事件唤醒来源（`pluginReminder`）通过内存血缘传递给派生子代理、中继及结案回传，并补齐调度开关热关闭（`allowPluginReminders`、`allowScheduledTasks`、`allowGoalContinuation`）及代际失效校验；同时按当步实际选用模型把全局 `tools.guard` 限定到 Antigravity 会话，确保热关闭仅中止对应来源的 Antigravity 子代理与工具调用，不拦截 Codex 自身普通工具，也不误伤 Codex 自身回合或原生 `/goal` 推进。
  - 保持所有安全边界不变：空白根会话、仅跑过定时任务的根会话、子代理直投插件事件、`webhook`、伪造 `schedule`/`goal`、非 owner 身份、队列编辑、`steer`/`inject`、混投及 `pre-step` 伪造消息继续一律拒绝并阻断在调用 ACP 之前。

## 0.4.37

- 修复 Antigravity 源端预压交接在 Windows 上被 ACP 拒绝的问题：
  - 将 `ephemeral` 辅助会话（用于 `/compact` 摘要压缩及 `session-title`）的隔离目录从命中 Windows 保留设备名的 `aux/<uuid>` 调整为 `ephemeral/<uuid>`，消除官方 `agy` 启动语言服务器时的 `-32603` 拒绝。
  - 取消辅助压缩提示词在 120,000 字符处掐掉中间内容的静默截断逻辑，改为复用现有 ACP 单帧传输预算（`LOCAL_PROMPT_BYTES = 16 MiB - 512 KiB`）完整保留待压缩文本；超出预算时在打开 ACP 前显式返回 `AGY_PROMPT_TOO_LARGE`，由 DSH 转交目标端处理，避免将未总结的历史当作已压缩落盘。
  - 统一辅助流在建连、选模和回合收尾阶段的 `asLocalError` 映射，并拒绝无正文或被对端中断的残缺结果，保留背景消息排除、只读沙箱隔离、权限控制和中止取消语义。

## 0.4.36

- 缩短 CLI 版本号缓存周期并联动目录刷新：
  - 将 `NpmCliVersionCache` 成功缓存 TTL 从 6 小时调整为 1 小时，减少新发布模型因旧客户端版本号门控而延迟出现的情况。
  - 每小时后台目录刷新前主动失效 `codexVersion` 和 `claudeVersion` 缓存，自动拉取最新稳定版 npm CLI 版本号。
  - 将 Codex 离线保底版本号 `CODEX_CLIENT_VERSION` 抬升至 `0.177.3`（仅在 npm 不可达时兜底，线上仍优先动态使用最新稳定版）。
- `provider-settings.json` 新增 `hiddenModels` 黑名单字段：
  - 支持在配置中按模型 ID 列表隐藏指定旧模型（自动去重并校验非空字符串数组），未列入黑名单的新发布模型默认自动展示。
  - 同时保留既有 `visibleModels` 白名单兼容逻辑；两者并存时优先执行 `hiddenModels` 隐藏规则。

## 0.4.35

- 定向放行官方内置生图子代理 `image-generator`：
  - **Fail-Closed 子代理钩子**：新增 `PreToolUse` 过滤钩子（`agy-local-subagent-hook.js`），仅放行根会话调用 `invoke_subagent(TypeName="image-generator")`（`Workspace` 省略或为 `inherit`）以及该子代理向根会话回传的 `send_message`；其余内置异步子代理、自定义类型、跨工作区调用、`ephemeral` 临时会话及畸形或超限输入一律拦截。
  - **受限模式 `brain/` 图片只读放行**：扩展 `agyBrainMediaAccess`，在「工作区内」和「只读」模式下按严格文件名校验只读放行当前会话 `brain/<id>/<image>` 及 `brain/<id>/.user_uploaded/<image>`（`png`/`jpg`/`jpeg`/`webp`/`gif`），继续拦截写入及越界访问。
  - **钩子进程作用域收紧**：将 `ELECTRON_RUN_AS_NODE=1` 限定在子代理钩子与文件钩子自身命令执行区间，不再透传至 `agy` 子进程环境；补齐 `realpathSync.native` 规范路径比对以稳妥识别直接执行入口。

## 0.4.34

- 完成 7 项全路由对等修复：
  - **规则防截断分片加载**：精简隔离 `GEMINI.md`（仅保留 DSH 协议、受限提示及短人设），将全局（含 `~/.agents/AGENTS.md`）及项目根到当前目录的 `AGENTS.md`、`CLAUDE.md`、`*.local.md`（含超长人设）按 20,000 字节 UTF-8 分片原子写入 `config/rules/dsh-rule-*.md`（`always_on`），规避 CLI 24 KB 截断。
  - **原生工具全模式桥接**：所有权限模式统一桥接原生 `pwsh`、`bash`、`read_image`，直接声明 `windows_desktop`，补齐 `remote`、`local`、`windows` 前缀及 `local_*` 公开返回值；`review` 审批模式对本机回环桥接一次放行并继续交由 DSH 管线审批。
  - **内置不可见工具统一改导**：通过 `PreToolUse` 无条件拦截 Antigravity 内置不可见的 `ask_question`、`update_steps`、`schedule`（连同原有异步子代理/工作流拦截），明确改导到 DSH 原生 `ask_user_question`、`todo_write`、`schedule_*` 或直接回复。
  - **用户图片附带引用元信息**：向 Antigravity 发送用户图片时附带 `attachmentId` 引用元信息，便于直接传给 `image_generate.referenceImages` 进行编辑或参考生图。
  - **MCP 返回图预算缩放**：MCP 工具返回图片按 2048px 长边、单张 2.5 MB、总计 8 MB 自动缩放或省略以防超出 ACP 帧预算；受限模式同步只读放行当前会话 `brain/.system_generated/steps/*/media_*` 卸出媒体。
  - **多订阅出站图片限流对齐**：Codex、Grok、Copilot 对齐 Claude 的单图缩放上限及整请求 base64 预算卸载触发（`IMAGE_OFFLOAD_REQUIRED`），Copilot 递归检查 `tool-result` 嵌套图片块以正确设置 `copilot-vision-request` 请求头。
  - **额度接口健康诊断**：`subscription_quota_status` 新增 `health`、`unavailableReason`、`exhaustedGroups`、`cooldownUntil`，纳入账户池冷却计数、部分或全部窗口耗尽、无公开路由及 Antigravity 离线或未登录状态判断。
- 对接 AGY 子代理错误诊断只读协同：子代理以 `stopReason: 'error'` 结案回传父会话时，通过可选只读接口读取 `dsh-harness-enhanced` 提供的诊断摘要（1.5 秒超时、上限 1024 字符、去重且失败静默降级），辅助定位失败原因且不干扰正常投递。

## 0.4.33

- 修复 Antigravity 尚未发出预发帧时连发插话导致前序消息、截图或附件被 steer 静默丢弃的问题：未发出的同轮用户输入、图片、附件及原生回传会自动合并到下一步一并发送，切离模型、已有后续非空回复或回合结束时自动清理，不重复投递。
- 修复同轮重开 ACP 交接历史时丢失已结束但无正文前序消息的问题：在开放回合历史中保留前序已结束步骤的用户输入（含纯图片/附件占位）和 owner 原生回传，同时避免重复携带已合并的输入且不误带自动化提醒。
- 补齐预发阶段中止检查及会话释放时的精确 `createdAt` 匹配，避免热重载排空或延迟释放误伤健康 ACP 进程或同 ID 新会话。

## 0.4.32

- Antigravity 插件热重载或停用时改走优雅排空：正在执行的前台回合不会被立即强杀，继续沿用原有 MCP 桥接、审批和钩子完成收尾；空闲 ACP 进程转为后台异步回收，不再阻塞 DSH 热重载。
- Host 真正关闭（`UNLOADING`）时继续同步强停所有子进程并清理状态，不遗留后台孤儿进程。
- 热重载后跨代切换统一协调会话调度、`binding.json` 写入和目录租约交接，新旧代不抢写同一会话目录；Codex、Claude、Grok 和 GitHub Copilot 四个订阅提供方保持原有 Cordis 隔离作用域。

## 0.4.31

- 同一 DSH 会话在 Antigravity 空闲回收、重启或切换配置后沿用同一个私有 MCP 工具前缀，避免续聊不断积累失效的工具名。旧历史不重写，首次升级后会切换到固定前缀。
- 不同会话使用独立的工具前缀，每次建连重新分配本机端口和访问令牌；「工作区内」和「只读」继续只放行当前桥接公布的工具名。

## 0.4.29

- 将 DSH 工具、子代理、问答、定时任务和权限引导放在 Antigravity 规则文件开头，避免长规则触发 CLI 的约 24 KB 截断时丢失引导。
- 受限模式通过 `PreToolUse` 提前拦截内置命令和越界文件操作，把原因返回给模型，避免误调用后整轮没有正文。
- 受限模式关闭 `allowNonWorkspaceAccess`，防止 CLI 绕过审批直接读取工作区外文件；已授权的附件、技能和归档仍可按原规则读取。
- 修复 Windows 11 未启用开发者模式时的技能镜像恢复：CLI 写下 `.migrated` 后，即使回链创建失败，续聊也能重新找到技能。

## 0.4.28

- 恢复本机 Google Antigravity 用量胶囊自动加载：连接就绪且胶囊在前台可见时，每 10 分钟或跨过额度重置时间刷新；失败后等 60 秒再试。远程 Google 额度仍读取缓存，由用户手动刷新。
- 打开用量弹窗或展开 Google Antigravity 管理卡片时，共享 5 分钟内且未跨重置时间的额度；过期自动查询。保留 `0.4.27` 的代理恢复和受限模式只读支持。

## 0.4.27

- DSH 先启动、代理后开启时，Google Antigravity 会在本机代理或网卡变化后重新检查，恢复模型列表。等待期间只检查本机网络状态；已就绪、未登录或未安装 CLI 时不运行恢复监视器。Google 额度改为按需查询，聊天输入框停留时不再定时刷新。
- 「工作区内」和「只读」模式可直接读取权限范围内的文件、当前会话的受管技能、已上传附件和对话归档。附件和归档的只读权限可跨轮使用；写入仍沿用 DSH 沙箱与审批。桌面不可写时，模型会优先将草稿留在工作区。

## 0.4.26

- 修复 Antigravity 在 DSH「工作区内」和「只读」模式下误调内置终端后停止回复的问题。当前会话启用的 `pwsh` 或 `bash` 现在可直接调用，沿用 DSH 沙箱及审批；没有终端时会指引模型直接完成回复。
- 误调内置终端或后台任务工具时会返回 DSH 策略原因；「只读」下内置文件写入和编辑也有同样提示。保留原来的静态权限规则，切换权限后按新模式重开连接并优先续用原官方会话。

## 0.4.25

- Antigravity 保持技能和相对资源的分层覆盖；有效技能清单与现有镜像一致时跳过复制。确认 ACP 退出后回收受管镜像，下次续聊按需重建。
- 隔离进程共用插件自管的 `_shared/npm-cache`，会话主目录、应用数据和临时目录仍相互隔离；释放会话和后台清扫时清除历史逐会话 npm 缓存。
- 空闲 10 分钟后释放 ACP。启动后和运行期间清理无租约的冷缓存，仅在 Host 能确认会话已删除、无调度引用且超过一天宽限期时回收整棵孤儿目录。仍存在的会话保留绑定、归档和官方续聊数据。

## 0.4.24

- 本机已安装插件可通过 DSH V4 原生队列，以 `source.kind: 'plugin:<name>'` 唤醒 owner 已交互过的 Antigravity 根会话，复用现有 ACP 会话及权限。`google.allowPluginReminders` 默认开启，可在插件配置中热关闭；`form: 'instructions'` 不作为提醒处理。
- 校准 README 中 `codexTaste.enabled` 的生效说明：关闭后从下一步起停止加入 Taste 系统提示和新 Steer，历史 Steer 不会被重写。

## 0.4.23

- 重做「设置 → 模型」的 Google Antigravity 卡片：连接状态和常用操作放在顶部，展开后可查看和刷新订阅额度，以及管理定时任务与 `/goal` 的开关。
- 内置 `gpt-with-taste` Steer 引擎，默认仅为 Codex 和 OpenAI GPT/o 系列加入回复风格指引。按每一步实际选用的模型判断，不影响 Gemini、Claude 等其他模型；可用 `codexTaste.enabled: false` 即时关闭。

## 0.4.22

- 普通模式可选择本机官方 Antigravity ACP 目录提供的 Claude Opus 和 Claude Sonnet。当前两款 5.5 的思考档位为 Low、Medium、High，默认 High；写作模式仍只使用 Gemini。
- `subscription_quota_status` 同步返回这两类 Claude 的公开 Antigravity 路由，继续过滤非公开标签。远程会话额度接口维持原样。

## 0.4.21

- 远程会话的输入框显示归属主机的订阅额度，面板提供主机名、读取时间和手动刷新；离线时保留并标注最近一次成功读到的快照。支持 Antigravity、Codex、Claude 和 Grok 用量，Copilot 仅显示已连接的匿名账号。
- 额度经 DSH Remote 的回环通道传输，只包含脱敏账号、公开套餐、使用率、重置时间和 Antigravity 剩余积分，不传输凭据、真实账号或账单详情。刷新在归属主机后台运行，不触发对话，也不清空推理账户池状态。
- 查看端需启用 Remote Enhanced 的额度支持，归属主机须在 Remote 的 `loopback.ports` 放行 `48619`（默认端口）。两端仍可正常使用本机额度；详情见 [远程会话额度](./README.md#远程会话额度)。

## 0.4.20

- Antigravity 不再把整轮限制在 20 分钟。ACP 进展会重置 20 分钟空闲窗口，等待 DSH 工具或审批时暂停计时。真正无响应才报 `AGY_TIMEOUT`；进程退出、超限和结果未确认有单独提示。下一条消息可重建会话，失败的消息不会自动重发。
- ACP 初始化与管道写入的默认时限放宽到 60 秒，会话创建和冷恢复放宽到 90 秒。单轮正文与思考上限提高到 32 MiB；后台续跑的静默窗口放宽到 3 分钟，正文尾包后的 2 秒快速收口不变。
- 工具追踪窗口提高到 1,000 项，工具进度预览每轮最多 4,000 条、2 MiB。追踪窗口满时先淘汰最早的已结束工具，最新工具继续可见；ACP 活动检测和在途工具、审批计时不受界面预算影响。

## 0.4.19

- DSH 定时提醒、`/goal` 自动续跑和普通 Gemini 对话复用同一个 ACP 会话，使用所在 DSH 会话的沙箱、额外可写目录、审批及工具权限。定时和目标轮都可以中途插话，工具卡照常落盘。两个自动触发开关仍独立即时生效，webhook 仍不放行。
- 取消按自动化来源屏蔽定时、目标、Remote 等工具和额外静默中止；原生工具自己的授权条件仍生效。受限会话可以通过桥接使用已启用的 DSH 文件和终端工具。原生插件管理、中断子代理和运行时查看工具在当前作用域启用时可用。
- 定时任务账本写入异常时，已通过本机 DSH 验证的普通子代理回传仍可续聊。旧的自动化会话历史仍保留在 DSH，无需迁移账号或历史。

## 0.4.18

- Gemini 自动发现当前会话启用的 DSH 插件工具。Windows「电脑控制」开启后，`windows_desktop` 展开的工具在同一回合即可查找和调用；文件、终端等重叠基础工具不重复声明。
- Gemini 支持 DSH 原生 `/goal`：每轮读取当前目标，可创建、查看和收尾；续跑遵循 DSH 原生队列、轮次上限及审批。管理页的续跑开关默认开启，修改即时生效；webhook 仍拒绝，定时轮仍禁止写入目标或定时任务。
- 新增只读 `subscription_quota_status`，供原生模型和 Gemini 查看已缓存的脱敏额度与公开模型路由，不访问上游；Copilot 标记为 `unsupported`。
- 修复后台 PowerShell 等原生作业完成后子代理回传触发 `AGY_CHAT_ONLY` 的问题。重启后，DSH 可恢复已排队的用户消息、原生子代理回传及有效的作业通知，无需在主会话补发消息。切换工作目录也不会让已成功的回合报错。
- 自动目标轮派出的 Gemini 子代理及其回报沿用目标轮权限，关闭目标续跑时一并停止。

## 0.4.17

- DSH 原生定时任务可唤醒使用 Antigravity 的本机会话；正文、实时工具卡片和历史仍保存在原会话。普通 Gemini 对话可以通过 DSH 工具管理定时任务。
- 定时轮使用独立的 ACP 权限和续聊状态，沿用 DSH 沙箱与审批；常规 MCP 和原生子代理可用，定时任务及目标自动化写入口不可用。webhook 与 goal 继续拒绝。
- 在 **设置 → 模型 → Google Antigravity → 管理** 可立即关闭「允许定时任务触发 Antigravity 会话」（默认开启）。

## 0.4.16

- 修复长会话重建 Antigravity 会话时，内联历史过长把本轮消息挤掉的问题。本轮消息先发且不裁剪，交接历史按实际 UTF-8 字节裁旧留新，完整清理后的历史可从只读归档按需读取。
- 恢复原会话时使用官方 ACP 声明的无回放恢复能力，避免旧回复窜进首轮新回复；生成交接时仅清理可识别的既有跨轮回放块，保留正常复述。

## 0.4.13

- 修复 Gemini 经 Antigravity ACP 使用较多工具时，部分工具从模型声明中消失的问题。生图、子代理和提问等核心工具仍可直接调用；Playwright 等其他已启用工具可按名称或用途查找并按需调用。继续沿用当前 DSH 会话的工具范围、校验与审批。

## 0.4.4

- 没有可用 Gemini 模型时自动隐藏「写作模式」，登录后自动恢复显示。
- 放宽 `agy` CLI 探测：除 `%LOCALAPPDATA%\agy\bin` 外，自动探测 `%USERPROFILE%\.local\bin` 与 `PATH`（并兼容 Windows ARM64 与 macOS/Linux）。
- 放宽反重力单轮上限（`4 MB` 输出、`200` 次工具追踪），减少复杂大任务中途中断。
- 跨电脑查看远程 Gemini 会话时隐藏本机额度胶囊避免串号；本机额度查询失败后再次点开浮层自动重试。

## 0.4.3

- 允许经 DSH 认证的本人远程提交（手机 DSH Go / 跨电脑 Remote）正常与本机 Gemini 对话，不再误报 `AGY_CHAT_ONLY`，同时继续拦截定时任务与非 owner 来源。
- 支持纯 Gemini 会话通过只读无工具隔离会话执行 `/compact` 摘要压缩与自动生成会话标题。
- 修复底栏上下文占用长期显示 100%：按 DSH 非重叠 token 语义扣减重复叠加的 `cachedReadTokens`、优先采用 ACP `usage_update` 真实窗口占用，并将 Gemini 窗口容量更新为 1M。

## 0.4.2

- 恢复在选中 Google Antigravity 时隐藏原生「智能体团队协作」菜单项，切回其他模型时自动恢复。

## 0.4.1

- 兼容 Remote Enhanced 0.1.9 提供的本机聊天通道，修复正常发送 Gemini 消息时误报 `AGY_CHAT_ONLY`。外部自动任务不走本机交互入口。
- 补回归验证：本机发送后，原生子代理完成时即使父会话已空闲，也能自动续办一次。

## 0.4.0

- Gemini 和其他 DSH 模型可以在本机用户发起的会话里双向使用原生子代理。子代理由 DSH 管理，原生消息和完成通知直接回到父会话。
- 受限会话可以读取本轮用户附件和本会话归档，额外可写目录遵循 DSH 原生设置；代理切换、压缩和历史回滚会更新官方会话路由。
- 写作模式优先使用 DSH 预设声明的人设，保留默认中文人设作为回退。

## 0.3.10

- 修复默认配置经 DSH Schema 解析后意外关闭 Gemini MCP 桥接的问题。默认 `['*']` 自动发现已启用工具；显式 `[]` 或白名单保持原意。

## 0.3.9

- 工作区与只读模式支持 DSH 已启用的 MCP 工具，沿用原生权限和审批；无需询问时仅放行没有越过当前权限的操作。保留受限终端和越权写入拦截。
- `google.mcp` 省略时自动发现当前会话可用的 MCP 与 Remote 工具，显式名单仍可限制。
- 合并全局和工作区规则、技能，工作区同名技能优先。变更在下一轮刷新；也支持读取当前自定义预设声明的 persona。
- 订阅代理支持 SOCKS5 和 SOCKS5h，GPT 自动回传改为单行标题，保留单次验收和防递归门控。

## 0.3.8

- 断网后保留最后确认的模型列表；状态查询冷却 5 秒后可重试，已有 Gemini 会话发送前会立即复查并广播恢复。
- `auto` 优先沿用已启用的订阅代理。采用 DSH 登录时，让 OAuth 浏览器使用正常的本机应用数据目录；登录后将旧的插件内缓存移到旁边，便于回退，遇到占用不强制处理。
- 受限模式明确关闭终端、MCP 和 CLI 网页工具。合规的 ACP 权限请求由 DSH 审批，越权操作立即拒绝；设置页提示如何切换权限。
- 插话取消当前 ACP 回合，由 DSH 接续同一聊天；排队保留原顺序。启动隔离会话时复制 DSH 用户技能，更新和删除随下次启动同步。

## 0.3.7

- 本机 Gemini 的 MCP 桥接默认包含当前 DSH 会话已注册且可用的 Remote 工具（`remote_*`，含 `remote_workspaces`）。沿用原权限与审批；未安装 Remote 时不新增工具，GPT 自动回传验收轮仍不挂载 MCP。

## 0.3.5

- DSH 接口包的 peer 依赖不再限制版本。安装位置合规的本机 `agy.exe` 不再因版本、字节数或 SHA-256 变化而被拒绝；仍检查 ACP 协议和实际能力。

## 0.3.4

- GPT 自动回传后的 Gemini 验收轮沿用当前会话的本机命令权限，仍不提供派活工具或外部 MCP，且回传凭证只可使用一次。

## 0.3.3

- 选用已连接的 Google Antigravity 时，聊天输入框底部显示同款「订阅用量」胶囊，不与 Codex 胶囊重复。弹层按模型组展示剩余额度和本地重置时间，Gemini 组优先；也可查看查询时间和剩余 credits。
- 首次打开才查询，之后与「设置 → 模型」共用内存结果，可手动刷新。不后台轮询，不读取凭据。其他订阅保留原有用量入口。

## 0.3.2

- 异步并行 GPT 任务默认在结束后回传一次，主会话排队用 Gemini 验收，不打断当前对话。设置 `notifyParent: false` 可关闭。
- Gemini 正文中的 Windows `file://` Markdown 链接转换为 DSH 原生本地链接，保留行号并跳过代码。

## 0.3.1

- Google Antigravity 额度面板按模型组展示，Gemini 通用额度置顶；周期名随界面语言显示，重置时间按本地时区显示。
- 剩余额度用 DSH 主题的绿、橙、红提示；更新时间与 G1 积分放在底部。刷新时保留上次结果，仍只按点击查询。

## 0.3.0

- 在 Google Antigravity 管理卡片内按需查询剩余额度、重置时间和 G1 Credits，无需打开外部终端。
- 新建并行会话优先归入 GPT 工作区，组内标题不重复标注模型。
- 不再声明 `engines.dsh`；保留 DSH 接口包的 peer 依赖。


- Gemini 模型菜单显示官方思考强度，旧会话若保留了不支持的档位，按当前模型自动降级。
- 选用本机 Google Antigravity 时，模型菜单隐藏不适用的「启用智能体团队协作」；切回其他模型即恢复。
- 普通模式可自由选择 Gemini 或 GPT。写作模式优先选本机 Gemini，并把中文写作人设传给官方 `agy`。
- 新建并行会话使用 `任务名（GPT）` 格式；其他模型显示对应标签，已有会话不改名。

## 0.3.0-gemini.8

- 本机 `agy acp` 握手的客户端标识为 `vscode`（显示名 `VS Code`）。实际仍由 DSH 连接官方 CLI。
- 「设置 → 模型 → Google Antigravity → 管理」增加「查看额度」。按钮只打开本机官方 CLI，手动输入 `/credits` 或 `/config` 查看实时数据；DSH 不取额度或凭据。

## 0.3.0-gemini.5

同会话的 Gemini 从纯文本升级为日用工具会话：实际工作目录和权限、原生思考与进度流、图片/普通附件、长文本、会话恢复、跨模型正文承接和 Windows 自动代理。安装与配置见 [README](./README.md#在-dsh-用本机-gemini-干活)，协议核验和可复现验收见 [本机 agy 验收](./docs/agy-local-acceptance.md)。

## 0.3.0-gemini.3

本地候选包，只在独立测试配置验收，日用配置保持原样。DSH `0.2.2-rc.5` 保留原生选模、发消息、队列和停止组件，无需关闭内置插件。设置页显示官方 Antigravity 的兼容状态；模型菜单不提供 `agy`，包内也没有登录和推理入口。Codex、Claude、Grok 和 GitHub Copilot 的接入保留。旧 Antigravity 登录数据不会清除或转给官方 CLI，会话历史不改写。

旧名 `dsh-plugin-subscriptions-enhanced` 与新名不能同时启用。更名的正式版本按[换装说明](./README.md#安装已发布版本)处理。曾使用同会话 ACP 源码原型的会话，降级前先按[队列检查](./docs/dsh-antigravity-native-source.md#回退前检查队列)处理待发送消息。

### 本地验收

2026-11-21，Windows Desktop `0.2.2-rc.5`（构建 `3f85d888b1297107937d9bd5b853f7e733e179a4`）的 Node 模式通过 306 项回归，含候选归档清单、原生输入和旧队列改投复现；0 失败、0 跳过。[安装器回归](./tests/agy-bundle-lifecycle.test.mjs) 2 项通过，分别验证原生组件替换可撤销、启动失败不会自动恢复。用[实际候选归档](./.local-install/dsh-subscriptions-enhanced-0.3.0-gemini.3.tgz)离线跑过[安装、停用、再启用、卸载和旧名换装](./tests/agy-release-install.test.mjs)，原生选模组件未重启，原有第三方订阅配置恢复，合成账号和用户配置字节不变。合成 Codex 回复和账号状态经过安装版服务；其他订阅未用真实账号联网验收。

[补丁源码](./docs/dsh-antigravity-native-source.md)另有 4 项原生会话测试通过，默认只将本轮正文传给 ACP 合成对端。日用 Desktop 未安装候选、未改配置、未重启；没有向 Google 发送真实消息，也没有公开发布。上面的验证未打开候选的桌面界面，实际布局和主题显示仍未验收。

## 0.3.0-gemini.2

本地试验包。移除旧 Antigravity 直连，新增官方 ACP 的接入状态。Windows `agy 1.5.12` 已通过初始化，隔离 Host 已用合成数据验证原生会话。当前 DSH 无法按会话隔离普通缓存和相关操作，真实 Gemini 会话仍关闭。现用配置不应切换到此包。保留旧账号、会话记录及 Codex 的接入方式。

## 0.2.9 更名

包名更改为 `dsh-subscriptions-enhanced`。保留已有登录、模型 ID、写作模式和当前订阅接入。已经安装旧包的用户请按[换装说明](./README.md#安装已发布版本)操作。

## 0.2.8 的订阅界面更新

- 「设置 → 模型」的订阅区统一按账号状态分组。已连接的服务直接显示，未登录的收进「添加订阅账号」。登录成功后移到外层，退出最后一个账号后移回添加列表。
- 登录途中离开设置，再打开时仍能找到待授权的服务。状态读取失败会提示重试，并保留上次确认的分组。
- 沿用已有登录、原生模型选择和写作模式。DSH 最低仍为 `0.2.2-rc.3`，没有版本上限。
