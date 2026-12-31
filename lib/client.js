window.__ModuleLoader__.load({ id: "dsh-subscriptions-enhanced", factory: (require) => {
var module = { exports: {} }; var exports = module.exports;
//#region rolldown:runtime
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
	if (from && typeof from === "object" || typeof from === "function") for (var keys = __getOwnPropNames(from), i = 0, n = keys.length, key; i < n; i++) {
		key = keys[i];
		if (!__hasOwnProp.call(to, key) && key !== except) __defProp(to, key, {
			get: ((k) => from[k]).bind(null, key),
			enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
		});
	}
	return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", {
	value: mod,
	enumerable: true
}) : target, mod));

//#endregion
let react = require("react");
react = __toESM(react);
let react_jsx_runtime = require("react/jsx-runtime");
react_jsx_runtime = __toESM(react_jsx_runtime);
let react_dom = require("react-dom");
react_dom = __toESM(react_dom);

//#region src/client/quota-display.tsx
/** Never coerce null, missing or non-finite telemetry into a full allowance. */
function quotaPercent(used, mode) {
	if (typeof used !== "number" || !Number.isFinite(used)) return void 0;
	const percent = Math.min(100, Math.max(0, used));
	return Math.round(mode === "remaining" ? 100 - percent : percent);
}
/** Group a reported credit balance without inventing a currency conversion. */
function formatCreditBalance(value) {
	const amount = Number(value);
	if (!Number.isFinite(amount)) return value;
	const negative = amount < 0;
	const [whole, fraction] = Math.abs(amount).toFixed(2).split(".");
	const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
	const text = fraction === "00" ? grouped : `${grouped}.${fraction.replace(/0$/, "")}`;
	return negative ? `-${text}` : text;
}
/** Display line for a disclosed Codex credit balance; undefined when absent. */
function creditBalanceText(credits, t) {
	if (credits === void 0) return void 0;
	if (credits.overageLimitReached === true) return t("creditsOverage");
	if (credits.unlimited) return t("creditsUnlimited");
	if (credits.balance !== void 0) return t("creditsBalance", { balance: formatCreditBalance(credits.balance) });
	return credits.hasCredits ? t("creditsAvailableUnknown") : void 0;
}
function quotaText(used, mode, t) {
	const percent = quotaPercent(used, mode);
	return percent === void 0 ? t("quotaUnknown") : t(mode === "remaining" ? "quotaRemainingPercent" : "quotaUsedPercent", { percent });
}
function quotaIsStale(usage, now = Date.now()) {
	return usage.stale === true || usage.refreshFailed === true || validTimestamp(usage.staleAt) && now >= usage.staleAt;
}
/** Ticks only the local presentation clock; never fetches usage. */
function useQuotaClock() {
	const [now, setNow] = (0, react.useState)(Date.now);
	(0, react.useEffect)(() => {
		const timer = setInterval(() => setNow(Date.now()), 3e4);
		return () => clearInterval(timer);
	}, []);
	return now;
}
/** Availability is separate from the age of an existing quota snapshot. */
function quotaUnavailableText(usage, failed, t) {
	if (usage?.supported === false) return t("quotaUnsupported");
	if (usage?.windows?.length) return void 0;
	if (failed || usage?.refreshFailed) return t("quotaFailedNoData");
	return t("usageEmpty");
}
function validTimestamp(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && !Number.isNaN(new Date(value).getTime());
}
/** Receipt time is diagnostic only: a successful RPC can still return an old cache. */
function usageFreshnessText(usage, failed, t, now = Date.now()) {
	const unavailable = quotaUnavailableText(usage, failed, t);
	if (unavailable !== void 0) return unavailable;
	const snapshot = usage;
	const time = validTimestamp(snapshot.fetchedAt) ? t("quotaFetchedAt", { date: new Date(snapshot.fetchedAt).toLocaleString() }) : validTimestamp(snapshot.receivedAt) ? t("quotaReceivedAt", { date: new Date(snapshot.receivedAt).toLocaleString() }) : t("quotaUpdateTimeMissing");
	return [
		failed || snapshot.refreshFailed ? t("quotaRefreshFailed") : quotaIsStale(snapshot, now) ? t("quotaStale") : void 0,
		time,
		validTimestamp(snapshot.retryAt) ? t("quotaRetryAt", { date: new Date(snapshot.retryAt).toLocaleString() }) : void 0
	].filter(Boolean).join(" · ");
}
function UsageFreshness({ usage, failed = false, t }) {
	return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
		style: {
			margin: "4px 0",
			fontSize: 12,
			color: "var(--dsw-alias-label-tertiary)"
		},
		children: usageFreshnessText(usage, failed, t, useQuotaClock())
	});
}

//#endregion
//#region src/client/usage-badge-preferences.ts
const MODE_KEY = "dsh.subscriptions.usageBadgeMode";
const MODE_EVENT = "dsh:subscriptions:usage-badge-mode";
/** Read the browser preference; blocked storage retains the default display. */
function readUsageBadgeMode() {
	if (typeof window === "undefined") return "recent";
	try {
		return window.localStorage.getItem(MODE_KEY) === "hidden" ? "hidden" : "recent";
	} catch (error) {
		if (!(error instanceof DOMException) || error.name !== "SecurityError") throw error;
		return "recent";
	}
}
/** Save first, then notify; the settings control reports a rejected write. */
function setUsageBadgeMode(mode) {
	if (mode !== "recent" && mode !== "hidden") throw new TypeError("Invalid subscription usage display mode");
	window.localStorage.setItem(MODE_KEY, mode);
	window.dispatchEvent(new Event(MODE_EVENT));
}
/** Same-tab writes need a custom event; other tabs use the storage event. */
function subscribeUsageBadgeMode(notify) {
	const onStorage = (event) => {
		if (event.key === MODE_KEY || event.key === null) notify();
	};
	window.addEventListener(MODE_EVENT, notify);
	window.addEventListener("storage", onStorage);
	return () => {
		window.removeEventListener(MODE_EVENT, notify);
		window.removeEventListener("storage", onStorage);
	};
}
/** Shared React snapshot used by the settings control and every mounted badge. */
function useUsageBadgeMode() {
	return (0, react.useSyncExternalStore)(subscribeUsageBadgeMode, readUsageBadgeMode, () => "recent");
}
const QUOTA_KEY = "dsh.subscriptions.quotaDisplayMode";
const QUOTA_EVENT = "dsh:subscriptions:quota-display-mode";
/** Read the browser preference; blocked storage retains the default display. */
function readQuotaDisplayMode() {
	if (typeof window === "undefined") return "used";
	try {
		return window.localStorage.getItem(QUOTA_KEY) === "remaining" ? "remaining" : "used";
	} catch (error) {
		if (!(error instanceof DOMException) || error.name !== "SecurityError") throw error;
		return "used";
	}
}
/** Save first, then notify; the settings control reports a rejected write. */
function setQuotaDisplayMode(mode) {
	if (mode !== "used" && mode !== "remaining") throw new TypeError("Invalid subscription usage display mode");
	window.localStorage.setItem(QUOTA_KEY, mode);
	window.dispatchEvent(new Event(QUOTA_EVENT));
}
/** Same-tab writes need a custom event; other tabs use the storage event. */
function subscribeQuotaDisplayMode(notify) {
	const onStorage = (event) => {
		if (event.key === QUOTA_KEY || event.key === null) notify();
	};
	window.addEventListener(QUOTA_EVENT, notify);
	window.addEventListener("storage", onStorage);
	return () => {
		window.removeEventListener(QUOTA_EVENT, notify);
		window.removeEventListener("storage", onStorage);
	};
}
/** Shared React snapshot used by the settings control and every mounted badge. */
function useQuotaDisplayMode() {
	return (0, react.useSyncExternalStore)(subscribeQuotaDisplayMode, readQuotaDisplayMode, () => "used");
}

//#endregion
//#region src/client/usage-cache.ts
const caches = /* @__PURE__ */ new WeakMap();
function cache(rpc) {
	let value = caches.get(rpc);
	if (!value) {
		value = {
			values: /* @__PURE__ */ new Map(),
			listeners: /* @__PURE__ */ new Set()
		};
		caches.set(rpc, value);
	}
	return value;
}
function readUsageCache(rpc, key) {
	return cache(rpc).values.get(key);
}
function publishUsage(rpc, key, usage) {
	const state = cache(rpc);
	state.values.set(key, usage);
	for (const listener of state.listeners) listener(key, usage);
}
function failUsage(rpc, key) {
	const previous = readUsageCache(rpc, key);
	if (previous) publishUsage(rpc, key, {
		...previous,
		stale: true,
		refreshFailed: true
	});
}
function subscribeUsage(rpc, listener) {
	cache(rpc).listeners.add(listener);
	return () => {
		cache(rpc).listeners.delete(listener);
	};
}
/** Called after a status read so logout cannot leave recoverable account history. */
function retainUsageAccounts(rpc, live) {
	for (const key of cache(rpc).values.keys()) if (!live.has(key)) cache(rpc).values.delete(key);
}

//#endregion
//#region src/client/locales.ts
/** Copy dictionaries for the Subscriptions settings section. */
/** English strings (the key-set source of truth for this pair). */
const en = {
	accountsTitle: "Manage {provider}",
	subscriptionDisplayName: "Subscription display name",
	subscriptionDisplayNameHint: "Used in the quota bar and subscription headings. Leave blank for the default.",
	modelDisplayName: "Model display name",
	modelDisplayNameHint: "Leave blank for the original name. Reasoning effort stays separate.",
	displayNameReset: "Restore default",
	claudePromptCacheTtl: "Prompt cache lifetime",
	claudePromptCacheTtlHint: "How long Anthropic keeps the conversation cache after its last use. Cache reads cost the same either way; a one-hour cache write costs 2× base input instead of 1.25×. Applies from the next turn.",
	claudePromptCacheTtlDefault: "Follow config ({ttl})",
	claudePromptCacheTtl5m: "5 minutes",
	claudePromptCacheTtl1h: "1 hour",
	accountsHint: "Choose which accounts serve pooled LLM requests. Pool exclusion applies only to LLM routing, not tools or session-wide isolation.",
	accountsLoading: "Loading accounts…",
	accountsLoadFailed: "Could not load account settings: {message}",
	accountsSaveFailed: "Could not save changes: {message}",
	accountsEmpty: "No connected accounts. Add an account on the provider card first.",
	accountsAlias: "Alias (optional)",
	accountsPoolEnabled: "Include in the LLM account pool",
	accountsIndependent: "Show an independent entry in the model picker",
	accountsIndependentHint: "Independent LLM routes use only this account, with no fallback to another account. This does not isolate tools or the whole session.",
	accountsModels: "Pool model allowlist",
	accountsModelsAll: "All models",
	accountsModelsCount: "{count} selected",
	accountsModelsHint: "Applies only to pooled LLM routing, not independent entries. An empty selection allows no models. Turning off pool participation keeps this selection for later.",
	accountsModelsAutomatic: "Allow all models, including future models",
	accountsNoModels: "No models reported for this account.",
	accountsCatalogUnavailable: "Model discovery is currently unavailable. Saved model selections are preserved.",
	modelsPartialSave: "Some reasoning defaults were saved. Remaining changes are still in the draft; retry to finish.",
	modelsEdit: "Edit model list",
	modelsHint: "Configure model visibility, default reasoning effort, subagent speed, context and tools here; Save changes below submits them together with the account settings. Hidden models remain usable by existing sessions; tool changes apply to new sessions.",
	modelsAutomatic: "Automatically show all models, including new models",
	modelsSelectAll: "Select all",
	modelsSelectNone: "Clear selection",
	modelsContext: "Context (tokens)",
	modelsContextBounds: "Default {default} · Maximum {max}",
	modelsContextHint: "Leave blank to follow the provider. The requested window is capped by the account’s advertised maximum; account pools use the smallest member window. This controls local history and compaction, not the API’s capacity.",
	modelsContextInvalid: "Enter a positive whole number of tokens for {model}.",
	modelsSubagentSpeed: "Subagent default speed",
	modelsSubagentSpeedHint: "Applies to subsequent subagent requests using this model, regardless of the parent model. Main conversations keep their own Speed setting. Fast requires model support.",
	modelsTools: "Provider tools",
	modelsToolsHint: "Changes apply only to sessions created after saving. Existing sessions keep their tools. Shared tools remain available if any supporting provider is enabled.",
	modelsImage: "Image generation",
	modelsVideo: "Video generation",
	modelsSearch: "X search",
	modelsWebSearch: "Web search",
	modelsSave: "Save changes",
	modelsUnavailable: "Currently unavailable",
	unavailable: "Connection unavailable; subscription status cannot be loaded.",
	checking: "Checking…",
	loginInProgress: "Login in progress…",
	notLoggedIn: "Not logged in",
	loggedInCount: "{count} account(s) connected",
	clientVersion: "CLI {version} · {source}",
	clientVersionNpm: "latest on npm",
	clientVersionLocal: "local CLI",
	clientVersionFallback: "built-in",
	clientVersionConfig: "configured",
	clientVersionHint: "Requests present this CLI version, and newer models may require a recent one. It is the latest release on npm, or the local CLI / built-in version while npm is unreachable. Refreshing the model list checks again.",
	accountExpires: "expires {date}",
	defaultBadge: "Default",
	setDefault: "Set as default",
	addAccount: "Add account",
	addAccountOAuth: "Browser authorization",
	addAccountKeychain: "Import Claude Code",
	addAccountHint: "Browser authorization signs in whichever account the browser currently uses — switch accounts there first (or use an incognito window with the manual code below) to add a different one.",
	login: "Log in",
	cancel: "Cancel",
	logout: "Log out",
	logoutAccountConfirm: "Log out {account} of {provider}?",
	manualSummary: "Browser flow not working? Paste the callback URL or code",
	manualPlaceholder: "Paste the callback URL or code",
	submit: "Submit",
	loginMissingUrl: "login answered without an authorizeUrl",
	deviceCodePrompt: "Enter this code on the GitHub verification page:",
	deviceCodeCopy: "Copy code",
	deviceCodeCopied: "Copied",
	deviceCodeOpenPage: "Open GitHub verification page",
	usageTitle: "Usage",
	usageRemaining: "{percent}% left",
	usageRefresh: "Refresh",
	usageLoading: "Loading usage…",
	usageEmpty: "No usage windows reported.",
	usageNoVisibleModels: "No quota windows match the selected models.",
	usageError: "Usage lookup failed: {message}",
	usageSession: "5-hour window",
	usageWeekly: "Weekly",
	usageWindow: "Window",
	usageResets: "resets {date}",
	usagePlan: "Plan: {plan}",
	creditsBalance: "Credits: {balance}",
	creditsUnlimited: "Credits: unlimited",
	creditsAvailableUnknown: "Credits available",
	creditsOverage: "Credit spending limit reached",
	resetCreditsTitle: "Usage limit resets",
	resetCreditsAvailable: "{count} available",
	resetCreditsError: "Usage limit resets unavailable: {message}",
	resetUseButton: "Use…",
	resetUseChecking: "Checking…",
	resetUseGuard: "You can use this reset when weekly usage reaches at least 80%.",
	resetUseRestart: "Reset details are missing. Restart DSH, reload this page, then refresh usage.",
	resetUseRefresh: "Refresh usage to verify current limits and reset availability.",
	resetUseReady: "Use this reset — the earliest-expiring credit. Confirmation required.",
	resetUseConfirmTitle: "Confirm full reset",
	resetUseWarning: "This consumes one credit and resets weekly + 5-hour limits. This interface cannot undo it. Confirmation expires in 60 seconds.",
	resetUseAcknowledge: "I understand that one credit will be consumed.",
	resetUseConfirm: "Consume 1 reset",
	resetUseSuccess: "Reset confirmed. Usage refreshed.",
	resetCreditFull: "Full reset",
	resetCreditExpires: "Expires {date}",
	resetCreditExpiryUnknown: "Expiry date unavailable",
	modelDefaultsTitle: "Default reasoning effort",
	modelDefaultsHint: "The model picker preselects this level when you switch to the model; models without levels always follow the provider.",
	modelDefaultsFollowProvider: "Follow provider",
	modelDefaultsNoLevels: "{count} model(s) advertise no reasoning levels and always follow the provider.",
	modelDefaultsLoading: "Loading models…",
	modelDefaultsLoadFailed: "Failed to load models: {message}",
	modelDefaultsRetry: "Retry",
	modelDefaultsRefresh: "Refresh model lists (all subscriptions)",
	modelDefaultsSaving: "Saving…",
	modelDefaultsSaveFailedNamed: "Save failed for {model}: {message}",
	modelDefaultsSummary: "{total} model(s) · {configured} overridden",
	modelDefaultsSummaryNone: "{total} model(s) · following the provider",
	modelDefaultsSummaryEmpty: "No model advertises reasoning levels",
	modelDefaultsFilterPlaceholder: "Filter models",
	modelDefaultsFilterEmpty: "No model matches “{query}”.",
	modelDefaultsNoModels: "This provider reports no models.",
	modelDefaultsNoAccount: "No connected accounts. Connect one on the provider card first.",
	modelDefaultsDiscoveryFailed: "Model discovery failed or timed out. Use Refresh to try again.",
	generating: "Generating image…",
	image: "image",
	viewImage: "View image",
	viewImageNamed: "View {name}",
	imageLoading: "Loading…",
	imageLoadFailed: "Retry",
	imagePreview: "Image preview",
	imageClose: "Close",
	generatingVideo: "Generating video…",
	videoLoading: "Loading video…",
	videoLoadFailed: "Video failed to load: {message}",
	quotaDisplay: "Quota percentages",
	quotaUsed: "Used (default)",
	quotaRemaining: "Remaining",
	quotaDisplayHint: "Applies to Settings and the status bar, independently of hiding. Warning colors always indicate high usage.",
	quotaUsedPercent: "{percent}% used",
	quotaRemainingPercent: "{percent}% remaining",
	quotaUnknown: "Unknown quota",
	quotaStale: "Last known usage (stale)",
	quotaRefreshFailed: "Last known usage; refresh unavailable",
	quotaUnsupported: "Quota queries are not supported for this provider.",
	quotaFailedNoData: "Quota refresh failed; no previous quota data is available.",
	quotaReceivedAt: "Response received: {date}; quota update time was not provided. Receiving a response does not confirm fresh quota.",
	quotaUpdateTimeMissing: "Quota update time was not provided.",
	quotaFetchedAt: "Fetched: {date}",
	quotaRetryAt: "Retry allowed after: {date}",
	quotaSignedIn: "{count} signed-in accounts",
	quotaDefaultAccount: "Default account",
	quotaListedAccount: "Listed account",
	quotaAccountsHint: "Signed-in accounts are not necessarily members of the current model pool. Default does not identify the account serving this session.",
	quotaExpiredWindow: "Reset time passed; awaiting refresh",
	usageBadgeTitle: "Subscription usage",
	usageBadgeCodexBlocked: "Included Codex quota used up. Extra credits are disabled. Wait for reset or refresh usage in Settings → Models.",
	accountsDefaultOnly: "Only the default account or an explicitly selected independent account is used. The membership settings below do not enable automatic account switching.",
	usageBadgeDisplay: "Status-bar quota display",
	usageBadgeDisplayRecent: "Current / most recent subscription only",
	usageBadgeDisplayHidden: "Hidden",
	usageBadgeDisplayHint: "Saved automatically in this browser. At most one subscription is shown; non-subscription models keep the most recent subscription selected in this view, or show nothing. Hiding does not affect usage details here.",
	usageBadgeDisplaySaveFailed: "Could not save the display preference. Check browser storage permissions.",
	usageBadgeAllCodexExhausted: "All displayed Codex accounts last reported an exhausted subscription window and no remaining credits. The model pool skips those accounts and stops if no candidate remains. Based on cached usage; refresh in Settings → Models after adding credits or using a reset card. A failed lookup may delay updates.",
	usageBadgeCodexCreditsFallback: "All displayed Codex accounts have used 100% of an included window. Accounts with remaining credits stay available, and requests spend those credits. Based on cached usage; refresh in Settings → Models if this looks stale.",
	usageBadgeCurrent: "current",
	usageBadgeMoreWindows: "More quota windows ({count})",
	speed: "Speed",
	speedStandard: "Standard",
	speedStandardDescription: "Default speed",
	speedFast: "Fast",
	speedFastDescription: "1.5x speed, more usage",
	speedUltrafast: "Ultrafast",
	speedUltrafastDescription: "Fastest available speed, highest usage",
	commandFast: "Switch the Codex speed tier (Standard/Fast/Ultrafast)",
	commandFastUnavailable: "The current model has no fast tier; /fast only works on Codex models whose catalog advertises one",
	proxyTitle: "Proxy",
	proxyStatusNone: "Plugin proxy disabled — using DSH network settings.",
	proxyStatusEnabled: "Enabled · {url}",
	proxyStatusError: "Config error: {message}",
	proxyConfigure: "Configure…",
	proxyDialogTitle: "Proxy settings",
	proxyEnabled: "Route subscription requests through a proxy",
	proxyUrl: "Proxy URL",
	proxyUrlPlaceholder: "http://localhost:7890",
	proxyUrlHint: "HTTP or HTTPS proxy only (Clash/mihomo, v2rayN…); socks is not supported.",
	proxyUsername: "Username (optional)",
	proxyUsernamePlaceholder: "Proxy username",
	proxyPassword: "Password",
	proxyPasswordPlaceholder: "Leave blank to keep the saved password",
	proxyClearPassword: "Clear the saved password",
	proxyBypass: "Bypass hosts",
	proxyBypassPlaceholder: "127.0.0.1, localhost, *.example.com",
	proxyBypassHint: "Comma-separated hostnames that skip this plugin proxy and use DSH network settings.",
	proxyTest: "Test",
	proxyTesting: "Testing…",
	proxyTestOk: "OK · HTTP {status} · {ms} ms",
	proxyTestOkDirect: "OK (DSH network settings) · HTTP {status} · {ms} ms",
	proxyTestFail: "Failed: {message}",
	proxySave: "Save",
	proxyCancel: "Cancel",
	proxySaving: "Saving…",
	proxyLoading: "Loading proxy settings…",
	proxyLoadFailed: "Failed to load proxy settings: {message}",
	proxySaved: "Saved — new requests use the updated network settings.",
	proxySaveFailed: "Save failed: {message}",
	proxyNote: "On DSH v0.1.3-alpha.1, prefer the host HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY settings and leave this plugin proxy disabled. This optional override is retained for older hosts and subscription-only routing. Disabled or bypassed requests use DSH network settings; they are not necessarily direct. Applies to token exchange, model APIs, usage and tools. Browser OAuth follows the browser/system proxy."
};
/** zh strings, one per {@link en} key. */
const zh = {
	accountsTitle: "管理 {provider}",
	subscriptionDisplayName: "订阅显示名",
	subscriptionDisplayNameHint: "用于底部额度栏与订阅标题，留空使用默认名称。",
	modelDisplayName: "模型显示名",
	modelDisplayNameHint: "留空使用原名，推理档位仍单独显示。",
	displayNameReset: "恢复默认",
	claudePromptCacheTtl: "提示缓存有效期",
	claudePromptCacheTtlHint: "Anthropic 在最后一次使用后保留对话缓存的时长。两种时长的缓存读取价格相同；1 小时的缓存写入按基础输入价的 2 倍计费（5 分钟为 1.25 倍）。保存后从下一轮对话生效。",
	claudePromptCacheTtlDefault: "跟随配置（{ttl}）",
	claudePromptCacheTtl5m: "5 分钟",
	claudePromptCacheTtl1h: "1 小时",
	accountsHint: "选择参与账号池 LLM 请求的账号。退出账号池仅影响 LLM 路由，不影响工具，也不代表整个会话隔离。",
	accountsLoading: "加载账号中…",
	accountsLoadFailed: "账号设置加载失败：{message}",
	accountsSaveFailed: "保存失败：{message}",
	accountsEmpty: "暂无已连接账号，请先在服务商卡片中添加账号。",
	accountsAlias: "别名（可选）",
	accountsPoolEnabled: "参与 LLM 账号池",
	accountsIndependent: "在模型选择器中显示独立入口",
	accountsIndependentHint: "独立 LLM 路由仅使用此账号，失败时不会回退到其他账号。这不代表工具或整个会话的隔离。",
	accountsModels: "账号池模型白名单",
	accountsModelsAll: "全部模型",
	accountsModelsCount: "已选 {count} 个",
	accountsModelsHint: "仅影响账号池 LLM 路由，不限制独立入口。清空选择表示不允许任何模型。关闭参与账号池后仍保留此选择。",
	accountsModelsAutomatic: "允许全部模型（包含以后新增的模型）",
	accountsNoModels: "此账号暂未返回模型。",
	accountsCatalogUnavailable: "暂时无法获取模型目录，已保存的模型选择会被保留。",
	modelsPartialSave: "部分推理档已保存，其余更改仍保留在草稿中，请重试完成保存。",
	modelsEdit: "编辑模型列表",
	modelsHint: "在此配置模型显示、默认推理档、子代理速度、上下文与工具，底部的「保存更改」会连同账号设置一起提交。隐藏模型不影响已有会话；工具开关对新建会话生效。",
	modelsAutomatic: "自动显示全部模型（包含以后新增的模型）",
	modelsSelectAll: "全选",
	modelsSelectNone: "清空选择",
	modelsContext: "上下文（token）",
	modelsContextBounds: "默认 {default} · 最大 {max}",
	modelsContextHint: "留空跟随服务商。配置值按账号返回的最大窗口限制；账号池取各成员的最小窗口。此设置控制本地历史保留和压缩时机，不会扩大 API 本身的容量。",
	modelsContextInvalid: "请为 {model} 输入正整数 token 数。",
	modelsSubagentSpeed: "子代理默认速度",
	modelsSubagentSpeedHint: "对使用此模型的子代理后续请求生效，与父会话模型无关。主会话仍使用自己的速度设置；快速档仅在模型支持时生效。",
	modelsTools: "Provider 工具",
	modelsToolsHint: "仅对保存后新建的会话生效，已有会话保留原工具。任一支持的服务商启用共享工具时，该工具仍会显示。",
	modelsImage: "图片生成",
	modelsVideo: "视频生成",
	modelsSearch: "X 搜索",
	modelsWebSearch: "网页搜索",
	modelsSave: "保存更改",
	modelsUnavailable: "当前不可用",
	unavailable: "连接不可用，无法加载订阅状态。",
	checking: "查询中…",
	loginInProgress: "登录中…",
	notLoggedIn: "未登录",
	loggedInCount: "已连接 {count} 个账号",
	clientVersion: "CLI {version} · {source}",
	clientVersionNpm: "npm 最新",
	clientVersionLocal: "本机 CLI",
	clientVersionFallback: "内置版本",
	clientVersionConfig: "手动配置",
	clientVersionHint: "请求以这个 CLI 版本号发出，新模型可能要求较新的版本。默认使用 npm 上的最新版本；npm 无法访问时使用本机 CLI 或内置版本。刷新模型列表会重新检查。",
	accountExpires: "过期时间 {date}",
	defaultBadge: "默认",
	setDefault: "设为默认",
	addAccount: "添加账号",
	addAccountOAuth: "浏览器授权",
	addAccountKeychain: "导入 Claude Code",
	addAccountHint: "浏览器授权以浏览器当前登录的账号为准；要添加不同账号，请先在浏览器里切换账号，或用无痕窗口走下方手动授权码。",
	login: "登录",
	cancel: "取消",
	logout: "退出登录",
	logoutAccountConfirm: "确定退出 {provider} 的账号 {account} 吗？",
	manualSummary: "浏览器流程无法完成？粘贴回调 URL 或授权码",
	manualPlaceholder: "粘贴回调 URL 或授权码",
	submit: "提交",
	loginMissingUrl: "login 响应缺少 authorizeUrl",
	deviceCodePrompt: "在 GitHub 验证页面输入此验证码：",
	deviceCodeCopy: "复制验证码",
	deviceCodeCopied: "已复制",
	deviceCodeOpenPage: "打开 GitHub 验证页面",
	usageTitle: "用量",
	usageRemaining: "剩余 {percent}%",
	usageRefresh: "刷新",
	usageLoading: "用量加载中…",
	usageEmpty: "服务商未返回任何用量窗口。",
	usageNoVisibleModels: "当前选中的模型没有可显示的用量窗口。",
	usageError: "用量查询失败：{message}",
	usageSession: "5 小时窗口",
	usageWeekly: "每周",
	usageWindow: "窗口",
	usageResets: "{date} 重置",
	usagePlan: "计划：{plan}",
	creditsBalance: "剩余 credits：{balance}",
	creditsUnlimited: "credits：无限制",
	creditsAvailableUnknown: "仍有可用 credits",
	creditsOverage: "credits 消费已达上限",
	resetCreditsTitle: "用量限制重置",
	resetCreditsAvailable: "可用 {count} 次",
	resetCreditsError: "用量限制重置查询失败：{message}",
	resetUseButton: "使用…",
	resetUseChecking: "正在检查…",
	resetUseGuard: "每周用量达到 80% 后才可使用此重置。",
	resetUseRestart: "缺少重置详情。请重启 DSH、重新加载页面并刷新用量。",
	resetUseRefresh: "请刷新用量以验证当前限制和重置可用性。",
	resetUseReady: "使用此最早到期的重置额度，操作前需要确认。",
	resetUseConfirmTitle: "确认完整重置",
	resetUseWarning: "将消耗一次额度并重置每周和 5 小时限制，无法撤销。确认将在 60 秒后过期。",
	resetUseAcknowledge: "我理解将消耗一次额度。",
	resetUseConfirm: "消耗一次重置",
	resetUseSuccess: "重置已确认，用量已刷新。",
	resetCreditFull: "完整重置",
	resetCreditExpires: "{date} 到期",
	resetCreditExpiryUnknown: "到期时间不可用",
	modelDefaultsTitle: "默认推理档",
	modelDefaultsHint: "切换到该模型时，模型选择器会预选此档位；没有推理档的模型始终跟随服务商默认。",
	modelDefaultsFollowProvider: "跟随服务商",
	modelDefaultsNoLevels: "{count} 个模型未声明推理档，始终跟随服务商默认。",
	modelDefaultsLoading: "加载模型中…",
	modelDefaultsLoadFailed: "模型加载失败：{message}",
	modelDefaultsRetry: "重试",
	modelDefaultsRefresh: "刷新模型列表（全部订阅）",
	modelDefaultsSaving: "保存中…",
	modelDefaultsSaveFailedNamed: "{model} 保存失败：{message}",
	modelDefaultsSummary: "{total} 个模型 · {configured} 个已覆盖",
	modelDefaultsSummaryNone: "{total} 个模型 · 全部跟随服务商",
	modelDefaultsSummaryEmpty: "没有模型声明推理档",
	modelDefaultsFilterPlaceholder: "筛选模型",
	modelDefaultsFilterEmpty: "没有匹配「{query}」的模型。",
	modelDefaultsNoModels: "这个服务商没有报告任何模型。",
	modelDefaultsNoAccount: "还没有连接账号。请先在卡片上连接一个账号。",
	modelDefaultsDiscoveryFailed: "模型列表发现失败或超时。可以点「刷新」重试。",
	generating: "正在生成图片…",
	image: "图片",
	viewImage: "查看图片",
	viewImageNamed: "查看 {name}",
	imageLoading: "加载中…",
	imageLoadFailed: "重试",
	imagePreview: "图片预览",
	imageClose: "关闭",
	generatingVideo: "正在生成视频…",
	videoLoading: "视频加载中…",
	videoLoadFailed: "视频加载失败：{message}",
	quotaDisplay: "额度百分比",
	quotaUsed: "已用（默认）",
	quotaRemaining: "剩余",
	quotaDisplayHint: "应用于设置页和状态栏，与隐藏选项独立。告警颜色始终表示用量偏高。",
	quotaUsedPercent: "已用 {percent}%",
	quotaRemainingPercent: "剩余 {percent}%",
	quotaUnknown: "额度未知",
	quotaStale: "最后已知额度（已过期）",
	quotaRefreshFailed: "最后已知额度；刷新暂不可用",
	quotaUnsupported: "此服务商不支持额度查询。",
	quotaFailedNoData: "额度刷新失败，暂无历史额度数据。",
	quotaReceivedAt: "收到响应：{date}；未提供额度更新时间。收到响应不代表额度已刷新。",
	quotaUpdateTimeMissing: "未提供额度更新时间。",
	quotaFetchedAt: "获取时间：{date}",
	quotaRetryAt: "可重试时间：{date}",
	quotaSignedIn: "{count} 个已登录账号",
	quotaDefaultAccount: "默认账号",
	quotaListedAccount: "所列账号",
	quotaAccountsHint: "已登录账号不一定属于当前模型的账号池。默认账号不代表本会话实际服务账号。",
	quotaExpiredWindow: "重置时间已过，等待刷新",
	usageBadgeTitle: "订阅用量",
	usageBadgeCodexBlocked: "Codex 套餐额度已用完，未允许使用额外 credits。请等待额度重置，或在设置 → 模型刷新用量。",
	accountsDefaultOnly: "普通模型仅用默认账号，也可以指定独立账号。下方的账号池名单不会自动开启多账号切换。",
	usageBadgeDisplay: "状态栏额度显示",
	usageBadgeDisplayRecent: "仅显示当前／最近使用的一家",
	usageBadgeDisplayHidden: "不显示",
	usageBadgeDisplayHint: "自动保存到当前浏览器。状态栏最多显示一家；非订阅模型沿用本视图最近选择的订阅，没有记录则隐藏。关闭不影响本页的额度详情。",
	usageBadgeDisplaySaveFailed: "显示设置保存失败，请检查浏览器存储权限。",
	usageBadgeAllCodexExhausted: "当前显示的 Codex 账号订阅窗口均已耗尽，且没有剩余 credits。模型账号池会跳过这些账号，没有剩余候选时停止请求。此提示基于缓存用量；补充 credits 或使用重置卡后，请在设置 → 模型中刷新对应账号，查询失败时更新可能延迟。",
	usageBadgeCodexCreditsFallback: "当前显示的 Codex 账号订阅窗口均已用完（100%）。仍有剩余 credits 的账号会继续使用，请求将消耗这些 credits。此提示基于缓存用量；如与实际不符，请在设置 → 模型中刷新。",
	usageBadgeCurrent: "当前",
	usageBadgeMoreWindows: "更多配额窗口（{count}）",
	speed: "速度",
	speedStandard: "标准",
	speedStandardDescription: "默认速度",
	speedFast: "快速",
	speedFastDescription: "约 1.5 倍速度，消耗更多用量",
	speedUltrafast: "超快",
	speedUltrafastDescription: "最高响应速度，消耗更多用量",
	commandFast: "切换 Codex 速度档（标准/快速/超快）",
	commandFastUnavailable: "当前模型不支持快速档；/fast 仅对目录声明了 fast tier 的 Codex 模型可用",
	proxyTitle: "代理",
	proxyStatusNone: "插件代理未启用 —— 使用 DSH 网络设置。",
	proxyStatusEnabled: "已启用 · {url}",
	proxyStatusError: "配置错误：{message}",
	proxyConfigure: "配置…",
	proxyDialogTitle: "代理设置",
	proxyEnabled: "让订阅相关请求走代理",
	proxyUrl: "代理地址",
	proxyUrlPlaceholder: "http://localhost:7890",
	proxyUrlHint: "仅支持 HTTP/HTTPS 代理（Clash/mihomo、v2rayN 等）；不支持 socks。",
	proxyUsername: "用户名（可选）",
	proxyUsernamePlaceholder: "代理用户名",
	proxyPassword: "密码",
	proxyPasswordPlaceholder: "留空则保留已保存的密码",
	proxyClearPassword: "清除已保存的密码",
	proxyBypass: "绕过主机",
	proxyBypassPlaceholder: "127.0.0.1, localhost, *.example.com",
	proxyBypassHint: "逗号分隔的主机名，命中则跳过插件代理，使用 DSH 网络设置。",
	proxyTest: "测试",
	proxyTesting: "测试中…",
	proxyTestOk: "成功 · HTTP {status} · {ms} ms",
	proxyTestOkDirect: "成功（DSH 网络设置）· HTTP {status} · {ms} ms",
	proxyTestFail: "失败：{message}",
	proxySave: "保存",
	proxyCancel: "取消",
	proxySaving: "保存中…",
	proxyLoading: "代理设置加载中…",
	proxyLoadFailed: "代理设置加载失败：{message}",
	proxySaved: "已保存 —— 后续请求使用更新后的网络设置。",
	proxySaveFailed: "保存失败：{message}",
	proxyNote: "DSH v0.1.3-alpha.1 建议使用宿主的 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY 设置，并关闭插件代理。此可选覆盖设置为旧版宿主及仅订阅请求使用独立代理的场景保留。关闭或绕过插件代理后使用 DSH 网络设置，不一定直连。作用于 token 交换、模型 API、用量和工具请求；浏览器 OAuth 使用浏览器/系统代理。"
};

//#endregion
//#region src/client/reset-action.ts
/** Explain client-side gating; the server independently revalidates before spending. */
function resetActionBlock(usage, now = Date.now()) {
	const weekly = usage.windows?.find((w) => w.kind === "weekly" && w.scope === void 0);
	if (!weekly || !Number.isFinite(weekly.usedPercent)) return "resetUseRefresh";
	if (weekly.usedPercent < 80) return "resetUseGuard";
	if (weekly.resetsAt === void 0 || weekly.resetsAt <= now || usage.resetCreditsError) return "resetUseRefresh";
	if (!usage.resetCredits?.some((c) => c.id)) return "resetUseRestart";
	if (!usage.resetCredits.some((c) => c.id && (c.expiresAt === void 0 || c.expiresAt > now))) return "resetUseRefresh";
}

//#endregion
//#region src/client/subscriptions-rpc.ts
/**
* The node half mounts every endpoint as an exact POST route on the shared
* `/api` channel (`/api/subscriptions-auth.<endpoint>`), so the browser
* reaches it through the `/api` channel with a prefixed endpoint name.
* A dedicated channel is no longer used: since dsh 0.1.5 `rpc.handle`
* cannot register one from a plugin (see `src/auth/rpc.ts`).
*/
const SUBSCRIPTIONS_AUTH_CHANNEL = "/api";
const SUBSCRIPTIONS_AUTH_PREFIX = "subscriptions-auth.";
/** Business error returned by a `subscriptions-auth` endpoint (error branch message). */
var SubscriptionsAuthError = class extends Error {};
/**
* Call one `subscriptions-auth` endpoint and unwrap the business result.
* Shared by the settings section, the composer Speed toggle, the usage
* badge, and the image/video toolviews.
* @param rpc - Connection RPC caller.
* @param endpoint - endpoint name (`status`, `usage`, `image`, ...).
* @param payload - endpoint-owned request payload.
* @returns the success value, cast by the caller to the endpoint's shape.
*/
async function callSubscriptionsAuth(rpc, endpoint, payload, signal) {
	const epoch = cache(rpc).epoch;
	const request = payload;
	const usageKey = endpoint === "usage" && request?.provider && request.account ? `${request.provider}:${request.account}` : void 0;
	let result;
	try {
		result = await rpc.call(SUBSCRIPTIONS_AUTH_CHANNEL, `${SUBSCRIPTIONS_AUTH_PREFIX}${endpoint}`, payload, ...(signal ? [signal] : []));
	} catch (error) {
		if (usageKey && !signal?.aborted && epoch === cache(rpc).epoch) failUsage(rpc, usageKey);
		throw new SubscriptionsAuthError(error instanceof Error ? error.message : String(error));
	}
	if (signal?.aborted || ((usageKey || endpoint === "status") && epoch !== cache(rpc).epoch)) throw new Error("Subscription request expired");
	if (!result.ok) {
		if (usageKey) failUsage(rpc, usageKey);
		throw new SubscriptionsAuthError(result.error.message);
	}
	let value = result.value;
	if (usageKey) {
		value = {
			...value,
			receivedAt: Date.now()
		};
		publishUsage(rpc, usageKey, value);
	}
	if (endpoint === "status") {
		const status = result.value;
		retainUsageAccounts(rpc, new Set(Object.entries(status.providers).flatMap(([provider, state]) => state.accounts.map((account) => `${provider}:${account.key}`))));
	}
	return value;
}

//#endregion
//#region src/client/account-preferences.ts
/** Missing allowlist follows discovery; explicit [] must remain empty. */
function accountPoolSelection(account, models) {
	return new Set(account.poolModels ?? models.map((model) => model.id));
}
/** Retain unavailable saved IDs so a temporary catalog failure cannot erase them. */
function accountModelRows(account, preferences) {
	const known = new Set(account.models.map((model) => model.id));
	return [...account.models.map((model) => ({
		...model,
		unavailable: false
	})), ...(preferences.poolModels ?? []).filter((id) => !known.has(id)).map((id) => ({
		id,
		name: id,
		unavailable: true
	}))];
}
/** The model editor owns everything except the separately managed accounts. */
function mergeLatestAccounts(draft, latest) {
	const { accounts: _stale,...settings } = draft;
	return {
		...settings,
		...latest.accounts === void 0 ? {} : { accounts: latest.accounts }
	};
}
/** Only touched accounts replace their latest preferences; other settings survive. */
function mergeAccountChanges(latest, changes) {
	return {
		...latest,
		accounts: {
			...latest.accounts,
			...changes
		}
	};
}

//#endregion
//#region src/client/model-filter.ts
/**
* Which empty state the model list is in.
*
* `provider-empty` means the provider shows NO rows at all — the filter box cannot match
* anything in that state, and printing `No model matches “”.` next to it reads like a broken
* control rather than like an explanation (issue #147).
*
* `filter-empty` keeps the existing message for a query that filtered everything out of a
* provider that does have rows.
*/
function modelListState(total, matched) {
	if (total === 0) return "provider-empty";
	return matched === 0 ? "filter-empty" : "rows";
}
/**
* Why the provider has no models — read from the data the host already sends.
*
* `total === 0` alone cannot tell these apart, and guessing wrong re-creates the very
* defect issue #147 is about: telling a user who IS logged in to go and log in. The
* catalog payload carries one row per connected account with `unavailable: true` when that
* account's discovery failed or timed out (src/index.ts).
*
*  · no account at all                       → `noAccount`;
*  · accounts exist, every discovery failed  → `discoveryFailed` (retry, not log in);
*  · a connected account answered (possibly with an empty catalog) → `noModels`.
*/
function modelEditorNotice(accounts) {
	if (accounts.length === 0) return "noAccount";
	return accounts.every((account) => account.unavailable === true) ? "discoveryFailed" : "noModels";
}
/** Locale keys for the three honest empty states. */
const NOTICE_KEYS = {
	noAccount: "modelDefaultsNoAccount",
	discoveryFailed: "modelDefaultsDiscoveryFailed",
	noModels: "modelDefaultsNoModels"
};
/**
* The editor's whole empty-state decision, in one testable place: how many rows exist
* (discovered + the user's saved ids), whether a query filtered them all out, and which
* notice to show when there are none.
*/
function modelEditorState(input) {
	return {
		listState: modelListState(input.discovered + input.saved, input.matched),
		noticeKey: NOTICE_KEYS[modelEditorNotice(input.accounts)]
	};
}

//#endregion
//#region src/client/ProviderModelEditor.tsx
const border$1 = "0.5px solid var(--dsw-alias-border-l2, #ddd)";
const actions$1 = {
	display: "flex",
	flexWrap: "wrap",
	gap: 8,
	alignItems: "center"
};
/**
* Embedded section of the account manager dialog. It owns the model draft
* (visibility, effort, context, tools) but not its submission: the dialog
* collects the draft through the handle and saves it with the account edits
* in one go, so there is a single Save/Cancel pair.
*/
const ProviderModelEditor = (0, react.forwardRef)(function ProviderModelEditor$1({ provider, rpc, t, disabled = false, onDirtyChange, subscribeModelCatalog, saveLock }, ref) {
	const [catalog, setCatalog] = (0, react.useState)();
	const [draft, setDraft] = (0, react.useState)({});
	const [contexts, setContexts] = (0, react.useState)({});
	const [efforts, setEfforts] = (0, react.useState)({});
	const [query, setQuery] = (0, react.useState)("");
	const [busy, setBusy] = (0, react.useState)(false);
	const [dirty, setDirty] = (0, react.useState)(false);
	const [error, setError] = (0, react.useState)("");
	const reader = react.useRef();
	(0, react.useEffect)(() => {
		onDirtyChange?.(dirty);
	}, [dirty]);
	(0, react.useEffect)(() => {
		const current = createEnhancedModelCatalogReader({
			read: force => callSubscriptionsAuth(rpc, "providerSettings", { provider, force }),
			apply(data) {
				setCatalog(data);
				setDraft(data.settings);
				setEfforts(Object.fromEntries(data.models.map(model => [model.id, model.configured ?? ""])));
				setContexts(Object.fromEntries(Object.entries(data.settings.contextWindows ?? {}).map(([id, value]) => [id, String(value)])));
				setDirty(false);
			},
			setBusy, setError,
			isSaving: () => saveLock.current
		});
		reader.current = current;
		const unsubscribe = subscribeModelCatalog?.(provider, current.notify);
		current.load();
		return () => {
			current.dispose();
			unsubscribe?.();
			reader.current = void 0;
		};
	}, [provider, rpc, subscribeModelCatalog, saveLock]);
	function markDirty() {
		reader.current?.markDirty();
		setDirty(true);
	}
	function edit(next) {
		markDirty();
		setDraft(next);
	}
	(0, react.useImperativeHandle)(ref, () => ({
		pauseForSave: () => reader.current?.pauseForSave(),
		collect() {
		if (!catalog || !dirty) return { efforts: [] };
		const windows = Object.create(null);
		for (const [model, text] of Object.entries(contexts)) {
			if (!text.trim()) continue;
			const value = Number(text);
			if (!/^\d+$/.test(text.trim()) || !Number.isSafeInteger(value) || value <= 0) {
				setError(t("modelsContextInvalid", { model }));
				return;
			}
			windows[model] = value;
		}
		setError("");
		const { accounts: _accounts,...settings } = {
			...draft,
			...provider === "codex" ? { contextWindows: windows } : {}
		};
		return {
			settings,
			efforts: catalog.models.flatMap((model) => {
				const effort = efforts[model.id] ?? "";
				return effort === (model.configured ?? "") || !model.efforts?.length ? [] : [{
					model: model.id,
					effort
				}];
			})
		};
	} }), [
		catalog,
		dirty,
		draft,
		contexts,
		efforts,
		provider
	]);
	const allModels = catalog?.models ?? [];
	const known = new Set(allModels.map((model) => model.id));
	const savedIds = enhancedSavedModelIds(draft, catalog?.settings ?? {});
	const missing = savedIds.filter((id) => !known.has(id)).map((id) => ({
		id,
		name: id
	}));
	const customName = (id) => Object.hasOwn(draft.modelDisplayNames ?? {}, id) ? draft.modelDisplayNames[id] : "";
	const editName = (id, value) => {
		const names = Object.assign(Object.create(null), draft.modelDisplayNames);
		if (value.trim()) names[id] = value;
		else delete names[id];
		edit({
			...draft,
			modelDisplayNames: names
		});
	};
	const models = [...allModels, ...missing].filter((model) => `${model.name} ${model.id} ${customName(model.id)}`.toLowerCase().includes(query.trim().toLowerCase()));
	const editorState = modelEditorState({
		discovered: allModels.length,
		saved: missing.length,
		matched: models.length,
		accounts: catalog?.accounts ?? []
	});
	const automatic = draft.visibleModels === void 0;
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		style: {
			borderTop: border$1,
			marginTop: 12,
			paddingTop: 12
		},
		children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h3", {
			style: { margin: 0 },
			children: t("modelsEdit")
		}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
			style: {
				display: "grid",
				gap: 12,
				marginTop: 12
			},
			children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
					className: "dsh-subscription-hint",
					children: t("modelsHint")
				}),
				error && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
					role: "alert",
					children: error
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: actions$1,
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						className: "dsh-subscription-quiet",
						disabled: busy || disabled || dirty,
						onClick: () => {
							reader.current?.load(true);
						},
						children: t("usageRefresh")
					}), busy && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						role: "status",
						children: t("modelDefaultsLoading")
					})]
				}),
				catalog && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("fieldset", {
					disabled: busy || disabled,
					style: {
						border: 0,
						padding: 0,
						margin: 0,
						minWidth: 0,
						display: "grid",
						gap: 12
					},
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", { children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
								type: "checkbox",
								checked: automatic,
								onChange: (event) => edit(setEnhancedAutomaticModels(draft, event.target.checked, known, savedIds))
							}),
							" ",
							t("modelsAutomatic")
						] }),
						editorState.listState === "provider-empty" ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
							className: "dsh-subscription-hint",
							children: t(editorState.noticeKey)
						}) : /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							style: actions$1,
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
									style: { flex: "1 1 180px" },
									value: query,
									onChange: (event) => setQuery(event.target.value),
									placeholder: t("modelDefaultsFilterPlaceholder"),
									"aria-label": t("modelDefaultsFilterPlaceholder")
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									onClick: () => edit(setEnhancedModelSelection(draft, known, true)),
									children: t("enhancedModelsSelectCurrent")
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									onClick: () => edit(setEnhancedModelSelection(draft, known, false)),
									children: t(automatic ? "enhancedModelsClearCurrent" : "modelsSelectNone")
								})
							]
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							style: {
								maxHeight: 360,
								overflowY: "auto",
								display: "grid",
								gap: 8
							},
							children: [models.map((model) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								style: {
									borderBottom: border$1,
									padding: "8px 2px",
									display: "grid",
									gap: 8
								},
								children: [
									/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
										style: { overflowWrap: "anywhere" },
										children: [
											/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
												type: "checkbox",
												checked: enhancedModelIsVisible(draft, model.id),
												onChange: (event) => edit(editEnhancedModelVisibility(draft, model.id, event.target.checked))
											}),
											" ",
											model.name,
											!known.has(model.id) && ` (${t("modelsUnavailable")})`
										]
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("small", {
										style: {
											color: "var(--dsw-alias-label-tertiary)",
											overflowWrap: "anywhere"
										},
										children: ["ID: ", model.id]
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
										style: actions$1,
										children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
											style: {
												display: "grid",
												gap: 6,
												flex: "1 1 200px",
												minWidth: 0
											},
											children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
												style: { fontSize: 12 },
												children: t("modelDisplayName")
											}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
												maxLength: 80,
												"aria-label": `${model.name} ${t("modelDisplayName")}`,
												placeholder: model.name,
												value: customName(model.id),
												onChange: (event) => editName(model.id, event.target.value)
											})]
										}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
											type: "button",
											style: { alignSelf: "end" },
											"aria-label": `${model.name} ${t("displayNameReset")}`,
											disabled: !customName(model.id),
											onClick: () => editName(model.id, ""),
											children: t("displayNameReset")
										})]
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("small", {
										style: { color: "var(--dsw-alias-label-tertiary)" },
										children: t("modelDisplayNameHint")
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
										style: actions$1,
										children: [(model.efforts?.length ?? 0) > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
											style: actions$1,
											children: [t("modelDefaultsTitle"), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("select", {
												"aria-label": `${model.name} ${t("modelDefaultsTitle")}`,
												value: efforts[model.id] ?? "",
												onChange: (event) => {
													setEfforts({
														...efforts,
														[model.id]: event.target.value
													});
													markDirty();
												},
												children: [
													/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
														value: "",
														children: t("modelDefaultsFollowProvider")
													}),
													model.configured && !model.efforts?.some((effort) => effort.id === model.configured) && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("option", {
														value: model.configured,
														disabled: true,
														children: [
															model.configured,
															" (",
															t("modelsUnavailable"),
															")"
														]
													}),
													model.efforts?.map((effort) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
														value: effort.id,
														children: effort.name
													}, effort.id))
												]
											})]
										}), provider === "codex" && model.maxContextWindow !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
											style: actions$1,
											children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
												style: actions$1,
												children: [t("modelsContext"), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
													style: { width: 140 },
													inputMode: "numeric",
													value: contexts[model.id] ?? "",
													"aria-label": `${model.name} ${t("modelsContext")}`,
													placeholder: String(model.defaultContextWindow),
													onChange: (event) => {
														setContexts({
															...contexts,
															[model.id]: event.target.value
														});
														markDirty();
													}
												})]
											}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("small", { children: t("modelsContextBounds", {
												default: model.defaultContextWindow,
												max: model.maxContextWindow
											}) })]
										})]
									}),
									provider === "codex" && (model.fastTier || model.ultrafastTier || Object.hasOwn(draft.subagentSpeeds ?? {}, model.id)) && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
										style: {
											display: "grid",
											gap: 6
										},
										children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
											style: actions$1,
											children: [t("modelsSubagentSpeed"), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("select", {
												"aria-label": `${model.name} ${t("modelsSubagentSpeed")}`,
												value: Object.hasOwn(draft.subagentSpeeds ?? {}, model.id) ? draft.subagentSpeeds[model.id] : "standard",
												onChange: (event) => edit({
													...draft,
													subagentSpeeds: {
														...draft.subagentSpeeds,
														[model.id]: event.target.value
													}
												}),
												children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
													value: "standard",
													children: t("speedStandard")
												}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("option", {
													value: "fast",
													disabled: !model.fastTier,
													children: [t("speedFast"), !model.fastTier && ` (${t("modelsUnavailable")})`]
												}), (model.ultrafastTier || draft.subagentSpeeds?.[model.id] === "ultrafast") && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("option", {
													value: "ultrafast",
													disabled: !model.ultrafastTier,
													children: [t("speedUltrafast"), !model.ultrafastTier && ` (${t("modelsUnavailable")})`]
												})]
											})]
										}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("small", { children: t("modelsSubagentSpeedHint") })]
									})
								]
							}, model.id)), models.length === 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: t("modelDefaultsFilterEmpty", { query }) })]
						})] }),
						provider === "codex" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("small", { children: t("modelsContextHint") }),
						catalog.tools.length > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							style: {
								display: "grid",
								gap: 8
							},
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: t("modelsTools") }),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("small", { children: t("modelsToolsHint") }),
								catalog.tools.map((tool) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", { children: [
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
										type: "checkbox",
										checked: draft.tools?.[tool] !== false,
										onChange: (event) => edit({
											...draft,
											tools: {
												...draft.tools,
												[tool]: event.target.checked
											}
										})
									}),
									" ",
									t(tool === "image_generate" ? "modelsImage" : tool === "video_generate" ? "modelsVideo" : tool === "web_search" ? "modelsWebSearch" : "modelsSearch")
								] }, tool))
							]
						})
					]
				})
			]
		})]
	});
});

//#endregion
//#region src/client/display-name-events.ts
/** Notify mounted views after a successful save, without another quota request. */
const DISPLAY_NAME_CHANGED = "dsh-subscriptions-display-name-changed";
function notifyDisplayNameChange(provider, displayName) {
	window.dispatchEvent(new CustomEvent(DISPLAY_NAME_CHANGED, { detail: {
		provider,
		...displayName?.trim() ? { displayName: displayName.trim() } : {}
	} }));
}

//#endregion
//#region src/client/provider-settings-styles.ts
/**
* The host loads one JS client bundle, so keep this small, scoped stylesheet
* with the dialog instead of relying on a separate CSS asset. Geometry and
* theme tokens follow the host's settings-form and ui-primitives controls.
*/
const formScope = ":is(.dsh-subscription-manager, .dsh-subscriptions-settings)";
const providerSettingsCss = `
.dsh-subscription-manager {
  box-sizing: border-box;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-panel, 16px);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-primary);
  box-shadow: var(--dsw-elevation-prominent, 0 20px 70px #0004);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.5;
  color-scheme: light;
}
.dsh-subscriptions-settings {
  font-family: inherit;
  font-size: 13px;
  line-height: 1.5;
  color-scheme: light;
}
body[data-ds-dark-theme] ${formScope} {
  color-scheme: dark;
}
.dsh-subscription-manager::backdrop {
  background: var(--dsw-alias-bg-mask-1, #0006);
  backdrop-filter: var(--dsw-mask-blur, none);
}
${formScope} h2 {
  font-size: 16px;
  line-height: 24px;
  font-weight: 500;
}
${formScope} h3 {
  font-size: 14px;
  line-height: 22px;
  font-weight: 500;
}
${formScope} strong,
${formScope} .dsh-subscription-label {
  font-size: 13px;
  line-height: 1.5;
  font-weight: 500;
}
${formScope} legend {
  font-size: 14px;
  line-height: 22px;
  font-weight: 500;
}
${formScope} small,
${formScope} .dsh-subscription-hint,
${formScope} [role="status"] {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary);
}
${formScope} [role="alert"] {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-state-error-primary, #b42318);
}
${formScope} input:not([type="checkbox"]),
${formScope} select {
  box-sizing: border-box;
  min-width: 0;
  height: 34px;
  padding: 0 12px;
  border: 0.5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2));
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
  font-weight: 400;
  line-height: 1.5;
}
${formScope} input::placeholder {
  color: var(--dsw-alias-label-tertiary);
  opacity: 1;
}
${formScope} input:not([type="checkbox"]):focus-visible,
${formScope} select:focus-visible {
  outline: none;
  border-color: var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary));
}
${formScope} input:not([type="checkbox"]):disabled,
${formScope} select:disabled {
  color: var(--dsw-alias-label-tertiary);
  cursor: default;
}
${formScope} input[aria-invalid="true"] {
  border-color: var(--dsw-alias-state-error-primary, #b42318);
}
${formScope} option {
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-primary);
}
${formScope} label:has(> input[type="checkbox"]) {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  font-size: 14px;
  line-height: 20px;
  cursor: pointer;
}
${formScope} input[type="checkbox"] {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  margin: 2px 0;
  accent-color: var(--dsw-alias-brand-primary);
  cursor: inherit;
}
${formScope} label:has(> input[type="checkbox"]:disabled) {
  cursor: default;
  opacity: 0.5;
}
${formScope} button {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  min-height: 28px;
  padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2));
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
}
${formScope} button:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-3));
}
${formScope} button:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active, var(--dsw-alias-bg-layer-3));
}
${formScope} button:disabled {
  opacity: 0.4;
  cursor: default;
}
${formScope} button.dsh-subscription-quiet {
  border-color: transparent;
  color: var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary));
}
${formScope} :is(footer, .dsh-subscription-dialog-actions) button {
  min-height: 34px;
  padding: 0 14px;
  border-radius: var(--dsw-radius-md, 8px);
  font-size: 13px;
  line-height: 1.5;
}
${formScope} button.dsh-subscription-primary {
  border-color: transparent;
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-label-primary));
  color: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-layer-1));
  font-weight: 500;
}
${formScope} button.dsh-subscription-primary:hover:not(:disabled) {
  background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-label-secondary));
}
${formScope} button:focus-visible,
${formScope} input[type="checkbox"]:focus-visible,
${formScope} summary:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
${formScope} summary {
  border-radius: var(--dsw-radius-sm, 6px);
}
${formScope} summary:hover {
  color: var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary));
}
`;
/** Composer controls retain their own geometry, separate from settings forms. */
const subscriptionChromeCss = `
.dsh-subscription-usage-pill { corner-shape: round; }
.dsh-subscription-usage-panel {
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l1);
  backdrop-filter: var(--dsw-menu-backdrop-filter, none);
}
.dsh-subscription-speed button:hover:not(:disabled) {
  --dsh-subscription-speed-hover: var(--dsw-alias-interactive-bg-hover);
}
.dsh-subscription-speed button:active:not(:disabled) {
  --dsh-subscription-speed-hover: var(--dsw-alias-interactive-bg-active);
}
.dsh-subscription-speed button:disabled { opacity: 0.4; cursor: default; }
.dsh-subscription-speed button:focus-visible,
.dsh-subscription-usage-pill:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
`;

//#endregion
//#region src/client/ProviderAccountManager.tsx
const PROMPT_CACHE_TTLS = ["5m", "1h"];
const border = "0.5px solid var(--dsw-alias-border-l2)";
const stack = {
	display: "grid",
	gap: 12,
	minWidth: 0
};
const actions = {
	display: "flex",
	flexWrap: "wrap",
	gap: 8,
	alignItems: "center"
};
/** Native top-layer dialog provides keyboard containment, Escape and focus restoration. */
function ProviderAccountManager({ provider, name, rpc, t, onClose, subscribeModelCatalog }) {
	const dialog = (0, react.useRef)(null);
	const title = (0, react.useId)();
	const description = (0, react.useId)();
	const cacheTtlId = (0, react.useId)();
	const [catalog, setCatalog] = (0, react.useState)();
	const [changes, setChanges] = (0, react.useState)({});
	const [loading, setLoading] = (0, react.useState)(true);
	const [saving, setSaving] = (0, react.useState)(false);
	const [error, setError] = (0, react.useState)("");
	const [saveError, setSaveError] = (0, react.useState)("");
	const [attempt, setAttempt] = (0, react.useState)(0);
	const [modelsDirty, setModelsDirty] = (0, react.useState)(false);
	const [displayName, setDisplayName] = (0, react.useState)("");
	const [nameDirty, setNameDirty] = (0, react.useState)(false);
	/** '' follows the plugin config; otherwise an explicit TTL. */
	const [cacheTtl, setCacheTtl] = (0, react.useState)("");
	const [cacheTtlDirty, setCacheTtlDirty] = (0, react.useState)(false);
	const alive = (0, react.useRef)(true);
	const saveLock = (0, react.useRef)(false);
	const editor = (0, react.useRef)(null);
	(0, react.useEffect)(() => {
		alive.current = true;
		const element = dialog.current;
		const previous = document.activeElement;
		element.showModal();
		return () => {
			alive.current = false;
			element.close();
			if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
		};
	}, []);
	(0, react.useEffect)(() => {
		let current = true;
		setLoading(true);
		setError("");
		callSubscriptionsAuth(rpc, "providerSettings", { provider }).then((data) => {
			if (current) {
				setCatalog(data);
				setDisplayName(data.settings.displayName ?? "");
				setCacheTtl(data.settings.promptCacheTtl ?? "");
			}
		}).catch((error$1) => {
			if (current) setError(t("accountsLoadFailed", { message: error$1 instanceof Error ? error$1.message : String(error$1) }));
		}).finally(() => {
			if (current) setLoading(false);
		});
		return () => {
			current = false;
		};
	}, [
		provider,
		rpc,
		attempt
	]);
	function edit(key, next) {
		setChanges((current) => ({
			...current,
			[key]: next
		}));
	}
	/**
	* One submit for both drafts: the model editor's (visibility, effort,
	* context, tools) and this dialog's account edits. A failure keeps the
	* dialog open with every edit intact.
	*/
	async function save() {
		if (saveLock.current) return;
		const models = editor.current === null ? { efforts: [] } : editor.current.collect();
		if (models === void 0) return;
		saveLock.current = true;
		editor.current?.pauseForSave();
		setSaving(true);
		setSaveError("");
		let savedEfforts = 0;
		try {
			for (const { model, effort } of models.efforts) {
				await callSubscriptionsAuth(rpc, "setModelDefault", {
					provider,
					model,
					...effort ? { effort } : {}
				});
				savedEfforts++;
				if (!alive.current) return;
			}
			const latest = await callSubscriptionsAuth(rpc, "providerSettings", { provider });
			if (!alive.current) return;
			const { displayName: _staleName, promptCacheTtl: _staleTtl,...rest } = mergeAccountChanges(models.settings === void 0 ? latest.settings : mergeLatestAccounts(models.settings, latest.settings), changes);
			const savedName = nameDirty ? displayName.trim() : latest.settings.displayName;
			const savedTtl = cacheTtlDirty ? cacheTtl : latest.settings.promptCacheTtl;
			const settings = {
				...rest,
				...savedName ? { displayName: savedName } : {},
				...savedTtl ? { promptCacheTtl: savedTtl } : {}
			};
			await callSubscriptionsAuth(rpc, "setProviderSettings", {
				provider,
				settings
			});
			notifyDisplayNameChange(provider, settings.displayName);
			if (alive.current) onClose();
		} catch (error$1) {
			if (alive.current) {
				const message = error$1 instanceof Error ? error$1.message : String(error$1);
				setSaveError((savedEfforts ? t("modelsPartialSave") + " " : "") + t("accountsSaveFailed", { message }));
			}
		} finally {
			saveLock.current = false;
			if (alive.current) setSaving(false);
		}
	}
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("dialog", {
		className: "dsh-subscription-manager",
		ref: dialog,
		"aria-labelledby": title,
		"aria-describedby": description,
		onCancel: (event) => {
			if (saveLock.current) event.preventDefault();
		},
		onClose,
		style: {
			width: 620,
			maxWidth: "calc(100vw - 32px)",
			maxHeight: "calc(100dvh - 32px)",
			overflow: "auto"
		},
		children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("style", { children: providerSettingsCss }), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
			style: {
				...stack,
				padding: 20
			},
			children: [
				/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("header", {
					style: {
						...actions,
						justifyContent: "space-between"
					},
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h2", {
						id: title,
						style: { margin: 0 },
						children: t("accountsTitle", { provider: name })
					}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
						type: "button",
						autoFocus: true,
						disabled: saving,
						onClick: onClose,
						children: t("imageClose")
					})]
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
					id: description,
					className: "dsh-subscription-hint",
					children: t(catalog?.defaultOnly ? "accountsDefaultOnly" : "accountsHint")
				}),
				error && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
					role: "alert",
					children: error
				}),
				loading && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
					role: "status",
					className: "dsh-subscription-hint",
					children: t("accountsLoading")
				}),
				!loading && !catalog && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
					type: "button",
					onClick: () => setAttempt((value) => value + 1),
					children: t("modelDefaultsRetry")
				}),
				catalog && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("fieldset", {
					disabled: saving || loading,
					style: {
						...stack,
						border: 0,
						margin: 0,
						padding: 0
					},
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
							style: {
								...stack,
								gap: 6,
								paddingBottom: 8
							},
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
								style: {
									...stack,
									gap: 6
								},
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: t("subscriptionDisplayName") }), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
									maxLength: 80,
									value: displayName,
									placeholder: name,
									onChange: (event) => {
										setDisplayName(event.target.value);
										setNameDirty(true);
									}
								})]
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								style: {
									...actions,
									justifyContent: "space-between"
								},
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("small", {
									className: "dsh-subscription-hint",
									children: t("subscriptionDisplayNameHint")
								}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									disabled: !displayName,
									onClick: () => {
										setDisplayName("");
										setNameDirty(true);
									},
									children: t("displayNameReset")
								})]
							})]
						}),
						provider === "claude" && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
							style: {
								...stack,
								gap: 6,
								paddingBottom: 8
							},
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("label", {
									htmlFor: cacheTtlId,
									children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("strong", { children: t("claudePromptCacheTtl") })
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("select", {
									id: cacheTtlId,
									value: cacheTtl,
									style: { justifySelf: "start" },
									onChange: (event) => {
										setCacheTtl(event.target.value);
										setCacheTtlDirty(true);
									},
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
										value: "",
										children: t("claudePromptCacheTtlDefault", { ttl: catalog.promptCacheTtlDefault ?? "5m" })
									}), PROMPT_CACHE_TTLS.map((ttl) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
										value: ttl,
										children: t(`claudePromptCacheTtl${ttl}`)
									}, ttl))]
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("small", {
									className: "dsh-subscription-hint",
									children: t("claudePromptCacheTtlHint")
								})
							]
						}),
						catalog.accounts.length === 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
							className: "dsh-subscription-hint",
							children: t("accountsEmpty")
						}),
						catalog.accounts.map((account) => {
							const preferences = changes[account.key] ?? catalog.settings.accounts?.[account.key] ?? {};
							const selected = accountPoolSelection(preferences, account.models);
							const models = accountModelRows(account, preferences);
							return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("fieldset", {
								style: {
									...stack,
									border,
									borderRadius: "var(--dsw-radius-lg, 12px)",
									padding: 14,
									margin: 0
								},
								children: [
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("legend", {
										style: {
											padding: "0 6px",
											overflowWrap: "anywhere",
											maxWidth: "100%"
										},
										children: account.label
									}),
									account.unavailable && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
										className: "dsh-subscription-hint",
										children: t("accountsCatalogUnavailable")
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
										style: {
											...stack,
											gap: 6
										},
										children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											className: "dsh-subscription-label",
											children: t("accountsAlias")
										}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
											value: preferences.alias ?? "",
											placeholder: account.label,
											onChange: (event) => {
												const next = { ...preferences };
												if (event.target.value.trim()) next.alias = event.target.value;
												else delete next.alias;
												edit(account.key, next);
											}
										})]
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", { children: [
										/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
											type: "checkbox",
											checked: preferences.poolEnabled !== false,
											onChange: (event) => edit(account.key, {
												...preferences,
												poolEnabled: event.target.checked
											})
										}),
										" ",
										t("accountsPoolEnabled")
									] }),
									/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", { children: [
										/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
											type: "checkbox",
											checked: preferences.independentEntry === true,
											onChange: (event) => edit(account.key, {
												...preferences,
												independentEntry: event.target.checked
											})
										}),
										" ",
										t("accountsIndependent")
									] }),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
										className: "dsh-subscription-hint",
										children: t("accountsIndependentHint")
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("details", { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("summary", {
										style: {
											cursor: "pointer",
											fontSize: 13
										},
										children: [
											t("accountsModels"),
											" · ",
											preferences.poolModels === void 0 ? t("accountsModelsAll") : t("accountsModelsCount", { count: preferences.poolModels.length })
										]
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
										style: {
											...stack,
											marginTop: 12
										},
										children: [
											/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
												className: "dsh-subscription-hint",
												children: t("accountsModelsHint")
											}),
											/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", { children: [
												/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
													type: "checkbox",
													checked: preferences.poolModels === void 0,
													onChange: (event) => {
														const next = { ...preferences };
														if (event.target.checked) delete next.poolModels;
														else next.poolModels = account.models.map((model) => model.id);
														edit(account.key, next);
													}
												}),
												" ",
												t("accountsModelsAutomatic")
											] }),
											/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
												style: actions,
												children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
													type: "button",
													onClick: () => edit(account.key, {
														...preferences,
														poolModels: models.map((model) => model.id)
													}),
													children: t("modelsSelectAll")
												}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
													type: "button",
													onClick: () => edit(account.key, {
														...preferences,
														poolModels: []
													}),
													children: t("modelsSelectNone")
												})]
											}),
											/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
												style: {
													...stack,
													gap: 8,
													maxHeight: 240,
													overflowY: "auto"
												},
												children: [models.map((model) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
													style: { overflowWrap: "anywhere" },
													children: [
														/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
															type: "checkbox",
															checked: selected.has(model.id),
															onChange: (event) => {
																const next = new Set(selected);
																if (event.target.checked) next.add(model.id);
																else next.delete(model.id);
																edit(account.key, {
																	...preferences,
																	poolModels: [...next]
																});
															}
														}),
														" ",
														model.name,
														model.unavailable && ` (${t("modelsUnavailable")})`
													]
												}, model.id)), models.length === 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
													className: "dsh-subscription-hint",
													children: t("accountsNoModels")
												})]
											})
										]
									})] })
								]
							}, account.key);
						})
					]
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsx)(ProviderModelEditor, {
					ref: editor,
					provider,
					rpc,
					t,
					disabled: saving,
					key: provider,
					subscribeModelCatalog,
					saveLock,
					onDirtyChange: setModelsDirty
				}),
				/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("footer", {
					style: {
						...stack,
						gap: 8,
						borderTop: border,
						padding: "14px 0 8px",
						position: "sticky",
						bottom: 0,
						background: "var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1))"
					},
					children: [saveError && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						role: "alert",
						children: saveError
					}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: {
							...actions,
							justifyContent: "flex-end"
						},
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							disabled: saving,
							onClick: onClose,
							children: t("cancel")
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							className: "dsh-subscription-primary",
							disabled: loading || saving || !Object.keys(changes).length && !modelsDirty && !nameDirty && !cacheTtlDirty,
							onClick: () => {
								save();
							},
							children: saving ? t("modelDefaultsSaving") : t("modelsSave")
						})]
					})]
				})
			]
		})]
	});
}

//#endregion
//#region src/client/UsageBadgeDisplaySetting.tsx
/** Browser-local display preference; never changes provider or account settings. */
function UsageBadgeDisplaySetting({ t }) {
	const mode = useUsageBadgeMode();
	const quotaMode = useQuotaDisplayMode();
	const [failed, setFailed] = (0, react.useState)(false);
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		style: styles$6.card,
		children: [
			/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
				style: styles$6.field,
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: t("usageBadgeDisplay") }), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("select", {
					style: styles$6.select,
					"aria-label": t("usageBadgeDisplay"),
					value: mode,
					onChange: (event) => {
						const value = event.currentTarget.value;
						if (value !== "recent" && value !== "hidden") return;
						try {
							setUsageBadgeMode(value);
							setFailed(false);
						} catch (error) {
							if (!(error instanceof DOMException) || !["SecurityError", "QuotaExceededError"].includes(error.name)) throw error;
							setFailed(true);
						}
					},
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
						value: "recent",
						children: t("usageBadgeDisplayRecent")
					}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
						value: "hidden",
						children: t("usageBadgeDisplayHidden")
					})]
				})]
			}),
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
				style: styles$6.hint,
				children: t("usageBadgeDisplayHint")
			}),
			/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
				style: styles$6.field,
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: t("quotaDisplay") }), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("select", {
					style: styles$6.select,
					"aria-label": t("quotaDisplay"),
					value: quotaMode,
					onChange: (event) => {
						const value = event.currentTarget.value;
						if (value !== "used" && value !== "remaining") return;
						try {
							setQuotaDisplayMode(value);
							setFailed(false);
						} catch (error) {
							if (!(error instanceof DOMException) || !["SecurityError", "QuotaExceededError"].includes(error.name)) throw error;
							setFailed(true);
						}
					},
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
						value: "used",
						children: t("quotaUsed")
					}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("option", {
						value: "remaining",
						children: t("quotaRemaining")
					})]
				})]
			}),
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
				style: styles$6.hint,
				children: t("quotaDisplayHint")
			}),
			failed && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
				role: "alert",
				style: {
					...styles$6.hint,
					color: "var(--dsw-alias-state-error-primary)"
				},
				children: t("usageBadgeDisplaySaveFailed")
			})
		]
	});
}
const styles$6 = {
	card: {
		border: "0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l4))",
		borderRadius: "var(--dsw-radius-xl, 20px)",
		background: "var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2))",
		padding: "12px 14px",
		display: "flex",
		flexDirection: "column",
		gap: 6
	},
	field: {
		display: "flex",
		flexDirection: "column",
		gap: 6,
		fontSize: 13,
		fontWeight: 500,
		lineHeight: "20px"
	},
	select: { width: "100%" },
	hint: {
		margin: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-tertiary)"
	}
};

//#endregion
//#region src/client/SubscriptionsSection.tsx
/** Poll cadence while a provider login attempt is busy. */
const POLL_INTERVAL_MS$1 = 2e3;
const CLIENT_VERSION_SOURCES = {
	npm: "clientVersionNpm",
	local: "clientVersionLocal",
	fallback: "clientVersionFallback",
	config: "clientVersionConfig"
};
/** Card display metadata, in page order (names are brand names, not translated). */
const PROVIDERS = [
	{
		id: "codex",
		name: "Codex (ChatGPT)"
	},
	{
		id: "claude",
		name: "Claude"
	},
	{
		id: "grok",
		name: "Grok (X Premium)"
	},
	{
		id: "copilot",
		name: "GitHub Copilot"
	}
];
/** Human text of an action failure, SubscriptionsAuthError or not. */
function messageOf(error) {
	return error instanceof Error ? error.message : String(error);
}
/** Copy a keyed map without the entries whose key is not in `live`. */
function dropStale(map, live) {
	const stale = Object.keys(map).filter((key) => !live.has(key));
	if (stale.length === 0) return map;
	const next = { ...map };
	for (const key of stale) delete next[key];
	return next;
}
/**
* English-dictionary fallback for a missing inject `t` (standalone renders);
* the slot inject always supplies the locale-bound one.
* @param key - dictionary key.
* @param params - `{name}` template params.
* @returns the template with params substituted.
*/
function fallbackTranslate$4(key, params) {
	let text = en[key];
	for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value));
	return text;
}
const styles$5 = {
	section: {
		display: "flex",
		flexDirection: "column",
		gap: 12,
		maxWidth: 560,
		color: "var(--dsw-alias-label-primary)"
	},
	intro: {
		margin: 0,
		color: "var(--dsw-alias-label-tertiary)",
		fontSize: 14,
		lineHeight: "22px"
	},
	proxyCard: {
		padding: "12px 14px",
		display: "flex",
		flexDirection: "column",
		gap: 6
	},
	cardHeader: {
		display: "flex",
		alignItems: "center",
		gap: 8
	},
	dot: {
		width: 8,
		height: 8,
		borderRadius: "50%",
		flexShrink: 0
	},
	name: {
		fontWeight: 500,
		fontSize: 14,
		lineHeight: "22px",
		color: "var(--dsw-alias-label-primary)"
	},
	statusLine: {
		margin: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-tertiary)"
	},
	clientVersion: {
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-tertiary)",
		fontVariantNumeric: "tabular-nums"
	},
	errorLine: {
		margin: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-state-error-primary)"
	},
	actions: {
		display: "flex",
		gap: 8,
		marginTop: 4,
		alignItems: "center",
		flexWrap: "wrap"
	},
	usage: {
		display: "flex",
		flexDirection: "column",
		gap: 6,
		marginTop: 4,
		borderTop: "0.5px solid var(--dsw-alias-border-l2)",
		paddingTop: 8
	},
	usageHeader: {
		display: "flex",
		alignItems: "center",
		gap: 8
	},
	usageTitle: {
		fontSize: 12,
		lineHeight: "18px",
		fontWeight: 500,
		color: "var(--dsw-alias-label-secondary)"
	},
	usagePlan: {
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-tertiary)"
	},
	usageRefresh: {
		minHeight: 22,
		height: 22,
		padding: "0 8px",
		marginLeft: "auto"
	},
	usageRow: {
		display: "flex",
		flexDirection: "column",
		gap: 3
	},
	usageMeta: {
		display: "flex",
		justifyContent: "space-between",
		gap: 8,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-tertiary)"
	},
	accountRow: {
		display: "flex",
		flexDirection: "column",
		gap: 6,
		border: "0.5px solid var(--dsw-alias-border-l2)",
		borderRadius: "var(--dsw-radius-lg, 16px)",
		padding: "8px 10px",
		marginTop: 4
	},
	accountHeader: {
		display: "flex",
		alignItems: "center",
		gap: 8
	},
	accountName: {
		fontSize: 13,
		lineHeight: "20px",
		color: "var(--dsw-alias-label-primary)",
		userSelect: "all"
	},
	starButton: {
		border: "none",
		padding: 0,
		width: 28,
		font: "inherit",
		fontSize: 14,
		lineHeight: "20px",
		cursor: "pointer",
		color: "var(--dsw-alias-state-warn-label)"
	},
	usageTrack: {
		height: 6,
		borderRadius: 3,
		overflow: "hidden",
		background: "var(--dsw-alias-bg-layer-1)",
		border: "0.5px solid var(--dsw-alias-border-l2)"
	},
	usageFill: {
		height: "100%",
		borderRadius: 3
	},
	deviceCode: {
		marginTop: 4,
		display: "flex",
		flexDirection: "column",
		gap: 6,
		border: "0.5px solid var(--dsw-alias-border-l2)",
		borderRadius: "var(--dsw-radius-lg, 16px)",
		padding: "10px 12px",
		background: "var(--dsw-alias-bg-layer-1)"
	},
	deviceCodeText: {
		fontFamily: "monospace",
		fontSize: 18,
		lineHeight: "24px",
		letterSpacing: 2,
		color: "var(--dsw-alias-label-primary)",
		userSelect: "all"
	},
	proxyField: {
		display: "flex",
		flexDirection: "column",
		gap: 4
	},
	proxyLabel: {
		fontSize: 13,
		fontWeight: 500,
		lineHeight: "20px",
		color: "var(--dsw-alias-label-primary)"
	},
	proxyInput: { width: "100%" },
	manual: {
		fontSize: 13,
		lineHeight: "20px"
	},
	manualRow: {
		display: "flex",
		flexWrap: "wrap",
		gap: 8,
		alignItems: "center",
		marginTop: 8
	},
	manualInput: {
		flex: "1 1 200px",
		minWidth: 0
	},
	proxyHint: {
		margin: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-tertiary)"
	},
	proxyCheck: {
		display: "flex",
		alignItems: "center",
		gap: 8,
		fontSize: 13,
		lineHeight: "20px",
		color: "var(--dsw-alias-label-primary)",
		cursor: "pointer"
	},
	proxyMessage: {
		margin: 0,
		fontSize: 12,
		lineHeight: "18px"
	},
	proxyActions: {
		display: "flex",
		gap: 8,
		alignItems: "center",
		justifyContent: "flex-end",
		marginTop: 2
	},
	modal: {
		width: 460,
		maxWidth: "100%",
		maxHeight: "90vh",
		overflowY: "auto",
		boxSizing: "border-box",
		display: "flex",
		flexDirection: "column",
		gap: 12,
		padding: "16px 18px",
		borderRadius: "var(--dsw-radius-panel, 28px)",
		background: "var(--dsw-alias-bg-layer-2)",
		border: 0,
		boxShadow: "var(--dsw-elevation-prominent)"
	},
	modalTitle: {
		fontWeight: 500,
		fontSize: 16,
		lineHeight: "24px",
		color: "var(--dsw-alias-label-primary)"
	}
};
/** Status dot color for one provider state. */
function dotColor(status) {
	if (status?.busy === true) return "var(--dsw-alias-state-warn-label)";
	if ((status?.accounts.length ?? 0) > 0) return "var(--dsw-alias-state-success-primary)";
	return "var(--dsw-alias-label-dimmed)";
}
/** The CLI version a route presents, beside the provider name; nothing for routes without one. */
function ClientVersionTag({ clientVersion, t }) {
	if (clientVersion === void 0) return null;
	return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
		style: styles$5.clientVersion,
		title: t("clientVersionHint"),
		children: t("clientVersion", {
			version: clientVersion.version,
			source: t(CLIENT_VERSION_SOURCES[clientVersion.source])
		})
	});
}
/**
* One-line status text for one provider state.
* @param t - section translate.
* @param status - the provider's last reported state.
* @returns the localized status line.
*/
function statusText(t, status) {
	if (status === void 0) return t("checking");
	if (status.busy) return t("loginInProgress");
	if (status.accounts.length > 0) return t("loggedInCount", { count: status.accounts.length });
	return t("notLoggedIn");
}
/**
* Localized label of one usage window (kind, plus the model scope when named).
* @param t - section translate.
* @param window - the reported window.
* @returns e.g. "5-hour window" or "Weekly · Opus".
*/
function usageWindowLabel$1(t, window$1) {
	const base = window$1.kind === "session" ? t("usageSession") : window$1.kind === "weekly" ? t("usageWeekly") : t("usageWindow");
	return window$1.scope !== void 0 && window$1.scope !== "" ? `${base} · ${window$1.scope}` : base;
}
/** Bar fill color: success normally, warn from 80%, error from 95%. Shared with the composer badge. */
function usageBarColor(usedPercent) {
	if (!Number.isFinite(usedPercent)) return "var(--dsw-alias-label-dimmed)";
	if (usedPercent >= 95) return "var(--dsw-alias-state-error-primary)";
	if (usedPercent >= 80) return "var(--dsw-alias-state-warn-label)";
	return "var(--dsw-alias-state-success-primary)";
}
/** One-line status text of the proxy config card. */
function proxyStatusText(t, proxy, loadError) {
	if (loadError !== void 0) return t("proxyLoadFailed", { message: loadError });
	if (proxy === void 0) return t("proxyLoading");
	if (proxy.error !== void 0) return t("proxyStatusError", { message: proxy.error });
	if (proxy.enabled) return t("proxyStatusEnabled", { url: proxy.url });
	return t("proxyStatusNone");
}
/** Feedback-line color of the proxy dialog. */
function messageColor(tone) {
	return tone === "error" ? "var(--dsw-alias-state-error-primary)" : "var(--dsw-alias-state-success-primary)";
}
/**
* The subscription accounts section inside the native Models page.
* @param props - the slot inject face ({@link SubscriptionsSectionInjected}).
* @returns the section body, or a notice while the RPC face is absent.
*/
function SubscriptionsSection(props) {
	const quotaMode = useQuotaDisplayMode();
	const quotaNow = useQuotaClock();
	const { rpc, loginState } = props;
	const t = props.t ?? ((key, params) => {
		const text = enhancedSettingsCopy.en[key];
		if (text === void 0) return fallbackTranslate$4(key, params);
		return Object.entries(params ?? {}).reduce((copy, [key, value]) => copy.replaceAll(`{${key}}`, () => String(value)), text);
	});
	const sectionId = react.useId();
	const [openProvider, setOpenProvider] = react.useState();
	const [optionsOpen, setOptionsOpen] = react.useState(false);
	const [proxyAttempt, retryProxy] = react.useReducer(count => count + 1, 0);
	const [statusError, setStatusError] = react.useState();
	const attempts = react.useSyncExternalStore(loginState.subscribe, loginState.getSnapshot);
	const statusGeneration = react.useRef(0);
	const googleStatus = useEnhancedGoogleStatus(rpc, props.quotaState, props.remote);
	const toggleGoogle = () => setOpenProvider(current => current === "google-local" ? void 0 : "google-local");
	const agyT = props.agyT ?? fallbackAgyTranslate;
	const [statuses, setStatuses] = (0, react.useState)({});
	const [errors, setErrors] = (0, react.useState)({});
	const [manualDrafts, setManualDrafts] = (0, react.useState)({
		codex: "",
		claude: "",
		grok: "",
		copilot: ""
	});
	/** Pending device-flow codes (copilot), shown while the attempt polls. */
	const [copiedCode, setCopiedCode] = (0, react.useState)(void 0);
	/** Usage snapshots keyed `${provider}:${accountKey}` — every account tracks its own windows. */
	const [usages, setUsages] = (0, react.useState)({});
	const [usageErrors, setUsageErrors] = (0, react.useState)({});
	const [usageLoading, setUsageLoading] = (0, react.useState)({});
	const [resetConfirmation, setResetConfirmation] = (0, react.useState)();
	const [resetBusy, setResetBusy] = (0, react.useState)(false);
	const [resetAcknowledged, setResetAcknowledged] = (0, react.useState)(false);
	const [resetMessage, setResetMessage] = (0, react.useState)("");
	const [resetAccount, setResetAccount] = (0, react.useState)();
	const resetDialogRef = (0, react.useRef)(null);
	(0, react.useEffect)(() => {
		if (resetConfirmation) resetDialogRef.current?.showModal();
		else resetDialogRef.current?.close();
	}, [resetConfirmation]);
	const resetInflight = (0, react.useRef)(false);
	const mountedRef = (0, react.useRef)(true);
	/** Accounts with a `usage` call in flight; guards the auto-fetch effect against re-entry. */
	const usageInflightRef = (0, react.useRef)(/* @__PURE__ */ new Set());
	/** Proxy config as last answered by `proxyGet`/`proxySet`. */
	const [proxy, setProxy] = (0, react.useState)(void 0);
	const [proxyLoadError, setProxyLoadError] = (0, react.useState)(void 0);
	/** Proxy dialog state (draft fields; the password never pre-fills). */
	const [proxyOpen, setProxyOpen] = (0, react.useState)(false);
	const [managedProvider, setManagedProvider] = (0, react.useState)();
	const [proxyEnabled, setProxyEnabled] = (0, react.useState)(false);
	const [proxyUrl, setProxyUrl] = (0, react.useState)("");
	const [proxyUsername, setProxyUsername] = (0, react.useState)("");
	const [proxyPassword, setProxyPassword] = (0, react.useState)("");
	const [proxyClearPassword, setProxyClearPassword] = (0, react.useState)(false);
	const [proxyBypass, setProxyBypass] = (0, react.useState)("");
	const [proxySaving, setProxySaving] = (0, react.useState)(false);
	const [proxyTesting, setProxyTesting] = (0, react.useState)(false);
	const [proxyMessage, setProxyMessage] = (0, react.useState)(void 0);
	const [proxyTestResult, setProxyTestResult] = (0, react.useState)(void 0);
	const setProviderError = (0, react.useCallback)((provider, message) => {
		if (!mountedRef.current) return;
		setErrors((prev) => {
			const next = { ...prev };
			if (message === void 0) delete next[provider];
			else next[provider] = message;
			return next;
		});
	}, []);
	const refresh = react.useCallback(async () => {
		if (!rpc || !mountedRef.current) return;
		const generation = ++statusGeneration.current;
		const observed = loginState.getSnapshot();
		try {
			const { providers } = await callSubscriptionsAuth(rpc, "status", {});
			if (!mountedRef.current || generation !== statusGeneration.current) return;
			setStatuses(previous => mergeEnhancedStatuses(previous, providers));
			setStatusError(void 0);
			loginState.reconcile(providers, observed);
		} catch (error) {
			if (mountedRef.current && generation === statusGeneration.current) setStatusError(messageOf(error));
		}
	}, [rpc, loginState]);
	react.useEffect(() => {
		mountedRef.current = true;
		void refresh();
		return () => {
			mountedRef.current = false;
			statusGeneration.current++;
		};
	}, [refresh]);
	const loginPending = hasEnhancedLoginPending(statuses, attempts);
	react.useEffect(() => {
		if (loginPending) return startEnhancedStatusPolling(refresh, POLL_INTERVAL_MS$1);
	}, [loginPending, refresh]);
	const loadUsage = (0, react.useCallback)(async (provider, account, force = false) => {
		const key = `${provider}:${account}`;
		if (rpc === void 0 || usageInflightRef.current.has(key)) return;
		usageInflightRef.current.add(key);
		setUsageLoading((prev) => ({
			...prev,
			[key]: true
		}));
		try {
			const usage = await callSubscriptionsAuth(rpc, "usage", {
				provider,
				account,
				...force ? { force: true } : {}
			});
			if (!mountedRef.current) return;
			setUsages((prev) => ({
				...prev,
				[key]: usage
			}));
			setUsageErrors((prev) => {
				const next = { ...prev };
				delete next[key];
				return next;
			});
		} catch (error) {
			if (mountedRef.current) setUsageErrors((prev) => ({
				...prev,
				[key]: messageOf(error)
			}));
		} finally {
			usageInflightRef.current.delete(key);
			if (mountedRef.current) setUsageLoading((prev) => ({
				...prev,
				[key]: false
			}));
		}
	}, [rpc]);
	(0, react.useEffect)(() => {
		if (!rpc) return;
		const sync = (key, usage) => {
			if (!PROVIDERS.some(({ id }) => statuses[id]?.accounts.some((account) => `${id}:${account.key}` === key))) return;
			setUsages((previous) => ({
				...previous,
				[key]: usage
			}));
			if (!usage.refreshFailed) setUsageErrors((previous) => {
				const next = { ...previous };
				delete next[key];
				return next;
			});
		};
		const focus = () => {
			for (const { id } of PROVIDERS) for (const account of statuses[id]?.accounts ?? []) {
				const key = `${id}:${account.key}`;
				const usage = readUsageCache(rpc, key);
				if (usage) sync(key, usage);
			}
		};
		const unsubscribe = subscribeUsage(rpc, sync);
		focus();
		window.addEventListener("focus", focus);
		return () => {
			unsubscribe();
			window.removeEventListener("focus", focus);
		};
	}, [rpc, statuses]);
	async function prepareReset(account) {
		if (!rpc || resetInflight.current) return;
		resetInflight.current = true;
		setResetBusy(true);
		setResetAccount(account);
		setResetConfirmation(void 0);
		setResetMessage("");
		try {
			const result = await callSubscriptionsAuth(rpc, "prepareReset", { account });
			setResetAcknowledged(false);
			setResetConfirmation({
				...result,
				account
			});
		} catch (error) {
			setResetMessage(messageOf(error));
		} finally {
			resetInflight.current = false;
			setResetBusy(false);
		}
	}
	async function consumeReset() {
		if (!rpc || !resetConfirmation || !resetAcknowledged || resetInflight.current) return;
		const { account, ticket } = resetConfirmation;
		resetInflight.current = true;
		setResetBusy(true);
		setResetConfirmation(void 0);
		try {
			await callSubscriptionsAuth(rpc, "consumeReset", {
				account,
				ticket
			});
			setResetMessage(t("resetUseSuccess"));
		} catch (error) {
			setResetMessage(messageOf(error));
		} finally {
			await loadUsage("codex", account, true);
			resetInflight.current = false;
			setResetBusy(false);
		}
	}
	(0, react.useEffect)(() => {
		const live = /* @__PURE__ */ new Set();
		for (const { id } of PROVIDERS) for (const account of statuses[id]?.accounts ?? []) {
			const key = `${id}:${account.key}`;
			live.add(key);
			if (id === openProvider && usages[key] === void 0 && usageErrors[key] === void 0) loadUsage(id, account.key);
		}
		setUsages((prev) => dropStale(prev, live));
		setUsageErrors((prev) => dropStale(prev, live));
	}, [
		statuses,
		usages,
		usageErrors,
		loadUsage,
		openProvider
	]);
	const login = react.useCallback(async (provider, method) => {
		if (!rpc) return;
		const attempt = loginState.begin(provider);
		if (!attempt) return;
		setOpenProvider(provider);
		setManualDrafts(previous => ({ ...previous, [provider]: "" }));
		setProviderError(provider, void 0);
		try {
			const response = await callSubscriptionsAuth(rpc, "login", { provider, ...(method ? { method } : {}) });
			if (response.authorizeUrl === "") {
				await refresh();
				return;
			}
			if (typeof response.authorizeUrl !== "string") throw new SubscriptionsAuthError(t("loginMissingUrl"));
			if (loginState.ready(attempt, response) && mountedRef.current && !response.userCode) {
				window.open(response.authorizeUrl, "_blank", "noopener");
			}
		} catch (error) {
			setProviderError(provider, messageOf(error));
		} finally {
			loginState.finish(attempt);
		}
	}, [rpc, loginState, t, refresh, setProviderError]);
	const cancel = react.useCallback(async (provider) => {
		if (!rpc) return;
		const attempt = loginState.getSnapshot()[provider];
		setProviderError(provider, void 0);
		try {
			await callSubscriptionsAuth(rpc, "cancel", { provider });
			if (attempt) loginState.finish(attempt);
			if (mountedRef.current) setManualDrafts(previous => ({ ...previous, [provider]: "" }));
		} catch (error) {
			setProviderError(provider, messageOf(error));
		}
		await refresh();
	}, [rpc, loginState, refresh, setProviderError]);
	const submitManual = (0, react.useCallback)(async (provider) => {
		if (rpc === void 0) return;
		const input = manualDrafts[provider].trim();
		if (input === "") return;
		setProviderError(provider, void 0);
		try {
			await callSubscriptionsAuth(rpc, "manual", {
				provider,
				input
			});
			if (mountedRef.current) setManualDrafts((prev) => ({
				...prev,
				[provider]: ""
			}));
		} catch (error) {
			setProviderError(provider, messageOf(error));
		}
		await refresh();
	}, [
		rpc,
		manualDrafts,
		setProviderError,
		refresh
	]);
	const logout = (0, react.useCallback)(async (provider, account, display, name) => {
		if (rpc === void 0) return;
		if (!window.confirm(t("logoutAccountConfirm", {
			provider: name,
			account: display
		}))) return;
		setProviderError(provider, void 0);
		try {
			await callSubscriptionsAuth(rpc, "logout", {
				provider,
				account
			});
		} catch (error) {
			setProviderError(provider, messageOf(error));
		}
		await refresh();
	}, [
		rpc,
		t,
		setProviderError,
		refresh
	]);
	const setDefault = (0, react.useCallback)(async (provider, account) => {
		if (rpc === void 0) return;
		setProviderError(provider, void 0);
		try {
			await callSubscriptionsAuth(rpc, "setDefault", {
				provider,
				account
			});
		} catch (error) {
			setProviderError(provider, messageOf(error));
		}
		await refresh();
	}, [
		rpc,
		setProviderError,
		refresh
	]);
	const copyDeviceCode = (0, react.useCallback)((provider, userCode) => {
		navigator.clipboard?.writeText(userCode).then(() => {
			if (!mountedRef.current) return;
			setCopiedCode(provider);
			setTimeout(() => {
				if (mountedRef.current) setCopiedCode((current) => current === provider ? void 0 : current);
			}, 1500);
		}).catch(() => void 0);
	}, []);
	(0, react.useEffect)(() => {
		if (!rpc || !optionsOpen) return;
		let alive = true;
		callSubscriptionsAuth(rpc, "proxyGet", {}).then((view) => {
			if (!alive) return;
			setProxy(view);
			setProxyLoadError(void 0);
		}).catch((error) => {
			if (alive) setProxyLoadError(messageOf(error));
		});
		return () => {
			alive = false;
		};
	}, [rpc, optionsOpen, proxyAttempt]);
	const openProxyDialog = (0, react.useCallback)(() => {
		if (proxy === void 0) return;
		setProxyEnabled(proxy.enabled);
		setProxyUrl(proxy.url);
		setProxyUsername(proxy.username ?? "");
		setProxyPassword("");
		setProxyClearPassword(false);
		setProxyBypass(proxy.bypass.join(", "));
		setProxyMessage(void 0);
		setProxyTestResult(void 0);
		setProxyOpen(true);
	}, [proxy]);
	const closeProxyEditor = () => {
		setProxyOpen(false);
		setProxyPassword("");
		setProxyClearPassword(false);
	};
	const saveProxy = (0, react.useCallback)(async () => {
		if (rpc === void 0) return;
		setProxySaving(true);
		setProxyMessage(void 0);
		try {
			setProxy(await callSubscriptionsAuth(rpc, "proxySet", {
				enabled: proxyEnabled,
				url: proxyUrl.trim(),
				username: proxyUsername,
				...proxyClearPassword ? { password: null } : proxyPassword !== "" ? { password: proxyPassword } : {},
				bypass: proxyBypass.split(/[,\n]/).map((entry) => entry.trim()).filter((entry) => entry !== "")
			}));
			setProxyLoadError(void 0);
			setProxyMessage({
				tone: "success",
				text: t("proxySaved")
			});
			setProxyOpen(false);
			setProxyPassword("");
			setProxyClearPassword(false);
		} catch (error) {
			setProxyMessage({
				tone: "error",
				text: t("proxySaveFailed", { message: messageOf(error) })
			});
		} finally {
			setProxySaving(false);
		}
	}, [
		rpc,
		proxyEnabled,
		proxyUrl,
		proxyUsername,
		proxyPassword,
		proxyClearPassword,
		proxyBypass,
		t
	]);
	const testProxy = (0, react.useCallback)(async () => {
		if (rpc === void 0 || proxyTesting) return;
		setProxyTesting(true);
		setProxyTestResult(void 0);
		try {
			setProxyTestResult(await callSubscriptionsAuth(rpc, "proxyTest", { proxy: {
				url: proxyUrl.trim(),
				...proxyUsername.trim() !== "" ? { username: proxyUsername.trim() } : {},
				...proxyPassword !== "" ? { password: proxyPassword } : {}
			} }));
		} catch (error) {
			setProxyTestResult({
				ok: false,
				viaProxy: false,
				error: messageOf(error)
			});
		} finally {
			setProxyTesting(false);
		}
	}, [
		rpc,
		proxyTesting,
		proxyUrl,
		proxyUsername,
		proxyPassword
	]);
	if (rpc === void 0) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
		style: styles$5.intro,
		children: t("unavailable")
	});
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		className: "dsh-subscriptions-settings",
		style: { ...styles$5.section, maxWidth: "none" },
		"aria-labelledby": sectionId,
		role: "region",
		children: [
			react.createElement("style", null, providerSettingsCss + enhancedModelsCss + agyQuotaCss),
			react.createElement("h3", { id: sectionId, className: "dsh-enhanced-subscription-title" }, t("enhancedAccountsTitle")),
			statusError && react.createElement("div", { style: styles$5.actions },
				react.createElement("p", { role: "alert" }, t("enhancedStatusError", { message: statusError })),
				react.createElement("button", { type: "button", onClick: refresh }, t("modelDefaultsRetry"))),
			Object.keys(statuses).length === 0 && statusError === void 0 &&
				react.createElement("p", { role: "status", style: styles$5.statusLine }, t("checking")),
			react.createElement(EnhancedSubscriptionGroups, {
				id: sectionId, t, statuses, attempts, errors,
				extraConnected: googleStatus.connected ? [react.createElement(EnhancedGoogleRow, {
					key: "google-local", sectionId, rpc, state: googleStatus,
					open: openProvider === "google-local",
					toggle: toggleGoogle,
					t, agyT,
				})] : [],
				extraAvailable: !googleStatus.connected ? [react.createElement(EnhancedGoogleRow, {
					key: "google-local", sectionId, rpc, state: googleStatus,
					open: openProvider === "google-local",
					toggle: toggleGoogle,
					t, agyT,
				})] : [],
				render: ({ id, name }) => {
				const attempt = attempts[id];
				const starting = attempt?.starting === true;
				const status = statuses[id];
				const busy = status?.busy === true || (attempt !== void 0 && !starting);
				const unavailable = status?.statusUnavailable === true || (status === void 0 && statusError !== void 0);
				const deviceCode = attempt?.deviceCode;
				const accounts = status?.accounts ?? [];
				return react.createElement(EnhancedSubscriptionRow, {
					key: id, id, name, status, titleId: `${sectionId}-${id}`,
					busy, starting, unavailable,
					error: errors[id] ?? (status?.statusUnavailable || (!starting && !busy) ? status?.detail : void 0), t,
					retry: status?.statusUnavailable ? refresh : void 0,
					open: (!unavailable && openProvider === id) || busy || starting,
					toggle: () => setOpenProvider(current => current === id ? void 0 : id),
					connect: () => login(id), cancel: () => cancel(id),
				},
						status?.clientVersion && react.createElement(ClientVersionTag, { clientVersion: status.clientVersion, t }),
						accounts.map((account) => {
							const usageKey = `${id}:${account.key}`;
							const usage = usages[usageKey];
							const shownWindows = usage?.windows ?? [];
							const usageError = usageErrors[usageKey];
							const display = account.account ?? account.key;
							const sortedCredits = [...usage?.resetCredits ?? []].sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
							const nextReset = sortedCredits.find((c) => c.expiresAt === void 0 || c.expiresAt > Date.now());
							const resetBlock = usage ? resetActionBlock(usage) : "resetUseRefresh";
							const resetDisabled = resetBusy || resetBlock !== void 0;
							const showUsage = usage !== void 0 || usageError !== void 0 || usageLoading[usageKey] === true;
							return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								style: styles$5.accountRow,
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									style: styles$5.accountHeader,
									children: [
										/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
											type: "button",
											style: styles$5.starButton,
											title: account.isDefault ? t("defaultBadge") : t("setDefault"),
											onClick: () => {
												if (!account.isDefault) setDefault(id, account.key);
											},
											children: account.isDefault ? "★" : "☆"
										}),
										/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											style: styles$5.accountName,
											children: display
										}),
										account.plan !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											style: styles$5.usagePlan,
											children: account.plan
										}),
										account.expiresAt !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
											style: styles$5.statusLine,
											children: t("accountExpires", { date: new Date(account.expiresAt).toLocaleString() })
										}),
										/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
											type: "button",
											style: {
												marginLeft: "auto",
												flexShrink: 0
											},
											onClick: () => {
												logout(id, account.key, display, name);
											},
											children: t("logout")
										})
									]
								}), showUsage && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									style: styles$5.usage,
									children: [
										/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
											style: styles$5.usageHeader,
											children: [
												/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
													style: styles$5.usageTitle,
													children: t("usageTitle")
												}),
												usage?.plan !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
													style: styles$5.usagePlan,
													children: t("usagePlan", { plan: usage.plan })
												}),
												usage?.supported !== false && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
													type: "button",
													style: styles$5.usageRefresh,
													disabled: usageLoading[usageKey] === true,
													onClick: () => {
														loadUsage(id, account.key, true);
													},
													children: t("usageRefresh")
												})
											]
										}),
										usage && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(UsageFreshness, {
											usage,
											t
										}),
										usage === void 0 && usageError === void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
											style: styles$5.statusLine,
											children: t("usageLoading")
										}),
										usageError !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
											style: styles$5.errorLine,
											children: t("usageError", { message: usageError })
										}),
										shownWindows.map((window$1, index) => {
											const percent = quotaPercent(window$1.usedPercent, quotaMode);
											return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
												style: styles$5.usageRow,
												children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
													style: styles$5.usageMeta,
													children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: usageWindowLabel$1(t, window$1) }), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
														style: { color: usageBarColor(window$1.usedPercent) },
														children: [quotaText(window$1.usedPercent, quotaMode, t), window$1.resetsAt !== void 0 && ` · ${t("usageResets", { date: new Date(window$1.resetsAt).toLocaleString() })}${window$1.resetsAt <= quotaNow ? ` · ${t("quotaExpiredWindow")}` : ""}`]
													})]
												}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
													style: styles$5.usageTrack,
													"aria-hidden": true,
													children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", { style: {
														...styles$5.usageFill,
														width: `${percent ?? 0}%`,
														background: usageBarColor(window$1.usedPercent)
													} })
												})]
											}, index);
										}),
										id === "codex" && creditBalanceText(usage?.credits, t) !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
											style: styles$5.usageRow,
											children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
												style: styles$5.usageMeta,
												children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: creditBalanceText(usage?.credits, t) })
											})
										}),
										id === "codex" && usage?.resetCreditsError !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
											style: styles$5.errorLine,
											children: t("resetCreditsError", { message: usage.resetCreditsError })
										}),
										id === "codex" && usage?.resetCredits !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("details", {
											className: "subscriptions-reset-credits",
											style: styles$5.usageRow,
											children: [
												/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("summary", {
													style: {
														...styles$5.usageMeta,
														cursor: "pointer",
														listStyle: "none",
														justifyContent: "flex-start",
														gap: 6
													},
													children: [
														/* @__PURE__ */ (0, react_jsx_runtime.jsx)("svg", {
															"aria-hidden": "true",
															width: "12",
															height: "12",
															viewBox: "0 0 16 16",
															style: { flexShrink: 0 },
															children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("path", {
																d: "m6 3 5 5-5 5",
																fill: "none",
																stroke: "currentColor",
																strokeWidth: "1.5",
																strokeLinecap: "round",
																strokeLinejoin: "round"
															})
														}),
														/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: t("resetCreditsTitle") }),
														/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
															style: { marginLeft: "auto" },
															children: t("resetCreditsAvailable", { count: usage.resetCredits.length })
														})
													]
												}),
												/* @__PURE__ */ (0, react_jsx_runtime.jsx)("style", { children: ".subscriptions-reset-credits > summary::-webkit-details-marker { display: none; }.subscriptions-reset-credits[open] > summary > svg { transform: rotate(90deg); }" }),
												/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
													style: {
														paddingLeft: 18,
														marginTop: 6
													},
													children: [sortedCredits.map((credit, index) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
														style: {
															...styles$5.usageMeta,
															minHeight: 28,
															gap: 12
														},
														children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
															style: {
																display: "inline-flex",
																alignItems: "center",
																gap: 8,
																flexShrink: 0
															},
															children: [t("resetCreditFull"), credit === nextReset && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
																type: "button",
																"aria-disabled": resetDisabled,
																title: t(resetBusy ? "resetUseChecking" : resetBlock ?? "resetUseReady"),
																style: {
																	height: 22,
																	minHeight: 22,
																	padding: "0 7px",
																	opacity: resetDisabled ? .35 : 1,
																	cursor: resetDisabled ? "not-allowed" : "pointer"
																},
																onClick: () => {
																	if (!resetDisabled) prepareReset(account.key);
																},
																children: resetBusy && resetAccount === account.key ? t("resetUseChecking") : t("resetUseButton")
															})]
														}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
															style: { textAlign: "right" },
															children: credit.expiresAt === void 0 ? t("resetCreditExpiryUnknown") : t("resetCreditExpires", { date: new Date(credit.expiresAt).toLocaleString() })
														})]
													}, credit.id ?? index)), resetAccount === account.key && resetMessage && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
														role: "status",
														style: styles$5.statusLine,
														children: resetMessage
													})]
												})
											]
										})
									]
								})]
							}, account.key);
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							style: styles$5.actions,
							children: [
								!busy && accounts.length > 0 && id === "claude" && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									onClick: () => {
										login(id, "oauth");
									},
									children: t("addAccountOAuth")
								}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									onClick: () => {
										login(id, "keychain");
									},
									children: t("addAccountKeychain")
								})] }),
								!busy && accounts.length > 0 && id !== "claude" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									onClick: () => {
										login(id);
									},
									children: t("addAccount")
								}),
								status && !busy && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									"aria-haspopup": "dialog",
									onClick: () => setManagedProvider({
										id,
										name
									}),
									children: t("enhancedAccountSettings")
								})
							]
						}),
						!busy && accounts.length > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
							style: styles$5.statusLine,
							children: t("addAccountHint")
						}),
						busy && deviceCode !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							style: styles$5.deviceCode,
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: styles$5.statusLine,
									children: t("deviceCodePrompt")
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: styles$5.deviceCodeText,
									children: deviceCode.userCode
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
									style: styles$5.actions,
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
										type: "button",
										onClick: () => {
											copyDeviceCode(id, deviceCode.userCode);
										},
										children: copiedCode === id ? t("deviceCodeCopied") : t("deviceCodeCopy")
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
										type: "button",
										onClick: () => {
											window.open(deviceCode.verificationUrl, "_blank", "noopener");
										},
										children: t("deviceCodeOpenPage")
									})]
								})
							]
						}),
						busy && attempt?.authorizeUrl && react.createElement("div", { style: styles$5.actions },
							react.createElement("button", { type: "button", onClick: () => window.open(attempt.authorizeUrl, "_blank", "noopener") }, t("enhancedOpenAuthorization"))),
						busy && id === "copilot" && !deviceCode && react.createElement("p", { style: styles$5.statusLine }, t("enhancedDeviceRestart")),
						busy && id !== "copilot" && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("details", {
							style: styles$5.manual,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("summary", { children: t("manualSummary") }), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								style: styles$5.manualRow,
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
									style: styles$5.manualInput,
									value: manualDrafts[id],
									placeholder: t("manualPlaceholder"),
									"aria-label": t("manualPlaceholder"),
									autoComplete: "off",
									spellCheck: false,
									onChange: (event) => setManualDrafts((prev) => ({
										...prev,
										[id]: event.target.value
									}))
								}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									onClick: () => {
										submitManual(id);
									},
									children: t("submit")
								})]
							})]
						})
				);
			} }),
			react.createElement("details", { className: "dsh-enhanced-subscription-more", onToggle: event => setOptionsOpen(event.currentTarget.open) },
				react.createElement("summary", null, t("enhancedOptions")),
				optionsOpen && react.createElement("div", { className: "dsh-enhanced-subscription-options" },
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)(UsageBadgeDisplaySetting, { t }),
			/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: styles$5.proxyCard,
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
					style: styles$5.cardHeader,
					children: [
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { style: {
							...styles$5.dot,
							background: proxy?.enabled === true ? "var(--dsw-alias-state-success-primary)" : "var(--dsw-alias-label-dimmed)"
						} }),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: styles$5.name,
							children: t("proxyTitle")
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							style: {
								marginLeft: "auto",
								flexShrink: 0
							},
							onClick: openProxyDialog,
							disabled: proxy === void 0 || proxyLoadError !== void 0 || proxyOpen || proxySaving || proxyTesting,
							children: t("proxyConfigure")
						})
					]
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
					style: styles$5.statusLine,
					children: proxyStatusText(t, proxy, proxyLoadError)
				})]
			}),

					proxyLoadError && react.createElement("button", { type: "button", onClick: retryProxy }, t("modelDefaultsRetry")),
					proxyMessage?.tone === "success" && react.createElement("p", { role: "status" }, proxyMessage.text),
					proxyOpen && react.createElement("div", { className: "dsh-enhanced-subscription-body" },
						react.createElement("h3", { style: { margin: 0 } }, t("proxyDialogTitle")),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: styles$5.proxyCheck,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
								type: "checkbox",
								checked: proxyEnabled,
								onChange: (event) => setProxyEnabled(event.target.checked)
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: t("proxyEnabled") })]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: styles$5.proxyField,
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: styles$5.proxyLabel,
									children: t("proxyUrl")
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
									style: styles$5.proxyInput,
									value: proxyUrl,
									placeholder: t("proxyUrlPlaceholder"),
									onChange: (event) => setProxyUrl(event.target.value)
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
									style: styles$5.proxyHint,
									children: t("proxyUrlHint")
								})
							]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: styles$5.proxyField,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
								style: styles$5.proxyLabel,
								children: t("proxyUsername")
							}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
								style: styles$5.proxyInput,
								value: proxyUsername,
								placeholder: t("proxyUsernamePlaceholder"),
								onChange: (event) => setProxyUsername(event.target.value)
							})]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							style: styles$5.proxyField,
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: styles$5.proxyLabel,
									children: t("proxyPassword")
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
									type: "password", autoComplete: "new-password", "aria-label": t("proxyPassword"),
									style: styles$5.proxyInput,
									value: proxyPassword,
									placeholder: t("proxyPasswordPlaceholder"),
									onChange: (event) => setProxyPassword(event.target.value)
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
									style: styles$5.proxyCheck,
									children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
										type: "checkbox",
										checked: proxyClearPassword,
										onChange: (event) => setProxyClearPassword(event.target.checked)
									}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: t("proxyClearPassword") })]
								})
							]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
							style: styles$5.proxyField,
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
									style: styles$5.proxyLabel,
									children: t("proxyBypass")
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
									style: styles$5.proxyInput,
									value: proxyBypass,
									placeholder: t("proxyBypassPlaceholder"),
									onChange: (event) => setProxyBypass(event.target.value)
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
									style: styles$5.proxyHint,
									children: t("proxyBypassHint")
								})
							]
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
							style: styles$5.proxyHint,
							children: t("proxyNote")
						}),
						proxyMessage !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
							style: {
								...styles$5.proxyMessage,
								color: messageColor(proxyMessage.tone)
							},
							children: proxyMessage.text
						}),
						proxyTestResult !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
							style: {
								...styles$5.proxyMessage,
								color: proxyTestResult.ok ? "var(--dsw-alias-state-success-primary)" : "var(--dsw-alias-state-error-primary)"
							},
							children: proxyTestResult.ok ? proxyTestResult.viaProxy ? t("proxyTestOk", {
								status: String(proxyTestResult.status),
								ms: String(proxyTestResult.latencyMs)
							}) : t("proxyTestOkDirect", {
								status: String(proxyTestResult.status),
								ms: String(proxyTestResult.latencyMs)
							}) : t("proxyTestFail", { message: proxyTestResult.error ?? "" })
						}),
						/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
							className: "dsh-subscription-dialog-actions",
							style: styles$5.proxyActions,
							children: [
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									disabled: proxyTesting,
									onClick: () => {
										testProxy();
									},
									children: proxyTesting ? t("proxyTesting") : t("proxyTest")
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									className: "dsh-subscription-primary",
									disabled: proxySaving,
									onClick: () => {
										saveProxy();
									},
									children: proxySaving ? t("proxySaving") : t("proxySave")
								}),
								/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
									type: "button",
									onClick: closeProxyEditor,
									children: t("proxyCancel")
								})
							]
						})
					)
				)),
			managedProvider && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(ProviderAccountManager, {
				provider: managedProvider.id,
				name: managedProvider.name,
				subscribeModelCatalog: props.subscribeModelCatalog,
				rpc,
				t,
				onClose: () => {
					setManagedProvider(void 0);
					refresh();
				}
			}),
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)("style", { children: ".subscriptions-reset-dialog::backdrop { background: var(--dsw-alias-bg-mask-1, #0006); backdrop-filter: var(--dsw-mask-blur, none); }" }),
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)("dialog", {
				ref: resetDialogRef,
				className: "subscriptions-reset-dialog",
				"aria-labelledby": `${sectionId}-reset`,
				onCancel: () => setResetConfirmation(void 0),
				onClose: () => setResetConfirmation(void 0),
				style: {
					...styles$5.modal,
					display: resetConfirmation ? "flex" : "none",
					margin: "auto",
					color: "var(--dsw-alias-label-primary)"
				},
				children: resetConfirmation && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("h3", {
						id: `${sectionId}-reset`,
						style: {
							...styles$5.modalTitle,
							margin: 0
						},
						children: t("resetUseConfirmTitle")
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						style: {
							...styles$5.statusLine,
							overflowWrap: "anywhere"
						},
						children: statuses.codex?.accounts.find((a) => a.key === resetConfirmation.account)?.account ?? resetConfirmation.account
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						style: {
							...styles$5.usageMeta,
							gap: 12
						},
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: t("usageWeekly") }), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("strong", { children: [Math.round(resetConfirmation.weeklyUsedPercent), "%"] })]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						style: styles$5.usageMeta,
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", { children: resetConfirmation.creditExpiresAt === void 0 ? t("resetCreditExpiryUnknown") : t("resetCreditExpires", { date: new Date(resetConfirmation.creditExpiresAt).toLocaleString() }) })
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						style: {
							...styles$5.statusLine,
							margin: "4px 0"
						},
						children: t("resetUseWarning")
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("label", {
						style: {
							display: "flex",
							gap: 8,
							alignItems: "flex-start",
							fontSize: 12
						},
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("input", {
							type: "checkbox",
							checked: resetAcknowledged,
							onChange: (e) => setResetAcknowledged(e.target.checked)
						}), t("resetUseAcknowledge")]
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "dsh-subscription-dialog-actions",
						style: {
							...styles$5.actions,
							justifyContent: "flex-end",
							marginTop: 8
						},
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							autoFocus: true,
							onClick: () => setResetConfirmation(void 0),
							children: t("cancel")
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							className: "dsh-subscription-primary",
							style: {
								opacity: resetAcknowledged ? 1 : .35,
								cursor: resetAcknowledged ? "pointer" : "not-allowed"
							},
							disabled: !resetAcknowledged || resetBusy,
							onClick: () => {
								consumeReset();
							},
							children: t("resetUseConfirm")
						})]
					})
				] })
			}),

		]
	});
}

//#endregion
//#region src/client/ImageGallery.tsx
/** Display box for a lone image (platform rule): long edge 240px with the
* rendered aspect ratio clamped to [0.25, 4] — the overflow is cropped by
* `object-fit: cover` — and never upscaled past the image's natural size. The
* crop anchor keeps the top of very tall images and the left of very wide
* ones, where the informative content usually starts. */
function singleFit(attachment) {
	const natural = attachment.width / attachment.height;
	const ratio = Math.min(4, Math.max(.25, natural));
	const box = ratio >= 1 ? {
		width: 240,
		height: 240 / ratio
	} : {
		width: 240 * ratio,
		height: 240
	};
	const scale = Math.min(1, attachment.width / box.width, attachment.height / box.height);
	return {
		width: Math.max(1, Math.round(box.width * scale)),
		height: Math.max(1, Math.round(box.height * scale)),
		objectPosition: natural < .25 ? "center top" : natural > 4 ? "left center" : "center"
	};
}
const styles$4 = {
	gallery: {
		display: "flex",
		flexWrap: "wrap",
		gap: 8,
		justifyContent: "flex-start"
	},
	frame: {
		display: "grid",
		placeItems: "center",
		overflow: "hidden",
		padding: 0,
		border: "1px solid var(--dsw-alias-border-l2-darkmode-thin)",
		borderRadius: 8,
		background: "var(--dsw-alias-interactive-bg-hover-solid)",
		cursor: "zoom-in"
	},
	tile: {
		width: 64,
		height: 64
	},
	img: {
		width: "100%",
		height: "100%",
		objectFit: "cover",
		display: "block"
	},
	loading: {
		fontSize: 12,
		color: "var(--dsw-alias-label-tertiary)",
		padding: "0 8px"
	},
	error: {
		fontSize: 12,
		color: "var(--dsw-alias-state-error-primary)",
		cursor: "pointer",
		border: "1px solid var(--dsw-alias-border-l2-darkmode-thin)",
		borderRadius: 8,
		background: "transparent",
		padding: "6px 10px"
	},
	overlay: {
		position: "fixed",
		inset: 0,
		zIndex: 1e3,
		display: "grid",
		placeItems: "center",
		background: "rgba(0, 0, 0, 0.72)",
		padding: 24
	},
	overlayImg: {
		maxWidth: "92vw",
		maxHeight: "92vh",
		objectFit: "contain",
		borderRadius: 4
	},
	close: {
		position: "absolute",
		top: 12,
		right: 12,
		width: 32,
		height: 32,
		display: "grid",
		placeItems: "center",
		border: "none",
		borderRadius: "50%",
		cursor: "pointer",
		background: "rgba(255, 255, 255, 0.16)",
		color: "#fff",
		fontSize: 16,
		lineHeight: 1
	}
};
/**
* Full-viewport original-image preview: backdrop or close-control click and
* Escape all dismiss; the image itself is inert so a click on it does not
* fall through to the backdrop dismissal.
*/
function ImageLightbox({ src, alt, labels, onClose }) {
	(0, react.useEffect)(() => {
		const onKey = (event) => {
			if (event.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => {
			window.removeEventListener("keydown", onKey);
		};
	}, [onClose]);
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		role: "dialog",
		"aria-label": labels.dialog,
		style: styles$4.overlay,
		onClick: onClose,
		children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("img", {
			src,
			alt,
			style: styles$4.overlayImg,
			onClick: (event) => {
				event.stopPropagation();
			}
		}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
			type: "button",
			"aria-label": labels.close,
			style: styles$4.close,
			onClick: onClose,
			children: "×"
		})]
	});
}
/**
* Compact history renderer with retryable loading and click-to-open original
* preview. A lone image renders at its `singleFit` size; an image among
* several renders as a fixed 64px square tile.
*/
function MessageImage({ attachment, load, variant, labels }) {
	const [src, setSrc] = (0, react.useState)(null);
	const [error, setError] = (0, react.useState)(false);
	const [open, setOpen] = (0, react.useState)(false);
	const [attempt, setAttempt] = (0, react.useState)(0);
	const retry = (0, react.useCallback)(() => {
		setAttempt((a) => a + 1);
	}, []);
	const close = (0, react.useCallback)(() => {
		setOpen(false);
	}, []);
	const fit = (0, react.useMemo)(() => variant === "single" ? singleFit(attachment) : void 0, [attachment, variant]);
	(0, react.useEffect)(() => {
		let live = true;
		setError(false);
		setSrc(null);
		load(attachment).then((url) => {
			if (live) setSrc(url);
		}).catch(() => {
			if (live) setError(true);
		});
		return () => {
			live = false;
		};
	}, [
		attachment,
		load,
		attempt
	]);
	const label = attachment.name ?? labels.image;
	if (error) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
		type: "button",
		style: styles$4.error,
		onClick: retry,
		children: labels.loadFailed
	});
	const box = fit === void 0 ? styles$4.tile : {
		width: fit.width,
		height: fit.height
	};
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
		type: "button",
		style: {
			...styles$4.frame,
			...box
		},
		title: labels.open,
		"aria-label": labels.openNamed(label),
		onClick: () => {
			if (src !== null) setOpen(true);
		},
		children: src === null ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
			style: styles$4.loading,
			children: labels.loading
		}) : /* @__PURE__ */ (0, react_jsx_runtime.jsx)("img", {
			src,
			alt: label,
			style: {
				...styles$4.img,
				objectPosition: fit?.objectPosition
			}
		})
	}), open && src !== null && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(ImageLightbox, {
		src,
		alt: label,
		labels: labels.lightbox,
		onClose: close
	})] });
}
/** Wrapping image group: a lone image renders large, several render as 64px
* square tiles (same rule as the platform gallery). */
function ImageGallery({ images, load, labels }) {
	if (images.length === 0) return null;
	const variant = images.length === 1 ? "single" : "tile";
	return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
		style: styles$4.gallery,
		children: images.map((image, index) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(MessageImage, {
			attachment: image.attachment,
			load,
			variant,
			labels
		}, `${image.attachment.attachmentId}:${index}`))
	});
}

//#endregion
//#region src/client/ImageGenerateToolview.tsx
/** DSH 0.1.7 renamed IconSparkle16; resolving it by name keeps older hosts working too. */
const SparkleIcon$1 = enhancedSparkleIcon;
/** Title prompt truncation budget (characters). */
const PROMPT_MAX_LENGTH$1 = 60;
/**
* Build the ImageGallery loader over the `image` endpoint.
* @param rpc - Connection RPC caller.
* @returns loader resolving an attachment ref to a data URL.
*/
function createImageLoader(rpc) {
	return (attachment) => callSubscriptionsAuth(rpc, "image", { ...attachment }).then((result) => `data:${result.mediaType};base64,${result.dataBase64}`);
}
/**
* English-dictionary fallback for a missing locale seat (standalone renders);
* the framework always supplies the namespace-bound one.
* @param key - dictionary key.
* @param params - `{name}` template params.
* @returns the template with params substituted.
*/
function fallbackTranslate$3(key, params) {
	let text = en[key];
	for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value));
	return text;
}
/** Extract the prompt from the call's raw args JSON; falls back to the first string value, then the raw line. */
function derivePrompt$1(argsRaw) {
	let parsed;
	try {
		parsed = JSON.parse(argsRaw);
	} catch {
		parsed = void 0;
	}
	let prompt;
	if (typeof parsed === "object" && parsed !== null) {
		const args = parsed;
		if (typeof args.prompt === "string" && args.prompt !== "") prompt = args.prompt;
		else for (const value of Object.values(args)) if (typeof value === "string" && value !== "") {
			prompt = value;
			break;
		}
	}
	const line = (prompt ?? argsRaw).split("\n", 1)[0] ?? "";
	return line.length > PROMPT_MAX_LENGTH$1 ? `${line.slice(0, PROMPT_MAX_LENGTH$1)}…` : line;
}
/** Flatten a settled result's text blocks (the degraded text-only route and the error line). */
function resultText$1(block) {
	if (!("kind" in block)) return "";
	const parts = [];
	for (const part of block.content) if (part.type === "text") parts.push(part.text);
	if (parts.length === 0 && block.error !== void 0) parts.push(`${block.error.name}: ${block.error.code}`);
	return parts.join("\n");
}
/** Image attachments of a settled result; empty while running or on the text-only route. */
function resultImages(block) {
	if (!("kind" in block)) return [];
	const images = [];
	for (const part of block.content) if (part.type === "image") images.push({ attachment: part.attachment });
	return images;
}
const styles$3 = {
	container: {
		display: "flex",
		flexDirection: "column",
		gap: 6,
		padding: "4px 0"
	},
	row: {
		display: "flex",
		alignItems: "center",
		gap: 6,
		minWidth: 0
	},
	icon: {
		display: "inline-flex",
		flexShrink: 0,
		color: "var(--dsw-alias-label-tertiary)"
	},
	title: {
		fontSize: 13,
		lineHeight: "20px",
		color: "var(--dsw-alias-label-primary)",
		overflow: "hidden",
		textOverflow: "ellipsis",
		whiteSpace: "nowrap"
	},
	subtle: {
		margin: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-tertiary)"
	},
	output: {
		margin: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-secondary)",
		whiteSpace: "pre-wrap",
		overflowWrap: "anywhere"
	},
	error: {
		margin: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-state-error-primary)"
	}
};
/**
* The `image_generate` keyed toolview component.
* @param props - owner share, inject face, and locale seat (spread flat).
* @returns the call row plus, once settled, the gallery / text / error body.
*/
function ImageGenerateToolview(props) {
	const { block } = props;
	const load = typeof props.loadImage === "function" ? props.loadImage : props.load;
	const t = props.t ?? fallbackTranslate$3;
	if (block === void 0) return null;
	const settled = "kind" in block;
	const argsRaw = (settled ? block.call?.argsRaw : "argsRaw" in block ? block.argsRaw : void 0) ?? "";
	let references = 0;
	try {
		const args = JSON.parse(argsRaw);
		if (Array.isArray(args?.referenceImages)) references = args.referenceImages.length;
	} catch {}
	const title = `image_generate${references > 0 ? ` (${references} ref)` : ""}: ${derivePrompt$1(argsRaw)}`;
	const images = resultImages(block);
	const text = settled ? resultText$1(block) : "";
	const labels = {
		image: t("image"),
		open: t("viewImage"),
		openNamed: (name) => t("viewImageNamed", { name }),
		loading: t("imageLoading"),
		loadFailed: t("imageLoadFailed"),
		lightbox: {
			dialog: t("imagePreview"),
			close: t("imageClose")
		}
	};
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		style: styles$3.container,
		children: [
			/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: styles$3.row,
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					style: styles$3.icon,
					children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(SparkleIcon$1, { size: 14 })
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					style: styles$3.title,
					children: title
				})]
			}),
			!settled && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
				style: styles$3.subtle,
				children: t("generating")
			}),
			settled && block.isError && text !== "" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
				style: styles$3.error,
				children: text.split("\n", 1)[0]
			}),
			settled && !block.isError && images.length > 0 && load !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(ImageGallery, {
				images,
				load,
				labels
			}),
			settled && !block.isError && images.length === 0 && text !== "" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
				style: styles$3.output,
				children: text
			})
		]
	});
}

//#endregion
//#region src/client/VideoGenerateToolview.tsx
/** DSH 0.1.7 renamed IconSparkle16; resolving it by name keeps older hosts working too. */
const SparkleIcon = enhancedSparkleIcon;
/** Title prompt truncation budget (characters). */
const PROMPT_MAX_LENGTH = 60;
/**
* Build the video loader over the `/subscriptions-auth` `video` endpoint.
* @param rpc - Connection RPC caller.
* @returns loader resolving a bare file name to the decoded bytes.
*/
function createVideoLoader(rpc) {
	return (name) => callSubscriptionsAuth(rpc, "video", { name });
}
/**
* English-dictionary fallback for a missing locale seat (standalone renders);
* the framework always supplies the namespace-bound one.
*/
function fallbackTranslate$2(key, params) {
	let text = en[key];
	for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value));
	return text;
}
/** Extract the prompt from the call's raw args JSON; falls back to the first string value, then the raw line. */
function derivePrompt(argsRaw) {
	let parsed;
	try {
		parsed = JSON.parse(argsRaw);
	} catch {
		parsed = void 0;
	}
	let prompt;
	if (typeof parsed === "object" && parsed !== null) {
		const args = parsed;
		if (typeof args.prompt === "string" && args.prompt !== "") prompt = args.prompt;
		else for (const value of Object.values(args)) if (typeof value === "string" && value !== "") {
			prompt = value;
			break;
		}
	}
	const line = (prompt ?? argsRaw).split("\n", 1)[0] ?? "";
	return line.length > PROMPT_MAX_LENGTH ? `${line.slice(0, PROMPT_MAX_LENGTH)}…` : line;
}
/** Flatten a settled result's text blocks (the fallback body and the error line). */
function resultText(block) {
	if (!("kind" in block)) return "";
	const parts = [];
	for (const part of block.content) if (part.type === "text") parts.push(part.text);
	if (parts.length === 0 && block.error !== void 0) parts.push(`${block.error.name}: ${block.error.code}`);
	return parts.join("\n");
}
/**
* The generated video's bare file name: presentation meta first (top-level
* dispatches), then the render text's "Saved video to …" line (nested
* dispatches compute no meta).
*/
function resolveFileName(block) {
	if (!("kind" in block)) return void 0;
	const meta = block.meta;
	if (typeof meta === "object" && meta !== null) {
		const fileName = meta.fileName;
		if (typeof fileName === "string" && fileName.length > 0) return fileName;
	}
	const match = /^Saved video to (.+\.mp4)/m.exec(resultText(block));
	if (match === null) return void 0;
	const path = match[1];
	return path.slice(path.lastIndexOf("/") + 1);
}
/** Decode a base64 payload into bytes (browser-side; no Buffer). */
function base64Bytes(dataBase64) {
	const binary = atob(dataBase64);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
	return bytes;
}
const styles$2 = {
	container: {
		display: "flex",
		flexDirection: "column",
		gap: 6,
		padding: "4px 0"
	},
	row: {
		display: "flex",
		alignItems: "center",
		gap: 6,
		minWidth: 0
	},
	icon: {
		display: "inline-flex",
		flexShrink: 0,
		color: "var(--dsw-alias-label-tertiary)"
	},
	title: {
		fontSize: 13,
		lineHeight: "20px",
		color: "var(--dsw-alias-label-primary)",
		overflow: "hidden",
		textOverflow: "ellipsis",
		whiteSpace: "nowrap"
	},
	subtle: {
		margin: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-tertiary)"
	},
	output: {
		margin: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-secondary)",
		whiteSpace: "pre-wrap",
		overflowWrap: "anywhere"
	},
	error: {
		margin: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-state-error-primary)"
	},
	video: {
		display: "block",
		maxWidth: 480,
		width: "100%",
		borderRadius: 8,
		backgroundColor: "var(--dsw-alias-fill-tertiary)"
	}
};
/**
* The `video_generate` keyed toolview component.
* @param props - owner share, inject face, and locale seat (spread flat).
* @returns the call row plus, once settled, the player / text / error body.
*/
function VideoGenerateToolview(props) {
	const { block, loadVideo } = props;
	const t = props.t ?? fallbackTranslate$2;
	const settled = block !== void 0 && "kind" in block;
	const isError = settled && block.isError;
	const fileName = block !== void 0 && settled && !isError ? resolveFileName(block) : void 0;
	const [load, setLoad] = (0, react.useState)({ phase: "loading" });
	(0, react.useEffect)(() => {
		if (fileName === void 0 || loadVideo === void 0) return;
		let cancelled = false;
		let objectUrl;
		setLoad({ phase: "loading" });
		loadVideo(fileName).then((video) => {
			if (cancelled) return;
			objectUrl = URL.createObjectURL(new Blob([base64Bytes(video.dataBase64).slice()], { type: video.mediaType }));
			setLoad({
				phase: "ready",
				url: objectUrl
			});
		}, (error) => {
			if (cancelled) return;
			setLoad({
				phase: "failed",
				message: error instanceof Error ? error.message : String(error)
			});
		});
		return () => {
			cancelled = true;
			if (objectUrl !== void 0) URL.revokeObjectURL(objectUrl);
		};
	}, [fileName, loadVideo]);
	if (block === void 0) return null;
	const title = `video_generate: ${derivePrompt((settled ? block.call?.argsRaw : "argsRaw" in block ? block.argsRaw : void 0) ?? "")}`;
	const text = settled ? resultText(block) : "";
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		style: styles$2.container,
		children: [
			/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				style: styles$2.row,
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					style: styles$2.icon,
					children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(SparkleIcon, { size: 14 })
				}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					style: styles$2.title,
					children: title
				})]
			}),
			!settled && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
				style: styles$2.subtle,
				children: t("generatingVideo")
			}),
			settled && isError && text !== "" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
				style: styles$2.error,
				children: text.split("\n", 1)[0]
			}),
			settled && !isError && fileName !== void 0 && load.phase === "loading" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
				style: styles$2.subtle,
				children: t("videoLoading")
			}),
			settled && !isError && fileName !== void 0 && load.phase === "failed" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
				style: styles$2.error,
				children: t("videoLoadFailed", { message: load.message })
			}),
			settled && !isError && fileName !== void 0 && load.phase === "ready" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("video", {
				style: styles$2.video,
				src: load.url,
				controls: true,
				preload: "metadata"
			}),
			settled && !isError && fileName === void 0 && text !== "" && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
				style: styles$2.output,
				children: text
			})
		]
	});
}

//#endregion
//#region src/client/SpeedSelect.tsx
function createSpeedLoader(connection, sessionId, composer) {
	return async (signal) => {
		const { epoch } = composer.getSnapshot();
		const current = composer.selection(sessionId);
		if (!current) return { visible: false };
		const state = await callSubscriptionsAuth(connection.rpc, "speed", {
			sessionId,
			model: current.model
		}, signal);
		const fastSupported = current !== null && current.provider === "codex" && (state.fastModels ?? []).includes(current.model);
		const ultrafastSupported = current !== null && current.provider === "codex" && (state.ultrafastModels ?? []).includes(current.model);
		const visible = fastSupported || ultrafastSupported;
		const tiers = ["standard", ...fastSupported ? ["fast"] : [], ...ultrafastSupported ? ["ultrafast"] : []];
		const latest = composer.getSnapshot().epoch === epoch ? composer.selection(sessionId) : undefined;
		if (latest?.provider !== current?.provider || latest?.model !== current?.model) throw new Error("Model changed while loading speed");
		return {
			visible,
			tier: state.tier,
			tiers,
			...visible && current ? { model: current.model } : {}
		};
	};
}
/** The `setSpeed` half of the inject face: boolean outcome for the component's busy state. */
function createSpeedSetter(connection, sessionId, composer) {
	return async (tier, displayedModel) => {
		try {
			const current = composer.selection(sessionId);
			if (!current || (displayedModel !== undefined && current.model !== displayedModel)) return false;
			await callSubscriptionsAuth(connection.rpc, "setSpeed", {
				sessionId,
				tier,
				...current?.provider === "codex" ? { model: current.model } : {}
			});
			return true;
		} catch {
			return false;
		}
	};
}
/** English-dictionary fallback for a missing inject `t` (standalone renders). */
function fallbackTranslate$1(key) {
	return en[key];
}
const TIERS = ["standard", "fast"];
function SpeedSelect({ sessionId, composer, model, t }) {
	const translate = t ?? fallbackTranslate$1;
	const [state, setState] = (0, react.useState)(null);
	const [open, setOpen] = (0, react.useState)(false);
	const [busy, setBusy] = (0, react.useState)(false);
	const rootRef = (0, react.useRef)(null);
	const mounted = react.useRef(false);
	const control = react.useRef();
	const refresh = () => control.current?.refresh();
	const setSpeed = composer.setter(sessionId);
	react.useEffect(() => {
		mounted.current = true;
		const handle = composer.watchSpeed(sessionId, model.current.model, setState);
		control.current = handle;
		return () => { mounted.current = false; control.current = undefined; handle.dispose(); };
	}, [sessionId, composer, model.current.model, model.groups]);
	(0, react.useEffect)(() => {
		if (!open) return;
		const closeOutside = (event) => {
			if (!rootRef.current?.contains(event.target)) setOpen(false);
		};
		document.addEventListener("mousedown", closeOutside);
		return () => {
			document.removeEventListener("mousedown", closeOutside);
		};
	}, [open]);
	if (!state?.visible || state.model !== model.current.model) return null;
	const choose = (tier) => {
		if (busy) return;
		if (tier === state.tier) {
			setOpen(false);
			return;
		}
		setBusy(true);
		setSpeed(tier, state.model).then((ok) => {
			if (!mounted.current) return;
			setBusy(false);
			if (ok) setOpen(false);
			refresh();
		}, () => {
			if (mounted.current) {
				setBusy(false);
				refresh();
			}
		});
	};
	const show = () => {
		setOpen(true);
		refresh();
	};
	const tierName = (tier) => translate(tier === "ultrafast" ? "speedUltrafast" : tier === "fast" ? "speedFast" : "speedStandard");
	const tierDescription = (tier) => translate(tier === "ultrafast" ? "speedUltrafastDescription" : tier === "fast" ? "speedFastDescription" : "speedStandardDescription");
	const triggerLabel = `${translate("speed")} · ${tierName(state.tier)}`;
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
		ref: rootRef,
		className: "dsh-subscription-speed",
		style: styles$1.root,
		onKeyDown: (event) => {
			if (event.key === "Escape" && open) {
				event.preventDefault();
				setOpen(false);
			}
		},
		children: [
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)("style", { children: subscriptionChromeCss }),
			open && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
				style: styles$1.menu,
				role: "menu",
				"aria-label": translate("speed"),
				children: (state.tiers ?? TIERS).map((tier) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
					type: "button",
					role: "menuitemradio",
					"aria-checked": tier === state.tier,
					style: styles$1.item,
					disabled: busy,
					onClick: () => {
						choose(tier);
					},
					children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						style: styles$1.itemCheck,
						children: tier === state.tier ? "✓" : ""
					}), /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
						style: styles$1.itemText,
						children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: styles$1.itemName,
							children: tierName(tier)
						}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
							style: styles$1.itemDescription,
							children: tierDescription(tier)
						})]
					})]
				}, tier))
			}),
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
				type: "button",
				style: styles$1.trigger,
				"aria-haspopup": "menu",
				"aria-expanded": open,
				title: triggerLabel,
				disabled: busy,
				onClick: () => {
					if (open) setOpen(false);
					else show();
				},
				children: triggerLabel
			})
		]
	});
}
const styles$1 = {
	root: {
		position: "relative",
		display: "inline-flex"
	},
	trigger: {
		border: "0.5px solid var(--dsw-alias-border-l3)",
		borderRadius: "var(--dsw-radius-sm, 8px)",
		background: "var(--dsh-subscription-speed-hover, transparent)",
		color: "var(--dsw-alias-label-secondary)",
		font: "inherit",
		fontSize: 12,
		lineHeight: "18px",
		padding: "2px 8px",
		cursor: "pointer",
		whiteSpace: "nowrap"
	},
	menu: {
		position: "absolute",
		bottom: "100%",
		right: 0,
		marginBottom: 4,
		minWidth: 180,
		padding: 4,
		zIndex: 20,
		background: "var(--dsw-specific-menu, var(--dsw-alias-bg-layer-2))",
		border: 0,
		boxShadow: "var(--dsw-elevation-prominent)",
		borderRadius: "var(--dsw-radius-lg, 16px)",
		display: "flex",
		flexDirection: "column",
		gap: 2
	},
	item: {
		display: "flex",
		alignItems: "flex-start",
		gap: 6,
		width: "100%",
		border: "none",
		borderRadius: "var(--dsw-radius-sm, 8px)",
		background: "var(--dsh-subscription-speed-hover, transparent)",
		padding: "6px 8px",
		cursor: "pointer",
		font: "inherit",
		textAlign: "left"
	},
	itemCheck: {
		width: 14,
		flexShrink: 0,
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-primary)"
	},
	itemText: {
		display: "flex",
		flexDirection: "column"
	},
	itemName: {
		fontSize: 12,
		lineHeight: "18px",
		color: "var(--dsw-alias-label-primary)"
	},
	itemDescription: {
		fontSize: 11,
		lineHeight: "16px",
		color: "var(--dsw-alias-label-tertiary)"
	}
};

//#endregion
//#region src/client/SubscriptionUsageBadge.tsx
const UsageBadgeIcon = enhancedUsageIcon;
/** How often the badge re-reads usage; the server also shares its own cache/negative-cache across UI surfaces. */
const USAGE_POLL_INTERVAL_MS = 15 * 6e4;
/** Distance between the trigger's top edge and the dialog's bottom (host stat dialogs use the same). */
const PANEL_GAP = 8;
/** Distance kept between the dialog and each viewport edge. */
const PANEL_MARGIN = 12;
/** Display-only warning; does not infer model eligibility or uncached accounts. */
function accountWindowExhausted(account) {
	return account.windows.some((window$1) => window$1.scope === void 0 && (window$1.resetsAt === undefined || window$1.resetsAt > Date.now()) && Number.isFinite(window$1.usedPercent) && window$1.usedPercent >= 100);
}
/** True when the displayed snapshot still has spendable Codex credits. */
function accountHasSpendableCredits(account) {
	const credits = account.usage?.credits;
	if (credits === void 0 || credits.overageLimitReached === true) return false;
	if (credits.unlimited) return true;
	if (credits.balance !== void 0) {
		const balance = Number(credits.balance);
		return Number.isFinite(balance) && balance > 0;
	}
	return credits.hasCredits;
}
function CodexExhaustionNotice({ display, translate }) {
	if (display.provider !== "codex" || display.accounts.length === 0 || !display.accounts.every(accountWindowExhausted)) return null;
	return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
		role: "status",
		children: translate(display.creditsBlocked ? "usageBadgeCodexBlocked" : display.accounts.some(accountHasSpendableCredits) ? "usageBadgeCodexCreditsFallback" : "usageBadgeAllCodexExhausted")
	});
}
/** The account the collapsed pill reads: the default one, else the first listed. */
function pillAccountOf(d) {
	return d.accounts.find((a) => a.isDefault) ?? d.accounts[0];
}
/** Brand display names (short form for the compact badge). */
const PROVIDER_NAMES = {
	codex: "Codex",
	claude: "Claude",
	grok: "Grok",
	copilot: "Copilot"
};
/**
* Compact time-remaining label derived from the window's `resetsAt` timestamp:
* "6d 18h" (days+hours), "1h 58m" (hours+minutes), or "42m" (minutes only).
* Falls back to the scope/kind abbreviation when no reset time is known.
*/
function windowLabel(w) {
	if (w.resetsAt === void 0) {
		if (w.scope !== void 0 && w.scope !== "") return w.scope;
		switch (w.kind) {
			case "session": return "5h";
			case "weekly": return "Wk";
			default: return "W";
		}
	}
	const ms = Math.max(0, w.resetsAt - Date.now());
	const minutes = Math.floor(ms / 6e4);
	const hours = Math.floor(minutes / 60);
	const days = Math.floor(hours / 24);
	if (days > 0) return `${days}d ${hours % 24}h`;
	if (hours > 0) return `${hours}h ${minutes % 60}m`;
	return `${Math.max(1, minutes)}m`;
}
/** Keep model quotas separate: matching percentages do not imply a shared pool. */
function prioritizeWindows(windows, model) {
	return model === void 0 ? [...windows] : [...windows.filter((w) => w.scope === model), ...windows.filter((w) => w.scope !== model)];
}
/** Small previews keep a live model catalog from taking over the dialog. */
const WINDOW_PREVIEW_LIMIT = 4;
function previewWindows(windows, model) {
	const ordered = prioritizeWindows(windows, model);
	const limit = WINDOW_PREVIEW_LIMIT;
	return {
		shown: ordered.slice(0, limit),
		hidden: ordered.slice(limit)
	};
}
/** Bounded readout for the default account. */
function compactSegment(d, t = fallbackTranslate, mode = "used") {
	if (d.accounts.length > 1) return `${d.name} · ${t("quotaSignedIn", { count: d.accounts.length })}`;
	const account = pillAccountOf(d);
	if (!account) return `${d.name} · ${t("quotaUnknown")}`;
	const windows = account.windows;
	const source = t(account.isDefault ? "quotaDefaultAccount" : "quotaListedAccount");
	const freshness = account.usage && quotaIsStale(account.usage) ? ` · ${t("quotaStale")}` : "";
	const prefix = `${d.name} · ${source}`;
	if (windows.length === 0) return `${prefix} · ${quotaUnavailableText(account.usage, account.loadFailed === true, t) ?? t("usageNoVisibleModels")}`;
	const parts = windows.slice(0, 2).map((w) => `${w.resetsAt !== void 0 && w.resetsAt <= Date.now() ? t("quotaExpiredWindow") : windowLabel(w)} ${quotaText(w.usedPercent, mode, t)}`);
	if (windows.length > 2) parts.push(`+${windows.length - 2}`);
	const credits = d.provider === "codex" ? creditBalanceText(account.usage?.credits, t) : void 0;
	return `${prefix} ${parts.join(" · ")}${credits === void 0 ? "" : ` · ${credits}`}${freshness}`;
}
/** Remember only the most recent subscription in this view, including its model scope. */
function retainSubscriptionSelection(previous, current) {
	return current !== void 0 && Object.hasOwn(PROVIDER_NAMES, current.provider) ? current : previous;
}
/** At most one provider; no known selection or no usage means no badge. */
function collapsedDisplays(displays, current) {
	const match = displays.find((d) => d.provider === current);
	return match === void 0 ? [] : [match];
}
/** Order for the expanded dialog: the current provider first, the rest in poll order. */
function expandedDisplays(displays, current) {
	const match = displays.find((d) => d.provider === current);
	return match === void 0 ? displays : [match, ...displays.filter((d) => d !== match)];
}
/**
* A provider's logged-in accounts, configured default first. Do not invent a
* default flag when the server does not report one.
*/
function accountsOf(status) {
	if (status === void 0 || status.accounts.length === 0) return [];
	return [...status.accounts].sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}
/** English-dictionary fallback for a missing inject `t` (standalone renders). */
function fallbackTranslate(key, params) {
	return en[key].replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? ""));
}
/** Localized label of one usage window (kind, plus the model scope when named). */
function usageWindowLabel(t, window$1) {
	const base = window$1.kind === "session" ? t("usageSession") : window$1.kind === "weekly" ? t("usageWeekly") : t("usageWindow");
	return window$1.scope !== void 0 && window$1.scope !== "" ? `${base} · ${window$1.scope}` : base;
}
/**
* The composer subscription-usage badge: a pill reading e.g.
* `Codex 6d 1h 25%` for the current model's provider, opening a dialog with
* every provider's accounts and their windows, including unavailable telemetry.
*/
function SubscriptionUsageBadge({ rpc, selection, t, legacySelection }) {
	const translate = t ?? fallbackTranslate;
	const [displays, setDisplays] = (0, react.useState)([]);
	const [lastSubscription, setLastSubscription] = legacySelection;
	const displayMode = useUsageBadgeMode();
	const quotaMode = useQuotaDisplayMode();
	useQuotaClock();
	const current = selection?.provider;
	const badgeSelection = retainSubscriptionSelection(lastSubscription, selection);
	const [open, setOpen] = (0, react.useState)(false);
	const [hover, setHover] = (0, react.useState)(false);
	const inflightRef = react.useRef();
	const cacheSyncRequested = (0, react.useRef)(false);
	const mountedRef = (0, react.useRef)(true);
	const rootRef = (0, react.useRef)(null);
	const panelRef = (0, react.useRef)(null);
	const seatRef = (0, react.useRef)(null);
	const lastKnownRef = (0, react.useRef)(/* @__PURE__ */ new Map());
	const failedAccountsRef = (0, react.useRef)(/* @__PURE__ */ new Set());
	const namesRevision = (0, react.useRef)(0);
	const recentNames = (0, react.useRef)(/* @__PURE__ */ new Map());
	const statusRef = (0, react.useRef)();
	const refresh = (0, react.useCallback)(async (cacheOnly = false) => {
		if (!rpc || !mountedRef.current || document.visibilityState === "hidden") return;
		if (inflightRef.current) {
			if (cacheOnly) cacheSyncRequested.current = true;
			return;
		}
		const request = inflightRef.current = new AbortController();
		const revision = namesRevision.current;
		try {
			const statusResp = cacheOnly ? statusRef.current : await callSubscriptionsAuth(rpc, "status", {}, request.signal);
			if (!statusResp || request.signal.aborted || document.visibilityState === "hidden") return;
			statusRef.current = statusResp;
			if (!mountedRef.current) return;
			const roster = [];
			for (const provider of Object.keys(statusResp.providers).filter((id) => Object.hasOwn(PROVIDER_NAMES, id))) for (const account of accountsOf(statusResp.providers[provider])) roster.push({
				provider,
				account
			});
			const keyOf = (provider, account) => `${provider}:${account.key}`;
			const lastKnown = lastKnownRef.current;
			const failedAccounts = failedAccountsRef.current;
			const live = new Set(roster.map(({ provider, account }) => keyOf(provider, account)));
			for (const key of failedAccounts) if (!live.has(key)) failedAccounts.delete(key);
			for (const key of lastKnown.keys()) if (!live.has(key)) lastKnown.delete(key);
			if (roster.length === 0) {
				setDisplays([]);
				return;
			}
			const results = await Promise.allSettled(roster.map(async ({ provider, account }) => {
				const usage = cacheOnly ? readUsageCache(rpc, keyOf(provider, account)) : await callSubscriptionsAuth(rpc, "usage", {
					provider,
					account: account.key
				}, request.signal);
				if (!usage) throw new Error("No cached quota");
				return {
					provider,
					account,
					usage
				};
			}));
			if (!mountedRef.current || request.signal.aborted) return;
			for (const [index, result] of results.entries()) {
				const { provider, account } = roster[index];
				const key = keyOf(provider, account);
				if (result.status === "fulfilled") {
					lastKnown.set(key, result.value.usage);
					failedAccounts.delete(key);
				} else {
					if (!cacheOnly) failedAccounts.add(key);
					const previous = lastKnown.get(key);
					if (previous) lastKnown.set(key, {
						...previous,
						stale: true,
						refreshFailed: true
					});
				}
			}
			const byProvider = /* @__PURE__ */ new Map();
			for (const { provider, account } of roster) {
				const key = keyOf(provider, account);
				const usage = lastKnown.get(key);
				const windows = usage?.windows ?? [];
				const plan = usage?.plan ?? account.plan;
				const row = {
					key: account.key,
					loadFailed: failedAccounts.has(key),
					...usage === void 0 ? {} : { usage },
					isDefault: account.isDefault,
					...account.account === void 0 ? {} : { account: account.account },
					...plan === void 0 ? {} : { plan },
					windows
				};
				const display = byProvider.get(provider);
				if (display === void 0) byProvider.set(provider, {
					provider,
					name: statusResp.providers[provider]?.displayName || PROVIDER_NAMES[provider],
					creditsBlocked: statusResp.providers[provider]?.creditsBlocked,
					accounts: [row]
				});
				else display.accounts.push(row);
			}
			setDisplays([...byProvider.values()].map((row) => {
				const saved = recentNames.current.get(row.provider);
				return saved && saved.revision > revision ? {
					...row,
					name: saved.name
				} : row;
			}));
		} catch {
			if (!mountedRef.current || request.signal.aborted) return;
			for (const key of lastKnownRef.current.keys()) failUsage(rpc, key);
			if (mountedRef.current) setDisplays((previous) => previous.map((display) => ({
				...display,
				accounts: display.accounts.map((account) => ({
					...account,
					...account.usage ? { usage: {
						...account.usage,
						stale: true,
						refreshFailed: true
					} } : {}
				}))
			})));
		} finally {
			if (inflightRef.current !== request) return;
			inflightRef.current = undefined;
			if (cacheSyncRequested.current && mountedRef.current) {
				cacheSyncRequested.current = false;
				queueMicrotask(() => {
					refresh(true);
				});
			}
		}
	}, [rpc]);
	(0, react.useEffect)(() => {
		if (!rpc || displayMode === "hidden") return;
		const sync = () => {
			refresh(true);
		};
		const unsubscribe = subscribeUsage(rpc, sync);
		window.addEventListener("focus", sync);
		return () => {
			unsubscribe();
			window.removeEventListener("focus", sync);
		};
	}, [
		rpc,
		displayMode,
		refresh
	]);
	(0, react.useEffect)(() => {
		const update = (event) => {
			const { provider, displayName } = event.detail;
			recentNames.current.set(provider, {
				revision: ++namesRevision.current,
				name: displayName || PROVIDER_NAMES[provider]
			});
			setDisplays((current$1) => current$1.map((row) => row.provider === provider ? {
				...row,
				name: displayName || PROVIDER_NAMES[provider]
			} : row));
		};
		window.addEventListener(DISPLAY_NAME_CHANGED, update);
		return () => {
			window.removeEventListener(DISPLAY_NAME_CHANGED, update);
		};
	}, []);
	(0, react.useEffect)(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	(0, react.useEffect)(() => {
		if (displayMode === "hidden") return;
		refresh();
		const timer = setInterval(() => refresh(), USAGE_POLL_INTERVAL_MS);
		return () => {
			clearInterval(timer);
			inflightRef.current?.abort();
			inflightRef.current = undefined;
			cacheSyncRequested.current = false;
		};
	}, [refresh, displayMode]);
	react.useEffect(() => {
		if (selection) setLastSubscription(previous => retainSubscriptionSelection(previous, selection));
	}, [selection]);
	const pos = enhancedAnchoredPosition({
		open,
		anchorRef: rootRef,
		panelRef,
		side: "top",
		gap: PANEL_GAP,
		margin: PANEL_MARGIN
	});
	enhancedDismissOutside(rootRef, open, setOpen, panelRef);
	(0, react.useEffect)(() => {
		if (!open) return;
		const onKeyDown = (event) => {
			if (event.key === "Escape") setOpen(false);
		};
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [open]);
	const [statsRow, setStatsRow] = (0, react.useState)(null);
	(0, react.useEffect)(() => {
		const seat$1 = seatRef.current;
		if (seat$1 === null) return;
		const scope = statsScopeOf(seat$1);
		if (scope === null) return;
		const find = () => scope.querySelector("[data-composer-stats]");
		setStatsRow(find());
		const observer = new MutationObserver(() => {
			setStatsRow(find());
		});
		observer.observe(scope, {
			childList: true,
			subtree: true
		});
		return () => {
			observer.disconnect();
		};
	}, []);
	(0, react.useEffect)(() => {
		if (displayMode === "hidden") setOpen(false);
	}, [displayMode]);
	const seat = /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
		ref: seatRef,
		style: styles.seat,
		"aria-hidden": true
	});
	const collapsed = collapsedDisplays(displays, badgeSelection?.provider);
	if (displayMode === "hidden" || collapsed.length === 0) return seat;
	const label = compactSegment(collapsed[0], translate, quotaMode);
	const expanded = expandedDisplays(displays, badgeSelection?.provider);
	const title = translate("usageBadgeTitle");
	const toggle = () => {
		const next = !open;
		setOpen(next);
		if (next) refresh();
	};
	const pill = /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
		ref: rootRef,
		style: styles.anchor,
		children: [
			/* @__PURE__ */ (0, react_jsx_runtime.jsx)("style", { children: subscriptionChromeCss }),
			/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("button", {
				type: "button",
				className: "dsh-subscription-usage-pill",
				style: {
					...styles.pill,
					...hover || open ? styles.pillActive : {}
				},
				"aria-haspopup": "dialog",
				"aria-expanded": open,
				"aria-label": `${title} · ${label}`,
				title,
				onMouseEnter: () => {
					setHover(true);
				},
				onMouseLeave: () => {
					setHover(false);
				},
				onClick: toggle,
				children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)(UsageBadgeIcon, {}), /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					style: styles.label,
					children: label
				})]
			}),
			open && (0, react_dom.createPortal)(/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
				ref: panelRef,
				role: "dialog",
				"aria-label": title,
				className: "dsh-subscription-usage-panel",
				style: {
					...styles.panel,
					...pos ?? MEASURE_STYLE
				},
				children: [
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						style: styles.title,
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
							style: styles.titleLabel,
							children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)(UsageBadgeIcon, {}), title]
						})
					}),
					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						style: styles.titleRule,
						"aria-hidden": true
					}),
					expanded.map((d, index) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("section", {
						style: index === 0 ? void 0 : styles.section,
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								style: styles.providerRow,
								children: [/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
									style: styles.providerName,
									children: [d.name, d.provider === current && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
										style: styles.currentTag,
										children: translate("usageBadgeCurrent")
									})]
								}), d.accounts.length === 1 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(AccountMeta, {
									account: d.accounts[0],
									translate
								})]
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)(CodexExhaustionNotice, {
								display: d,
								translate
							}),
							d.accounts.map((account, accountIndex) => /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
								style: accountIndex === 0 ? void 0 : styles.accountBlock,
								children: [
									d.accounts.length > 1 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
										style: styles.accountRow,
										children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)(AccountMeta, {
											account,
											translate
										})
									}),
									/* @__PURE__ */ (0, react_jsx_runtime.jsx)(UsageFreshness, {
										usage: account.usage,
										failed: account.loadFailed === true,
										t: translate
									}),
									d.provider === "codex" && creditBalanceText(account.usage?.credits, translate) !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
										style: styles.providerMeta,
										children: creditBalanceText(account.usage?.credits, translate)
									}),
									!!account.usage?.windows?.length && /* @__PURE__ */ (0, react_jsx_runtime.jsx)(AccountWindows, {
										windows: account.windows,
										model: d.provider === badgeSelection?.provider ? badgeSelection.model : void 0,
										translate,
										mode: quotaMode
									}, `${d.provider}:${badgeSelection?.model ?? ""}`)
								]
							}, account.key))
						]
					}, d.provider))
				]
			}), document.body)
		]
	});
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [seat, statsRow !== null && statsRow.isConnected ? (0, react_dom.createPortal)(pill, statsRow) : pill] });
}
/**
* Nearest ancestor of the dock seat that can contain the host's stats row:
* the composer bar. Bounded so a badge in an unfamiliar layout never adopts
* some other composer's pills.
*/
function statsScopeOf(seat) {
	let node = seat.parentElement;
	for (let depth = 0; node !== null && depth < 4; depth++) {
		if (node.querySelector("[data-composer-stats]") !== null) return node;
		node = node.parentElement;
	}
	return seat.parentElement;
}
/**
* One account's handle and plan: `★ ys@example.com · 计划：pro`. The star
* marks the configured default, not the serving account. Settings uses the
* same glyph.
*/
function AccountMeta({ account, translate }) {
	const parts = [account.account ?? account.key, account.plan === void 0 ? void 0 : translate("usagePlan", { plan: account.plan })].filter((part) => part !== void 0 && part !== "");
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
		style: styles.providerMeta,
		title: account.account,
		children: [account.isDefault && /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
			style: styles.defaultStar,
			"aria-label": translate("quotaDefaultAccount"),
			title: translate("quotaDefaultAccount"),
			children: "★ "
		}), parts.join(" · ")]
	});
}
/** Preview each account independently; remaining visible quotas stay accessible. */
function AccountWindows({ windows, model, translate, mode }) {
	if (windows.length === 0) return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
		style: styles.providerMeta,
		children: translate("usageNoVisibleModels")
	});
	const { shown, hidden } = previewWindows(windows, model);
	const rows = (items) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)("dl", {
		style: styles.details,
		children: items.map((w, i) => /* @__PURE__ */ (0, react_jsx_runtime.jsx)(WindowRow, {
			label: `${usageWindowLabel(translate, w)}${model !== void 0 && w.scope === model ? ` · ${translate("usageBadgeCurrent")}` : ""}`,
			window: w,
			translate,
			mode
		}, i))
	});
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [rows(shown), hidden.length > 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("details", {
		style: styles.moreWindows,
		children: [/* @__PURE__ */ (0, react_jsx_runtime.jsx)("summary", {
			style: styles.moreSummary,
			children: translate("usageBadgeMoreWindows", { count: hidden.length })
		}), rows(hidden)]
	})] });
}
/** One `dt`/`dd` pair: window name → `25% · 6d 1h`, with the bar underneath. */
function WindowRow({ label, window: w, translate, mode }) {
	const selectedMode = useQuotaDisplayMode();
	const quotaMode = mode ?? selectedMode;
	const percent = quotaPercent(w.usedPercent, quotaMode);
	return /* @__PURE__ */ (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
		/* @__PURE__ */ (0, react_jsx_runtime.jsx)("dt", {
			style: styles.dt,
			children: label
		}),
		/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("dd", {
			style: {
				...styles.dd,
				color: usageBarColor(w.usedPercent)
			},
			children: [quotaText(w.usedPercent, quotaMode, translate), w.resetsAt !== void 0 && /* @__PURE__ */ (0, react_jsx_runtime.jsxs)("span", {
				style: styles.reset,
				children: [" · ", w.resetsAt <= Date.now() ? translate("quotaExpiredWindow") : windowLabel(w)]
			})]
		}),
		/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
			style: styles.bar,
			"aria-hidden": true,
			children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", { style: {
				...styles.barFill,
				width: `${percent ?? 0}%`,
				background: usageBarColor(w.usedPercent)
			} })
		})
	] });
}
/**
* Unplaced portal panel: hidden but laid out so the clamp measures real
* dimensions (the `useAnchoredPosition` measure pass).
*/
const MEASURE_STYLE = {
	visibility: "hidden",
	left: 0,
	top: 0
};
const styles = {
	seat: { display: "none" },
	anchor: {
		minWidth: 0,
		maxWidth: "100%",
		display: "inline-flex"
	},
	pill: {
		boxSizing: "border-box",
		maxWidth: "100%",
		color: "var(--dsw-alias-label-tertiary)",
		font: "inherit",
		fontSize: "calc(var(--dsh-content-font-size-secondary, 13px) - 1px)",
		fontVariantNumeric: "tabular-nums",
		lineHeight: "calc(20px + var(--dsh-content-font-delta-secondary, 0px))",
		whiteSpace: "nowrap",
		background: "transparent",
		border: "none",
		borderRadius: 999,
		alignItems: "center",
		gap: 6,
		padding: "1px 8px",
		display: "inline-flex",
		cursor: "pointer"
	},
	pillActive: {
		background: "var(--dsw-alias-interactive-bg-hover)",
		color: "var(--dsw-alias-label-secondary)"
	},
	label: {
		textOverflow: "ellipsis",
		minWidth: 0,
		overflow: "hidden"
	},
	panel: {
		position: "fixed",
		zIndex: 1100,
		boxSizing: "border-box",
		background: "var(--dsw-specific-menu)",
		width: "max-content",
		minWidth: "min(300px, 100vw - 24px)",
		maxWidth: "min(440px, 100vw - 24px)",
		maxHeight: "min(560px, 100dvh - 24px)",
		overflowY: "auto",
		overscrollBehavior: "contain",
		boxShadow: "var(--dsw-elevation-prominent)",
		color: "var(--dsw-alias-label-secondary)",
		cursor: "default",
		border: 0,
		borderRadius: "var(--dsw-radius-lg, 16px)",
		padding: 16,
		fontSize: 12,
		lineHeight: "18px"
	},
	title: {
		color: "var(--dsw-alias-label-primary)",
		display: "flex",
		justifyContent: "space-between",
		gap: 16,
		marginBottom: 8,
		fontWeight: 500
	},
	titleLabel: {
		alignItems: "center",
		gap: 6,
		minWidth: 0,
		display: "inline-flex"
	},
	titleRule: {
		borderTop: "0.5px solid var(--dsw-alias-border-l2)",
		marginBottom: 10
	},
	section: {
		marginTop: 12,
		paddingTop: 10,
		borderTop: "0.5px solid var(--dsw-alias-border-l2)"
	},
	providerRow: {
		display: "flex",
		justifyContent: "space-between",
		alignItems: "baseline",
		gap: 16,
		marginBottom: 6
	},
	providerName: {
		color: "var(--dsw-alias-label-primary)",
		fontWeight: 500,
		display: "inline-flex",
		alignItems: "center",
		gap: 6
	},
	currentTag: {
		fontSize: 10,
		lineHeight: "14px",
		fontWeight: 400,
		padding: "0 5px",
		borderRadius: 7,
		color: "var(--dsw-alias-label-secondary)",
		background: "var(--dsw-alias-interactive-bg-hover)"
	},
	providerMeta: {
		color: "var(--dsw-alias-label-tertiary)",
		minWidth: 0,
		overflow: "hidden",
		textOverflow: "ellipsis",
		whiteSpace: "nowrap"
	},
	defaultStar: { color: "var(--dsw-alias-state-warn-label)" },
	accountBlock: { marginTop: 8 },
	accountRow: {
		display: "flex",
		marginBottom: 4
	},
	details: {
		color: "var(--dsw-alias-label-tertiary)",
		display: "grid",
		gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
		gap: "4px 16px",
		margin: 0
	},
	moreWindows: { marginTop: 8 },
	moreSummary: {
		cursor: "pointer",
		color: "var(--dsw-alias-label-secondary)",
		marginBottom: 8
	},
	dt: {
		minWidth: 0,
		margin: 0,
		overflowWrap: "anywhere"
	},
	dd: {
		minWidth: 0,
		margin: 0,
		color: "var(--dsw-alias-label-secondary)",
		fontVariantNumeric: "tabular-nums",
		textAlign: "right",
		overflowWrap: "anywhere"
	},
	reset: { color: "var(--dsw-alias-label-tertiary)" },
	bar: {
		gridColumn: "1 / -1",
		height: 4,
		borderRadius: 2,
		overflow: "hidden",
		background: "var(--dsw-alias-border-l2)",
		marginBottom: 2
	},
	barFill: {
		height: "100%",
		borderRadius: 2
	}
};

//#endregion
//#region src/client/fast-command.ts
/** Build the locale resolver used by the /fast command contribution. */
function fastCommandDescription(t) {
	return () => t();
}

//#endregion
//#region src/client/index.ts
/** Dictionary namespace owned by this plugin. */
const NS = "settings.subscriptions";
/**
* Required services (cordis fiber inject): `slots` carries the registration
* seat, `connection` the `/subscriptions-auth` RPC caller, and `locale` the copy
* dictionaries.
*/
const inject = [
	"slots",
	"connection",
	"locale"
];
/**
* Register the Models footer and the existing subscription chat tools.
* @param ctx - client root context.
*/
function apply(ctx) {
	ctx.effect(() => ctx.locale.register(NS, {
		zh: { ...zh, ...enhancedSettingsCopy.zh, ...remoteQuotaCopy.zh },
		en: { ...en, ...enhancedSettingsCopy.en, ...remoteQuotaCopy.en }
	}), "dsh-plugin-subscriptions: copy dictionaries");
	const connection = ctx.get("connection");
	const t = ctx.locale.bind(NS);
	const quotaState = installAgyClient(ctx);
	const remoteQuotaClient = installRemoteQuotaClient(ctx, connection);
	const composer = installComposerRefresh(ctx, connection, remoteQuotaClient);
	const agyT = ctx.locale.bind(agySection);
	registerAgyToolCards(ctx, react, loadAgyPrimitives(require));
	ctx.inject(["modelDirectories"], (scope) => registerAgyTeamMenu(scope, react.createElement));
	registerEnhancedModelsSettings(ctx, connection, t, SubscriptionsSection, quotaState);
	const toolviewInjected = () => ({ load: createImageLoader(connection.rpc) });
	ctx.slots.inject("tool.call.toolview", () => ctx.slots.register({
		name: "tool.call.toolview",
		key: "image_generate",
		locale: NS,
		inject: toolviewInjected
	}, ImageGenerateToolview));
	const videoToolviewInjected = () => ({ loadVideo: createVideoLoader(connection.rpc) });
	ctx.slots.inject("tool.call.toolview", () => ctx.slots.register({
		name: "tool.call.toolview",
		key: "video_generate",
		locale: NS,
		inject: videoToolviewInjected
	}, VideoGenerateToolview));
	ctx.slots.inject("conversation.input.right", () => ctx.slots.register({
		name: "conversation.input.right",
		id: "codex-speed",
		order: 0,
		locale: NS,
		inject: (sessionId) => ({
			sessionId, composer, remoteQuotaClient,
			hooks: { speedModel: composer.directory(sessionId) }
		})
	}, ComposerSpeed));
	ctx.slots.inject("conversation.composer.dock", () => ctx.slots.register({
		name: "conversation.composer.dock",
		id: "subscription-usage",
		order: 10,
		locale: NS,
		inject: (sessionId) => ({
			rpc: connection.rpc,
			composer,
			sessionId, agyT, quotaState, remoteQuotaClient,
			remote: ctx.get('remote'),
			hooks: { agyDockModel: composer.directory(sessionId) }
		})
	}, ComposerSubscriptionUsage));
	ctx.inject(["commandUi"], (scope) => {
		const command = scope.get("commandUi");
		scope.effect(() => command.register({
			name: "fast",
			description: fastCommandDescription(() => t("commandFast")),
			available: () => true,
			ui: {
				kind: "popupSelect",
				options: async (session) => {
					const { epoch } = composer.getSnapshot();
					const state = await createSpeedLoader(connection, session.sessionId, composer)();
					if (!state.visible) throw new Error(t("commandFastUnavailable"));
					const labelFor = (id) => id === "ultrafast" ? [t("speedUltrafast"), t("speedUltrafastDescription")]
						: id === "fast" ? [t("speedFast"), t("speedFastDescription")]
						: [t("speedStandard"), t("speedStandardDescription")];
					return (state.tiers ?? ["standard", "fast"]).map((id) => {
						const [label, detail] = labelFor(id);
						return { id, label, detail, active: id === state.tier, model: state.model, sessionId: session.sessionId, epoch };
					});
				},
				onSelect: async (option, session) => {
					if (option.epoch !== composer.getSnapshot().epoch || option.sessionId !== session.sessionId ||
						!await composer.setter(session.sessionId)(option.id, option.model)) throw new Error(t("commandFastUnavailable"));
					composer.changed(session.sessionId);
				}
			}
		}), "dsh-plugin-subscriptions: /fast contribution");
	});
}

//#endregion
exports.apply = apply;
exports.inject = inject;
// Local hooks replace two private UI exports removed in DSH 0.2.2.
function enhancedAnchoredPosition({ open, anchorRef, panelRef, gap = 8, margin = 12 }) {
  const [position, setPosition] = react.useState(null);
  react.useLayoutEffect(() => {
    if (!open) { setPosition(null); return; }
    const measure = () => {
      const anchor = anchorRef.current;
      const panel = panelRef.current;
      if (!anchor || !panel) return;
      const a = anchor.getBoundingClientRect();
      const p = panel.getBoundingClientRect();
      const left = Math.max(margin, Math.min(a.left, window.innerWidth - p.width - margin));
      const top = Math.max(margin, Math.min(a.top - p.height - gap, window.innerHeight - p.height - margin));
      setPosition(old => old?.left === left && old?.top === top ? old : { left, top, visibility: 'visible' });
    };
    measure();
    const resize = new ResizeObserver(measure);
    if (panelRef.current) resize.observe(panelRef.current);
    if (anchorRef.current) resize.observe(anchorRef.current);
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => { resize.disconnect(); window.removeEventListener('resize', measure); window.removeEventListener('scroll', measure, true); };
  }, [open, anchorRef, panelRef, gap, margin]);
  return position;
}

function enhancedDismissOutside(anchorRef, open, setOpen, panelRef) {
  react.useEffect(() => {
    if (!open) return;
    const dismiss = event => {
      if (!anchorRef.current?.contains(event.target) && !panelRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [open, anchorRef, panelRef, setOpen]);
}

// Local composer only. The directory is already kept up to date by DSH, including
// model selection, credentials, catalog replacement and connection generations.
const COMPOSER_CHECK_MS = 60_000;

// A slot can be injected before the optional resolver exists. Share one live
// binding per mounted session, re-resolving it on recovery or generation change.
function composerDirectories(models, owners, view) {
  const bindings = new Map();
  function resolve(id) {
    try { return models()?.directoryFor(id); }
    catch { return undefined; } // Its session scope may already have closed.
  }
  function bind(id) {
    const listeners = new Set();
    let directory, off, timer, pending, stopped = false;
    const eligible = () => !stopped && view.getSnapshot().active && remoteQuotaOwner(owners.getSnapshot(), id)?.isRemote === false;
    function schedule() {
      const model = directory?.store?.getSnapshot();
      if (!eligible() || pending || (model && !['idle', 'error', 'loading'].includes(model.status))) {
        clearTimeout(timer); timer = undefined;
      } else timer ??= setTimeout(retry, COMPOSER_CHECK_MS);
    }
    function changed() {
      schedule();
      for (const notify of listeners) notify();
    }
    function connect() {
      const next = resolve(id);
      if (directory?.store !== next?.store) {
        off?.();
        pending = undefined;
        directory = next;
        off = directory?.store?.subscribe?.(changed);
        changed();
      } else schedule();
    }
    async function retry() {
      timer = undefined;
      if (!eligible()) return;
      connect();
      if (!timer || !directory?.load) return;
      clearTimeout(timer); timer = undefined;
      const token = pending = {};
      try { await directory.load(); } catch { /* retry only after another quiet minute */ }
      if (pending !== token || stopped) return;
      pending = undefined;
      changed();
    }
    const offView = view.subscribe(connect), offOwner = owners.subscribe(connect);
    connect();
    return { listeners, read: () => directory?.store?.getSnapshot(), dispose() {
      stopped = true; clearTimeout(timer); off?.(); offView(); offOwner(); bindings.delete(id);
    } };
  }
  return {
    store: id => ({
      getSnapshot() { return bindings.has(id) ? bindings.get(id).read() : resolve(id)?.store?.getSnapshot(); },
      subscribe(fn) {
        if (!bindings.has(id)) bindings.set(id, bind(id));
        const entry = bindings.get(id);
        entry.listeners.add(fn);
        return () => { if (entry.listeners.delete(fn) && !entry.listeners.size) entry.dispose(); };
      },
    }),
    dispose() { for (const entry of bindings.values()) entry.dispose(); },
  };
}

function installComposerRefresh(ctx, connection, owners) {
  const listeners = new Set(), speeds = new Set();
  const models = () => ctx.get('modelDirectories');
  const view = { getSnapshot: () => snapshot, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  const directories = composerDirectories(models, owners, view);
  const online = () => !connection.generation || !!connection.generation.getSnapshot();
  const visible = () => document.visibilityState !== 'hidden';
  let disposed = false, epoch = 0;
  let snapshot = { epoch, active: visible() && online(), online: online() };
  function publish(reset = false) {
    if (disposed) return;
    if (reset) {
      const usage = cache(connection.rpc);
      usage.values.clear();
      usage.epoch = ++epoch;
    }
    snapshot = { epoch, active: visible() && online(), online: online() };
    for (const notify of listeners) notify();
  }
  const changed = id => {
    for (const watcher of speeds) if (watcher.sessionId === id) watcher.refresh();
  };
  ctx.on('command/executed', (id, name, result) => {
    if (name === 'speed' && result?.kind === 'success') changed(id);
  });
  if (!connection.generation) ctx.on('connection/reset', () => publish(true));
  ctx.effect(() => {
    const visibility = () => publish();
    document.addEventListener('visibilitychange', visibility);
    const offConnection = connection.generation?.subscribe(() => publish(true));
    // The Host replaces adapter handles on login, logout and default change.
    let queued = false;
    const offAdapters = ctx.get('remote')?.$on?.('llm/adapters-updated', () => {
      if (queued) return;
      queued = true;
      Promise.resolve().then(() => { queued = false; publish(true); });
    });
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', visibility);
      offConnection?.(); offAdapters?.();
      directories.dispose();
      for (const watcher of speeds) watcher.dispose();
      listeners.clear();
    };
  }, 'subscriptions-enhanced: composer refresh');

  function selection(id) {
    if (disposed || !visible() || !online() || remoteQuotaOwner(owners.getSnapshot(), id)?.isRemote !== false) return;
    const model = directories.store(id).getSnapshot();
    if (isComposerCodex(model)) return model.current;
  }
  function watchSpeed(sessionId, expected, update) {
    const load = createSpeedLoader(connection, sessionId, api);
    const started = epoch;
    let current, timer, stopped = false;
    const eligible = () => !stopped && epoch === started && selection(sessionId)?.model === expected;
    function refresh() {
      clearTimeout(timer);
      current?.abort();
      if (!eligible()) return;
      const request = current = new AbortController();
      // Retry even if an older transport ignores AbortSignal and never settles.
      function settle(delay) {
        if (current !== request) return;
        clearTimeout(timer);
        current = undefined;
        if (eligible()) timer = setTimeout(refresh, delay);
      }
      timer = setTimeout(() => { request.abort(); settle(10_000); }, 15_000);
      load(request.signal).then(value => {
        if (!request.signal.aborted && eligible()) update(value);
        settle(COMPOSER_CHECK_MS);
      }, () => {
        settle(10_000);
      });
    }
    const watcher = { sessionId, refresh, dispose() {
      stopped = true; clearTimeout(timer); current?.abort(); speeds.delete(watcher);
    } };
    speeds.add(watcher);
    refresh();
    return watcher;
  }
  const api = { ...view, directory: directories.store, selection, watchSpeed, changed,
    setter: id => createSpeedSetter(connection, id, api) };
  return api;
}

function isComposerCodex(model) {
  return model?.current?.provider === 'codex' && !!model.current.model && model.routable !== false
    && !model.pending && !['error', 'loading', 'idle'].includes(model.status);
}

function ComposerSpeed({ sessionId, composer, remoteQuotaClient, useSpeedModel, t }) {
  const model = useSpeedModel(readAgyDockModel);
  const view = react.useSyncExternalStore(composer.subscribe, composer.getSnapshot);
  const ownership = react.useSyncExternalStore(remoteQuotaClient.subscribe, remoteQuotaClient.getSnapshot);
  const owner = remoteQuotaOwner(ownership, sessionId);
  if (!view.active || owner?.isRemote !== false || !isComposerCodex(model)) return null;
  const key = JSON.stringify([sessionId, owner.hostId, view.epoch, model.current.model]);
  return react.createElement(SpeedSelect, { key, sessionId, composer, model, t });
}

// Inlined in the upstream client factory, sharing its React and locale bindings.
// Row geometry follows DSH 0.2.2-rc.3 ModelsSection (MIT; see LICENSE-DSH).
const enhancedModelsCss = `
.dsh-subscriptions-settings .dsh-enhanced-subscription-title {
  margin: 0;
  font-size: 16px;
  line-height: 24px;
  font-weight: 500;
}
.dsh-enhanced-subscription-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dsh-enhanced-subscription-row {
  border: 0.5px solid var(--dsw-alias-settings-card-stroke);
  background: var(--dsw-alias-settings-card-fill);
  border-radius: var(--dsw-radius-xl);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.dsh-enhanced-subscription-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.dsh-enhanced-subscription-identity {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.dsh-enhanced-subscription-name {
  font-size: 14px;
  line-height: 22px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh-subscriptions-settings .dsh-enhanced-subscription-state[role="status"] {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-subscriptions-settings .dsh-enhanced-subscription-state[role="status"][data-state="connected"] { color: var(--dsw-alias-state-success-primary); }
.dsh-subscriptions-settings .dsh-enhanced-subscription-state[role="status"][data-state="busy"] { color: var(--dsw-alias-state-warn-label); }
.dsh-enhanced-subscription-actions {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  margin-left: auto;
}
.dsh-enhanced-subscription-head .dsh-enhanced-subscription-actions button:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover-solid);
}
.dsh-enhanced-subscription-body {
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-module-platform);
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.dsh-enhanced-subscription-more {
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  line-height: 20px;
}
.dsh-enhanced-subscription-more > summary {
  cursor: pointer;
  user-select: none;
}
.dsh-enhanced-subscription-options { margin-top: 8px; }
.dsh-enhanced-subscription-add {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
/* Match DSH native ModelsSection .addButton pixel-for-pixel. */
.dsh-subscriptions-settings button.dsh-enhanced-subscription-add-trigger {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  height: 44px;
  min-height: 44px;
  padding: 0 14px;
  border: 1px dashed var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-lg);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 14px;
  line-height: 22px;
  font-weight: 400;
  cursor: pointer;
}
.dsh-subscriptions-settings button.dsh-enhanced-subscription-add-trigger:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}
/* Match DSH native ModelsSection .addCard when expanded. */
.dsh-enhanced-subscription-add-card {
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-module-platform);
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.dsh-enhanced-subscription-add-header {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.dsh-enhanced-subscription-add-title {
  font-size: 14px;
  line-height: 22px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh-enhanced-subscription-add-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.dsh-subscriptions-settings button.dsh-enhanced-subscription-cancel {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 36px;
  min-height: 36px;
  padding: 0 14px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 14px;
  line-height: 22px;
  cursor: pointer;
}
.dsh-subscriptions-settings button.dsh-enhanced-subscription-cancel:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover-solid);
}
.dsh-enhanced-subscription-notice:empty { position: absolute; }
`;

function enhancedPlusIcon() {
  return react.createElement('svg', {
    width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', 'aria-hidden': true,
  }, react.createElement('path', { d: 'M8 3.25v9.5M3.25 8h9.5' }));
}

function EnhancedSubscriptionRow({ id, name, status, open, titleId, busy, starting, unavailable, error, t, toggle, connect, cancel, retry, children }) {
  const h = react.createElement;
  const title = status?.displayName || name;
  const connected = hasEnhancedAccounts(status);
  const known = status !== undefined && !unavailable;
  const state = busy || starting ? 'busy' : connected && known ? 'connected' : 'idle';
  return h('li', { id: `${titleId}-row`, tabIndex: -1, className: 'dsh-enhanced-subscription-row', 'data-subscription-provider': id, 'aria-labelledby': titleId },
    h('div', { className: 'dsh-enhanced-subscription-head' },
      h('div', { className: 'dsh-enhanced-subscription-identity' },
        h('span', { id: titleId, className: 'dsh-enhanced-subscription-name' }, title),
        title !== name && h('small', null, name),
        h('span', { role: 'status', className: 'dsh-enhanced-subscription-state', 'data-state': state },
          (starting || busy || known) && h('span', { 'aria-hidden': true, style: { ...styles$5.dot,
            background: starting || busy ? 'var(--dsw-alias-state-warn-label)' : dotColor(status) } }),
          starting ? t('enhancedStarting') : busy ? t('loginInProgress') : unavailable ? t('enhancedStatusUnavailable') : statusText(t, status))),
      h('div', { className: 'dsh-enhanced-subscription-actions' },
        busy && h('button', { type: 'button', onClick: cancel,
          'aria-label': t('enhancedCancelLabel', { name: title }) }, t('cancel')),
        known && !busy && !connected && h('button', { type: 'button', onClick: connect, disabled: starting,
          'aria-label': t('enhancedLoginLabel', { name: title }) }, t(starting ? 'enhancedStarting' : 'login')),
        retry && h('button', { type: 'button', onClick: retry }, t('modelDefaultsRetry')),
        known && !busy && !starting && h('button', { id: `${titleId}-manage`, type: 'button', onClick: toggle, 'aria-expanded': open,
          ...(open ? { 'aria-controls': `${titleId}-body` } : {}),
          'aria-label': t(open ? 'enhancedCollapseLabel' : 'enhancedManageLabel', { name: title }) },
        t(open ? 'enhancedCollapse' : 'enhancedManage')))),
    error && h('p', { role: 'alert', style: { ...styles$5.errorLine, overflowWrap: 'anywhere' } }, error),
    open && h('div', { id: `${titleId}-body`, className: 'dsh-enhanced-subscription-body' }, children));
}

function hasEnhancedAccounts(status) {
  return (status?.accounts?.length ?? 0) > 0;
}

// A read failure is not a logout. Keep the last confirmed account count and
// busy state until we can read that service again, while showing the error.
function mergeEnhancedStatuses(previous, incoming) {
  return Object.fromEntries(Object.entries(incoming).map(([id, status]) => {
    if (!status.statusUnavailable) return [id, status];
    const prior = previous[id];
    return [id, {
      ...status,
      accounts: prior?.accounts ?? [],
      busy: prior?.busy === true,
      lastStatusKnown: prior !== undefined && (!prior.statusUnavailable || prior.lastStatusKnown === true),
    }];
  }));
}

function enhancedProviderGroups(providers, statuses, attempts) {
  const connected = [];
  const available = [];
  const pending = [];
  for (const provider of providers) {
    const status = statuses[provider.id];
    if (hasEnhancedAccounts(status)) connected.push(provider);
    else {
      available.push(provider);
      if (attempts[provider.id] || status?.busy) pending.push(provider);
    }
  }
  return { connected, available, pending };
}

function enhancedProviderMoves(providers, previous, current) {
  return providers.flatMap(provider => {
    const before = previous[provider.id];
    const after = current[provider.id];
    if (!before || (before.statusUnavailable && !before.lastStatusKnown) || !after || after.statusUnavailable) return [];
    const connected = hasEnhancedAccounts(after);
    return connected === hasEnhancedAccounts(before) ? [] : [{ ...provider, connected }];
  });
}

function EnhancedSubscriptionGroups({ id, t, statuses, attempts, errors, render, extraConnected = [], extraAvailable = [] }) {
  const h = react.createElement;
  const { connected, available, pending } = enhancedProviderGroups(PROVIDERS, statuses, attempts);
  const [addOpen, setAddOpen] = react.useState();
  const [notice, setNotice] = react.useState([]);
  const addButton = react.useRef(null);
  const focused = react.useRef();
  const previous = react.useRef({});
  const hasPending = pending.length > 0;
  const expanded = addOpen ?? hasPending;
  react.useEffect(() => {
    if (hasPending) setAddOpen(open => open ?? true);
  }, [hasPending]);
  react.useLayoutEffect(() => {
    const moves = enhancedProviderMoves(PROVIDERS, previous.current, statuses);
    previous.current = statuses;
    if (!moves.length) return;
    setNotice(moves);
    const last = focused.current;
    const moved = last && moves.find(provider => provider.id === last.id);
    if (!moved || last.element.isConnected) return;
    focused.current = undefined;
    const doc = last.element.ownerDocument;
    if (doc.activeElement !== doc.body || !doc.hasFocus()) return;
    const titleId = `${id}-${moved.id}`;
    const target = moved.connected
      ? doc.getElementById(`${titleId}-manage`) ?? doc.getElementById(`${titleId}-row`)
      : addButton.current;
    target?.focus();
  }, [id, statuses]);
  const nameOf = provider => statuses[provider.id]?.displayName || provider.name;
  const attention = available.filter(({ id }) => !attempts[id] && !statuses[id]?.busy && (errors[id] || statuses[id]?.detail));
  const description = `${id}-add-hint`;
  const connectedItems = [...connected.map(render), ...extraConnected];
  const availableItems = [...available.map(render), ...extraAvailable];
  return h('div', {
    className: 'dsh-enhanced-subscription-add',
    onFocus: event => {
      const row = event.target.closest('[data-subscription-provider]');
      focused.current = row ? { id: row.dataset.subscriptionProvider, element: event.target } : undefined;
    },
    onBlur: () => { focused.current = undefined; },
  },
  connectedItems.length > 0 && h('ul', { className: 'dsh-enhanced-subscription-list' }, connectedItems),
  h('p', { role: 'status', className: 'dsh-enhanced-subscription-notice', style: styles$5.statusLine },
    notice.map(provider => t(provider.connected ? 'enhancedSubscriptionAdded' : 'enhancedSubscriptionRemoved', { name: nameOf(provider) })).join(' ')),
  !expanded && h('button', {
    type: 'button',
    ref: addButton,
    className: 'dsh-enhanced-subscription-add-trigger',
    onClick: () => setAddOpen(true),
    'aria-expanded': false,
    'aria-controls': `${id}-add-list`,
    'aria-describedby': description,
  }, enhancedPlusIcon(), t('enhancedAddSubscriptions')),
  h('p', { id: description, role: 'status', className: 'dsh-enhanced-subscription-notice', style: styles$5.statusLine },
    !expanded && (hasPending ? t('enhancedAddPending', { names: pending.map(nameOf).join(', ') })
      : attention.length ? t('enhancedAddAttention', { names: attention.map(nameOf).join(', ') }) : '')),
  expanded && h('div', { id: `${id}-add-list`, className: 'dsh-enhanced-subscription-add-card' },
    h('div', { className: 'dsh-enhanced-subscription-add-header' },
      h('span', { className: 'dsh-enhanced-subscription-add-title' }, t('enhancedAddSubscriptions'))),
    availableItems.length > 0
      ? h('ul', { className: 'dsh-enhanced-subscription-list' }, availableItems)
      : h('p', { style: styles$5.statusLine }, t('enhancedAllConnected')),
    h('div', { className: 'dsh-enhanced-subscription-add-footer' },
      h('button', {
        type: 'button',
        className: 'dsh-enhanced-subscription-cancel',
        onClick: () => setAddOpen(false),
      }, t('cancel')))));
}

function registerEnhancedModelsSettings(ctx, connection, t, component, quotaState) {
  const loginState = createEnhancedLoginState();
  const agyT = ctx.locale?.bind ? ctx.locale.bind('subscriptions-enhanced-gemini') : void 0;
  ctx.on('connection/reset', loginState.clear);
  ctx.effect(() => loginState.clear, 'subscriptions-enhanced: pending authorization cleanup');
  const subscribeModelCatalog = (provider, notify) => ctx.get('remote')?.$on?.('llm/models-updated', changed => {
    if (changed === provider) notify();
  });
  return ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
    name: 'settings.models.footer',
    id: 'subscriptions-enhanced-accounts',
    order: 10,
    inject: () => ({ rpc: connection.rpc, remote: ctx.get('remote'), t, ...(agyT ? { agyT } : {}), loginState, quotaState, subscribeModelCatalog }),
  }, component));
}

function hasEnhancedLoginPending(statuses, attempts) {
  return Object.values(statuses).some(status => status?.busy === true)
    || Object.values(attempts).some(attempt => !attempt.starting);
}

function startEnhancedStatusPolling(refresh, interval) {
  let active = true;
  let timer = setTimeout(tick, interval);
  async function tick() {
    try { await refresh(); }
    finally { if (active) timer = setTimeout(tick, interval); }
  }
  return () => {
    active = false;
    clearTimeout(timer);
  };
}

// Only the pending challenge survives leaving Models. Nothing is written to
// browser storage; a settled, expired, or disconnected challenge is dropped.
function createEnhancedLoginState(ttlMs = 15 * 60_000) {
  const listeners = new Set();
  const timers = new Map();
  let snapshot = {};
  function publish(next) {
    snapshot = next;
    for (const listener of listeners) listener();
  }
  function finish(attempt) {
    if (snapshot[attempt.provider] !== attempt) return;
    clearTimeout(timers.get(attempt.provider));
    timers.delete(attempt.provider);
    const next = { ...snapshot };
    delete next[attempt.provider];
    publish(next);
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    begin(provider) {
      if (snapshot[provider]) return;
      const attempt = { provider, starting: true };
      publish({ ...snapshot, [provider]: attempt });
      return attempt;
    },
    ready(attempt, { authorizeUrl, userCode }) {
      if (snapshot[attempt.provider] !== attempt) return false;
      const challenge = {
        provider: attempt.provider,
        ...(userCode ? { deviceCode: { userCode, verificationUrl: authorizeUrl } } : { authorizeUrl }),
      };
      timers.set(attempt.provider, setTimeout(() => finish(challenge), ttlMs));
      publish({ ...snapshot, [attempt.provider]: challenge });
      return true;
    },
    reconcile(providers, observed) {
      for (const attempt of Object.values(observed)) {
        const status = providers[attempt.provider];
        if (!attempt.starting && status?.busy === false && !status.statusUnavailable) finish(attempt);
      }
    },
    finish,
    clear() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      if (Object.keys(snapshot).length) publish({});
    },
  };
}

// An invalidation is a hint to re-read, not a reason to force discovery or
// replace an in-progress edit. Keep a single read and a single trailing hint.
function createEnhancedModelCatalogReader({ read, apply, setBusy, setError, isSaving }) {
  let disposed = false;
  let dirty = false;
  let running = false;
  let queued = false;
  let invalidated = false;
  let interactive;
  let foreground = false;
  let readGeneration = 0;
  let shownError;
  const ready = () => !disposed && !dirty && !isSaving();
  function schedule() {
    if (queued || running || !ready() || (interactive === undefined && !invalidated)) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!ready() || (interactive === undefined && !invalidated)) return;
      void run();
    });
  }
  async function run() {
    const requested = interactive;
    const direct = requested !== undefined;
    const generation = readGeneration;
    interactive = undefined;
    invalidated = false;
    running = true;
    foreground = direct;
    if (direct) {
      shownError = undefined;
      setError('');
    }
    try {
      const data = await read(requested === true);
      if (generation !== readGeneration || !ready() || interactive !== undefined) return;
      apply(data);
      if (shownError === 'initial') {
        shownError = undefined;
        setError('');
      }
    } catch (error) {
      // Pushed reads can return cached models. Only an explicit refresh may
      // dismiss an explicit refresh failure; silent reads don't add errors.
      if (direct && generation === readGeneration && ready() && interactive === undefined) {
        shownError = requested ? 'manual' : 'initial';
        setError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      running = foreground = false;
      if (!disposed && direct && interactive === undefined) setBusy(false);
      schedule();
    }
  }
  function discardPending() {
    readGeneration++;
    invalidated = false;
  }
  return {
    load(force = false) {
      if (!ready() || foreground || interactive !== undefined) return;
      interactive = force;
      setBusy(true);
      schedule();
    },
    notify() {
      if (!ready()) return;
      invalidated = true;
      schedule();
    },
    markDirty() { dirty = true; discardPending(); },
    pauseForSave: discardPending,
    dispose() { disposed = true; discardPending(); },
  };
}

// ProviderSettingsStore gives exclusions priority even when an older settings
// document carries both lists. Only an absent allowlist follows discovery.
function enhancedModelIsVisible({ visibleModels, hiddenModels }, id) {
  return !hiddenModels?.includes(id) && (visibleModels === undefined || visibleModels.includes(id));
}

function enhancedSavedModelIds(...snapshots) {
  return [...new Set(snapshots.flatMap(({ visibleModels, hiddenModels, modelDisplayNames, subagentSpeeds }) => [
    ...visibleModels ?? [], ...hiddenModels ?? [], ...Object.keys(modelDisplayNames ?? {}), ...Object.keys(subagentSpeeds ?? {}),
  ]))];
}

function updateEnhancedModelExclusions(draft, hidden) {
  const { hiddenModels: _previous, ...rest } = draft;
  return hidden.size ? { ...rest, hiddenModels: [...hidden] } : rest;
}

function editEnhancedModelVisibility(draft, id, checked) {
  if (draft.visibleModels === undefined) return setEnhancedModelSelection(draft, [id], checked);
  if (checked) return setEnhancedModelSelection(draft, [id], true);
  return { ...draft, visibleModels: draft.visibleModels.filter(model => model !== id) };
}

function setEnhancedModelSelection(draft, discovered, checked) {
  if (!checked && draft.visibleModels !== undefined) return { ...draft, visibleModels: [] };
  const hidden = new Set(draft.hiddenModels);
  for (const id of discovered) {
    if (checked) hidden.delete(id);
    else hidden.add(id);
  }
  const next = draft.visibleModels === undefined ? draft : {
    ...draft, visibleModels: [...new Set([...draft.visibleModels, ...discovered])],
  };
  return updateEnhancedModelExclusions(next, hidden);
}

function setEnhancedAutomaticModels(draft, automatic, known, saved) {
  if (automatic === (draft.visibleModels === undefined)) return draft;
  const ids = [...new Set([...known, ...saved])];
  if (!automatic) return { ...draft, visibleModels: ids.filter(id => enhancedModelIsVisible(draft, id)) };
  // Opting into future models must not also tick today's unchecked rows.
  const hidden = new Set(draft.hiddenModels);
  for (const id of ids) if (!enhancedModelIsVisible(draft, id)) hidden.add(id);
  const { visibleModels: _manual, ...rest } = draft;
  return updateEnhancedModelExclusions(rest, hidden);
}

const enhancedSettingsCopy = {
  en: {
    enhancedAccountsTitle: 'Subscription accounts',
    enhancedAddSubscriptions: 'Add subscription account',
    enhancedAddPending: 'Sign-in in progress: {names}',
    enhancedAddAttention: 'Check sign-in or status for {names}.',
    enhancedAllConnected: 'All subscription services are connected. Use Manage to add another account.',
    enhancedSubscriptionAdded: '{name} is now in your connected subscriptions.',
    enhancedSubscriptionRemoved: '{name} is back under Add subscription account.',
    enhancedOptions: 'Subscription options',
    enhancedManage: 'Manage',
    enhancedCollapse: 'Collapse',
    enhancedManageLabel: 'Manage {name}',
    enhancedCollapseLabel: 'Collapse {name}',
    enhancedLoginLabel: 'Log in to {name}',
    enhancedCancelLabel: 'Cancel {name} sign-in',
    enhancedAccountSettings: 'Account and models',
    modelsAutomatic: 'Show new models automatically',
    enhancedModelsSelectCurrent: 'Select all available models',
    enhancedModelsClearCurrent: 'Clear available models',
    enhancedOpenAuthorization: 'Open authorization page',
    enhancedDeviceRestart: 'This page has no verification code for the current attempt. Cancel and start again to get a code.',
    enhancedStarting: 'Starting sign-in…',
    enhancedStatusUnavailable: 'Status unavailable',
    enhancedStatusError: 'Could not load subscription status: {message}',
  },
  zh: {
    enhancedAccountsTitle: '订阅账号',
    enhancedAddSubscriptions: '添加订阅账号',
    enhancedAddPending: '正在登录：{names}',
    enhancedAddAttention: '请查看以下服务的登录或连接状态：{names}',
    enhancedAllConnected: '所有订阅服务均已连接。点对应服务的「管理」可以再加一个账号。',
    enhancedSubscriptionAdded: '{name} 已连接，可在上方管理。',
    enhancedSubscriptionRemoved: '{name} 已移回「添加订阅账号」。',
    enhancedOptions: '订阅选项',
    enhancedManage: '管理',
    enhancedCollapse: '收起',
    enhancedManageLabel: '管理 {name}',
    enhancedCollapseLabel: '收起 {name}',
    enhancedLoginLabel: '登录 {name}',
    enhancedCancelLabel: '取消 {name} 登录',
    enhancedAccountSettings: '账号和模型设置',
    modelsAutomatic: '自动显示新模型',
    enhancedModelsSelectCurrent: '全选当前可用模型',
    enhancedModelsClearCurrent: '清空当前可用模型',
    enhancedOpenAuthorization: '打开授权页面',
    enhancedDeviceRestart: '当前页面没有这次登录的验证码。请取消后重新登录以获取验证码。',
    enhancedStarting: '正在发起登录…',
    enhancedStatusUnavailable: '状态加载失败',
    enhancedStatusError: '无法读取订阅状态：{message}',
  },
};

// Decorative inline glyphs so the copied Client does not need Host UI modules.
function enhancedSparkleIcon({ size = 16 } = {}) {
  return react.createElement('svg', { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': true },
    react.createElement('path', { fill: 'currentColor', d: 'M8 1c.8 4 2.2 5.4 6.2 6.2-4 .8-5.4 2.2-6.2 6.2-.8-4-2.2-5.4-6.2-6.2C5.8 6.4 7.2 5 8 1Zm5.5 10.5.6 1.8 1.9.7-1.9.6-.6 1.9-.7-1.9-1.8-.6 1.8-.7.7-1.8Z' }));
}

function enhancedUsageIcon() {
  return react.createElement('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', 'aria-hidden': true },
  react.createElement('path', { d: 'M2.3 13.5h11.4M4 11V8m4 3V3m4 8V5.5' }));
}

const agySection = 'subscriptions-enhanced-gemini';
const agyCopy = {
  zh: {
    title: 'Google Antigravity',
    loading: '正在检查本机 Google 订阅…',
    loadingShort: '检查中…',
    ready: '已连接。在聊天模型菜单中选择 Google Antigravity 下的模型。',
    readyWithCount: '已连接（{count} 个模型）。在聊天模型菜单中选择 Google Antigravity 下的模型。',
    readyShort: '已连接',
    'signed-out': '未登录。点「登录」会由 Google 官方 Antigravity CLI 拉起浏览器授权（DSH 不接触凭据）。',
    'signed-outShort': '未登录',
    'missing-cli': '未找到可用的 agy.exe，请安装官方 CLI 或检查安装路径。',
    'missing-cliShort': '未安装 CLI',
    unavailable: '无法连接 Google Antigravity，请检查本机代理后重试。',
    unavailableShort: '连接失败',
    retry: '重新检查',
    quotaSectionTitle: '订阅额度',
    refreshQuota: '刷新额度',
    openingQuota: '正在查询额度…',
    quotaUpdated: '额度已更新',
    quotaFailed: '暂时查不到 Google 额度，请检查官方 CLI 登录和网络代理后重试。',
    quotaStale: '刷新失败，下面是上次查到的额度。',
    quotaGemini: 'Gemini 模型',
    quotaClaudeGpt: 'Claude / GPT 模型',
    quotaWeekly: '周额度',
    quotaFiveHour: '5 小时额度',
    quotaRemaining: '剩余 {percent}%',
    quotaToday: '今天 {time}',
    quotaReset: '{time} 重置',
    quotaResetUnknown: '重置时间未知',
    quotaCredits: 'G1 积分余额',
    quotaFetched: '{time} 更新',
    quotaResetPassed: '重置时间已过，请刷新',
    quotaUpgrade: '查看升级选项',
    dockOpen: '点击查看用量',
    dockRefresh: '刷新',
    dockFiveHour: '5h 剩 {percent}%',
    dockWeekly: '每周剩 {percent}%',
    dockCredits: '剩余 credits: {count}',
    dockFetched: '获取时间：{time}',
    dockExpired: '{cycle}待刷新',
    dockStale: '上次结果',
    dockQuotaWeekly: '每周额度',
    login: '登录',
    loggingInShort: '登录中…',
    loggingInDetail: '正在通过 Google 官方 Antigravity CLI 发起登录，请在浏览器完成授权；完成后会自动连接。',
    logout: '退出登录',
    loggingOutShort: '退出中…',
    logoutConfirm: '确定退出 Google Antigravity 登录吗？这会同时退出本机官方 agy / Antigravity 的登录态。',
    cancel: '取消',
    authFailed: '操作未完成，请重试。',
    scheduleLabel: '允许定时任务触发 Antigravity 会话',
    scheduleHint: '仅放行本机 DSH 定时任务。',
    scheduleSaveFailed: '无法保存定时执行设置。',
    goalLabel: '允许目标模式（/goal）自动续跑',
    goalHint: '放行本机 DSH /goal 续跑，仍拦截 webhook。',
    goalSaveFailed: '无法保存目标续跑设置。',
  },
  en: {
    title: 'Google Antigravity',
    loading: 'Checking your local Google subscription…',
    loadingShort: 'Checking…',
    ready: 'Connected. Choose a model under Google Antigravity in the chat model menu.',
    readyWithCount: 'Connected ({count} available models). Choose a model under Google Antigravity in the chat model menu.',
    readyShort: 'Connected',
    'signed-out': 'Not signed in. Click Log in to launch Google’s official Antigravity CLI browser sign-in (DSH never reads credentials).',
    'signed-outShort': 'Not signed in',
    'missing-cli': 'No usable agy.exe was found. Install the official CLI or check its path.',
    'missing-cliShort': 'CLI not found',
    unavailable: 'Could not connect to Google Antigravity. Check your local proxy and try again.',
    unavailableShort: 'Unavailable',
    retry: 'Check again',
    quotaSectionTitle: 'Subscription quota',
    refreshQuota: 'Refresh quota',
    openingQuota: 'Checking quota…',
    quotaUpdated: 'Quota updated',
    quotaFailed: 'Could not check Google quota. Check CLI sign-in and proxy settings, then retry.',
    quotaStale: 'Refresh failed. Showing the last successful check.',
    quotaGemini: 'Gemini models',
    quotaClaudeGpt: 'Claude / GPT models',
    quotaWeekly: 'Weekly quota',
    quotaFiveHour: '5-hour quota',
    quotaRemaining: '{percent}% remaining',
    quotaToday: 'today at {time}',
    quotaReset: 'Resets {time}',
    quotaResetUnknown: 'Reset time unknown',
    quotaCredits: 'G1 Credits balance',
    quotaFetched: 'Updated {time}',
    quotaResetPassed: 'Reset time passed; refresh to check',
    quotaUpgrade: 'See upgrade options',
    dockOpen: 'Check usage',
    dockRefresh: 'Refresh',
    dockFiveHour: '5h: {percent}% left',
    dockWeekly: 'Weekly: {percent}% left',
    dockCredits: 'Remaining credits: {count}',
    dockFetched: 'Fetched at: {time}',
    dockExpired: '{cycle}: refresh to check',
    dockStale: 'Last result',
    dockQuotaWeekly: 'Weekly quota',
    login: 'Log in',
    loggingInShort: 'Signing in…',
    loggingInDetail: 'Signing in via Google’s official Antigravity CLI. Complete authorization in your browser to connect.',
    logout: 'Log out',
    loggingOutShort: 'Signing out…',
    logoutConfirm: 'Log out of Google Antigravity? This also signs out the official local agy / Antigravity CLI session.',
    cancel: 'Cancel',
    authFailed: 'Operation did not complete. Please try again.',
    scheduleLabel: 'Allow scheduled tasks to trigger Antigravity sessions',
    scheduleHint: 'Only local DSH scheduled tasks.',
    scheduleSaveFailed: 'Could not save the schedule setting.',
    goalLabel: 'Allow automatic goal continuation (/goal)',
    goalHint: 'Allow local DSH /goal rounds; webhooks stay blocked.',
    goalSaveFailed: 'Could not save the goal continuation setting.',
  },
};

function installAgyClient(ctx) {
  const quotaState = createAgyQuotaState(agySection);
  ctx.effect(() => ctx.locale.register(agySection, agyCopy), 'Antigravity status texts');
  ctx.on('connection/reset', quotaState.clear);
  ctx.effect(() => quotaState.clear, 'Antigravity quota cleanup');
  return quotaState;
}

function fallbackAgyTranslate(key, params) {
  return (agyCopy.en[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? ''));
}

function normalizeAgyResult(result) {
  const status = result?.value?.status;
  const modelCount = typeof result?.value?.modelCount === 'number' ? result.value.modelCount : 0;
  const valid = result?.ok === true && ['ready', 'signed-out', 'missing-cli', 'unavailable'].includes(status);
  return valid ? { status, modelCount } : { status: 'unavailable', modelCount: 0 };
}

function useEnhancedGoogleStatus(rpc, quotaState, remote) {
  const [state, setState] = react.useState();
  const [busy, setBusy] = react.useState();
  const [error, setError] = react.useState();
  const quota = react.useSyncExternalStore(quotaState.subscribe, quotaState.getSnapshot);
  const actionAbort = react.useRef(null);
  const statusAbort = react.useRef(null);
  const readStatus = react.useCallback((action = 'status') => {
    if (!rpc || actionAbort.current) return;
    statusAbort.current?.abort();
    const controller = new AbortController();
    statusAbort.current = controller;
    const { signal } = controller;
    Promise.resolve().then(() => {
      if (!signal.aborted) return rpc.call('/api', agySection, { action }, signal);
    }).then(result => {
      if (signal.aborted) return;
      const next = normalizeAgyResult(result);
      if (next.status === 'signed-out' || next.status === 'missing-cli') quotaState.clear();
      setState(next);
    }, () => {
      if (!signal.aborted) setState({ status: 'unavailable', modelCount: 0 });
    });
  }, [rpc, quotaState]);

  react.useEffect(() => {
    if (!rpc) return;
    const off = remote?.$on?.('llm/models-updated', provider => {
      if (provider === 'antigravity') readStatus();
    });
    readStatus();
    return () => { off?.(); statusAbort.current?.abort(); };
  }, [rpc, remote, readStatus]);

  react.useEffect(() => () => {
    actionAbort.current?.abort();
    actionAbort.current = null;
  }, []);

  const recheck = react.useCallback(() => {
    setError(undefined);
    setState(undefined);
    readStatus('inspect');
  }, [readStatus]);

  const runAction = react.useCallback(async (action) => {
    if (!rpc || actionAbort.current) return;
    const controller = new AbortController();
    statusAbort.current?.abort();
    actionAbort.current = controller;
    setBusy(action);
    setError(undefined);
    try {
      const result = await rpc.call('/api', agySection, { action }, controller.signal);
      if (controller.signal.aborted) return;
      if (result?.ok === true) {
        quotaState.clear();
        setState(normalizeAgyResult(result));
      } else {
        setError(result?.error?.message || true);
      }
    } catch (err) {
      if (!controller.signal.aborted) setError((err instanceof Error && err.message) || true);
    } finally {
      if (actionAbort.current === controller) {
        actionAbort.current = null;
        setBusy(undefined);
      }
    }
  }, [rpc, quotaState]);

  const cancelAuth = react.useCallback(() => {
    actionAbort.current?.abort();
    actionAbort.current = null;
    setBusy(undefined);
  }, []);

  const checkQuota = react.useCallback(force => {
    if (!actionAbort.current) void quotaState.query(rpc, { force, maxAgeMs: AGY_QUOTA_VIEW_MAX_AGE_MS });
  }, [rpc, quotaState]);

  return {
    status: state?.status,
    modelCount: state?.modelCount ?? 0,
    checking: state === undefined,
    connected: state?.status === 'ready',
    busy: busy ?? (quota.busy ? 'quota' : undefined),
    error,
    quota: quota.quota,
    quotaFailed: quota.failed,
    recheck,
    login: () => runAction('login'),
    logout: () => runAction('logout'),
    checkQuota,
    cancelAuth,
  };
}

const agyQuotaCss = `
.dsh-agy-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.dsh-agy-hero {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 14px;
  padding: 0 2px;
}
.dsh-agy-hero-text {
  margin: 0;
  flex: 1 1 240px;
  font-size: 12px;
  line-height: 1.55;
  color: var(--dsw-alias-label-secondary);
}
.dsh-agy-hero-text[role="alert"] {
  color: var(--dsw-alias-state-error-primary, #b42318);
}
.dsh-agy-hero-actions {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}
.dsh-subscriptions-settings button.dsh-agy-btn-danger:hover:not(:disabled) {
  border-color: var(--dsw-alias-state-error-primary, #b42318);
  color: var(--dsw-alias-state-error-primary, #b42318);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #b42318) 8%, transparent);
}
.dsh-agy-card {
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2));
  border-radius: var(--dsw-radius-lg, 12px);
  background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2));
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.dsh-agy-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
}
.dsh-agy-card-head:not(:last-child) {
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  padding-bottom: 10px;
}
.dsh-agy-card-head-main {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
  min-width: 0;
}
.dsh-agy-card-title {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh-subscriptions-settings .dsh-agy-quota-feedback {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
}
.dsh-subscriptions-settings .dsh-agy-quota-feedback:empty {
  display: none;
}
.dsh-subscriptions-settings button.dsh-agy-refresh-btn {
  min-height: 26px;
  padding: 0 10px;
  font-size: 12px;
  line-height: 18px;
  border-radius: var(--dsw-radius-sm, 6px);
}
.dsh-subscriptions-settings button.dsh-agy-refresh-btn[aria-disabled="true"] {
  opacity: 0.42;
  cursor: default;
}
.dsh-agy-switches {
  padding: 2px 14px;
  gap: 0;
}
.dsh-agy-switch-item {
  padding: 10px 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dsh-agy-switch-item + .dsh-agy-switch-item {
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh-subscriptions-settings label.dsh-agy-switch-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  width: 100%;
  font-size: 13px;
  line-height: 20px;
  cursor: pointer;
}
.dsh-agy-switch-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dsh-agy-switch-title {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh-subscriptions-settings .dsh-agy-switch-hint {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-subscriptions-settings input[type="checkbox"].dsh-agy-switch {
  appearance: none;
  -webkit-appearance: none;
  position: relative;
  flex: 0 0 auto;
  width: 34px;
  height: 20px;
  margin: 0;
  border: 0;
  border-radius: 999px;
  background: var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.35));
  transition: background-color 180ms ease;
  cursor: inherit;
}
.dsh-subscriptions-settings input[type="checkbox"].dsh-agy-switch::after {
  content: '';
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.22);
  transition: transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1);
}
.dsh-subscriptions-settings input[type="checkbox"].dsh-agy-switch:checked {
  background: var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary, #2563eb));
}
.dsh-subscriptions-settings input[type="checkbox"].dsh-agy-switch:checked::after {
  transform: translateX(14px);
}
.dsh-agy-quota, .dsh-agy-quota-group { display: grid; gap: 8px; min-width: 0; }
.dsh-agy-quota { gap: 12px; }
.dsh-agy-quota-group + .dsh-agy-quota-group {
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  padding-top: 12px;
}
.dsh-agy-quota-heading {
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dsh-agy-quota-window { display: grid; gap: 5px; }
.dsh-agy-quota-line, .dsh-agy-quota-footer {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: baseline;
  gap: 4px 12px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-agy-quota-summary {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0;
  margin-inline-start: auto;
  text-align: right;
}
.dsh-agy-quota-percent {
  font-size: 12px;
  line-height: 18px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.dsh-agy-quota-sep {
  margin: 0 5px;
  color: var(--dsw-alias-label-tertiary);
}
.dsh-agy-quota-summary small, .dsh-agy-quota-footer small {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}
.dsh-agy-quota-track {
  height: 6px;
  border-radius: 999px;
  overflow: hidden;
  background: var(--dsw-alias-border-l2);
}
.dsh-agy-quota-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 240ms ease;
}
.dsh-agy-quota-footer {
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  padding-top: 10px;
  align-items: center;
}
.dsh-agy-quota-credits {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  color: var(--dsw-alias-label-secondary);
  font-weight: 500;
}
.dsh-agy-quota-upgrade {
  margin-inline-start: 8px;
  color: var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary, inherit));
  text-decoration: none;
  font-weight: 500;
}
.dsh-agy-quota-upgrade:hover {
  text-decoration: underline;
}
`;

function agyQuotaTime(value, today, t, reset = false) {
  const date = new Date(value);
  const pad = n => String(n).padStart(2, '0');
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.toDateString() !== today.toDateString()) return `${date.getMonth() + 1}/${date.getDate()} ${time}`;
  return reset ? t('quotaToday', { time }) : time;
}

function agyQuotaCycle(label) {
  return /\bweekly limit(?: remaining)?$/iu.test(label) ? 'weekly'
    : /\b(?:five hour|5-hour) limit(?: remaining)?$/iu.test(label) ? 'fiveHour' : undefined;
}

function agyQuotaGroup(group) {
  return /^gemini(?: models)?$/i.test(group) ? 'quotaGemini'
    : /^claude and gpt models$/i.test(group) ? 'quotaClaudeGpt' : group;
}

function AgyQuotaWindows({ quota, t, today, dock = false }) {
  const h = react.createElement;
  const groups = new Map();
  for (const row of quota.windows) {
    const key = agyQuotaGroup(row.group);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const ordered = [...groups].sort(([a], [b]) => Number(b === 'quotaGemini') - Number(a === 'quotaGemini'));
  return h('div', { className: 'dsh-agy-quota' },
    ...ordered.map(([group, rows]) => {
      const heading = group === 'quotaGemini' || group === 'quotaClaudeGpt' ? t(group) : group;
      const priority = row => agyQuotaCycle(row.label) === 'fiveHour' ? 0 : agyQuotaCycle(row.label) === 'weekly' ? 1 : 2;
      const visibleRows = dock ? [...rows].sort((a, b) => priority(a) - priority(b)) : rows;
      return h('div', { key: group, className: 'dsh-agy-quota-group', role: 'group', 'aria-label': heading },
        h('div', { className: 'dsh-agy-quota-heading' }, heading),
        ...visibleRows.map(({ label, remainingPercent, resetAt }) => {
          const kind = agyQuotaCycle(label);
          const cycle = kind === 'weekly' ? t(dock ? 'dockQuotaWeekly' : 'quotaWeekly') : kind === 'fiveHour' ? t('quotaFiveHour') : label;
          const color = remainingPercent <= 10 ? 'var(--dsw-alias-state-error-primary)'
            : remainingPercent <= 30 ? 'var(--dsw-alias-state-warn-label)' : 'var(--dsw-alias-state-success-primary)';
          const resetTime = Date.parse(resetAt);
          const resetLabel = !Number.isFinite(resetTime) ? t('quotaResetUnknown')
            : resetTime <= today.getTime() ? t('quotaResetPassed')
              : t('quotaReset', { time: agyQuotaTime(resetAt, today, t, true) });
          return h('div', { key: label + resetAt, className: 'dsh-agy-quota-window' },
            h('div', { className: 'dsh-agy-quota-line' },
              h('span', null, cycle),
              h('span', { className: 'dsh-agy-quota-summary' },
                h('span', { className: 'dsh-agy-quota-percent', style: { color } }, dock ? t('quotaRemaining', { percent: remainingPercent }) : `${remainingPercent}%`),
                h('span', { className: 'dsh-agy-quota-sep', 'aria-hidden': true }, '·'),
                h('small', null, resetLabel))),
            h('div', { role: 'progressbar', 'aria-label': `${heading} · ${cycle}`, 'aria-valuenow': remainingPercent,
              'aria-valuetext': t('quotaRemaining', { percent: remainingPercent }),
              className: 'dsh-agy-quota-track' },
              h('div', { className: 'dsh-agy-quota-fill', style: { width: `${remainingPercent}%`, background: color } })));
        }));
    }));
}

function AgyQuotaCard({ quota, t }) {
  const h = react.createElement;
  const today = new Date();
  return h('div', { className: 'dsh-agy-quota' },
    h(AgyQuotaWindows, { quota, t, today }),
    h('div', { className: 'dsh-agy-quota-footer' },
      h('small', null, t('quotaFetched', { time: agyQuotaTime(quota.fetchedAt, today, t) })),
      h('small', { className: 'dsh-agy-quota-credits' }, t('quotaCredits'), ' ', quota.credits.remaining,
        quota.credits.upgradeUrl === 'https://antigravity.google/g1-upgrade' && h('a', {
          className: 'dsh-agy-quota-upgrade',
          href: quota.credits.upgradeUrl, target: '_blank', rel: 'noreferrer noopener',
        }, t('quotaUpgrade')))));
}

function AgyAutomationSetting({ rpc, t, id, kind }) {
  const h = react.createElement;
  const [enabled, setEnabled] = react.useState();
  const [pending, setPending] = react.useState(true);
  const [error, setError] = react.useState(false);
  const operation = react.useRef();
  const save = react.useCallback(async value => {
    if (!rpc || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setPending(true);
    setError(false);
    try {
      const result = await rpc.call('/api', agySection, value === undefined ? { action: `${kind}-status` }
        : { action: `set-${kind}`, enabled: value }, controller.signal);
      if (controller.signal.aborted) return;
      if (!result?.ok || typeof result.value?.enabled !== 'boolean') throw new Error('Automation configuration unavailable');
      setEnabled(result.value.enabled);
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      if (operation.current === controller) { operation.current = undefined; setPending(false); }
    }
  }, [rpc, kind]);
  react.useEffect(() => {
    void save();
    return () => { operation.current?.abort(); operation.current = undefined; };
  }, [save]);
  return h('div', { className: 'dsh-agy-switch-item' },
    h('label', { className: 'dsh-agy-switch-label' },
      h('span', { className: 'dsh-agy-switch-copy' },
        h('span', { className: 'dsh-agy-switch-title' }, t(`${kind}Label`)),
        h('span', { id, className: 'dsh-agy-switch-hint' }, t(`${kind}Hint`))),
      h('input', { className: 'dsh-agy-switch', type: 'checkbox', role: 'switch', 'aria-describedby': id, checked: enabled === true,
        disabled: !rpc || pending || enabled === undefined, onChange: event => { void save(event.currentTarget.checked); } })),
    error && h('p', { role: 'alert', style: styles$5.errorLine }, t(`${kind}SaveFailed`)));
}

function EnhancedGoogleRow({ sectionId, state, open, toggle, t, agyT, rpc }) {
  const h = react.createElement;
  const titleId = `${sectionId}-antigravity`;
  const title = agyT('title');
  const status = state.status;
  const connected = status === 'ready';
  const checking = state.checking;
  const busy = state.busy;
  const accountBusy = busy && busy !== 'quota';
  const rowState = checking || accountBusy ? 'busy' : connected ? 'connected' : 'idle';
  const dotBg = checking || accountBusy
    ? 'var(--dsw-alias-state-warn-label)'
    : connected
      ? 'var(--dsw-alias-state-success-primary)'
      : 'var(--dsw-alias-label-dimmed)';
  const shortStatus = busy === 'login'
    ? agyT('loggingInShort')
    : busy === 'logout'
      ? agyT('loggingOutShort')
      : checking
        ? agyT('loadingShort')
        : agyT(`${status}Short`);
  const detailText = busy === 'login'
    ? agyT('loggingInDetail')
    : checking
      ? agyT('loading')
      : connected && state.modelCount > 0
        ? agyT('readyWithCount', { count: state.modelCount })
        : agyT(status);
  const expanded = open || busy === 'login';
  const checkQuota = state.checkQuota;
  react.useEffect(() => {
    if (expanded && connected) checkQuota(false);
  }, [expanded, connected, checkQuota]);
  const quotaEnabled = connected && !checking && !busy;
  const errorText = state.error === true ? agyT('authFailed') : state.error;

  const onLogout = () => {
    if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(agyT('logoutConfirm'))) return;
    void state.logout();
  };

  return h('li', {
    id: `${titleId}-row`,
    tabIndex: -1,
    className: 'dsh-enhanced-subscription-row',
    'data-subscription-provider': 'antigravity',
    'aria-labelledby': titleId,
  },
  h('div', { className: 'dsh-enhanced-subscription-head' },
    h('div', { className: 'dsh-enhanced-subscription-identity' },
      h('span', { id: titleId, className: 'dsh-enhanced-subscription-name' }, title),
      h('span', { role: 'status', className: 'dsh-enhanced-subscription-state', 'data-state': rowState },
        h('span', { 'aria-hidden': true, style: { ...styles$5.dot, background: dotBg } }),
        shortStatus)),
    h('div', { className: 'dsh-enhanced-subscription-actions' },
      busy === 'login' && h('button', {
        type: 'button',
        onClick: state.cancelAuth,
      }, agyT('cancel')),
      !busy && !checking && status === 'signed-out' && h('button', {
        type: 'button',
        onClick: state.login,
      }, agyT('login')),
      !busy && !connected && status !== 'signed-out' && h('button', {
        type: 'button',
        disabled: checking,
        onClick: state.recheck,
      }, agyT('retry')),
      !accountBusy && h('button', {
        id: `${titleId}-manage`,
        type: 'button',
        onClick: toggle,
        'aria-expanded': expanded,
        ...(expanded ? { 'aria-controls': `${titleId}-body` } : {}),
        'aria-label': t(expanded ? 'enhancedCollapseLabel' : 'enhancedManageLabel', { name: title }),
      }, t(expanded ? 'enhancedCollapse' : 'enhancedManage')))),
  errorText && h('p', { role: 'alert', style: { ...styles$5.errorLine, overflowWrap: 'anywhere' } }, errorText),
  expanded && h('div', { id: `${titleId}-body`, className: 'dsh-enhanced-subscription-body' },
    h('div', { className: 'dsh-agy-panel' },
      h('div', { className: 'dsh-agy-hero' },
        h('p', { role: status === 'unavailable' ? 'alert' : 'status', className: 'dsh-agy-hero-text' }, detailText),
        h('div', { className: 'dsh-agy-hero-actions' },
          status === 'signed-out' && !busy && h('button', {
            type: 'button',
            className: 'dsh-subscription-primary',
            onClick: state.login,
          }, agyT('login')),
          h('button', {
            type: 'button',
            disabled: checking || Boolean(busy),
            onClick: state.recheck,
          }, agyT('retry')),
          connected && h('button', {
            type: 'button',
            className: 'dsh-agy-btn-danger',
            disabled: checking || Boolean(busy),
            onClick: onLogout,
          }, agyT('logout')))),
      connected && h('div', { className: 'dsh-agy-card' },
        h('div', { className: 'dsh-agy-card-head' },
          h('div', { className: 'dsh-agy-card-head-main' },
            h('span', { className: 'dsh-agy-card-title' }, agyT('quotaSectionTitle')),
            h('p', {
              role: 'status', 'aria-atomic': true,
              className: 'dsh-agy-quota-feedback',
              style: busy !== 'quota' && state.quotaFailed ? styles$5.errorLine : styles$5.statusLine,
            }, busy === 'quota' ? agyT('openingQuota') : state.quotaFailed ? agyT(state.quota ? 'quotaStale' : 'quotaFailed')
              : state.quota ? agyT('quotaUpdated') : null)),
          h('button', {
            type: 'button',
            className: 'dsh-agy-refresh-btn',
            'aria-disabled': !quotaEnabled,
            onClick: () => { if (quotaEnabled) checkQuota(true); },
          }, agyT('refreshQuota'))),
        state.quota && h(AgyQuotaCard, { quota: state.quota, t: agyT })),
      h('div', { className: 'dsh-agy-card dsh-agy-switches' },
        h(AgyAutomationSetting, { rpc, t: agyT, kind: 'schedule', id: `${titleId}-schedule-hint` }),
        h(AgyAutomationSetting, { rpc, t: agyT, kind: 'goal', id: `${titleId}-goal-hint` })))));
}

const AGY_QUOTA_VIEW_MAX_AGE_MS = 5 * 60_000;
const AGY_QUOTA_MIN_RETRY_MS = 1_000;
const AGY_QUOTA_FAILURE_RETRY_MS = 60_000;

function agyQuotaDueAt(quota, maxAgeMs) {
  if (!quota) return -Infinity;
  const fetchedAt = Date.parse(quota.fetchedAt);
  let dueAt = fetchedAt + maxAgeMs;
  for (const row of quota.windows) {
    const resetAt = Date.parse(row?.resetAt);
    // An already-past reset in a new response isn't a new reset to catch up on.
    if (resetAt > fetchedAt) dueAt = Math.min(dueAt, resetAt);
  }
  return dueAt;
}

// One official local account per connection. The quota belongs to the account,
// so all conversations and Models settings share this in-memory snapshot.
function createAgyQuotaState(endpoint) {
  const empty = Object.freeze({ quota: undefined, busy: false, failed: false });
  let snapshot = empty;
  let pending;
  let retryAt = -Infinity;
  const listeners = new Set();
  const publish = next => {
    if (snapshot === next) return;
    snapshot = next;
    for (const notify of listeners) notify();
  };
  const nextRefreshAt = (maxAgeMs = Infinity) => pending ? Infinity
    : Math.max(agyQuotaDueAt(snapshot.quota, maxAgeMs), retryAt);
  return {
    getSnapshot: () => snapshot,
    nextRefreshAt,
    subscribe(notify) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    clear() {
      pending?.abort();
      pending = undefined;
      retryAt = -Infinity;
      publish(empty);
    },
    async query(rpc, { force = false, maxAgeMs } = {}) {
      if (!rpc || pending || (!force && Date.now() < nextRefreshAt(maxAgeMs))) return;
      const request = new AbortController();
      pending = request;
      publish({ ...snapshot, busy: true, failed: false });
      let quota;
      try {
        const result = await rpc.call('/api', endpoint, { action: 'quota' }, request.signal);
        const value = result?.value;
        if (result?.ok === true && Array.isArray(value?.windows) && value.windows.length > 0
          && Number.isFinite(value.credits?.remaining) && Number.isFinite(Date.parse(value.fetchedAt))) quota = value;
      } catch { /* Keep the previous successful result and show a localized error. */ }
      if (pending !== request) return;
      pending = undefined;
      retryAt = Date.now() + (quota ? AGY_QUOTA_MIN_RETRY_MS : AGY_QUOTA_FAILURE_RETRY_MS);
      publish({ quota: quota ?? snapshot.quota, busy: false, failed: !quota });
    },
  };
}

function agyDockRoute(model) {
  if (model?.current?.provider === 'antigravity') return model.routable === true ? 'antigravity' : 'hidden';
  if (!model || (!model.current && ['idle', 'loading', 'error'].includes(model.status))) return 'hidden';
  return 'legacy';
}

// The original badge remembers its last subscription for unrecognized providers.
// Do not mount it at all on Antigravity: no fallback Codex pill or legacy polling.
function ComposerSubscriptionUsage({ rpc, remote, composer, t, agyT, quotaState, sessionId, remoteQuotaClient, useAgyDockModel }) {
  const model = useAgyDockModel(readAgyDockModel);
  const [recent, remember] = react.useState();
  const view = react.useSyncExternalStore(composer.subscribe, composer.getSnapshot);
  const ownership = react.useSyncExternalStore(remoteQuotaClient.subscribe, remoteQuotaClient.getSnapshot);
  const owner = remoteQuotaOwner(ownership, sessionId);
  if (!owner) return null;
  if (owner.isRemote) {
    // Account options and model display names from the local RPC are not a fallback.
    // Remount on Session or Host switch; the previous request is aborted while
    // only the new owner's cached snapshot is eligible for this render.
    return react.createElement(RemoteQuotaDock, { key: JSON.stringify([owner.hostId, sessionId]), sessionId, owner,
      model: model?.current, service: ownership.service, cache: remoteQuotaClient.cache, t, agyT });
  }
  const route = agyDockRoute(model);
  if (route === 'hidden') return null;
  if (route === 'antigravity') return react.createElement(AgyUsageBadge, { key: sessionId, rpc, remote, t, agyT, quotaState });
  if (!view.active) return null;
  const key = JSON.stringify([sessionId, owner.hostId, view.epoch]);
  const legacySelection = [recent?.key === key ? recent.model : undefined, change => remember(previous => {
    const old = previous?.key === key ? previous.model : undefined;
    const next = typeof change === 'function' ? change(old) : change;
    return next === old ? previous : { key, model: next };
  })];
  return react.createElement(SubscriptionUsageBadge, { key, rpc, selection: model?.current ?? undefined, t, legacySelection });
}

const readAgyDockModel = model => model;

function agyDockSummary(quota, t, now = Date.now()) {
  if (!quota) return `${t('title')} · ${t('dockOpen')}`;
  const parts = [t('title')];
  const gemini = quota.windows.filter(row => agyQuotaGroup(row.group) === 'quotaGemini');
  for (const [kind, key, cycle] of [['fiveHour', 'dockFiveHour', 'quotaFiveHour'], ['weekly', 'dockWeekly', 'dockQuotaWeekly']]) {
    const row = gemini.find(row => agyQuotaCycle(row.label) === kind);
    if (row) parts.push(Date.parse(row.resetAt) <= now ? t('dockExpired', { cycle: t(cycle) })
      : t(key, { percent: row.remainingPercent }));
  }
  parts.push(t('dockCredits', { count: quota.credits.remaining }));
  return parts.join(' · ');
}

function agyDockTimestamp(value) {
  const date = new Date(value);
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

const agyDockCss = `
.dsh-agy-dock-refresh {
  border: 0.5px solid var(--dsw-alias-border-l2);
  padding: 1px 7px;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-family: inherit;
  font-size: 11px;
  line-height: 16px;
  font-weight: 400;
  cursor: pointer;
}
.dsh-agy-dock-refresh:hover:not([aria-disabled="true"]) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-agy-dock-refresh[aria-disabled="true"] { opacity: 0.45; cursor: default; }
.dsh-agy-dock-refresh:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 2px;
}
.dsh-agy-dock-meta {
  display: grid;
  gap: 2px;
  margin-bottom: 10px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-tertiary);
  font-variant-numeric: tabular-nums;
}
`;

const AGY_QUOTA_DOCK_MAX_AGE_MS = 10 * 60_000;

function watchAgyDockQuota(rpc, quotaState, remote) {
  let timer, unsubscribe, offModels, statusRequest;
  const options = { maxAgeMs: AGY_QUOTA_DOCK_MAX_AGE_MS };
  const stopRefresh = () => {
    clearTimeout(timer);
    unsubscribe?.();
    unsubscribe = undefined;
  };
  const schedule = () => {
    clearTimeout(timer);
    const dueAt = quotaState.nextRefreshAt(options.maxAgeMs);
    if (dueAt !== Infinity) timer = setTimeout(check, Math.max(AGY_QUOTA_MIN_RETRY_MS, dueAt - Date.now()));
  };
  function check() {
    if (document.visibilityState === 'hidden') return;
    void quotaState.query(rpc, options);
    schedule();
  }
  async function readStatus() {
    stopRefresh();
    statusRequest?.abort();
    const request = new AbortController();
    statusRequest = request;
    const { signal } = request;
    // During recovery the native model directory retains the last routable IDs for sending.
    let result;
    try { result = await rpc.call('/api', agySection, { action: 'status' }, signal); }
    catch { return; }
    if (signal.aborted || document.visibilityState === 'hidden' || normalizeAgyResult(result).status !== 'ready') return;
    unsubscribe = quotaState.subscribe(schedule);
    check();
  }
  const stopWatching = () => {
    offModels?.();
    offModels = undefined;
    statusRequest?.abort();
    stopRefresh();
  };
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') stopWatching();
    else {
      offModels ??= remote?.$on?.('llm/models-updated', provider => {
        if (provider === 'antigravity') void readStatus();
      });
      void readStatus();
    }
  };
  document.addEventListener('visibilitychange', onVisibility);
  onVisibility();
  return () => {
    document.removeEventListener('visibilitychange', onVisibility);
    stopWatching();
  };
}

function AgyUsageBadge({ rpc, remote, t = fallbackTranslate, agyT = fallbackAgyTranslate, quotaState }) {
  const mode = useUsageBadgeMode();
  const { quota, busy, failed } = react.useSyncExternalStore(quotaState.subscribe, quotaState.getSnapshot);
  const visible = mode !== 'hidden' && !!rpc;
  react.useEffect(() => {
    if (visible) return watchAgyDockQuota(rpc, quotaState, remote);
  }, [visible, rpc, quotaState, remote]);
  return AgyUsageBadgeView({ visible, t, agyT, quota, busy, failed, stale: failed,
    refresh: () => quotaState.query(rpc, { force: true }), read: () => quotaState.query(rpc, { maxAgeMs: AGY_QUOTA_VIEW_MAX_AGE_MS }) });
}

function AgyUsageBadgeView({ visible, t, agyT, quota, busy, failed, stale, refresh, read, remote }) {
  const h = react.createElement;
  const [open, setOpen] = react.useState(false);
  const [hover, setHover] = react.useState(false);
  const anchorRef = react.useRef(null);
  const triggerRef = react.useRef(null);
  const panelRef = react.useRef(null);
  const refreshRef = react.useRef(null);
  const panelId = react.useId();
  const showPanel = visible && open;
  const pos = enhancedAnchoredPosition({ open: showPanel, anchorRef, panelRef, gap: PANEL_GAP, margin: PANEL_MARGIN });
  enhancedDismissOutside(anchorRef, showPanel, setOpen, panelRef);
  const panelPlaced = showPanel && pos !== null;
  react.useLayoutEffect(() => {
    if (panelPlaced) refreshRef.current?.focus({ preventScroll: true });
  }, [panelPlaced]);
  react.useEffect(() => { if (!visible) setOpen(false); }, [visible]);
  react.useEffect(() => {
    if (!showPanel) return;
    const onKeyDown = event => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      if (panelRef.current?.contains(document.activeElement)) triggerRef.current?.focus({ preventScroll: true });
    };
    const onFocusIn = event => {
      if (!anchorRef.current?.contains(event.target) && !panelRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, [showPanel]);
  if (!visible) return null;

  const title = t('usageBadgeTitle');
  // A local reset time is enough; this badge does not need a presentation timer either.
  const now = new Date();
  const label = !quota && busy ? `${agyT('title')} · ${agyT('openingQuota')}`
    : !quota && remote?.reason ? `${agyT('title')} · ${t('remoteQuotaUnavailableShort')}`
      : `${agyDockSummary(quota, agyT, now.getTime())}${quota && stale ? ` · ${agyT('dockStale')}` : ''}`;
  return h('span', { ref: anchorRef, style: styles.anchor },
    h('style', null, subscriptionChromeCss + agyQuotaCss + agyDockCss),
    h('button', {
      ref: triggerRef, type: 'button', className: 'dsh-subscription-usage-pill',
      style: { ...styles.pill, ...(hover || showPanel ? styles.pillActive : {}) },
      'aria-haspopup': 'dialog', 'aria-expanded': showPanel,
      ...(showPanel ? { 'aria-controls': panelId } : {}),
      'aria-label': `${title} · ${label}`, title: `${title} · ${label}`,
      onMouseEnter: () => setHover(true), onMouseLeave: () => setHover(false),
      onClick: () => {
        setOpen(!showPanel);
        if (!showPanel) read?.();
      },
    }, h(UsageBadgeIcon), h('span', { style: styles.label }, label)),
    showPanel && react_dom.createPortal(h('div', {
      id: panelId, role: 'dialog', 'aria-labelledby': `${panelId}-title`, ref: panelRef,
      className: 'dsh-subscription-usage-panel', style: { ...styles.panel, ...(pos ?? MEASURE_STYLE) },
    },
    h('div', { style: { ...styles.title, alignItems: 'center' } },
      h('span', { id: `${panelId}-title`, style: styles.titleLabel }, h(UsageBadgeIcon), title),
      h('button', {
        ref: refreshRef, type: 'button', className: 'dsh-agy-dock-refresh', 'aria-disabled': busy || !refresh,
        onClick: () => { if (!busy) refresh?.(); },
      }, agyT('dockRefresh'))),
    remote && h(RemoteQuotaHost, { owner: remote.owner, t }),
    h('div', { style: styles.titleRule, 'aria-hidden': true }),
    h('div', { style: styles.providerRow }, h('span', { style: styles.providerName },
      agyT('title'), h('span', { style: styles.currentTag }, t('usageBadgeCurrent')))),
    remote?.reason && h(RemoteQuotaStatus, { reason: remote.reason, port: remote.port, cached: !!quota, t }),
    (!remote?.reason || busy) && (busy || failed || stale) && h('div', {
      role: 'status', 'aria-atomic': true,
      style: { ...(failed && !busy ? styles$5.errorLine : styles$5.statusLine), marginBottom: quota ? 6 : 0 },
    }, busy ? agyT('openingQuota') : agyT(quota ? 'quotaStale' : 'quotaFailed')),
    quota && h(react.Fragment, null,
      h('div', { className: 'dsh-agy-dock-meta' },
        h('div', null, agyT('dockFetched', { time: agyDockTimestamp(quota.fetchedAt) })),
        h('div', null, agyT('dockCredits', { count: quota.credits.remaining }))),
      h(AgyQuotaWindows, { quota, t: agyT, today: now, dock: true }))), document.body));
}

const REMOTE_QUOTA_CLIENT_PORT = 48619;
const REMOTE_QUOTA_POLL_MS = 1_500;
const REMOTE_QUOTA_POLL_WINDOW_MS = 25_000;
const REMOTE_QUOTA_AUTO_COOLDOWN_MS = 60_000;
const remoteQuotaReasons = new Set(['host-offline', 'port-not-allowed', 'service-unavailable', 'timeout', 'unavailable']);
const remoteQuotaProviders = ['codex', 'claude', 'grok', 'copilot'];

function remoteQuotaNeedsRefresh(snapshot, target, now) {
  // Remote Google quota stays cached until the user explicitly refreshes it.
  if (target.scope === 'antigravity') return false;
  if (target.provider === 'copilot') return false; // There is no Copilot usage endpoint.
  const accounts = snapshot.subscriptions.providers.find(row => row.provider === target.provider)?.accounts ?? [];
  return accounts.length === 0 || accounts.some(row => row.status !== 'unsupported'
    && !(Number.isFinite(row.retryAt) && row.retryAt > now)
    && (row.status === 'stale' || row.status === 'unavailable' || !row.windows.length));
}

/** Host-scoped, in-memory observations. Each dock owns its own abortable interest. */
function createRemoteQuotaCache({ now = Date.now, schedule = setTimeout, cancel = clearTimeout } = {}) {
  const hosts = new Map();
  const active = new Set();
  function host(id) {
    let entry = hosts.get(id);
    if (entry) return entry;
    let snapshot = {};
    const listeners = new Set();
    entry = {
      getSnapshot: () => snapshot,
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      publish(next) { snapshot = { ...snapshot, ...next }; for (const fn of listeners) fn(); },
      attempted: new Map(),
    };
    hosts.set(id, entry);
    return entry;
  }

  function watch(service, sessionId, hostId, target) {
    const entry = host(hostId);
    const stop = new AbortController();
    const scopeKey = target.provider ?? target.scope;
    let request, timer, deadline, surveyed = false, tried = false;
    const sameOwner = () => {
      try {
        const owner = service.ownerOf(sessionId);
        return owner?.isRemote === true && owner.hostId === hostId;
      } catch { return false; }
    };
    function stopPolling() {
      if (timer !== undefined) cancel(timer);
      if (deadline !== undefined) cancel(deadline);
      timer = deadline = undefined;
    }
    function fail(reason, port, hostName) {
      stopPolling();
      entry.publish({ reason, port, busy: false, refreshing: false, ...(hostName ? { hostName } : {}) });
    }
    function poll() {
      deadline ??= schedule(() => {
        request?.abort();
        fail('timeout');
      }, REMOTE_QUOTA_POLL_WINDOW_MS);
      timer = schedule(() => { timer = undefined; read(); }, REMOTE_QUOTA_POLL_MS);
    }
    function considerAuto(snapshot) {
      if (tried || !remoteQuotaNeedsRefresh(snapshot, target, now())) return;
      tried = true;
      if (now() - (entry.attempted.get(scopeKey) ?? -Infinity) < REMOTE_QUOTA_AUTO_COOLDOWN_MS) return;
      entry.attempted.set(scopeKey, now());
      void send(target);
    }

    async function send(options) {
      if (stop.signal.aborted || request || !sameOwner()) return;
      const controller = new AbortController();
      request = controller;
      if (options) stopPolling();
      entry.publish({ busy: true });
      // A service returning after a switch/disposal must not write even to the old Host cache.
      const signal = AbortSignal.any([stop.signal, controller.signal]);
      try {
        const result = options === undefined ? await service.read(sessionId, signal) : await service.refresh(sessionId, options, signal);
        if (signal.aborted || !sameOwner()) return;
        if (result?.hostId !== hostId || result.isRemote !== true) return fail('unavailable');
        const hostName = typeof result.hostName === 'string' && result.hostName ? result.hostName : undefined;
        if (result.ok !== true) return fail(remoteQuotaReasons.has(result.reason) ? result.reason : 'unavailable',
          Number.isInteger(result.port) && result.port >= 1024 && result.port <= 65535 ? result.port : undefined, hostName);
        const snapshot = result.snapshot;
        if (snapshot?.schemaVersion !== 1 || !snapshot.antigravity || !Array.isArray(snapshot.subscriptions?.providers)) return fail('unavailable');
        const refreshing = result.refreshing ?? snapshot.refreshing;
        surveyed = true;
        entry.publish({ snapshot, refreshing: refreshing === true, busy: false, reason: undefined, port: undefined, ...(hostName ? { hostName } : {}) });
        if (refreshing) poll();
        else {
          stopPolling();
          if (!options) {
            request = undefined;
            considerAuto(snapshot);
          }
        }
      } catch {
        if (!signal.aborted && sameOwner()) fail('unavailable');
      } finally {
        if (request === controller) request = undefined;
      }
    }
    function read() {
      if (timer !== undefined) { cancel(timer); timer = undefined; }
      void send();
    }
    const unsubscribe = service.subscribe?.(() => read());
    const dispose = () => {
      stop.abort();
      stopPolling();
      unsubscribe?.();
      if (entry.getSnapshot().busy) entry.publish({ busy: false });
      active.delete(dispose);
    };
    active.add(dispose);
    read();
    return { read, refresh() {
      if (!surveyed && request) return; // Initial ownership/read is still pending.
      if (!entry.getSnapshot().refreshing) {
        tried = true;
        void send({ scope: target.scope });
      }
    }, dispose };
  }
  return { host, watch, dispose() { for (const off of active) off(); hosts.clear(); } };
}

const localQuotaOwner = Object.freeze({ isRemote: false, hostId: 'local' });

function remoteQuotaOwner(state, sessionId) {
  if (typeof sessionId !== 'string') return;
  if (state?.service) {
    try {
      const owner = state.service.ownerOf(sessionId);
      if (typeof owner?.hostId === 'string' && typeof owner.isRemote === 'boolean') return owner;
    } catch { /* No local quota without confirmed ownership. */ }
    return;
  }
  if (sessionId.startsWith('dsh-peer:')) return;
  return state?.stockOwner;
}

function installRemoteQuotaClient(ctx, connection) {
  const cache = createRemoteQuotaCache();
  let state = {}, stopped = false, stockRequest, hadRemoteService = false;
  const listeners = new Set();
  const publish = next => {
    if (stopped) return;
    state = { ...state, ...next };
    for (const notify of listeners) notify();
  };
  async function probeStockOwner() {
    if (stopped || state.service) return;
    // Older Connection facades without this capability do not carry stock global Remote.
    if (connection.isLoopback === undefined) { publish({ stockOwner: localQuotaOwner }); return; }
    stockRequest?.abort();
    const controller = new AbortController();
    stockRequest = controller;
    try {
      const result = await connection.rpc.call('/ds-harness-remote', 'status', {}, controller.signal);
      if (controller.signal.aborted || state.service) return;
      const status = result?.ok === true ? result.value : undefined;
      if (status?.mode === 'remote' || status?.connectedTargetDeviceId) {
        publish({ stockOwner: { isRemote: true, hostId: status.target?.deviceId ?? status.connectedTargetDeviceId ?? '', hostName: status.target?.name } });
      } else if (status?.mode === 'local') publish({ stockOwner: localQuotaOwner });
    } catch (error) {
      if (controller.signal.aborted || state.service) return;
      // Without Remote, frontend-static answers an unmatched POST with 405.
      // RPC omits Allow. Only accept its exact local route error; a 405 during
      // a Remote reset or service unload is not evidence of a switch to local.
      const localStaticFallback = connection.isLoopback === true && !hadRemoteService && !state.stockOwner?.isRemote
        && error?.message === 'transport failure for /ds-harness-remote/status: HTTP 405';
      if (localStaticFallback || /\bHTTP 404\b/u.test(error?.message ?? '')) publish({ stockOwner: localQuotaOwner });
    } finally {
      if (stockRequest === controller) stockRequest = undefined;
    }
  }
  ctx.effect(() => () => { stopped = true; stockRequest?.abort(); cache.dispose(); listeners.clear(); });
  ctx.inject(['remoteSubscriptionQuota'], scope => {
    const service = scope.get('remoteSubscriptionQuota');
    scope.effect(() => {
      stockRequest?.abort();
      hadRemoteService = true;
      publish({ service });
      const off = service.subscribe(() => publish({}));
      return () => {
        off();
        if (state.service !== service) return;
        // Before the stock probe returns, retain only an already confirmed remote fallback.
        publish({ service: undefined, stockOwner: state.stockOwner?.isRemote ? state.stockOwner : undefined });
        void probeStockOwner();
      };
    }, 'subscriptions-enhanced: Remote quota service binding');
  });
  ctx.on('connection/reset', () => {
    if (state.service) return;
    if (!state.stockOwner?.isRemote) publish({ stockOwner: undefined });
    void probeStockOwner();
  });
  void probeStockOwner();
  return { cache, subscribe(notify) { listeners.add(notify); return () => listeners.delete(notify); }, getSnapshot: () => state };
}

const remoteQuotaCopy = {
  zh: {
    remoteQuotaHost: '归属主机：{host}', remoteQuotaUnknownHost: '远端主机', remoteQuotaRefresh: '刷新',
    remoteQuotaLoading: '正在读取远端额度…', remoteQuotaRefreshing: '远端正在刷新额度…', remoteQuotaUnavailableShort: '额度不可用',
    remoteQuotaOffline: '远端主机离线。', remoteQuotaPort: '请在远端主机的 Remote 设置中，将端口 {port} 加入 loopback.ports。',
    remoteQuotaService: '远端主机的订阅插件尚未升级，或本地额度服务未启动。',
    remoteQuotaTimeout: '读取远端额度超时，可再次刷新。', remoteQuotaUnavailable: '无法读取远端额度。',
    remoteQuotaNeedsEnhanced: '启用 Remote Enhanced 后可查看此主机的额度。',
    remoteQuotaCached: '显示上次读取的额度。', remoteQuotaAccount: '账号 {number}',
  },
  en: {
    remoteQuotaHost: 'Session host: {host}', remoteQuotaUnknownHost: 'Remote host', remoteQuotaRefresh: 'Refresh',
    remoteQuotaLoading: 'Reading remote quota…', remoteQuotaRefreshing: 'The remote host is refreshing quota…', remoteQuotaUnavailableShort: 'Quota unavailable',
    remoteQuotaOffline: 'The remote host is offline.', remoteQuotaPort: 'On the remote host, add port {port} to loopback.ports in Remote settings.',
    remoteQuotaService: 'The remote host has not upgraded its subscription plugin, or its local quota service is not running.',
    remoteQuotaTimeout: 'The remote quota request timed out. Try refreshing again.', remoteQuotaUnavailable: 'Could not read remote quota.',
    remoteQuotaNeedsEnhanced: 'Enable Remote Enhanced to show quota for this host.',
    remoteQuotaCached: 'Showing the last quota snapshot.', remoteQuotaAccount: 'Account {number}',
  },
};

function RemoteQuotaHost({ owner, t }) {
  return react.createElement('p', { style: { ...styles.providerMeta, textAlign: 'left', margin: '4px 0', overflowWrap: 'anywhere' } },
    t('remoteQuotaHost', { host: owner.hostName || owner.hostId || t('remoteQuotaUnknownHost') }));
}

function RemoteQuotaStatus({ reason, port, cached, t }) {
  const key = {
    'host-offline': 'remoteQuotaOffline', 'port-not-allowed': 'remoteQuotaPort', 'service-unavailable': 'remoteQuotaService',
    timeout: 'remoteQuotaTimeout', unavailable: 'remoteQuotaUnavailable', 'needs-enhanced': 'remoteQuotaNeedsEnhanced',
  }[reason];
  return react.createElement('p', { role: 'status', style: { ...styles$5.errorLine, margin: '4px 0 8px' } },
    t(key, { port: port ?? REMOTE_QUOTA_CLIENT_PORT }), cached && ` ${t('remoteQuotaCached')}`);
}

function RemoteQuotaDock({ service, cache, sessionId, owner, model, t = fallbackRemoteQuotaTranslate, agyT = fallbackAgyTranslate }) {
  const mode = useUsageBadgeMode();
  const [recent, setRecent] = react.useState();
  const provider = model?.provider;
  const google = provider === 'antigravity';
  const selection = retainSubscriptionSelection(recent, model ?? undefined);
  react.useEffect(() => {
    if (model && remoteQuotaProviders.includes(model.provider)) setRecent(model);
  }, [model]);
  const visible = mode !== 'hidden' && (google || !!selection);
  const scope = google ? 'antigravity' : 'subscriptions';
  const targetProvider = google ? undefined : selection?.provider;
  const entry = cache.host(owner.hostId);
  const view = react.useSyncExternalStore(entry.subscribe, entry.getSnapshot);
  const watch = react.useRef();
  react.useEffect(() => {
    if (!visible || !service || !owner.hostId) return;
    const active = cache.watch(service, sessionId, owner.hostId, { scope, ...(targetProvider ? { provider: targetProvider } : {}) });
    watch.current = active;
    return () => { watch.current = undefined; active.dispose(); };
  }, [cache, service, visible, scope, targetProvider, sessionId, owner.hostId]);
  if (!visible) return null;
  const reason = service ? (!owner.hostId ? 'unavailable' : view.reason) : 'needs-enhanced';
  const remote = { owner: { ...owner, hostName: view.hostName || owner.hostName }, reason, port: view.port };
  const read = service ? () => { if (!view.busy && (!view.snapshot || view.reason)) watch.current?.read(); } : undefined;
  const refresh = service && owner.hostId ? () => watch.current?.refresh() : undefined;
  const busy = Boolean(refresh && (view.busy || view.refreshing || !view.snapshot && !reason));
  if (google) {
    const data = view.snapshot?.antigravity;
    const quota = data?.quota;
    return react.createElement(AgyUsageBadgeView, { visible, t, agyT, quota, busy,
      failed: data?.failed === true || !!reason && !!quota, stale: data?.status === 'stale' || !!reason,
      refresh, read, remote });
  }
  return react.createElement(RemoteSubscriptionUsageBadge, { key: targetProvider, t, selection, current: provider,
    remote, providers: view.snapshot?.subscriptions.providers ?? [], busy, refreshing: view.refreshing, refresh, read });
}

function fallbackRemoteQuotaTranslate(key, params) {
  const message = remoteQuotaCopy.en[key];
  return message === undefined ? fallbackTranslate(key, params) : message.replace(/\{(\w+)\}/g, (_, name) => String(params?.[name] ?? ''));
}

function remoteUsageDisplays(providers, failed, t) {
  return providers.filter(row => remoteQuotaProviders.includes(row.provider) && row.accounts.length).map(({ provider, accounts }) => ({
    provider, name: PROVIDER_NAMES[provider], accounts: accounts.map((account, index) => {
      const windows = account.windows.map(({ kind, scope, usedPercent, resetsAt, durationMs }) => ({
        kind, scope, usedPercent, resetsAt: resetsAt ?? undefined, durationMs: durationMs ?? undefined,
      }));
      const supported = account.status !== 'unsupported';
      const loadFailed = account.loadFailed || failed && supported;
      const accountNumber = /^account-([1-9]\d*)$/u.exec(account.id)?.[1] ?? index + 1;
      return { key: account.id, account: t('remoteQuotaAccount', { number: accountNumber }), isDefault: account.isDefault,
        plan: account.plan ?? undefined, loadFailed, windows, usage: { supported, windows, fetchedAt: account.fetchedAt,
          retryAt: account.retryAt, stale: account.stale || account.status === 'stale' || failed,
          refreshFailed: account.refreshFailed || failed && supported } };
    }),
  }));
}

// Keep the local badge's RPC effects entirely out of remote sessions. Only its
// compact segment/panel styles and presentation helpers are shared here.
function RemoteSubscriptionUsageBadge({ t, selection, current, remote, providers, busy, refreshing, refresh, read }) {
  const h = react.createElement;
  const mode = useQuotaDisplayMode();
  useQuotaClock();
  const [open, setOpen] = react.useState(false);
  const [hover, setHover] = react.useState(false);
  const anchor = react.useRef(null), panel = react.useRef(null), trigger = react.useRef(null), refreshButton = react.useRef(null);
  const id = react.useId();
  const pos = enhancedAnchoredPosition({ open, anchorRef: anchor, panelRef: panel, gap: PANEL_GAP, margin: PANEL_MARGIN });
  enhancedDismissOutside(anchor, open, setOpen, panel);
  const placed = open && pos !== null;
  react.useLayoutEffect(() => { if (placed) refreshButton.current?.focus({ preventScroll: true }); }, [placed]);
  react.useEffect(() => {
    if (!open) return;
    const escape = event => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      if (panel.current?.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true });
    };
    const focus = event => {
      if (!anchor.current?.contains(event.target) && !panel.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('keydown', escape);
    document.addEventListener('focusin', focus);
    return () => { document.removeEventListener('keydown', escape); document.removeEventListener('focusin', focus); };
  }, [open]);
  const displays = remoteUsageDisplays(providers, !!remote.reason, t);
  const collapsed = collapsedDisplays(displays, selection.provider)[0];
  const title = t('usageBadgeTitle');
  const label = collapsed ? `${compactSegment(collapsed, t, mode)}${remote.reason && collapsed.accounts.length > 1 ? ` · ${t('quotaStale')}` : ''}`
    : `${PROVIDER_NAMES[selection.provider]} · ${t(busy ? 'remoteQuotaLoading' : remote.reason ? 'remoteQuotaUnavailableShort' : 'usageEmpty')}`;
  return h('span', { ref: anchor, style: styles.anchor }, h('style', null, subscriptionChromeCss + agyDockCss),
    h('button', { ref: trigger, type: 'button', className: 'dsh-subscription-usage-pill',
      style: { ...styles.pill, ...(hover || open ? styles.pillActive : {}) }, 'aria-haspopup': 'dialog', 'aria-expanded': open,
      ...(open ? { 'aria-controls': id } : {}), 'aria-label': `${title} · ${label}`, title: `${title} · ${label}`,
      onMouseEnter: () => setHover(true), onMouseLeave: () => setHover(false), onClick: () => { setOpen(!open); if (!open) read?.(); },
    }, h(UsageBadgeIcon), h('span', { style: styles.label }, label)),
    open && react_dom.createPortal(h('div', { ref: panel, id, role: 'dialog', 'aria-labelledby': `${id}-title`,
      className: 'dsh-subscription-usage-panel', style: { ...styles.panel, ...(pos ?? MEASURE_STYLE) } },
    h('div', { style: { ...styles.title, alignItems: 'center' } },
      h('span', { id: `${id}-title`, style: styles.titleLabel }, h(UsageBadgeIcon), title),
      h('button', { ref: refreshButton, type: 'button', className: 'dsh-agy-dock-refresh', 'aria-disabled': busy || !refresh,
        onClick: () => { if (!busy) refresh?.(); } }, t('remoteQuotaRefresh'))),
    h(RemoteQuotaHost, { owner: remote.owner, t }), h('div', { style: styles.titleRule, 'aria-hidden': true }),
    remote.reason && h(RemoteQuotaStatus, { reason: remote.reason, port: remote.port, cached: displays.length > 0, t }),
    busy && h('p', { role: 'status', style: { ...styles$5.statusLine, margin: '4px 0 8px' } }, t(refreshing ? 'remoteQuotaRefreshing' : 'remoteQuotaLoading')),
    !busy && !remote.reason && !collapsed && h('p', { style: styles.providerMeta }, t('usageEmpty')),
    ...expandedDisplays(displays, selection.provider).map((display, index) => h('section', { key: display.provider, style: index ? styles.section : undefined },
      h('div', { style: styles.providerRow }, h('span', { style: styles.providerName }, display.name,
        display.provider === current && h('span', { style: styles.currentTag }, t('usageBadgeCurrent'))),
      display.accounts.length === 1 && h(AccountMeta, { account: { ...display.accounts[0], account: '' }, translate: t })),
      ...display.accounts.map((account, i) => h('div', { key: account.key, style: i ? styles.accountBlock : undefined },
        display.accounts.length > 1 && h('div', { style: styles.accountRow }, h(AccountMeta, { account, translate: t })),
        h(UsageFreshness, { usage: account.usage, failed: account.loadFailed, t }),
        account.windows.length > 0 && h(AccountWindows, { windows: account.windows,
          model: selection.provider === display.provider ? selection.model : undefined, translate: t, mode })))))), document.body));
}

// The native list slot supports shadowing an individual row by id. Delegate
// to its original component and callbacks rather than recreating the switch.
function registerAgyTeamMenu(ctx, createElement) {
  if (typeof ctx.slots.entries !== 'function' || typeof ctx.slots.subscribe !== 'function') return;
  const name = 'conversation.input.model.options';
  const id = 'agent-team';
  return ctx.slots.inject(name, () => {
    let native, remove;
    function AgyTeamMenuRow({ NativeToggle, useAgyTeamModel, ...props }) {
      return useAgyTeamModel(state => state.current?.provider) === 'antigravity'
        ? null : createElement(NativeToggle, props);
    }
    const sync = () => {
      const entry = ctx.slots.entries(name).find(row => row.options.id === id && row.locale === id
        && row.component !== AgyTeamMenuRow && typeof row.component === 'function' && typeof row.inject === 'function');
      if (entry === native) return;
      remove?.();
      remove = undefined;
      native = entry;
      if (!entry) return;
      remove = ctx.slots.register({
        name, id, priority: -100, order: entry.options.order, locale: entry.locale,
        inject: sessionId => ({
          ...entry.inject(sessionId), NativeToggle: entry.component,
          hooks: { agyTeamModel: ctx.modelDirectories.directoryFor(sessionId).store },
        }),
      }, AgyTeamMenuRow);
    };
    // The native Team UI is optional and can appear/disappear independently.
    const unsubscribe = ctx.slots.subscribe(name, sync);
    try { sync(); }
    catch (error) { unsubscribe(); throw error; }
    return () => { unsubscribe(); remove?.(); };
  });
}

const AGY_TOOL_RECORD = 'plugin:subscriptions-enhanced/agy-tool';
const AGY_TOOL_CARD = 'subscriptions-enhanced-agy-tool';
const AGY_MAX_TOOL_CALLS = 1000;
const AGY_TOOL_STATUSES = Object.freeze({
  pending: '等候', in_progress: '执行中', completed: '已完成', failed: '失败', cancelled: '已取消',
});
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const control = /[\p{Cc}\p{Cf}]/u;
const kinds = new Set(['read', 'edit', 'write', 'command', 'subagent', 'mcp', 'search', 'other']);
const agyToolSettled = status => status === 'completed' || status === 'failed' || status === 'cancelled';

/** FIFO for new tool identities, keeping active rows ahead of settled ones. */
function rememberAgyTool(table, id, row, status = value => value.status) {
  if (!table.has(id) && table.size >= AGY_MAX_TOOL_CALLS) {
    let oldest = table.keys().next().value;
    for (const [key, prior] of table) {
      if (agyToolSettled(status(prior))) { oldest = key; break; }
    }
    table.delete(oldest);
  }
  table.set(id, row);
}

// Cap the substring before applying regexes or encoding, then enforce actual
// UTF-8 bytes without splitting a codepoint. Newlines survive only in details.
function agyToolText(value, budget, multiline = false) {
  if (typeof value !== 'string' || !value) return '';
  let result = '', bytes = 0;
  const input = value.slice(0, budget + 1).replace(/\r\n?/g, '\n');
  for (const char of input) {
    const next = control.test(char) && !(multiline && (char === '\n' || char === '\t')) ? ' ' : char;
    const code = next.codePointAt(0);
    const length = code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
    if (bytes + length > budget - 3) return result.trim() + '…';
    result += code >= 0xd800 && code <= 0xdfff ? '�' : next;
    bytes += length;
  }
  return result.trim();
}

const field = (value, keys, limit) => {
  for (const key of keys) if (Object.hasOwn(value, key)) {
    const text = agyToolText(value[key], limit);
    if (text) return text;
  }
  return '';
};

function agyToolKind(kind, title, name) {
  const operation = `${name} ${title}`;
  if (/\bmcp_dsh_(?:subagent|send_message|list_agents|wait_agent|list_subagent_models)\b/i.test(operation)
    || /^(?:subagent|invoke_subagent|spawn|agent)$/i.test(kind)) return 'subagent';
  if (/\bmcp[_:]/i.test(operation) || kind === 'mcp') return 'mcp';
  if (kind !== 'other' && kinds.has(kind)) return kind;
  if (['terminal', 'execute', 'run'].includes(kind)) return 'command';
  if (['fetch', 'web_search', 'lookup', 'grep', 'glob'].includes(kind)) return 'search';
  if (['delete', 'move'].includes(kind)) return 'edit';
  if (kind === 'create') return 'write';
  if (/^(?:create|write|save)\b/i.test(title)) return 'write';
  return 'other';
}

function agyDiffLines(value) {
  // Count a bounded prefix, not matching or retaining unbounded file contents.
  if (typeof value !== 'string' || !value) return 0;
  if (value.length > 65_536) return null;
  let count = 1;
  for (let i = 0; i < value.length; i++) if (value[i] === '\n') count++;
  return value.endsWith('\n') ? count - 1 : count;
}

function summarizeAgyTool(update, bridgeName) {
  if (!record(update) || typeof update.toolCallId !== 'string' || !update.toolCallId
    || update.toolCallId.length > 512 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(update.toolCallId)) return;
  // Keep the per-connection wire namespace out of conversation records.
  const prefix = bridgeName ? `mcp_${bridgeName}_` : 'mcp_dsh_';
  const stableAlias = (value, start = 0) => typeof value === 'string' && value.startsWith(prefix, start)
    ? `${value.slice(0, start)}mcp_dsh_${value.slice(start + prefix.length, start + prefix.length + 540)}` : value;
  const wireTitle = update.title;
  let title = agyToolText(stableAlias(wireTitle, typeof wireTitle === 'string' && wireTitle.startsWith('Run ') ? 4 : 0), 540);
  const raw = record(update.rawInput) ? update.rawInput : {};
  const outer = agyToolText(stableAlias(update.name ?? update.toolName), 104);
  let name = field(raw, ['toolName', 'tool', 'name'], 104) || outer;
  // Agy's on-demand invocation wraps the original name in rawInput. Only
  // project the validated identifier, never the serialized arguments.
  const gateway = outer === 'mcp_dsh_tool_call' || /^(?:Run )?mcp_dsh_tool_call$/u.test(title);
  const projectedGatewayName = gateway && typeof raw.name === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(raw.name)
    && !['tool_catalog', 'tool_call'].includes(raw.name);
  if (projectedGatewayName) {
    name = `mcp_dsh_${raw.name}`;
    title = `Run ${name}`;
  }
  const nativePanel = /\bmcp_dsh_(?:todo_write|ask_user_question|present|subagent)\b/i.test(`${name} ${title}`);
  const kind = agyToolText(update.kind, 40).toLowerCase();
  // A partial ACP update may repeat only the gateway name. Do not erase
  // the previously projected identity or native-panel classification.
  const hasIdentity = !gateway || projectedGatewayName;
  const category = hasIdentity && (kind || title || name) ? agyToolKind(kind, title, name) : undefined;
  const status = Object.hasOwn(AGY_TOOL_STATUSES, update.status) ? update.status : undefined;
  const command = field(raw, ['CommandLine', 'commandLine', 'command', 'cmd', 'Command'], 760);
  const path = field(raw, ['TargetFile', 'AbsolutePath', 'FilePath', 'filePath', 'path', 'Path', 'DirectoryPath', 'directory', 'input'], 480);
  const query = field(raw, ['query', 'Query', 'pattern', 'Pattern', 'url', 'URL'], 400);
  const targets = new Set();
  if (Array.isArray(update.locations)) for (const location of update.locations.slice(0, 6)) {
    const path = agyToolText(location?.path, 480);
    if (path) targets.add(Number.isSafeInteger(location.line) && location.line >= 0 ? `${path}:${location.line + 1}` : path);
  }
  if (!targets.size && path) targets.add(path);
  const outputs = [], diffs = [];
  if (Array.isArray(update.content)) for (const item of update.content.slice(0, 8)) {
    if (item?.type === 'diff' && diffs.length < 3) {
      const path = agyToolText(item.path, 360);
      const oldText = item.oldText, newText = item.newText;
      diffs.push({ path, before: agyDiffLines(oldText), after: agyDiffLines(newText),
        oldPreview: agyToolText(oldText, 350, true), newPreview: agyToolText(newText, 350, true) });
    } else if (outputs.length < 3) {
      const text = agyToolText(item?.type === 'content' && item.content?.type === 'text' ? item.content.text
        : item?.type === 'text' ? item.text : '', 700, true);
      if (text) outputs.push(text);
    }
  }
  const target = command || targets.values().next().value || query;
  return { toolCallId: update.toolCallId,
    ...(hasIdentity && (title || name) ? { title: title || name } : {}), ...(category ? { category } : {}), ...(status ? { status } : {}),
    ...(nativePanel ? { nativePanel: true } : {}), ...(target ? { target } : {}), ...(targets.size ? { paths: [...targets].slice(0, 4) } : {}),
    ...(outputs.length ? { output: outputs.join('\n\n') } : {}), ...(diffs.length ? { diffs } : {}),
  };
}

/** Select only the durable display fields even when receiving an opaque replay record. */
function decodeAgyTool(event) {
  const data = event?.data;
  if (event?.type !== AGY_TOOL_RECORD || event.ignorable !== true || !record(data) || data.version !== 1
    || typeof data.id !== 'string' || data.id.length > 560 || !data.id || control.test(data.id)
    || !Object.hasOwn(AGY_TOOL_STATUSES, data.status) || !kinds.has(data.category)) return;
  const paths = Array.isArray(data.paths) ? data.paths.slice(0, 4).map(path => agyToolText(path, 490)).filter(Boolean) : [];
  const diffs = Array.isArray(data.diffs) ? data.diffs.slice(0, 3).filter(record).map(item => ({
    path: agyToolText(item.path, 360), before: Number.isSafeInteger(item.before) && item.before >= 0 ? item.before : null,
    after: Number.isSafeInteger(item.after) && item.after >= 0 ? item.after : null,
    oldPreview: agyToolText(item.oldPreview, 350, true), newPreview: agyToolText(item.newPreview, 350, true),
  })) : [];
  return { id: data.id, category: data.category, status: data.status, title: agyToolText(data.title, 540) || 'Antigravity',
    target: agyToolText(data.target, 760), output: agyToolText(data.output, 2120, true), paths, diffs,
    startedAt: Number.isSafeInteger(data.startedAt) && data.startedAt >= 0 ? data.startedAt : event.time,
    ...(typeof data.settledAt === 'number' && Number.isSafeInteger(data.settledAt) && data.settledAt >= 0 ? { settledAt: data.settledAt } : {}),
  };
}

const agyToolSize = value => new TextEncoder().encode(JSON.stringify(value)).byteLength;
const AGY_TOOL_BYTES = 2 * 1024 * 1024;
const AGY_TOOL_UPDATES = 4000;


function agyToolDefinition() {
  return {
    target: 'chat', kind: AGY_TOOL_CARD,
    // Any snapshot can seed a paged view. The Conversation engine keeps the
    // earliest matching start and folds all later matches as updates.
    match: { [AGY_TOOL_RECORD]: event => {
      const value = decodeAgyTool(event);
      return value ? { id: value.id, role: 'start' } : null;
    } },
    start: (_context, { event }) => decodeAgyTool(event),
    update: (context, { event }) => decodeAgyTool(event) ?? context.state,
    publication: () => 'immediate',
    buildViewNode(context) {
      const anchor = context.start ?? context.matches[0];
      const state = context.state;
      if (!anchor || !state) return null;
      const location = anchor.location;
      const boundary = location.kind === 'step' ? location.step.end ?? location.turn.end
        : location.kind === 'turn' ? location.turn.end : undefined;
      const interrupted = boundary !== undefined && !agyToolSettled(state.status);
      const current = context.current.get('chat');
      if (current?.location === location && current.anchorSeq === anchor.event.seq
        && current.data.state === state && current.data.interrupted === interrupted) return current;
      return { target: 'chat', kind: AGY_TOOL_CARD, key: context.key, id: context.id, anchorSeq: anchor.event.seq,
        visibility: 'visible', location, data: { state, interrupted, end: boundary?.time } };
    },
  };
}

const agyToolStyles = {
  root: { display: 'flex', flexDirection: 'column' },
  sep: { background: 'var(--dsw-alias-label-caption)', borderRadius: '1px', flex: 'none', width: '2px', height: '2px', margin: '0 8px' },
  summary: { textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
    lineHeight: 'calc(24px + var(--dsh-content-font-delta, 0px))', flex: 'auto', overflow: 'hidden' },
  errorText: { color: 'var(--dsw-alias-state-error-primary)' },
  warnText: { color: 'var(--dsw-alias-state-warn-label)' },
  suffix: { whiteSpace: 'nowrap', fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
    lineHeight: 'calc(24px + var(--dsh-content-font-delta, 0px))', flex: 'none', marginLeft: '6px' },
  diffStat: { fontFamily: 'var(--ds-font-family-code, monospace)', fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 2px)',
    marginLeft: '8px', flex: 'none', whiteSpace: 'nowrap' },
  diffAdd: { color: 'var(--dsw-alias-state-success-primary)' },
  diffDel: { color: 'var(--dsw-alias-state-error-primary)' },
  fileLink: { textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, font: 'inherit', textAlign: 'left',
    fontSize: 'var(--dsh-content-font-size-secondary, 13px)', lineHeight: 'calc(24px + var(--dsh-content-font-delta, 0px))',
    color: 'inherit', background: 'none', border: 'none', flex: '0 auto', margin: 0, padding: 0, overflow: 'hidden',
    cursor: 'pointer', textUnderlineOffset: '3px', textDecoration: 'underline 1px dotted' },
  fallbackRow: { display: 'flex', alignItems: 'center', gap: '6px', width: '100%', minWidth: 0, padding: '2px 4px',
    border: 'none', background: 'none', color: 'var(--dsw-alias-label-secondary, inherit)', font: 'inherit',
    fontSize: 'var(--dsh-content-font-size-secondary, 13px)', lineHeight: 'calc(24px + var(--dsh-content-font-delta, 0px))',
    textAlign: 'left', borderRadius: 'var(--dsw-radius-sm, 6px)' },
  bodyWrap: { display: 'flex', flexDirection: 'column' },
  terminalWrap: { margin: '4px 0 4px 4px', border: '0.5px solid var(--dsw-alias-border-l1)', borderRadius: 'var(--dsw-radius-lg, 10px)', overflow: 'hidden' },
  ioCard: { border: '0.5px solid var(--dsw-alias-border-l1)', borderRadius: 'var(--dsw-radius-lg, 10px)',
    background: 'var(--dsw-alias-markdown-code-block)', font: 'var(--dsw-font-markdown-code-block-small, 12px/18px monospace)',
    display: 'flex', flexDirection: 'column', margin: '4px 0 4px 4px', overflow: 'hidden' },
  ioSection: { display: 'grid', gridTemplateColumns: 'max-content 1fr', alignItems: 'baseline', columnGap: '14px',
    maxHeight: '180px', padding: '10px 14px', overflowY: 'auto' },
  ioLabel: { color: 'var(--dsw-alias-label-caption)', alignSelf: 'start', position: 'sticky', top: 0,
    fontFamily: 'var(--ds-font-family-sans, inherit)', fontSize: '12px' },
  ioDivider: { background: 'var(--dsw-alias-border-l2)', flex: 'none', height: '0.5px' },
  ioText: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', minWidth: 0, color: 'var(--dsw-alias-label-secondary)', margin: 0, font: 'inherit' },
  diffWrap: { display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 },
  diffHead: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px' },
  diffPre: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0, padding: '6px 8px', borderRadius: '6px',
    font: 'inherit', maxHeight: '140px', overflow: 'auto', color: 'var(--dsw-alias-label-primary)' },
  diffDelBg: { background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #d93025) 8%, transparent)' },
  diffAddBg: { background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary, #1e8e3e) 8%, transparent)' },
  metaFoot: { display: 'flex', alignItems: 'center', gap: '10px', padding: '6px 14px',
    fontFamily: 'var(--ds-font-family-sans, inherit)', fontSize: '11px', color: 'var(--dsw-alias-label-caption)' },
};

const agyToolCopy = {
  zh: {
    'category.read': '读取', 'category.edit': '修改', 'category.write': '写入', 'category.command': '执行命令',
    'category.subagent': '子代理', 'category.mcp': 'MCP', 'category.search': '搜索', 'category.other': '工具',
    'server.remote': '远程主机', 'server.playwright': '浏览器', 'server.knowledge': '知识库', 'server.windows': '桌面控制',
    'state.pending': '等待中', 'state.in_progress': '运行中', 'state.completed': '已完成',
    'state.failed': '失败', 'state.cancelled': '已取消', 'state.interrupted': '结果未确认',
    output: '输出', targets: '路径', target: '输入', command: '命令', diff: '改动',
    lines: '行', before: '修改前', after: '修改后', unknown: '—', ms: '毫秒', seconds: '秒',
    copy: '复制', copied: '已复制', collapse: '收起', noOutput: '无输出', expandRest: '展开其余 {n} 行',
    commandLine: '第 {n} 行', exitCode: '退出码 {code}', noExitCode: '已退出',
  },
  en: {
    'category.read': 'Read', 'category.edit': 'Edit', 'category.write': 'Write', 'category.command': 'Run command',
    'category.subagent': 'Subagent', 'category.mcp': 'MCP', 'category.search': 'Search', 'category.other': 'Tool',
    'server.remote': 'Remote', 'server.playwright': 'Browser', 'server.knowledge': 'Knowledge', 'server.windows': 'Desktop',
    'state.pending': 'Pending', 'state.in_progress': 'Running', 'state.completed': 'Completed',
    'state.failed': 'Failed', 'state.cancelled': 'Cancelled', 'state.interrupted': 'Unconfirmed',
    output: 'Output', targets: 'Paths', target: 'Input', command: 'Command', diff: 'Changes',
    lines: 'lines', before: 'Before', after: 'After', unknown: '—', ms: 'ms', seconds: 's',
    copy: 'Copy', copied: 'Copied', collapse: 'Collapse', noOutput: 'No output', expandRest: 'Show {n} more lines',
    commandLine: 'Line {n}', exitCode: 'Exit {code}', noExitCode: 'Exited',
  },
};

function normalizeToolPath(raw) {
  if (typeof raw !== 'string') return '';
  let value = raw.trim().replace(/^file:\/{2,3}(?=[a-z]:[\\/])/iu, '');
  if (/^\/[a-z]:[\\/]/iu.test(value)) value = value.slice(1);
  return value;
}

function splitPathAndLine(raw) {
  const normalized = normalizeToolPath(raw);
  const match = /^(.+?):(\d+)$/u.exec(normalized);
  if (match && !/^[a-z]$/iu.test(match[1])) return { path: match[1], line: Number(match[2]) };
  return { path: normalized, line: undefined };
}

function shortenToolPath(raw, cwd) {
  const { path, line } = splitPathAndLine(raw);
  if (!path) return '';
  const slashPath = path.replace(/\\/gu, '/');
  let label = slashPath;
  if (typeof cwd === 'string' && cwd) {
    const base = normalizeToolPath(cwd).replace(/\\/gu, '/').replace(/\/+$/u, '');
    if (base && slashPath.toLowerCase().startsWith(`${base.toLowerCase()}/`)) {
      label = slashPath.slice(base.length + 1);
    }
  }
  if (label === slashPath) {
    const parts = slashPath.split('/').filter(Boolean);
    if (parts.length > 2) label = parts.slice(-2).join('/');
  }
  return line !== undefined ? `${label}:${line}` : label;
}

function looksLikePath(value) {
  return typeof value === 'string' && (/^(?:\/)?[a-z]:[\\/]/iu.test(value) || value.startsWith('\\\\') || value.startsWith('/'));
}

function formatAgyToolHeader(state, t, cwd) {
  const rawTitle = (state.title || '').trim();
  const rawTarget = (state.target || '').trim();
  const cleanTitle = rawTitle.replace(/^Run\s+/iu, '').trim();

  // MCP bridged tools: mcp_dsh_mcp__<server>__<tool>, mcp_dsh_remote_<op>, mcp_dsh_<tool>
  const mcpServerMatch = /^mcp_dsh_mcp__([a-z0-9_-]+?)__(.+)$/iu.exec(cleanTitle);
  if (mcpServerMatch) {
    const serverKey = mcpServerMatch[1].toLowerCase();
    const serverLabel = agyToolCopy.en[`server.${serverKey}`] ? t(`server.${serverKey}`) : mcpServerMatch[1];
    return { title: serverLabel, summary: mcpServerMatch[2], tooltip: cleanTitle, filePath: undefined, fileLine: undefined };
  }
  const remoteMatch = /^mcp_dsh_remote_(.+)$/iu.exec(cleanTitle);
  if (remoteMatch) {
    return { title: t('server.remote'), summary: remoteMatch[1], tooltip: cleanTitle, filePath: undefined, fileLine: undefined };
  }
  const dshBridgeMatch = /^mcp_dsh_(.+)$/iu.exec(cleanTitle);
  if (dshBridgeMatch) {
    const verb = state.category === 'subagent' ? t('category.subagent') : t('category.mcp');
    const summary = rawTarget && rawTarget !== rawTitle ? rawTarget : dshBridgeMatch[1];
    return { title: verb, summary, tooltip: summary, filePath: undefined, fileLine: undefined };
  }

  // File operations: strip noisy "File /C:/..." or "Read /C:/..." prefixes
  if (state.category === 'read' || state.category === 'edit' || state.category === 'write') {
    const stripped = rawTitle.replace(/^(?:File|Read|View|Edit|Write|Create|Save)\s+/iu, '').trim();
    const candidate = rawTarget || state.paths?.[0] || (looksLikePath(stripped) ? stripped : '');
    if (candidate) {
      const { path: fullPath, line } = splitPathAndLine(candidate);
      return {
        title: t(`category.${state.category}`),
        summary: shortenToolPath(candidate, cwd),
        tooltip: line !== undefined ? `${fullPath}:${line}` : fullPath,
        filePath: fullPath,
        fileLine: line,
      };
    }
    return {
      title: t(`category.${state.category}`),
      summary: stripped || rawTitle,
      tooltip: stripped || rawTitle,
      filePath: undefined,
      fileLine: undefined,
    };
  }

  if (state.category === 'command') {
    const cmd = (rawTarget || rawTitle).replace(/\s+/gu, ' ').trim();
    return { title: t('category.command'), summary: cmd, tooltip: rawTarget || rawTitle, filePath: undefined, fileLine: undefined };
  }

  const summary = rawTarget && rawTarget !== rawTitle ? rawTarget : cleanTitle || rawTitle;
  return {
    title: t(`category.${state.category}`),
    summary: summary === t(`category.${state.category}`) ? '' : summary,
    tooltip: rawTarget || rawTitle,
    filePath: undefined,
    fileLine: undefined,
  };
}

function agyDiffTotals(diffs) {
  if (!Array.isArray(diffs) || !diffs.length) return null;
  let added = 0, removed = 0, valid = false;
  for (const diff of diffs) {
    if (typeof diff.before === 'number' && typeof diff.after === 'number') {
      valid = true;
      if (diff.after >= diff.before) added += diff.after - diff.before;
      else removed += diff.before - diff.after;
    }
  }
  if (!valid || (added === 0 && removed === 0)) return null;
  return { added, removed };
}

function fallbackIcon(h, category) {
  const props = { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4,
    strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { flexShrink: 0 } };
  if (category === 'read') return h('svg', props, h('path', { d: 'M3 2.5h6.5L13 6v7.5H3z' }), h('path', { d: 'M9.5 2.5V6H13' }));
  if (category === 'edit' || category === 'write') return h('svg', props, h('path', { d: 'M11.5 2.5l2 2-7.5 7.5-2.5.5.5-2.5z' }));
  if (category === 'command') return h('svg', props, h('path', { d: 'M3.5 5l3 3-3 3' }), h('path', { d: 'M8 11h4.5' }));
  if (category === 'search') return h('svg', props, h('circle', { cx: 7, cy: 7, r: 4 }), h('path', { d: 'M10.2 10.2L13.5 13.5' }));
  if (category === 'subagent') return h('svg', props, h('circle', { cx: 6, cy: 5.5, r: 2 }), h('path', { d: 'M2.5 13c.4-2 1.8-3 3.5-3s3.1 1 3.5 3' }), h('circle', { cx: 11, cy: 6.5, r: 1.5 }), h('path', { d: 'M11 9.5c1.3 0 2.3.7 2.6 2.2' }));
  return h('svg', props, h('path', { d: 'M8 2.5l1.3 3.7L13 7.5l-3.7 1.3L8 12.5l-1.3-3.7L3 7.5l3.7-1.3z' }));
}

function nativeIcon(h, primitives, category) {
  if (!primitives) return fallbackIcon(h, category);
  const Pick = category === 'read' ? primitives.IconBrowseOutlineRegular
    : category === 'edit' || category === 'write' ? primitives.IconEditOutlineRegular
    : category === 'command' ? primitives.IconApiOutlineRegular
    : category === 'search' ? primitives.IconSearchOutlineRegular
    : category === 'subagent' ? primitives.IconUsersOutlineRegular
    : category === 'mcp' ? primitives.IconSparkleRegular
    : primitives.IconCodeOutlineRegular;
  return Pick ? h(Pick, { size: 14 }) : fallbackIcon(h, category);
}

function terminalLabelsFor(t) {
  return {
    commandLine: n => t('commandLine').replace('{n}', String(n)),
    signal: s => String(s),
    exitCode: code => t('exitCode').replace('{code}', String(code)),
    noExitCode: t('noExitCode'),
    running: t('state.in_progress'),
    failed: t('state.failed'),
    done: t('state.completed'),
    copy: t('copy'),
    copied: t('copied'),
    noOutput: t('noOutput'),
    collapseAria: t('collapse'),
    collapse: t('collapse'),
    expandAria: n => t('expandRest').replace('{n}', String(n)),
    expand: n => t('expandRest').replace('{n}', String(n)),
  };
}

function createAgyToolCard(React, primitives) {
  const h = React.createElement;
  const DisclosureRow = primitives?.DisclosureRow;
  const TextShimmer = primitives?.TextShimmer;
  const TerminalBlock = primitives?.TerminalBlock;

  return function AgyToolCard({ node, t = key => agyToolCopy.en[key], useDisclosure, cwd, openFile }) {
    const localState = React.useState ? React.useState(false) : [false, () => {}];
    const disclosure = typeof useDisclosure === 'function' ? useDisclosure() : {
      expanded: localState[0],
      toggle: () => localState[1](value => !value),
    };
    const { state, interrupted, end } = node.data;
    const status = interrupted ? 'interrupted' : state.status;
    const running = status === 'in_progress' || status === 'pending';
    const isError = status === 'failed';
    const isWarn = status === 'cancelled' || status === 'interrupted';
    const duration = Math.max(0, (state.settledAt ?? end ?? Date.now()) - state.startedAt);
    const elapsed = duration < 1000 ? `${duration} ${t('ms')}` : `${(duration / 1000).toFixed(1)} ${t('seconds')}`;

    const header = formatAgyToolHeader(state, t, cwd);
    const diffStat = !isError && !isWarn ? agyDiffTotals(state.diffs) : null;
    const normalizedPaths = (state.paths ?? []).map(normalizeToolPath).filter(Boolean);
    const normalizedTarget = state.category === 'read' || state.category === 'edit' || state.category === 'write'
      ? normalizeToolPath(state.target) : state.target;
    const hasDetails = Boolean(normalizedTarget || normalizedPaths.length || state.output || state.diffs?.length);
    const expandable = hasDetails;
    const open = Boolean(disclosure.expanded && expandable);
    const icon = nativeIcon(h, primitives, state.category);

    const wrapShimmer = children => TextShimmer ? h(TextShimmer, null, children) : children;

    const onOpenFile = header.filePath && typeof openFile === 'function' && !isError && !isWarn
      ? event => {
        event.stopPropagation();
        if (header.fileLine !== undefined) openFile(header.filePath, { line: header.fileLine });
        else openFile(header.filePath);
      }
      : undefined;

    const summaryStyle = isError ? { ...agyToolStyles.summary, ...agyToolStyles.errorText }
      : isWarn ? { ...agyToolStyles.summary, ...agyToolStyles.warnText } : agyToolStyles.summary;

    const summaryEl = header.summary ? (
      onOpenFile
        ? h('button', { type: 'button', style: agyToolStyles.fileLink, title: header.tooltip, onClick: onOpenFile }, wrapShimmer(header.summary))
        : h('span', { style: summaryStyle, title: header.tooltip }, wrapShimmer(header.summary))
    ) : null;

    const statusCue = isError
      ? h('span', { style: { ...agyToolStyles.suffix, ...agyToolStyles.errorText }, role: 'status' }, t('state.failed'))
      : isWarn
        ? h('span', { style: { ...agyToolStyles.suffix, ...agyToolStyles.warnText }, role: 'status' }, t(`state.${status}`))
        : null;

    const diffCue = diffStat
      ? h('span', { style: agyToolStyles.diffStat },
        diffStat.added > 0 && h('span', { style: agyToolStyles.diffAdd }, `+${diffStat.added}`),
        diffStat.added > 0 && diffStat.removed > 0 && ' ',
        diffStat.removed > 0 && h('span', { style: agyToolStyles.diffDel }, `-${diffStat.removed}`))
      : null;

    const collapsedContent = (summaryEl || statusCue || diffCue)
      ? h(React.Fragment ?? 'span', null,
        h('span', { style: agyToolStyles.sep, 'data-shimmer-decoration': true, 'aria-hidden': true }),
        summaryEl,
        statusCue,
        diffCue)
      : null;

    let expandedContent = null;
    if (open) {
      if (state.category === 'command' && TerminalBlock && normalizedTarget) {
        expandedContent = h('div', { style: agyToolStyles.bodyWrap },
          h('div', { style: agyToolStyles.terminalWrap },
            h(TerminalBlock, {
              command: normalizedTarget,
              output: state.output || '',
              running,
              exitCode: isError ? 1 : status === 'completed' ? 0 : undefined,
              maxLines: 20,
              labels: terminalLabelsFor(t),
            })));
      } else {
        const sections = [];
        const pushSection = (key, label, content) => {
          if (sections.length) sections.push(h('span', { key: `div-${key}`, style: agyToolStyles.ioDivider, 'aria-hidden': true }));
          sections.push(h('div', { key, style: agyToolStyles.ioSection },
            h('span', { style: agyToolStyles.ioLabel }, label),
            content));
        };
        if (normalizedTarget) {
          pushSection('target', state.category === 'command' ? t('command') : t('target'),
            h('pre', { style: agyToolStyles.ioText }, normalizedTarget));
        }
        const extraPaths = normalizedPaths.filter(path => path !== normalizedTarget);
        if (extraPaths.length) {
          pushSection('paths', t('targets'), h('pre', { style: agyToolStyles.ioText }, extraPaths.join('\n')));
        }
        if (state.output) {
          pushSection('output', t('output'), h('pre', {
            style: isError ? { ...agyToolStyles.ioText, ...agyToolStyles.errorText } : agyToolStyles.ioText,
          }, state.output));
        }
        if (state.diffs?.length) {
          pushSection('diffs', t('diff'), h('div', { style: agyToolStyles.diffWrap },
            ...state.diffs.map((diff, index) => h('div', { key: `d-${index}`, style: agyToolStyles.diffWrap },
              h('div', { style: agyToolStyles.diffHead },
                `${normalizeToolPath(diff.path) || t('diff')} · ${diff.before ?? t('unknown')} → ${diff.after ?? t('unknown')} ${t('lines')}`),
              diff.oldPreview && h('pre', { style: { ...agyToolStyles.diffPre, ...agyToolStyles.diffDelBg } }, diff.oldPreview),
              diff.newPreview && h('pre', { style: { ...agyToolStyles.diffPre, ...agyToolStyles.diffAddBg } }, diff.newPreview)))));
        }
        if (state.settledAt !== undefined || interrupted) {
          sections.push(h('span', { key: 'div-meta', style: agyToolStyles.ioDivider, 'aria-hidden': true }));
          sections.push(h('div', { key: 'meta', style: agyToolStyles.metaFoot },
            h('span', null, t(`state.${status}`)),
            h('span', null, elapsed)));
        }
        expandedContent = h('div', { style: agyToolStyles.bodyWrap },
          h('div', { style: agyToolStyles.ioCard }, ...sections));
      }
    }

    if (DisclosureRow) {
      return h('div', { style: agyToolStyles.root, 'data-agy-tool-status': status, 'data-agy-tool-category': state.category },
        h(DisclosureRow, {
          icon,
          title: header.title,
          running,
          open,
          expandable,
          expandOnRowClick: true,
          keepContentWhenOpen: true,
          onToggle: disclosure.toggle,
          collapsedContent,
        }, expandedContent));
    }

    // Fallback when @deepseek-ai/dsh-client-ui-primitives is unavailable (e.g., portable unit tests)
    const chevron = h('svg', { width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5,
      strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      style: { flexShrink: 0, transform: open ? 'rotate(90deg)' : undefined, opacity: 0.65 } },
    h('path', { d: 'M4.5 2.5L8 6l-3.5 3.5' }));
    return h('div', { style: agyToolStyles.root, 'data-agy-tool-status': status, 'data-agy-tool-category': state.category },
      h('button', {
        type: 'button',
        style: expandable ? { ...agyToolStyles.fallbackRow, cursor: 'pointer' } : agyToolStyles.fallbackRow,
        'data-expandable': expandable ? 'true' : undefined,
        'aria-expanded': expandable ? open : undefined,
        onClick: expandable ? disclosure.toggle : undefined,
      },
      expandable && chevron,
      icon,
      h('span', { style: { fontWeight: 400 } }, header.title),
      collapsedContent),
      expandedContent);
  };
}

function loadAgyPrimitives(req) {
  try { return req?.('@deepseek-ai/dsh-client-ui-primitives'); }
  catch { return undefined; }
}

function registerAgyToolCards(ctx, React, primitives) {
  const slots = ctx.slots;
  if (typeof slots?.inject !== 'function' || typeof slots.register !== 'function' || typeof ctx.inject !== 'function') return;
  return ctx.inject(['uiConversation'], scope => {
    if (typeof scope.uiConversation?.events?.register !== 'function') return;
    const slot = 'conversation.chat.node';
    const locale = `${AGY_TOOL_CARD}-card`;
    if (typeof scope.locale?.register === 'function') {
      scope.effect?.(() => scope.locale.register(locale, agyToolCopy), 'Antigravity tool cards locale');
    }
    const View = createAgyToolCard(React, primitives);
    return scope.slots.inject(slot, () => {
      const unregisterSlot = scope.slots.register({ name: slot, key: AGY_TOOL_CARD, locale }, View);
      let unregisterEvent;
      try { unregisterEvent = scope.uiConversation.events.register(agyToolDefinition()); }
      catch { unregisterSlot(); return; }
      // Only a running, mounted Chat seat advertises support. A short lease
      // recovers after an unclean browser exit without keeping server state by tab.
      const signal = new AbortController();
      const advertise = () => {
        const connection = scope.get('connection');
        if (connection?.isLoopback !== false) {
          void Promise.resolve(connection?.rpc?.call?.('/api', 'subscriptions-enhanced-gemini',
            { action: 'tool-cards-v1' }, signal.signal)).catch(() => {});
        }
      };
      const off = scope.on('connection/reset', advertise);
      const timer = setInterval(advertise, 30_000);
      queueMicrotask(() => { if (!signal.signal.aborted) advertise(); });
      return () => { signal.abort(); clearInterval(timer); off(); unregisterEvent(); unregisterSlot(); };
    });
  });
}

return module.exports; } });
