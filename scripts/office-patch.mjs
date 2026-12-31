// Integrate at the upstream account, dispatch and presentation boundaries.
// Keep defaults and authorization separate: a pool is never consent to spend.
export function patchOfficeHost(host, replaceOnce) {
  const patch = (old, next) => { host = replaceOnce(host, old, next); };
  patch('pool: z.object({\n\t\tenabled: z.boolean().default(true),', `pool: z.object({
		enabled: z.boolean().description("允许模型请求在账号池内选用账号。办公默认仅用默认账号或指定的独立账号。"),`);
  patch('autoAccounts: z.boolean().default(true),', 'autoAccounts: z.boolean(),');
  patch('const poolConfig = config.pool;', 'const poolConfig = policy.pool;');
  patch('const remoteQuotaPort = config.remoteQuotaPort ?? REMOTE_QUOTA_DEFAULT_PORT;', 'const { remoteQuotaPort } = policy;');

  // Keep the stored selection distinct from the first *valid* login. Otherwise
  // filtering a damaged entry (or refreshing a sibling) promotes another user.
  // Single-login legacy documents already have a real key before this branch.
  patch('if (record$2.default !== void 0 && typeof record$2.default !== "string") {\n\t\t\tconsole.warn(`subscriptions auth store: entry "${provider}" default is not a string; skipped`);\n\t\t\tcontinue;\n\t\t}\n\t\tconst kept = {};', 'const kept = Object.create(null);');
  patch('const validDefault = record$2.default === void 0 || record$2.default in kept ? record$2.default : Object.keys(kept)[0];',
    'const validDefault = record$2.default;');
  patch('default: entry?.default ?? account,', 'default: entry ? entry.default : account,');
  patch('async function listAccounts(provider, path = authFilePath()) {', 'async function listAccounts(provider, path = authFilePath(), preserveDefault = false) {');
  patch('const accounts = Object.entries(entry.accounts).map(([key, session]) => ({\n\t\tkey,', `// Personal profiles historically skipped a whole malformed provider.
	if (!preserveDefault && entry.default !== undefined && typeof entry.default !== "string") return [];
	const accounts = Object.entries(entry.accounts).map(([key, session]) => ({
		...preserveDefault ? { isDefault: key === entry.default && key.trim().length > 0 } : {},
		key,`);
  patch('list: () => listAccounts(provider),', 'list: () => listAccounts(provider, undefined, options.preserveDefault),');
  patch('return (await this.list())[0]?.key;', 'return (await this.list()).find(entry => entry.isDefault !== false)?.key;');
  patch('const entries = await listAccounts(provider);', 'const entries = await listAccounts(provider, undefined, this.poolUsage?.policy?.office);');
  patch('isDefault: index === 0,\n\t\t\t\t\texpiresAt: session.expiresAt,', 'isDefault: entries[index].isDefault ?? index === 0,\n\t\t\t\t\texpiresAt: session.expiresAt,');
  patch('return listed.map(({ key, session }) => ({\n\t\t\t\tkey,', 'return listed.map(({ key, session, isDefault }) => ({\n\t\t\t\tkey, isDefault,');
  patch('const members = (pooling ? accounts : accounts.slice(0, 1)).map((entry) => entry.key);', `const members = (pooling ? accounts : accounts.slice(0, 1).filter(entry => entry.isDefault !== false)).map((entry) => entry.key);
		if (!members.length) throw new LlmError("image_generate: 请在设置 → 模型中选择有效的默认账号。", "MISSING_CREDENTIAL");`);
  patch('const key = account ?? (await withAbortSignal(this.options.accounts, signal))[0]?.key;',
    'const key = account ?? (await withAbortSignal(this.options.accounts, signal)).find(entry => entry.isDefault !== false)?.key;');

  // Never silently promote a second account on permanent grant rejection.
  // Retain a fingerprint, not the credentials, and retry only after a new login.
  patch('var TokenManager = class {\n\tinflight;', 'var TokenManager = class {\n\tinflight;\n\trejectedLogin;');
  patch('if (!forceRefresh && session.expiresAt - Date.now() > this.options.preemptMs) return session;', `if (this.rejectedLogin) {
			if (this.rejectedLogin === tokenHash(JSON.stringify([session.accessToken, session.refreshToken])))
				throw new LlmError(this.options.displayName + " 登录已失效，请在设置 → 模型中重新登录或移除该账号。", "INVALID_CREDENTIAL");
			this.rejectedLogin = undefined;
		}
		if (!forceRefresh && session.expiresAt - Date.now() > this.options.preemptMs) return session;`);
  patch('await this.options.remove(session);\n\t\t\tthis.options.onRemoved?.();', `if (this.options.preserveDefault) {
				requireSameLogin(await this.options.load(), session);
				this.rejectedLogin = tokenHash(JSON.stringify([session.accessToken, session.refreshToken]));
			} else {
				await this.options.remove(session);
				this.options.onRemoved?.();
			}`);
  patch('...this.options.makeOptions(account),', '...this.options.makeOptions(account),\n\t\t\t\tpreserveDefault: this.options.preserveDefault,');
  for (const id of ['codex', 'claude', 'grok', 'copilot']) {
    const route = `new AccountTokenManager({\n\t\t\t\tprovider: "${id}",`;
    patch(route, route + '\n\t\t\t\tpreserveDefault: policy.office,');
  }

  // The non-pooled adapter normally scans all accounts. Keep independent and
  // manually declared routes intact but restrict the ordinary fallback itself.
  patch('const route = new AccountPreferencesAdapter({\n\t\t\tprovider,', `const route = new AccountPreferencesAdapter({
			provider,
			defaultOnly: policy.office && !policy.pool.autoAccounts,`);
  patch('for (const { key } of await withAbortSignal(this.options.accounts, signal)) {', `const accounts = await withAbortSignal(this.options.accounts, signal);
		if (this.options.defaultOnly && accounts.length && !accounts[0].isDefault) throw new LlmError("请在设置 → 模型中选择有效的默认账号。", "MISSING_CREDENTIAL");
		for (const { key } of this.options.defaultOnly ? accounts.slice(0, 1) : accounts) {`);
  patch('if (accountAllowsPool(preferences, model.id) && this.options.settings.visible',
    'if ((!this.options.defaultOnly || catalogs[0].isDefault && key === catalogs[0].key) && accountAllowsPool(preferences, model.id) && this.options.settings.visible');

  // Use one tracker for all Codex paths: explicit account, ordinary model,
  // hand-built family, tools and auto-pool. Unknown usage is not proof of exhaustion.
  patch('poolUsage = new PoolUsageTracker(fetcherFor);', `poolUsage = new PoolUsageTracker(fetcherFor);
	poolUsage.policy = policy;`);
  // A stale "still included" snapshot cannot authorize the first call after
  // expiry while its live check already says the account has run out.
  patch('if (!quota.exhausted && !quota.creditFunded && entry.at !== Number.NEGATIVE_INFINITY) {', `if (!(member.provider === "codex" && this.policy?.allowCodexCredits === false)
					&& !quota.exhausted && !quota.creditFunded && entry.at !== Number.NEGATIVE_INFINITY) {`);
  patch('const windows = (entry.snapshot.windows ?? []).filter((window) => windowApplies(window, member.model));', `const protect = member.provider === "codex" && this.policy?.allowCodexCredits === false;
		const windows = (entry.snapshot.windows ?? []).filter((window) => windowApplies(window, member.model)
			&& (!protect || window.resetsAt === undefined || window.resetsAt > Date.now()));`);
  patch('const creditFunded = windowExhausted && codexCreditsFunded(entry.snapshot, member.provider);',
    'const creditFunded = windowExhausted && !protect && codexCreditsFunded(entry.snapshot, member.provider);');
  patch('const message = `pool "${poolId}": all currently usable accounts', `const message = this.options.usage.policy?.allowCodexCredits === false && usable.some(member => member.provider === "codex")
				? CODEX_INCLUDED_ONLY : \`pool "\${poolId}": all currently usable accounts`);
  patch('function apply(ctx, config) {', `const CODEX_INCLUDED_ONLY = "Codex 套餐额度已用完，未允许使用额外 credits。请等待额度重置，或在设置 → 模型刷新用量。";
function apply(ctx, config) {`);
  patch('const imagePool = new ImageAccountPool({\n\t\tenabled: config.pool?.enabled !== false && (config.pool?.autoAccounts ?? config.pool?.autoFamilies ?? true),', `const checkCodex = policy.allowCodexCredits ? undefined : async (account, model, signal) => {
		const quota = await withAbortSignal(() => poolUsage.quotaFor({ provider: "codex", account, model }), signal);
		if (quota.exhausted) throw new LlmError(CODEX_INCLUDED_ONLY, QUOTA_EXCEEDED_CODE);
	};
	const imagePool = new ImageAccountPool({
		enabled: policy.imageAccountPool,
		checkCodex,`);
  patch('adapter = new CodexAdapter({', 'adapter = new CodexAdapter({\n\t\t\t\tcheckCodex,');
  patch('let session = await this.options.tokens.session(account);\n\t\t\tlet response = await this.request(options, session, watchdog.signal);\n\t\t\tif (response.status === 401) {\n\t\t\t\tsession = await this.options.tokens.session(account, true);\n\t\t\t\tresponse = await this.request(options, session, watchdog.signal);\n\t\t\t}\n\t\t\tif (!response.ok) throw await httpLlmError(response, "codex API", {', `if (this.options.checkCodex) {
				account ??= await this.options.tokens.defaultAccount();
				if (account) await this.options.checkCodex(account, options.model, watchdog.signal);
			}
			let session = await this.options.tokens.session(account);
			let response = await this.request(options, session, watchdog.signal);
			if (response.status === 401) {
				session = await this.options.tokens.session(account, true);
				response = await this.request(options, session, watchdog.signal);
			}
			if (!response.ok) throw await httpLlmError(response, "codex API", {`);
  patch('new CodexWebSearchProvider({\n\t\t\t\ttokens,', 'new CodexWebSearchProvider({\n\t\t\t\ttokens, checkCodex,');
  patch('let session;\n\t\ttry {\n\t\t\tsession = await this.options.tokens.session();', `const account = this.options.checkCodex ? await this.options.tokens.defaultAccount() : undefined;
		if (this.options.checkCodex) {
			if (!account) throw new WebError("Codex Web Search requires a logged-in Codex account", "CODEX_AUTH_REQUIRED");
			await this.options.checkCodex(account, CODEX_SEARCH_MODEL, signal);
		}
		let session;
		try {
			session = await this.options.tokens.session(account);`);
  patch('let session = await tokens.session(account);\n\t\t\t\tsignal.throwIfAborted();', `if (provider === "codex") await this.options.checkCodex?.(account, IMAGE_GENERATE_MODEL, signal);
				let session = await tokens.session(account);
				signal.throwIfAborted();`);
  patch('"HTTP_402",\n\t\t\t\t\t"HTTP_404"', '"HTTP_402",\n\t\t\t\t\tQUOTA_EXCEEDED_CODE,\n\t\t\t\t\t"HTTP_404"');

  // Never read reference bytes or contact another vendor for a disabled route.
  patch('createImageGenerateTool({\n\t\t\t\timagePool,', 'createImageGenerateTool({\n\t\t\t\timagePool, office: policy.office,');
  const original = 'The `provider` parameter picks the preferred provider (default gpt); when the preferred one is logged out the other serves as fallback. Within the selected provider, image requests use available subscription accounts; quota or authentication rejection can switch accounts without changing providers.';
  patch(original, '" + (options.office ? "Use only the requested provider (default gpt). Ask the user before changing providers. Never resubmit references to another provider without approval." : ' + JSON.stringify(original) + ') + "');
  patch('description: "Preferred provider (default gpt); the other one serves as fallback when the preferred is logged out."',
    'description: options.office ? "Required destination when specified. Defaults to gpt; no cross-provider fallback." : "Preferred provider (default gpt); the other one serves as fallback when the preferred is logged out."');
  patch('const references = await resolveReferenceImages(args.referenceImages, options.resolveAttachments?.(), exec.signal);\n\t\t\tconst preferGrok = args.provider === "grok";', `const preferGrok = args.provider === "grok";
			if (options.office && args.provider !== undefined && !["gpt", "grok"].includes(args.provider)) throw new Error("image_generate: 请明确选择 GPT 或 Grok。");`);
  patch('const codexReady = codexEnabled &&', 'const codexReady = (!options.office || !preferGrok) && codexEnabled &&');
  patch('const grokReady = grokEnabled &&', 'const grokReady = (!options.office || preferGrok) && grokEnabled &&');
  patch('const useCodex = !useGrok && codexReady;', `const useCodex = !useGrok && codexReady;
			if (options.office && !useGrok && !useCodex) throw new Error("image_generate: " + (preferGrok ? "Grok" : "GPT") + " 图片服务未启用或没有已登录账号。请检查设置；改用另一家前须先征得本人确认。");
			const references = await resolveReferenceImages(args.referenceImages, options.resolveAttachments?.(), exec.signal);`);

  // The status RPC used by the badge used to probe npm even with zero accounts.
  patch('const clientVersion = await this.clientVersions[provider]?.();', `const policy = this.poolUsage?.policy;
		const clientVersion = policy?.office && !entries.length ? undefined : await this.clientVersions[provider]?.();`);
  patch('...clientVersion === void 0 ? {} : { clientVersion }', `...provider === "codex" && policy?.allowCodexCredits === false ? { creditsBlocked: true } : {},
			...clientVersion === void 0 ? {} : { clientVersion }`);
  patch('settings: preferences.get(provider),\n\t\t\t\tmodels: rows,', `settings: preferences.get(provider),
				defaultOnly: policy.office && !policy.pool.autoAccounts,
				models: rows,`);
  return host;
}

export function patchOfficeClient(client, replaceOnce) {
  const patch = (old, next) => { client = replaceOnce(client, old, next); };
  for (const [label, copy, hint] of [
    ['Subscription usage', 'Included Codex quota used up. Extra credits are disabled. Wait for reset or refresh usage in Settings → Models.', 'Only the default account or an explicitly selected independent account is used. The membership settings below do not enable automatic account switching.'],
    ['订阅用量', 'Codex 套餐额度已用完，未允许使用额外 credits。请等待额度重置，或在设置 → 模型刷新用量。', '普通模型仅用默认账号，也可以指定独立账号。下方的账号池名单不会自动开启多账号切换。'],
  ]) patch(`usageBadgeTitle: "${label}",`, `usageBadgeTitle: "${label}",\n\tusageBadgeCodexBlocked: "${copy}",\n\taccountsDefaultOnly: "${hint}",`);
  patch('children: t("accountsHint")', 'children: t(catalog?.defaultOnly ? "accountsDefaultOnly" : "accountsHint")');
  patch('name: statusResp.providers[provider]?.displayName || PROVIDER_NAMES[provider],', 'name: statusResp.providers[provider]?.displayName || PROVIDER_NAMES[provider],\n\t\t\t\t\tcreditsBlocked: statusResp.providers[provider]?.creditsBlocked,');
  patch('children: translate(display.accounts.some(accountHasSpendableCredits)', 'children: translate(display.creditsBlocked ? "usageBadgeCodexBlocked" : display.accounts.some(accountHasSpendableCredits)');
  patch('window$1.scope === void 0 && Number.isFinite(window$1.usedPercent)', 'window$1.scope === void 0 && (window$1.resetsAt === undefined || window$1.resetsAt > Date.now()) && Number.isFinite(window$1.usedPercent)');
  return client;
}
