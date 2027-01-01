import { createRequire } from 'node:module';
import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { patchAccountRefresh } from './account-refresh-patch.mjs';
import { patchCatalogFreshness } from './catalog-freshness-patch.mjs';
import { patchCodexCache } from './codex-cache-patch.mjs';
import { patchCodexUltrafastClient, patchCodexUltrafastHost } from './codex-ultrafast-patch.mjs';
import { patchComposerRefresh } from './composer-refresh-patch.mjs';
import { patchModelsSettings } from './models-settings-patch.mjs';
import { patchOutboundImages } from './outbound-images-patch.mjs';
import { patchOfficeHost, patchOfficeClient } from './office-patch.mjs';
import { retireAntigravityClient, retireAntigravityHost } from './retire-antigravity.mjs';
import { patchSubscriptionQuota } from './subscription-quota-patch.mjs';
import { patchTransport } from './transport-patch.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { name: packageName } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const require = createRequire(import.meta.url);
const upstream = process.env.SUBSCRIPTIONS_UPSTREAM_DIR
  ?? dirname(require.resolve('dsh-plugin-subscriptions/package.json'));
const manifest = JSON.parse(await readFile(join(upstream, 'package.json'), 'utf8'));
if (manifest.name !== 'dsh-plugin-subscriptions') throw new Error('Unexpected subscriptions build input');
let host = await readFile(join(upstream, 'lib/index.js'), 'utf8');
let client = await readFile(join(upstream, 'lib/client.js'), 'utf8');
const hash = source => createHash('sha256').update(source).digest('hex');
const hostSha256 = hash(host), clientSha256 = hash(client);
// The patch functions below validate the code they modify, independent of version.
function replaceOnce(source, old, next) {
  if (source.split(old).length !== 2) throw new Error(`Expected one integration seam: ${old.slice(0, 90)}`);
  return source.replace(old, () => next);
}
host = retireAntigravityHost(host);
host = patchTransport(host, replaceOnce);
host = patchAccountRefresh(host, replaceOnce);
host = patchCodexCache(patchCatalogFreshness(patchOutboundImages(patchSubscriptionQuota(patchCodexUltrafastHost(host, replaceOnce), replaceOnce), replaceOnce), replaceOnce), replaceOnce);
host = 'import { subscriptionPolicy } from "./office-policy.js";\nimport * as retiredPreset from "./retired-preset.js";\nimport * as agy from "./agy-local-plugin.js";\nimport * as codexTaste from "./codex-taste-host.js";\n' + host;
host = replaceOnce(host, 'const Config = z.object({', `const Config = z.object({
	codexTaste: z.object({
		enabled: z.boolean().default(false).volatile().description("Apply GPT with Taste only to Codex and public OpenAI GPT/o-series models."),
		rootRole: z.union([z.const("main"), z.const("independent")]).default("main").volatile()
	}).default({}),
	remoteQuotaPort: z.union([z.const(0), z.number().step(1).min(1024).max(65535)])
		.description("仅监听本机的 Remote 额度端口。0 关闭；办公默认关闭，其他默认 48619。"),
	imageAccountPool: z.boolean().description("允许图片请求在同一服务商的多个账号间切换。办公默认关闭。"),
	allowCodexCredits: z.boolean().description("允许 Codex 在套餐额度用完后继续使用已有 credits。办公默认关闭，独立于账号池。"),
	google: z.object({
		executable: z.string().description("Absolute path to Google agy.exe; empty uses the standard install location."),
		proxy: z.string().default("auto").description("auto: use the enabled subscription proxy, then environment or Windows system proxy; direct or empty: no proxy; otherwise a proxy URL."),
		dataDir: z.string().description("Optional absolute path for the persistent DSH-owned Google CLI state."),
		agentsFile: z.string().description("Optional absolute path to global instructions; empty disables loading them."),
		allowScheduledTasks: z.boolean().default(true).volatile().description("允许定时任务触发 Antigravity 会话。仅放行本机 DSH 定时任务。"),
		allowGoalContinuation: z.boolean().default(true).volatile().description("允许目标模式（/goal）自动续跑。放行本机 DSH /goal 续跑，仍拦截 webhook。"),
		allowPluginReminders: z.boolean().default(true).volatile().description("允许本机已安装插件通过 plugin:<name> 事件源唤醒 Antigravity 会话（仍拦截 webhook）。"),
		defaultEfforts: z.dict(z.union(["low", "medium", "high", "xhigh"])).default({ "gemini-4-neon": "xhigh" }).description("Google Antigravity 模型默认推理档位覆盖；未列出的模型沿用官方默认。"),
		mcp: z.array(z.string().pattern(/^(?:[*]|[A-Za-z0-9_-]{1,32})$/)).default(["*"]).description("* discovers enabled DSH tools; explicit names restrict the bridge to those MCP servers (remote includes native Remote tools), [] disables their bridge.")
	}),`);
host = replaceOnce(host, 'function apply(ctx, config) {', `function apply(ctx, config) {
	const policy = subscriptionPolicy(ctx.get("profileContext")?.dir, config, REMOTE_QUOTA_DEFAULT_PORT);
	ctx.plugin(codexTaste, { enabled: false, ...config.codexTaste });
	ctx.plugin(retiredPreset);
	const google = ctx.plugin(agy, { ...config.google, configOwner: ctx });
	ctx.on("loader/volatile-update", (paths) => {
		if (paths?.some((path) => path[0] === "google") ?? true) google.ctx.emit("subscriptions-enhanced/schedule-config");
	});`);
host = replaceOnce(host, 'const name = "dsh-plugin-subscriptions";', `const name = ${JSON.stringify(packageName)};`);
// A retained provider call may publish discovery/auth changes after HMR removed
// its registration. Drop only its publication handles, not the live adapter.
host = replaceOnce(host, '\tconst handles = /* @__PURE__ */ new Map();', '\tconst handles = /* @__PURE__ */ new Map();\n\tctx.effect(() => () => { handles.clear(); });');
host = replaceOnce(host, 'const resolveAttachments = () => ctx.get("attachments");', 'const resolveAttachments = ctx.get.bind(ctx, "attachments");');
host = replaceOnce(host, 'resolveLlm: () => ctx.get("llm"),', 'resolveLlm: ctx.get.bind(ctx, "llm"),');
// Pool membership keys are private routing state, never diagnostic labels.
host = replaceOnce(host, '/** Display form of one member (account shown when pinned). */', '/** Public route label without the subscription account. */');
host = replaceOnce(host, 'return member.account === void 0 ? `${member.provider}/${member.model}` : `${member.provider}/${member.account}/${member.model}`;', 'return `${member.provider}/${member.model}`;');
host = replaceOnce(host, 'every member is cooling down; ${cooling.key} (${cooling.reason})', 'every member is cooling down (${cooling.reason})');
host = replaceOnce(host, 'Account route unavailable: ${this.options.provider}/${account}/${model}', 'Account route unavailable: ${this.options.provider}/${model}');
host = replaceOnce(host, 'failed to resolve (${error instanceof Error ? error.message : String(error)})', 'failed to resolve (${describeFailure(error)})');
host = replaceOnce(host, '\t\t\t\tlastFailure = error;\n\t\t\t\tthis.warnOnce(', '\t\t\t\tlastFailure = describeFailure(error);\n\t\t\t\tthis.warnOnce(');
host = replaceOnce(host, 'has no usable member`, "NO_ADAPTER", { ...lastFailure === void 0 ? {} : { cause: lastFailure } }', 'has no usable member${lastFailure ? ` (${lastFailure})` : ""}`, "NO_ADAPTER"');
host = replaceOnce(host, `\t\t\t...failure$1?.status === void 0 ? {} : { status: failure$1.status },
\t\t\t...failure$1?.requestId === void 0 ? {} : { requestId: failure$1.requestId },
\t\t\t...last === void 0 ? {} : { cause: last.error }`, `\t\t\t...Number.isInteger(failure$1?.status) ? { status: failure$1.status } : {}`);
host = replaceOnce(host, `/** \`CODE: message\` for an LlmError, the message alone otherwise. */
function describeFailure(error) {
\tif (error instanceof LlmError) return \`\${error.code}: \${error.message}\`;
\treturn error instanceof Error ? error.message : String(error);
}`, `/** Account routes, arbitrary causes and provider messages are not public pool labels. */
function describeFailure(error) {
\tconst code = error instanceof LlmError && (error.code === "NO_ADAPTER" || classifyPoolFailure(error).action === "switch") ? error.code : "TRANSPORT";
\tconst status = error?.failure?.status ?? error?.status;
\treturn code + (Number.isInteger(status) && status >= 100 && status < 600 ? " HTTP " + status : "");
}`);
for (const suffix of ['is not an object', 'is missing accessToken', 'has no usable accessToken']) {
  host = replaceOnce(host, 'subscriptions auth store: entry "${provider}/${account}" ' + suffix, 'subscriptions auth store: entry for "${provider}" ' + suffix);
}
// Distinguish a failed status read from a confirmed empty account list.
host = replaceOnce(host, '\t\t\t\tbusy: false,\n\t\t\t\taccounts: [],\n\t\t\t\tdetail:', '\t\t\t\tbusy: false,\n\t\t\t\taccounts: [],\n\t\t\t\tstatusUnavailable: true,\n\t\t\t\tdetail:');
client = replaceOnce(client, 'id: "dsh-plugin-subscriptions", factory:', `id: ${JSON.stringify(packageName)}, factory:`);
// Only the chat loader knows which Host owns an attachment. A rejection must
// reach the gallery's retry button, not fall through to the local image store.
client = replaceOnce(client, 'function ImageGenerateToolview(props) {\n\tconst { block, load } = props;',
  'function ImageGenerateToolview(props) {\n\tconst { block } = props;\n\tconst load = typeof props.loadImage === "function" ? props.loadImage : props.load;');
client = replaceOnce(client, '(0, __deepseek_ai_dsh_client_ui_primitives.useAnchoredPosition)', 'enhancedAnchoredPosition');
client = replaceOnce(client, '(0, __deepseek_ai_dsh_client_ui_primitives.useDismissOnOutsidePointer)', 'enhancedDismissOutside');
// Only update the destination named in auth/quota help text on the Host.
host = host.replaceAll('Settings → Subscriptions', 'Settings → Models')
  .replaceAll('Settings > Subscriptions', 'Settings > Models').replaceAll('设置 → 订阅', '设置 → 模型');
client = retireAntigravityClient(patchCodexUltrafastClient(patchModelsSettings(client, replaceOnce), replaceOnce));
client = replaceOnce(client, 'registerEnhancedModelsSettings(ctx, connection, t, SubscriptionsSection);',
  'const quotaState = installAgyClient(ctx);\n\tconst remoteQuotaClient = installRemoteQuotaClient(ctx, connection);\n\tconst agyT = ctx.locale.bind(agySection);\n\tregisterAgyToolCards(ctx, react, loadAgyPrimitives(require));\n\tctx.inject(["modelDirectories"], (scope) => registerAgyTeamMenu(scope, react.createElement));\n\tregisterEnhancedModelsSettings(ctx, connection, t, SubscriptionsSection, quotaState);');
for (const language of ['zh', 'en']) {
  client = replaceOnce(client, `...enhancedSettingsCopy.${language} }`, `...enhancedSettingsCopy.${language}, ...remoteQuotaCopy.${language} }`);
}
client = replaceOnce(client, `			currentModel: createCurrentModelReader(models, sessionId)
		})
	}, SubscriptionUsageBadge));`, `			composer,
			sessionId, agyT, quotaState, remoteQuotaClient,
			remote: ctx.get('remote'),
			hooks: { agyDockModel: composer.directory(sessionId) }
		})
	}, ComposerSubscriptionUsage));`);
// Retain the original badge's last non-Google selection across provider swaps,
// without keeping its request effects mounted while Google is selected.
client = replaceOnce(client, 'function SubscriptionUsageBadge({ rpc, currentModel, t }) {',
  'function SubscriptionUsageBadge({ rpc, selection, t, legacySelection }) {');
client = replaceOnce(client, 'const [lastSubscription, setLastSubscription] = (0, react.useState)(void 0);',
  'const [lastSubscription, setLastSubscription] = legacySelection;');
client = patchComposerRefresh(client, replaceOnce);
host = patchOfficeHost(host, replaceOnce);
host = 'import { sessionWindows } from "./session-window.js";\n' + host;
host = replaceOnce(host, 'const preferences = new ProviderSettingsStore();', `const preferences = new ProviderSettingsStore();
\tconst windows = sessionWindows(ctx, id => parseAccountModelId(id)?.model ?? id, policy.pool);`);
host = replaceOnce(host, 'this.options.contextWindowOf?.(model) ?? limits.default',
  'this.options.contextWindowOf?.(model, limits.max) ?? limits.default');
host = replaceOnce(host, 'contextWindowOf: (model) => preferences.contextWindow(model),',
  'contextWindowOf: (model, max) => windows.resolve(model, max) ?? preferences.contextWindow(model),');
host = replaceOnce(host, 'const tierLabels = { standard:', 'commandsCtx.commands.register(windows.command);\n\t\t\tconst tierLabels = { standard:');
host = replaceOnce(host, 'registerSubscriptionQuota(toolsCtx.tools, quota.peek);',
  'registerSubscriptionQuota(toolsCtx.tools, quota.peek);\n\t\tif (codexTokens !== void 0) toolsCtx.tools.register(windows.tool);');
client = patchOfficeClient(client, replaceOnce);
const clientSources = await Promise.all(['badge-compat.js', 'composer-refresh.js', 'models-settings-ui.js', 'agy-client.js', 'agy-quota-state.js',
  'agy-usage-dock.js', 'remote-quota-client.js', 'remote-quota-dock.js', 'agy-team-menu.js', 'agy-local-tool-data.js', 'agy-tool-cards-client.js'].map(async name =>
  (await readFile(join(root, 'src', name), 'utf8'))
    .replace(/^import \{[^\n]+\} from '\.\/agy-local-tool-data\.js';\r?\n/gm, '')
    .replace(/^export (?=function |const )/gm, '')));
client = replaceOnce(client, 'return module.exports; } });', [...clientSources, 'return module.exports; } });'].join('\n'));
client = client.replace('//# sourceMappingURL=client.js.map', '');
await mkdir(join(root, 'lib'), { recursive: true });
await writeFile(join(root, 'lib/index.js'), host);
await writeFile(join(root, 'lib/client.js'), client);
for (const name of ['session-window.js', 'subscription-quota.js', 'remote-quota-host.js', 'codex-taste-host.js', 'codex-taste-texts.json', 'office-policy.js', 'retired-preset.js', 'agy-local-plugin.js', 'agy-local-host.js', 'agy-local-runtime.js', 'agy-local-lifecycle.js',
  'agy-local-http.js', 'agy-local-background.js', 'agy-local-context.js', 'agy-local-diagnostics.js', 'agy-local-progress.js', 'agy-local-tool-data.js', 'agy-local-proxy.js', 'agy-local-mcp.js', 'agy-local-lineage.js', 'agy-local-schedule.js', 'agy-local-storage.js', 'agy-local-persona.js', 'agy-local-file-hook.js', 'agy-local-subagent-hook.js',
  'agy-local-remote-auth.js', 'agy-ingress.js', 'agy-identity.js', 'agy-launch.js', 'agy-acp-client.js', 'agy-session.js', 'agy-turn-session.js', 'agy-turn-options.js']) {
  await copyFile(join(root, 'src', name), join(root, 'lib', name));
}
await copyFile(join(upstream, 'LICENSE'), join(root, 'LICENSE'));
await writeFile(join(root, 'lib/upstream.json'), JSON.stringify({ name: manifest.name, version: manifest.version, hostSha256, clientSha256, patches: ['Remove legacy Antigravity transport and sign-in', 'Route the Google subscription to local official ACP', 'Codex ultrafast service_tier and /speed command', 'Codex prompt caching via in-input developer messages and in-history system updates', 'Codex zstd requests and bounded SSE completion for HTTP reuse', 'Hourly CLI version cache invalidation, updated Codex fallback floor, and hiddenModels blacklist', 'Native subagent MCP tools for Gemini', 'Profile-scoped account, quota and image routing defaults', 'DSH quota badge positioning compatibility', 'Native Models footer for subscription management', 'Use the owning Session loader for generated images', 'local package identity'] }, null, 2) + '\n');
console.log(`Built from ${manifest.name}@${manifest.version}; Google subscription uses official agy ACP.`);
