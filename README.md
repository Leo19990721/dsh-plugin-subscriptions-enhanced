# Subscriptions Enhanced

基于 [V1ki/dsh-plugin-subscriptions 0.9.13](https://github.com/V1ki/dsh-plugin-subscriptions) 的 MIT 增强版。

## 在 DSH 用本机 Gemini 干活

自 `0.3.5` 起，DSH 接口包的 peer 依赖不设版本区间，本机 `agy.exe` 也不再限定版本或文件摘要。请使用从 Google 安装的 Windows x64 CLI；运行时仍检查本机路径和 ACP 协议。在原来的聊天模型菜单或 `/model` 里选择 **Google Antigravity** 下的模型。自 `0.4.22` 起，官方目录中可用的 Claude Opus 和 Claude Sonnet 也可在普通模式选择；写作模式仍只使用 Gemini。接入只走[官方 `agy acp`](https://antigravity.google/docs/ide/extensions/acp/)，没有旧私有直连备用通道。

- **工作目录和工具**：使用当前会话的实际工作目录，包含 DSH 已提交的目录变更。DSH「完全权限／无需审批」时，`agy` 按本机权限读写文件、跑命令、联网；完全权限但要求审批时，ACP 的确认请求交给 DSH。「工作区内」可修改工作区和 DSH 授权的额外目录；「只读」下只做读取和分析。这两种模式禁用 Antigravity 自带的 `run_command` 和后台终端管理 `manage_task`，「只读」也会拦截内置写入和编辑。所有权限模式均直接桥接当前会话已启用的 `pwsh`、`bash`、`read_image` 并直接声明 `windows_desktop`；其余已启用的 DSH 工具可在目录中查找并调用，全部沿用 DSH 沙箱和审批，`review` 模式下本机回环桥接调用交由 DSH 管线统一审批。从 `0.4.29` 起，受限模式会在审批前拦截内置命令和越界文件操作，将原因和可用的 DSH 替代工具返回给模型；没有终端可用时仍可直接作答。自 `0.4.34` 起，同时统一拦截 Antigravity 内置不可见的 `ask_question`、`update_steps`、`schedule`，改导至 DSH 原生工具或直接回复。支持通过官方内置 `image-generator` 生成和编辑图片（其余内置异步子代理仍拦截），并在受限模式下放行当前会话 `brain` 内对应图片文件的只读访问。内置网页交互仍受限制。内置读取仅限当前工作区、已授权目录及本会话附件、技能、归档和当前会话 `brain` 卸出媒体；修改仍按 DSH 审批设置执行。桌面不可写时先将草稿留在工作区；经 MCP 调用的 DSH 工具沿用各自的原生权限和审批。本人「插话」中止当前 ACP 回合并接着发送；「排队」等当前回复结束。同机 AI 交接在下一安全步骤送达，保留来源，不打断当前处理。自 `0.4.33` 起，ACP 尚未发出上一条消息前收到连发插话时，会把前序未发送的用户消息、图片、附件和原生回传合并到下一条一并送出；重开 ACP 时也会在同轮交接历史中保留已结束但无正文的前序输入。
- **进度和附件**：支持的 DSH 聊天界面会在当轮「过程」中实时显示 Gemini 的工具卡片：操作类别、目标、状态和耗时，展开可看短输出与文件改动摘要。可在会话历史中回看；不支持工具卡片时仍在「思考」里显示进度。卡片只记录展示信息，DSH 不会重跑 `agy` 的工具。拖入图片会发送图像，并自 `0.4.34` 起附带 `attachmentId` 引用元信息供生图编辑复用；MCP 工具返回图按长边 2048px、单张 2.5 MB、总计 8 MB 自动缩放以防超出 ACP 帧上限。普通附件按 DSH 的实际存储路径交给 `agy` 按需读取，粘贴文件路径也可以。去掉旧版 64 KiB 文本门槛，仍受 DSH 附件限制、ACP 单帧 16 MiB 上限及模型上下文限制。
- **续聊**：官方会话状态和对应关系保存在当前 DSH profile 的 `plugin-data/subscriptions-enhanced/agy` 下（无 profile 时在 DSH home）。重启优先恢复同一个官方会话。如果无法恢复该会话、工作目录变更、历史回滚或执行 `/compact`，就带上最近的对话或压缩摘要，新开官方会话。权限模式或订阅代理切换后，下一条消息会用新配置重开连接；仍优先恢复同一个官方会话。第一次从其他模型切入 Gemini，或切走聊一段再回来，也会带上更新的正文；不搬历史图片、工具输出、思考或其他模型的系统提示词。从 `0.4.16` 起，交接先发送本轮原文，再按 UTF-8 字节预算附上最近历史；放不下的历史保留在只读的 `dsh-history-archive.md`，供 Gemini 按需读取。若本轮消息本身已占满交接预算，则不附内联历史。自 `0.4.37` 起，Antigravity 辅助压缩和会话标题改用非保留隔离目录 `ephemeral/<uuid>`，消除 Windows 保留设备名 `aux` 导致的 ACP 拒绝；同时取消 120,000 字符静默截断，在现有 16 MiB ACP 传输预算内完整保留原文，超限时直接返回 `AGY_PROMPT_TOO_LARGE` 交由目标端处理，避免落盘残缺摘要。
- **长轮次**：从 `0.4.20` 起，20 分钟是空闲时限，不是整轮上限。有 ACP 进展就重新计时，等待 DSH 工具或审批时暂停计时。真正无响应时提示 `AGY_TIMEOUT`，下一条消息会重建官方会话并带上已完成的对话，失败的消息不会自动重发。单轮正文与思考合计上限是 32 MiB；工具卡片优先保留最新执行和仍在运行的工具。
- **规则、技能和预设**：自 `0.4.34` 起，隔离的 `~/.gemini/GEMINI.md` 仅保留精简的 DSH 协议提示及短人设；全局规则（含 `~/.agents/AGENTS.md`）、项目根到当前目录的 `AGENTS.md`、`CLAUDE.md`、`*.local.md` 以及超长人设自动按 20,000 字节 UTF-8 分片写入 `config/rules/`（`always_on`），规避 CLI 24 KB 截断。用户、全局和工作区的技能及相对资源按原优先级合并，工作区同名优先。技能清单和现有镜像都一致时跳过复制；规则和技能的更新、删除在下一条消息前生效。技能只复制到当前会话的插件私有目录，不与其他会话或 AI 工具共享可写文件。
- **本机磁盘**：隔离会话共用插件目录下的 `_shared/npm-cache`；各自的用户主目录、应用数据和临时目录继续隔离。ACP 在会话关闭或空闲 10 分钟后退出，进程确认退出才回收受管技能镜像和旧会话的 npm 缓存，下次打开按需重建。若旧进程关闭超时，稍后在原会话重试；确认旧进程退出且目录租约释放后即可续聊。自 `0.4.32` 起，插件热重载或停用时不再强杀仍在运行的前台 Antigravity 回合，待其正常收尾后再交接 `binding.json` 和目录租约，空闲进程异步回收不阻塞重载；仅在 Host 关闭（`UNLOADING`）时同步强停全部子进程。插件启动后和运行期间也会扫除冷缓存，保留 `binding.json`、对话归档和官方续聊状态。只有 Host 确认会话已从实时和持久列表消失、没有调度引用且已冷却至少一天，才回收整棵孤儿目录；查询失败时只清理可重建缓存。
- **MCP 和原生工具**：默认发现当前 DSH 会话启用的工具，包括新装的市场插件和原生插件管理。仅在由 Gemini 提供等效能力时对基础工具去重；用 PTC 专有执行器提供的 `run_code` 不属于此桥接。生图、子代理、问答、任务清单、`read_image`、`windows_desktop` 和额度查询等常用工具直接声明；其他工具用 `tool_catalog` 查找和读取参数定义，再用 `tool_call` 按原名调用。启用 Windows「电脑控制」后，调用 `windows_desktop` 展开的工具同回合即可查找和使用。桥接仅在本机运行，执行沿用 DSH 权限和审批。自 `0.4.31` 起，同一 DSH 会话重连或回退新开官方会话时沿用同一个私有工具前缀；每次建连仍单独分配本机端口和访问令牌。`_shared/mcp-namespace-key` 是持久数据，清理缓存时应保留。子代理通过 DSH 投递消息和结案结果；自 `0.4.34` 起，子代理异常结案时还会按需读取可选的只读诊断摘要附加给父会话；后台工具通知及重启后的原生回调不会让已授权的聊天树失去信任。跨模型派活需在 **设置 → 内置插件 → 子代理** 允许目标模型。

插件默认从 `%LOCALAPPDATA%\agy\bin\agy.exe` 找 CLI；用[官方 CLI](https://antigravity.google/docs/getting-started?tab=cli)登录，不需要 Google API Key。登录之后回到 **设置 → 模型 → Google Antigravity 接入状态**，点「重新检查」。Gemini 继续接受经 DSH 认证的会话消息。本机 DSH 的定时任务和目标模式可以自动续跑；webhook 仍拦截。

- **定时任务**：在 DSH 的原生「定时任务」页面创建，也可请 Gemini 创建、查看、暂停、恢复和删除。选择已使用 Gemini 的会话作为目标，可在桌面 Host 重启后自动恢复并输出进度与正文。自 `0.4.19` 起，定时轮和普通对话复用同一个 ACP 会话，沿用当前 DSH 会话的沙箱、额外可写目录、审批与工具权限，支持用户中途插话。原生工具仍按自身授权条件执行。在 **设置 → 模型 → Google Antigravity → 管理** 关闭「允许定时任务触发 Antigravity 会话」可立即停止定时执行，也可以设置 `google.allowScheduledTasks: false`。默认开启。
- **目标模式**：在 Gemini 会话使用 `/goal`，或让它使用 `create_goal`、`get_goal`、`update_goal`。每次对话都能看到当前未完成目标；自动续跑由 DSH 原生队列和轮次上限管理。自 `0.4.19` 起，目标轮同样复用普通对话的 ACP 会话、沿用当前 DSH 会话权限与审批，并支持中途插话。在同一管理页关闭「允许目标模式（/goal）自动续跑」即可立即停止，也可以设置 `google.allowGoalContinuation: false`。默认开启；重新开启后可在 DSH 恢复目标。
- **本机插件事件**：已安装插件可用 `source.kind: 'plugin:<name>'` 通过 DSH 原生队列唤醒用户已交互过的根会话，复用当前 ACP 会话和权限；`form: 'instructions'` 不是提醒。自 `0.4.38` 起，Codex 等非 Antigravity 根会话在收到可信原生插件事件、已校验定时任务或原生 `/goal` 唤醒后，派发或续派 Antigravity 子代理也会按对应开关传递信任，仍拒绝未交互根会话、子代理直投、队列篡改及 `webhook` 等非可信来源。默认开启，在插件配置里设 `google.allowPluginReminders: false` 可热关闭。

从 `0.4.28` 起，在本机会话选用已连接的 Google Antigravity 时，**聊天输入框下方的订阅用量胶囊**会自动加载额度。胶囊可见且页面在前台时，每 10 分钟或跨过额度重置时间自动刷新。打开用量弹窗或展开 **设置 → 模型 → Google Antigravity → 管理**时，共享 5 分钟内且未跨重置时间的缓存，过期则自动查询。也可点「刷新」，多个窗口同时查询会合并为一次，不弹终端。

可以在插件的 `google` 配置里覆盖 `executable`、`dataDir` 和 `agentsFile`（为空则不加载全局规则）。`proxy` 默认 `auto`：先用已启用的订阅代理，再看代理环境变量，最后走 Windows 当前用户的系统代理；可填明确的代理地址，填 `direct` 或空字符串则直连。订阅代理支持 SOCKS5 和 SOCKS5h。省略 `mcp` 时自动发现；可填写服务器名限定范围（`remote` 也包含原生 Remote 工具），`[]` 不转接这些工具。原生子代理工具是否可用由当前 DSH 预设决定，不受此 MCP 服务器名单影响。

从 `0.4.27` 起，若 DSH 先启动而代理尚未开启，后来打开系统代理、调整订阅代理或出现 TUN 网卡等本机网络变化时，已登录的 Antigravity 会自动重新检查并恢复模型列表。等待期间只检查本机变化，不轮询 Google；没有可见变化时可点「重新检查」。

用 DSH 插件管理器添加本机 `.tgz`。同名包可以直接更新；如果还装着旧包名 `dsh-plugin-subscriptions-enhanced`，先把新包安装为未启用，卸载旧名的第三方「订阅增强」，再启用新包。旧名和新名不能同时启用。

## 订阅账号

打开 **设置 → 模型**，在「添加模型提供商」下方找到「订阅账号」。已连接的服务直接显示，点「管理」可以看账号和额度。要连接新服务，打开「添加订阅账号」，选择 Codex、Claude、Grok 或 GitHub Copilot，再点「登录」。最后一个账号退出后，服务回到「添加订阅账号」。代理和额度显示保留在「订阅选项」里。

增强包沿用这些订阅的账号存储、模型 ID、额度查询和请求实现。同一个 DSH 主目录下的账号无需迁移，不需要单独安装 Codex CLI 或填写 API Key。自 `0.4.34` 起，Codex、Grok、Copilot 的出站图片限流对齐 Claude 单图缩放及 base64 预算卸载机制，Copilot 同步递归检测 `tool-result` 嵌套图片头。自 `0.4.36` 起，npm CLI 版本号缓存缩短为 1 小时并在每小时后台目录刷新前主动失效重拉（Codex 离线兜底版本抬升至 `0.177.3`）；`provider-settings.json` 同步支持 `hiddenModels` 黑名单字段，可隐藏指定旧模型而不锁死新发布模型的自动展示，继续兼容既有 `visibleModels` 配置。模型、思考强度、普通会话和子代理保持 DSH 原生路径。既有账户池保留原归属；升级只移除退役服务的成员，旧 Antigravity 所属的池停用。额度面板沿用当前 DSH 的定位和点外关闭行为。

从 `0.4.39` 起，Codex 对话请求按[官方 CLI 的方式](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/tests/suite/request_compression.rs)使用 Zstd 无损压缩。长对话可减少上传量，模型收到的内容和计费依据保持一致。订阅响应正常结束后，客户端短暂等候 HTTP 收尾，以便下一步复用连接；实际复用取决于代理和服务端的连接策略。

模型可以调用 `subscription_quota_status` 读取本机已经缓存的额度（可按 `provider` 过滤），再配合 `list_subagent_models` 选择路线。自 `0.4.34` 起返回结果包含 `health`、`unavailableReason`、`exhaustedGroups`、`cooldownUntil` 等健康状态字段，反映账户池冷却、窗口耗尽、无公开路由及 Antigravity 可用性。工具只读缓存，不触发请求，不返回账号标识、账户余额或上游错误。`0.4.40` 起，宿主在后台按需补充已就绪的 Google 额度和已启用账号池的缺失或过期数据，无需先打开管理页。过期标记 `stale`，未取得标记 `unavailable`；订阅管理页仍可手动刷新。GitHub Copilot 暂无数值额度，标记 `unsupported`。

## Codex 回复风格

插件默认内置 [GPT with Taste](https://github.com/NB-Corp/gpt-with-taste) 配方，只向 Codex 订阅和 OpenAI 的 GPT/o 系列模型加入行为指引。模型按每一步实际选用的路径判断；Gemini、Claude、Grok、DeepSeek 等模型不会收到新增的配方指引。会话里已提交的指引仍按 DSH 原生历史保留，关闭或切模型不会重写聊天记录。

`0.4.40` 起，普通用户消息不再重复附加行为提示。主会话和子代理分别使用精简指引；同机协作、代理交接和结案按真实来源补充短提示，同一步同类只提示一次。结案时仍须看交付内容，特别注意服务限额、执行失败和结果未核实的外部操作。

`codexTaste.enabled: false` 从下一步起停用系统指引及新提醒。`codexTaste.rootRole` 默认 `main`；`independent` 主会话只用系统配方，原生子代理仍用 `sub`。

## 远程会话额度

远程会话的输入框下方显示会话归属主机的额度。点胶囊可见主机名称、上次读取时间和「刷新」；另一台电脑离线时，保留并标注上次读到的数据。GitHub Copilot 显示已连接的匿名账号，暂无用量数值。

使用此功能时，查看端需启用 Remote Enhanced 的额度服务支持。归属主机的订阅增强插件默认只在 `127.0.0.1:48619` 提供额度；同时在该主机 Remote 设置的 `loopback.ports` 放行 `48619`。可设置订阅增强的 `remoteQuotaPort` 为 `0` 关闭，或设为 `1024–65535` 内的其他端口并同步调整 Remote 的额度端口和放行列表。端口被占用只会停用远程额度服务，日常对话和本机额度不受影响。

远端仅收到使用率、重置时间、脱敏账号编号、已知套餐和 Google G1 剩余积分，不返回真实账号、配置别名、凭据或账单详情。远程 Google 额度读取归属主机的缓存；需要立即更新时可点「刷新」。额度刷新不发送对话，也不清空推理账户池健康状态。

## 安装已发布版本

本节用于已发布的稳定版本。`0.3.5` 不声明 `engines.dsh`，也不限制 DSH 接口包的 peer 版本。`0.2.9` 起包名为 `dsh-subscriptions-enhanced`。从本仓库 [Releases](https://github.com/Leo19990721/dsh-plugin-subscriptions-enhanced/releases) 下载正式 `.tgz`，在 DSH 原生插件管理器填写安装包绝对路径或下载 URL。

从旧名 `dsh-plugin-subscriptions-enhanced` 换装时，先保留旧安装包。装好新版后，关闭安装完成页，先别点「立即启用」。等正在使用订阅模型的任务结束，在「插件」页卸载旧名的**订阅增强**，再启用新包。到「设置 → 模型」核对原有账号。启用失败可关闭新包后重新安装旧包。旧名和新名是两个第三方插件包，不要同时启用。

同名新版本可直接通过插件管理器更新。若提示重启，先结束正在执行的任务。对于先加载的第三方上游 `dsh-plugin-subscriptions`，增强包按原插件名称临时覆盖 `llm-subscriptions` 行；停用或卸载增强包会撤掉这层覆盖。DSH 自带的选模、输入框、队列和停止组件不受影响。

## 写作模式

普通模式可选择已配置的模型（包括本机 Antigravity 的 Gemini 和 Claude），换模型不会自动切换预设。写作模式是基于 DSH 极简配置的快捷预设，只使用 Gemini。

- 空白会话切到写作模式时，优先使用可用的本机 Antigravity Gemini；没有时回退到其他已配置的 Gemini。当前会话已明确选择的可用 Gemini 会保留。
- 使用官方 `agy` 写作时，会在本机规则后附上中文写作助手人设。退出写作模式后，新开的官方会话不会继承这个人设；DSH 保留原有记录。开始对话后的预设切换仍遵守 DSH 原生规则。
- 自动配对只影响当前空白会话，不写全局默认。

## 开发

Node.js 24、pnpm。执行 `pnpm install --ignore-scripts`、`pnpm build`、`pnpm test`。构建检查上游 Host/Client 的实际补丁接点，并记录输入版本和 SHA-256。Desktop 集成测试使用已安装的 Electron Node 模式读取 ASAR；合成测试不需要真实账号或模型连接。

Windows 执行 `pwsh -NoProfile -File scripts/pack.ps1` 自动构建、测试和打包。`-NodePath`、`-PnpmPath` 可指定已安装的运行时。产物在 `.local-install`。如果本机已登录官方 CLI，可另跑 `node scripts/smoke-agy-storage-windows.mjs "<agy.exe 路径>" "<npm-cli.js 路径>"`，在 Windows Temp 中验证两路真实对话、续聊、技能与 npm 缓存回收；测试会发送少量真实请求并清理测试目录。安装包不包含 CLI 可执行文件、密钥、登录缓存或聊天记录。原作者版权及修改见 [LICENSE](./LICENSE) 和 [NOTICE](./NOTICE)。
