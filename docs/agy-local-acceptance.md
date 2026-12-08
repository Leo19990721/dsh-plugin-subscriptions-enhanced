# 本机 agy 验收

环境：Windows x64、DSH Desktop `0.2.2-rc.5`、本机 Authenticode 有效（Google LLC）的 `agy 1.5.12`。真实请求只读写合成数据，用现有官方 CLI 登录；验收 Host 使用已安装 DSH 库和独立存储，不安装到日用 profile。

## 官方 ACP 实测

| 项 | 观察结果 |
| --- | --- |
| cwd / 工具 | 有中文段的实际工作目录可用。官方 `--dangerously-skip-permissions` 用于明确的「完全权限／无需审批」；实测相对路径读、写文件、Windows 终端读文件和公开网页搜索。`--sandbox` 仍可能发 `session/request_permission`，不能拿它当 DSH 的 ACL 沙箱。 |
| 流 | `agent_message_chunk`、`agent_thought_chunk`、`tool_call` 和 `tool_call_update` 都有实际返回；读文件的路径常见于 `locations`，终端结果可出现在 `content` 文本，编辑更新可带 `diff`。DSH 显示工具名、状态、可用的短结果，不重新执行。 |
| 图片/文件 | `promptCapabilities` 为 `image: true, embeddedContext: true, audio: false`。实测 ACP 图片 `{type:"image", mimeType, data}` 可看见。`resource_link` 可识别但不自动读取内容，普通 DSH 上传还附上可读存储路径，由 `agy` 工具读取。超过 64 KiB 的文本实测可用。 |
| 恢复 | 宣告支持 `load/list/resume/close`。关闭 ACP 再起进程后，实际调用 `session/resume` 用原 ID 恢复并返回模型设置，不发送历史回放。日用聊天只在 CLI 宣告这项能力时请求恢复；能力缺失或会话无效时，用 DSH 交接新开官方会话。 |
| 交接 | `0.4.16` 先发送本轮原文，再按最多 64 KiB 的合并文本预算附上最近历史，计入 UTF-8、JSON 转义、归档指引和分隔预留。该数值是插件的保守交接预算，不是官方上限。使用本机官方 CLI 与合成中文文本验证：140,153 字节时能复述末尾随机标记，200,153 字节时报告标记缺失；未把两者之间的某个值当成官方固定阈值。 |
| 规则/MCP | 项目根 `AGENTS.md` 和独立 HOME 的 `.gemini/GEMINI.md` 实测生效；`.gemini/antigravity-cli/GEMINI.md` 不按同样方式自动载入。`session/new.mcpServers` 的 stdio 与 Streamable HTTP 实测可用，CLI 独立 HOME 下的 `mcp_config.json` 也可加载。成品走 ACP HTTP，本机已有 MCP 仍由 DSH 执行。 |
| 代理 | 本机无代理环境变量时从 Windows 当前用户的系统配置解析到当前代理；没有固定端口。 |

### `0.4.31` MCP 续聊

在 Windows 用 Google LLC 签名的 `agy 1.5.25` 和独立临时目录实测。`session/new` 完成首轮后，关闭旧 ACP 进程和 MCP 桥，再用新运行时、相同私有名称、新端口和新 Bearer 令牌执行 `session/resume`，恢复原官方会话 ID；旧令牌请求新桥返回 HTTP 403。两次 `tools/list` 均成功，两轮真实模型都调用了同一个 `mcp_<serverName>_tool_catalog`，只读策略给出 `allow_once`，模型答回工具实际返回的目录标记，未出现 `unknown tool`。两个 ACP 进程和临时目录均已清理。

### `0.4.29` 受限模式回归

Windows 11、DSH Desktop `0.2.2-rc.5`、Google LLC 签名的 `agy 1.5.18`。仅用含空格和中文的临时 HOME、工作区和合成文件。

| 实测 | 结果 |
| --- | --- |
| 30,800 字节的 `AGENTS.md` | `acp-server-20261207_112602-8700.log:139` 报出 `32737 → 24014`；1,898 字节的 DSH 引导位于开头，正文准确返回桥接、子代理、问答、计划任务和受限模式指令。相同类型的对照探针放在尾部时被裁掉。 |
| `workspace-write` | `run_command` 和越界的 `read_file`、`write_file`、`edit_file`（包括指向外部目录的 junction）由 `PreToolUse` 拒绝，模型收到具体原因并正常结束；越界调用没有发出 ACP 审批。工作区内读取完成，写入经 `allow_once` 后落盘（同一日志第 149 行）。额外授权目录可写；批准附件、技能和历史归档仍可读，附件编辑被拒绝。 |
| `read-only` | 工作区内改写和越界读取在审批前被拒绝，工作区内读取正常，整轮返回正文。 |
| 技能重开 | 同一日志第 27–28 行记录回指 symlink 因 Windows 权限失败、`.migrated` 仍创建；关闭进程后两个镜像目录均消失。用同一官方会话 ID 重开后，实际读取 `config/skills`，并返回仅在新技能正文中的标记。 |

最终构建还用已安装的 DSH Host 跑了一条受限会话：ACP 只为用户批准的附件读取和工作区写入发出请求，写入进入一次原生 DSH 审批，越界读写均没有审批请求；DSH 记录正文和 `turn/end: completed`。

`PreToolUse` 的 stdin 使用 `toolCall.name`、`toolCall.args.Path`；全局 hook 进程的 `cwd` 是 `hooks.json` 所在目录。相对 `type` 命令和带引号的 Desktop Node 调用均通过实测。用拒绝所有动作的隔离探针确认 `manage_task`、`ask_question`、内置子代理工具、`swarm`、`run_workflow` 和 `schedule` 的 matcher 可命中，且没有实际执行这些动作。对照中，`allowNonWorkspaceAccess: true` 会跳过越界读的 ACP 审批，即使配置 `read_file(*)`；受限模式保留 `false`，由 Host 再核准例外。实际触发 Host `reject_once` 仍会被上游取消（`acp-server-20261207_105340-25188.log:135–136`），用户拒绝的语义不变。参见 [官方 hook 协议](https://antigravity.google/docs/hooks/)。

### `0.4.27` 断网启动

在 Windows `0.2.2-rc.5` 用 Authenticode 有效、签名为 Google LLC 的 `agy 1.5.18` 验证。ACP 在临时 HOME、应用数据及工作目录中启动，HTTP/HTTPS 指向只接收后立即断开、不转发的本机回环端口。`initialize`、`session/new` 和 `session/close` 正常返回；可发布的模型目录为空，DSH 判为 `unavailable`，未收到 `-32000`（`AUTH_REQUIRED`）。没有发出 `authenticate` 或 `session/prompt`，不消耗线上额度。

## 成品链路

[真实验收](../tests/agy-local-signed.test.mjs) 通过已安装 DSH 的原生入队、模型适配器、附件服务、会话存储及流式跟随接口。普通模型先发一轮，再切到 Gemini：用随机标记核对上文、目录内文件和全局规则；真实 `agy` 调用一项合成的 DSH Knowledge 工具；下一轮继续回忆口令，同时读普通上传、识图并写回文件；关闭并重建 Host，原官方 ID 不变，仍答回口令。真实 Windows、Playwright、Knowledge 业务动作没有逐个下发，候选包也没有装到日用桌面验收其视觉界面。

### `0.4.17` 原生定时任务验收

安装版 Scheduler 在 `ScheduleRuntime.send()` 以 `source.kind: 'schedule'` 调 `agent.followup()`，经 `next-turn` 持久化后提交投递回执。任务变动通知也标 `schedule`，但走 `agent.inject()` 的 `next-step`，不会唤醒。插件对照首次 `next-turn` 提交的完整标准信封和 Scheduler 的全部投递回执，按会话身份与 `messageId` 封存待消费消息的摘要。队列编辑不能换掉原文；任务已结束并被清理时，重启仍能唤醒原先已确认且未消费的消息。尚在正常落盘中的回执没有固定秒数截止，原生事务失败、账本写失败、关闭开关或停止时会结算等待。启动先只读检查目标会话和收件记录，再按原消息身份恢复正常退出清空或已认领未落盘的消息；已消费或用户撤回的消息不恢复。代理来源按具体派工和回传消息追踪，结束后不会把子代理永久标成定时。原生管理工具为 `schedule_create`、`schedule_list`、`schedule_view`、`schedule_edit`，普通轮经现有 MCP 桥接，不自行维护另一套计划表。

[隔离合成测试](../tests/agy-local-schedule.test.mjs)验证开关、拒绝伪造和重放、`webhook`/`goal`、无交互授权继承、管理工具、普通 MCP、跨 Codex/Gemini 原生子代理防递归、冷启动和双向交接。[官方签名 CLI 实测](../tests/agy-local-signed-schedule.test.mjs)在 LTH-PC 使用已安装 `0.2.2-rc.5` ASAR、独立测试会话和合成文件：关闭并重建 Host 后，由真正的原生定时器投递；隔离的定时 ACP 直接使用官方登录态，无需读写或复制凭据。定时轮读取文件并答回此前交互标记，原生跟随流收到完成的 `agy-tool` 卡片和正文，磁盘 `assistant/message` 保存答案；随后交互轮不重新读文件也答回定时结果。官方实测不对日用会话建计划，不逐一调用生产 MCP 或子代理。

已安装 DSH 的 Electron Node 模式中，先构建 `node scripts/build.mjs`，给子进程设置 `ELECTRON_RUN_AS_NODE=1` 和 `AGY_LOCAL_SMOKE_EXE`（绝对官方 CLI 路径），再执行 `--expose-internals --import ./scripts/runtime-hook.mjs --test --test-isolation=none tests/agy-local-signed.test.mjs`。其余回归默认不访问模型。官方背景资料：[ACP](https://antigravity.google/docs/ide/extensions/acp/)、[终端沙箱](https://antigravity.google/docs/sandbox/)、[MCP](https://antigravity.google/docs/cli/mcp/)。
