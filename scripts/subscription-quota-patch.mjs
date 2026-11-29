// Pool routing and the existing interactive usage RPC already share this cache.
// Keep its lifetime independent of routing, and never call those fetch paths from peek.
export function patchSubscriptionQuota(host, replace) {
  host = 'import { createSubscriptionQuota, registerSubscriptionQuota, summarizePoolQuota } from "./subscription-quota.js";\n' + host;
  host = replace(host, '\tlet poolUsage;', `\tlet poolUsage;
	const quota = createSubscriptionQuota({
		poolPeek: (provider, now) => poolUsage.peek(provider, now),
		googlePeek: (now) => google.ctx.get("antigravityQuota")?.peek(now),
		googleRoutes: () => google.ctx.get("antigravityQuota")?.publicRoutes()
	});`);
  host = replace(host, '\tif (poolConfig?.enabled !== false && adapters.size >= 1) {\n\t\tconst fetcherFor = (provider, account) => {', '\tconst fetcherFor = (provider, account) => {');
  host = replace(host, '\t\t};\n\t\tpoolHealth = new PoolHealthRegistry();\n\t\tpoolUsage = new PoolUsageTracker(fetcherFor);', '\t};\n\tpoolUsage = new PoolUsageTracker(fetcherFor);\n\tif (poolConfig?.enabled !== false && adapters.size >= 1) {\n\t\tpoolHealth = new PoolHealthRegistry();');
  // Read only successful snapshots and timestamps; never enumerate accounts
  // from disk or invoke a fetcher to determine whether the cache is populated.
  host = replace(host, '\t/** Recheck after an inference quota failure without erasing another model lane\'s exhaustion. */', `\tpeek(provider, now) {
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
  host = replace(host, '\tconst authChanged = (provider, account) => {', '\tconst authChanged = (provider, account) => {\n\t\tquota.clearPublicRoutes(provider);');
  host = replace(host, '\t\t\tawait preferences.set(provider, validated);', '\t\t\tawait preferences.set(provider, validated);\n\t\t\tquota.clearPublicRoutes(provider);');
  host = replace(host, '\t\tconst registeredNames = /* @__PURE__ */ new Map();', '\t\tregisterSubscriptionQuota(toolsCtx.tools, quota.peek);\n\t\tconst registeredNames = /* @__PURE__ */ new Map();');
  return host;
}
