// Pool routing and the existing interactive usage RPC already share this cache.
// Keep its lifetime independent of routing, and never call those fetch paths from peek.
export function patchSubscriptionQuota(host, replace) {
  host = 'import { createSubscriptionQuota, registerSubscriptionQuota, summarizePoolQuota } from "./subscription-quota.js";\n'
    + 'import { createRemoteQuotaState, REMOTE_QUOTA_DEFAULT_PORT, startRemoteQuotaServer } from "./remote-quota-host.js";\n' + host;
  host = replace(host, '\tlet poolUsage;', `\tlet poolUsage, remoteQuota;
	const quota = createSubscriptionQuota({
		poolPeek: (provider, now) => poolUsage.peek(provider, now),
		googlePeek: (now) => google.ctx.get("antigravityQuota")?.peek(now),
		googleRoutes: () => google.ctx.get("antigravityQuota")?.publicRoutes()
	});`);
  host = replace(host, '\tif (poolConfig?.enabled !== false && adapters.size >= 1) {\n\t\tconst fetcherFor = (provider, account) => {', '\tconst fetcherFor = (provider, account) => {');
  host = replace(host, '\t\t};\n\t\tpoolHealth = new PoolHealthRegistry();\n\t\tpoolUsage = new PoolUsageTracker(fetcherFor);', '\t};\n\tpoolUsage = new PoolUsageTracker(fetcherFor);\n\tif (poolConfig?.enabled !== false && adapters.size >= 1) {\n\t\tpoolHealth = new PoolHealthRegistry();');
  // Read snapshots and cooldown timestamps without touching routing or I/O.
  host = replace(host, '\t/** Recheck after an inference quota failure without erasing another model lane\'s exhaustion. */', `\tpeekAccount(provider, account, now) {
		const entry = this.entries.get(provider + "/" + account);
		if (!entry) return;
		const success = entry.snapshot !== void 0;
		return {
			...(entry.snapshot ?? entry.lastSnapshot),
			fetchedAt: success ? entry.fetchedAt ?? entry.at : entry.lastSnapshotAt,
			stale: !success || now - entry.at >= this.ttlMs,
			refreshFailed: !success,
			retryAt: success ? void 0 : entry.at + entry.cooldownMs
		};
	}
	peek(provider, now) {
		const samples = [];
		for (const [key, entry] of this.entries) {
			if (!key.startsWith(\x60\x24{provider}/\x60)) continue;
			const snapshot = entry.snapshot ?? entry.lastSnapshot;
			const at = entry.snapshot === void 0 ? entry.lastSnapshotAt : entry.fetchedAt ?? entry.at;
			samples.push({ snapshot, at, expired: entry.snapshot === void 0 || now - entry.at >= this.ttlMs });
		}
		return summarizePoolQuota(samples, now);
	}
	/** Recheck after an inference quota failure without erasing another model lane's exhaustion. */`);
  // Capture the already visible public catalog before custom tier IDs are
  // appended. A local override is not proof that a new ID is public.
  host = replace(host, '\t\tfor (const model of await this.options.pool()?.modelsForProvider(this.options.provider) ?? []) {', `\t\tthis.options.onPublicRoutes?.([...result.keys()].filter(id => !id.startsWith(ACCOUNT_MODEL_PREFIX)));
		for (const model of await this.options.pool()?.modelsForProvider(this.options.provider) ?? []) {`);
  host = replace(host, '\t\t\tsettings: preferences,\n\t\t\tpool: () => poolAdapter,', `\t\t\tsettings: preferences,
			onPublicRoutes: ids => quota.setPublicRoutes(provider, overridden.has(provider)
				? ids.filter(id => DEFAULT_MODELS[provider].some(model => model.id === id)) : ids),
			pool: () => poolAdapter,`);
  host = replace(host, '\tconst authChanged = (provider, account) => {', '\tconst authChanged = (provider, account) => {\n\t\tquota.clearPublicRoutes(provider);\n\t\tremoteQuota?.authChanged(provider, account);');
  host = replace(host, '\tpoolUsage = new PoolUsageTracker(fetcherFor);', `\tpoolUsage = new PoolUsageTracker(fetcherFor);
	const remoteQuotaPort = config.remoteQuotaPort ?? REMOTE_QUOTA_DEFAULT_PORT;
	if (remoteQuotaPort !== 0) {
		ctx.effect(() => {
			const state = createRemoteQuotaState({
				listAccounts: async provider => (await accountTokens.get(provider)?.list() ?? [])
					.map(({ key, session }) => ({ key, plan: planOf(provider, session) })),
				poolPeek: (provider, key, now) => poolUsage.peekAccount(provider, key, now),
				poolRefresh: (provider, key) => poolUsage.displaySnapshotFor(provider, key, true),
				googlePeek: now => google.ctx.get("antigravityQuota")?.remotePeek(now),
				googleRefresh: signal => google.ctx.get("antigravityQuota")?.refresh(signal),
			});
			const { server, close } = startRemoteQuotaServer(state, remoteQuotaPort, onWarn);
			server.once("listening", () => { remoteQuota = state; void state.syncAccounts(); });
			return () => { remoteQuota = void 0; return close(); };
		}, "subscriptions-enhanced: loopback quota service");
	}`);
  host = replace(host, '\t\t\tawait preferences.set(provider, validated);', '\t\t\tawait preferences.set(provider, validated);\n\t\t\tquota.clearPublicRoutes(provider);');
  host = replace(host, '\t\tconst registeredNames = /* @__PURE__ */ new Map();', '\t\tregisterSubscriptionQuota(toolsCtx.tools, quota.peek);\n\t\tconst registeredNames = /* @__PURE__ */ new Map();');
  return host;
}
