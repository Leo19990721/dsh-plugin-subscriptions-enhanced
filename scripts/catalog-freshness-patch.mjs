// Patch the upstream catalog cache and its Host wiring; keep presentation and
// account policy on the upstream path, and never treat display fallback as discovery.
const discovery = `/** Retry only the affected account; stay at the hourly cadence when healthy. */
const CATALOG_RETRY_MS = 5 * 6e4;
function catalogFailureDelay(error, failures) {
	const status = error?.status ?? error?.failure?.status;
	const advertised = Math.max(0, error?.retryAfterMs ?? error?.failure?.providerRetryAfterMs ?? 0);
	const hardFailure = isMissingOrInvalidCredential(error) || isDiscoveryAuthFailure(error)
		|| status >= 400 && status < 500 && status !== 408;
	return Math.max(Number.isFinite(advertised) ? advertised : 0, hardFailure
		? CATALOG_REFRESH_INTERVAL_MS : Math.min(CATALOG_REFRESH_INTERVAL_MS, CATALOG_RETRY_MS * 2 ** Math.min(failures - 1, 4)));
}

function fetchAccountCatalog(adapter, catalog, signal) {
	const { account, generation } = catalog;
	return discoverOrRetryAuth((force) => {
		signal.throwIfAborted();
		return adapter.options.tokens.session(account, force);
	}, () => {
		signal.throwIfAborted();
		return adapter.fetchCatalog(account, signal, catalog.lastKnown());
	}, () => {
		if (!signal.aborted && generation === catalog.generation) catalog.invalidate(true);
	});
}

/** Refresh discovery, not the display API that substitutes built-in rows on error. */
async function refreshSubscriptionCatalog(adapter, versionCache, lastVersions, provider, signal, onWarn, batch) {
	try {
		const accounts = await withAbortSignal(() => adapter.options.tokens.list(), signal);
		if (accounts.length === 0) return;
		let version;
		// A force request arriving while the background lookup is pending still
		// owns a real version check and must not inherit the stale-cache shortcut.
		// Invalidate before joining the cache's current request when possible.
		if (batch.force) versionCache?.invalidate();
		batch.checkVersion = () => {
			if (versionCache === void 0) return;
			versionCache.invalidate();
			batch.forcedVersion = versionCache.resolve();
		};
		version = await withAbortSignal(() => versionCache?.resolve(), signal);
		const caches = await Promise.allSettled(accounts.map(async ({ key }) => {
			const cache = await withAbortSignal(() => adapter.catalogFor(key, true), signal);
			await withAbortSignal(() => cache.ensureSeeded(), signal);
			return cache;
		}));
		if (batch.forcedVersion !== void 0) version = await withAbortSignal(() => batch.forcedVersion, signal);
		const versionChanged = lastVersions.has(provider) && lastVersions.get(provider) !== version;
		lastVersions.set(provider, version);
		batch.sealed = true;
		const results = await Promise.allSettled(caches.map(async (result) => {
			if (result.status === "rejected") throw result.reason;
			const cache = result.value;
			if (cache.retired) throw new DOMException("account catalog no longer current", "AbortError");
			if (cache.failure && Date.now() < cache.failure.retryAt) return catalogFailureLabel(cache.failure.error);
			if (!batch.force && !versionChanged && !cache.failure && cache.entry !== void 0 &&
				Date.now() - cache.entry.at < (cache.refreshed ? CATALOG_REFRESH_INTERVAL_MS : DISCOVERY_TTL_MS)) {
				batch.skippedFresh = true;
				return;
			}
			const before = cache.failure;
			try {
				await withAbortSignal(() => cache.refresh(wireSignal => fetchAccountCatalog(adapter, cache, wireSignal)), signal);
			} catch (error) {
				const reason = catalogFailureLabel(error);
				if (!signal.aborted && !isMissingOrInvalidCredential(error) && before === void 0 && cache.failure) {
					const wait = Math.max(1, Math.ceil((cache.failure.retryAt - Date.now()) / 6e4));
					onWarn(provider + " model catalog refresh failed (" + reason + "); automatic retry in about " + wait + " minute(s)");
				}
				return reason;
			}
		}));
		const failed = results.flatMap(result => result.status === "rejected" ? ["account state unavailable"] : result.value ? [result.value] : []);
		if (failed.length > 0) return provider + ": " + failed.length + "/" + accounts.length + " account catalogs not refreshed (" + [...new Set(failed)].join(", ") + ")";
	} catch {
		if (!signal.aborted) onWarn(provider + " model catalog refresh could not read account state");
		return provider + ": account state unavailable";
	}
}

function catalogFailureLabel(error) {
	const status = error?.status ?? error?.failure?.status;
	if (Number.isInteger(status)) return "HTTP " + status;
	if (isMissingOrInvalidCredential(error)) return "login unavailable";
	if (error?.name === "TimeoutError" || error?.code === "TIMEOUT") return "request timed out";
	return "discovery unavailable";
}

function assertCatalogRefresh(results) {
	const failures = results.filter(Boolean);
	if (failures.length > 0) throw new Error("Model refresh incomplete. Existing catalogs were kept unless the login was rejected. Automatic discovery will retry: " + failures.join("; "));
}`;

export function patchCatalogFreshness(host, replace) {
  host = replace(host,
    '\t\t\tthis.expiresAt = this.now() + 360 * 6e4;',
    '\t\t\tthis.expiresAt = this.now() + 60 * 6e4;');
  host = replace(host,
    'const CODEX_CLIENT_VERSION = "0.153.4";',
    'const CODEX_CLIENT_VERSION = "0.177.3";');

  host = replace(host, 'var ModelCatalogCache = class {\n\tentry;\n\tinflight;', `var ModelCatalogCache = class {
	entry;
	inflight;
	failure;
	refreshed = false;`);
  host = replace(host, 'constructor(persistence, ttlMs = DISCOVERY_TTL_MS, onChanged) {',
    `constructor(persistence, ttlMs = DISCOVERY_TTL_MS, onChanged, lifetime, account) {
		this.account = account;
		this.retirement = new AbortController();
		this.lifetime = lifetime === void 0 ? this.retirement.signal : AbortSignal.any([lifetime, this.retirement.signal]);`);
  host = replace(host, '\trefresh(fetcher) {\n\t\tif (this.inflight !== void 0) return this.inflight;', `	get retired() {
		return this.retirement.signal.aborted;
	}
	/** An auth change detaches this instance permanently, even before wire I/O begins. */
	retire() {
		this.retirement.abort();
		this.invalidate();
	}
	refresh(fetcher) {
		if (this.lifetime.aborted) return Promise.reject(this.lifetime.reason);
		if (this.inflight !== void 0) return this.inflight;`);
  host = replace(host, `		const gen = this.generation;
		const pending = fetcher().then((models) => {
			if (this.generation !== gen) return models;
			const changed = this.entry === void 0 || JSON.stringify(this.entry.models) !== JSON.stringify(models);`, `		if (this.failure && Date.now() < this.failure.retryAt) return Promise.reject(this.failure.error);
		const gen = this.generation;
		const pending = withTimeout((timeout) => {
			const signal = AbortSignal.any([timeout, this.lifetime]);
			return withAbortSignal(() => fetcher(signal), signal);
		}, DISCOVERY_TIMEOUT_MS).then((models) => {
			if (models === void 0) throw new DOMException("model catalog request timed out", "TimeoutError");
			this.lifetime?.throwIfAborted();
			if (this.generation !== gen) throw new DOMException("model catalog ownership changed", "AbortError");
			this.failure = void 0;
			this.refreshed = true;
			const changed = this.entry === void 0 || !isDeepStrictEqual(this.entry.models, models);`);
  host = replace(host, `		if (this.persistence === void 0) return Promise.resolve();
		this.seeded ??= this.persistence.load().then((snapshot) => {
			if (snapshot !== void 0 && this.entry === void 0 && !this.seedDisabled) this.entry = snapshot;
		}, () => void 0);`, `		if (this.persistence === void 0 || this.seedDisabled || this.lifetime.aborted) return Promise.resolve();
		this.seeded ??= withAbortSignal(() => this.persistence.load(), this.lifetime).then((snapshot) => {
			if (snapshot !== void 0 && this.entry === void 0 && !this.seedDisabled && !this.lifetime.aborted) this.entry = snapshot;
		}, () => void 0);`);
  host = replace(host, '\tasync get(fetcher, preferCached = false) {\n\t\tawait this.ensureSeeded();',
    '\tasync get(fetcher, preferCached = false) {\n\t\tawait this.ensureSeeded();\n\t\tthis.lifetime.throwIfAborted();');
  host = replace(host, '\tasync resolve(fetcher) {\n\t\tawait this.ensureSeeded();',
    '\tasync resolve(fetcher) {\n\t\tawait this.ensureSeeded();\n\t\tif (this.lifetime.aborted) return;');
  host = replace(host, '\t\tif (preferCached && this.entry !== void 0) return this.entry.models;',
    '\t\tif (this.entry !== void 0 && (preferCached || this.failure !== void 0)) return this.entry.models;');
  host = replace(host, `			return models;
		}).finally(() => {
			if (this.generation === gen) this.inflight = void 0;`, `			return models;
		}).catch((error) => {
			if (this.generation === gen && this.lifetime?.aborted !== true) {
				const failures = (this.failure?.count ?? 0) + 1;
				this.failure = { count: failures, error, retryAt: Date.now() + catalogFailureDelay(error, failures) };
			}
			throw error;
		}).finally(() => {
			if (this.generation === gen) this.inflight = void 0;`);
  host = replace(host, '\tinvalidate() {\n\t\tthis.generation += 1;\n\t\tthis.entry = void 0;', `	/** Auth or account-owner changes drop the old snapshot. A confirmed rejection
	 * drops it within the same attempt so subsequent reads respect its cooldown. */
	invalidate(rejected = false) {
		if (!rejected) {
			this.generation += 1;
			this.inflight = void 0;
			this.failure = void 0;
		}
		const changed = this.entry !== void 0;
		this.entry = void 0;`);
  host = replace(host, '\t\tthis.inflight = void 0;\n\t\tthis.seedDisabled = true;\n\t\tthis.persistence?.clear().catch(() => void 0);',
    '\t\tthis.seedDisabled = true;\n\t\tthis.persistence?.clear().catch(() => void 0);\n\t\tif (rejected && changed) this.onChanged?.();');
  host = replace(host,
    'return error instanceof OAuthEndpointError && error.status === 401 || error instanceof LlmError && error.code === "AUTH";',
    'return error instanceof OAuthEndpointError && error.status === 401 || error instanceof LlmError && error.code === "AUTH" && (error.failure?.status === 401 || error.failure?.status === 403);');
  host = replace(host, 'async function discoverOrRetryAuth(session, catalog, run) {', 'async function discoverOrRetryAuth(session, run, onRejected) {');
  host = replace(host, `		try {
			await session(true);
			return await run();
		} catch (retryError) {
			if (!isMissingOrInvalidCredential(retryError) && isDiscoveryAuthFailure(retryError)) catalog.invalidate();
			throw retryError;
		}`, `		await session(true);
		try {
			return await run();
		} catch (retryError) {
			if (isDiscoveryAuthFailure(retryError)) onRejected();
			throw retryError;
		}`);
  host = replace(host, 'const CATALOG_REFRESH_INTERVAL_MS = 60 * 6e4;',
    'const CATALOG_REFRESH_INTERVAL_MS = 60 * 6e4;\n' + discovery);
  host = replace(host, `function parseRetryAfterMs(response) {
	const retryAfter = response.headers.get("retry-after");
	if (retryAfter === null) return void 0;
	const seconds = Number(retryAfter);
	return Number.isFinite(seconds) && seconds > 0 ? seconds * 1e3 : void 0;
}`, `function parseRetryAfterMs(response) {
	const now = Date.now();
	const retryAt = retryAfterInstant(response, now);
	return retryAt !== void 0 && retryAt > now ? retryAt - now : void 0;
}`);
  host = 'import { isDeepStrictEqual } from "node:util";\n' + host;

  // Each account has one wire request and one cooldown, shared by background,
  // manual, picker and capability reads. Patch each upstream provider in-place.
  for (const provider of ['codex', 'claude', 'grok', 'copilot']) {
    const start = host.indexOf(`//#region src/providers/${provider}.ts\n`);
    const end = host.indexOf('\n//#endregion', start);
    if (start < 0 || end < 0) throw new Error(`Missing ${provider} provider catalog region`);
    let part = host.slice(start, end);
    part = replace(part, `	catalog;
	/** In-memory catalogs for non-default accounts (the persisted cache is the default's). */
	accountCatalogs = /* @__PURE__ */ new Map();
	accountCatalogsInvalidated = false;
	invalidatedAccounts = /* @__PURE__ */ new Set();
	/** Account whose snapshot currently lives in {@link catalog}; cleared on default change. */
	catalogOwner;`, `	accountCatalogs = new Map();
	invalidatedAccounts = new Set();`);
    part = replace(part, '\n\t\tthis.catalog = new ModelCatalogCache(options.catalogStore, void 0, options.onCatalogChanged);', '');
    const oldStart = part.indexOf('\t/** Drop cached catalogs after login/logout');
    const oldEnd = part.indexOf('\n\t\treturn cache;\n\t}', oldStart);
    if (oldStart < 0 || oldEnd < oldStart || !part.slice(oldStart, oldEnd).includes('this.catalogOwner = defaultKey;')) {
      throw new Error(`Unexpected ${provider} catalog ownership seams`);
    }
    part = replace(part, part.slice(oldStart, oldEnd + '\n\t\treturn cache;\n\t}'.length), `	clearAccountCatalog(account) {
		const cache = this.accountCatalogs.get(account);
		this.accountCatalogs.delete(account);
		if (cache !== void 0) cache.retire();
		else if (account !== void 0) this.options.accountCatalogStore?.(account)?.clear().catch(() => void 0);
		if (account !== void 0) this.invalidatedAccounts.add(account);
	}
	async catalogFor(account, canonical = false) {
		const tokens = this.options.tokens;
		const key = account === void 0 ? await tokens.defaultAccount() : canonical ? account : await tokens.resolveAccount(account);
		if (key === void 0) return;
		let cache = this.accountCatalogs.get(key);
		if (cache === void 0) {
			cache = new ModelCatalogCache(this.options.accountCatalogStore?.(key), void 0,
				this.options.onCatalogChanged, this.options.catalogSignal, key);
			if (this.invalidatedAccounts.delete(key)) cache.seedDisabled = true;
			this.accountCatalogs.set(key, cache);
		}
		return cache;
	}`);
    part = replace(part, '\t\tconst catalog = await this.catalogFor(account);\n\t\ttry {',
      '\t\tconst catalog = await this.catalogFor(account);\n\t\tif (catalog === void 0) return [];\n\t\ttry {');
    part = replace(part,
      'catalog.get(() => discoverOrRetryAuth((force) => this.options.tokens.session(account, force), catalog, () => this.fetchCatalog(account, signal)), preferCached)',
      'withAbortSignal(() => catalog.get(wireSignal => fetchAccountCatalog(this, catalog, wireSignal), preferCached), signal)');
    part = replace(part, '\t\t\tif (isDiscoveryAborted(error, signal)) throw error;',
      '\t\t\tif (isDiscoveryAborted(error, signal)) throw error;\n\t\t\tif (catalog.retired) return [];');
    if (provider === 'codex') part = replace(part, '(await this.catalogFor(account)).lastKnown()', '(await this.catalogFor(account))?.lastKnown()');
    if (provider === 'grok') part = replace(part, `async fetchCatalog(account, signal) {
		const lastKnown = account === void 0 || account === await this.options.tokens.defaultAccount() ? this.catalog.lastKnown() : this.accountCatalogs.get(account)?.lastKnown();`,
      'async fetchCatalog(account, signal, lastKnown) {');
    // Avoid a separate unbounded metadata path winning a cold-cache race.
    const rawResolve = /\(await this\.catalogFor\((account\$?1?)\)\)\.resolve\(\(\) => this\.fetchCatalog\(\1\)\)/g;
    const matches = [...part.matchAll(rawResolve)];
    if (matches.length !== (provider === 'codex' ? 3 : 1)) throw new Error(`Unexpected ${provider} capability discovery seams`);
    part = part.replace(rawResolve, (_, key) => `resolveAccountCatalog(this, ${key})`);
    if (provider !== 'codex') part = replace(part,
      '\t\t\tif (isMissingOrInvalidCredential(error)) return [];',
      '\t\t\tif (isMissingOrInvalidCredential(error) || isDiscoveryAuthFailure(error)) return [];');
    host = host.slice(0, start) + part + host.slice(end);
    host = replace(host, `catalogStore: catalogStore("${provider}"),\n\t\t\t\tonCatalogChanged: catalogChanged,\n\t\t\t\taccountCatalogStore: (account) => accountCatalogStore("${provider}", account),`,
      `onCatalogChanged: () => catalogChanged("${provider}"),\n\t\t\t\tcatalogSignal: catalogLifetime.signal,\n\t\t\t\taccountCatalogStore: (account) => accountCatalogStore("${provider}", account),`);
  }
  // Legacy top-level snapshots had no account identity. Keep them untouched in
  // models.json, but only ever read or write the already account-keyed section.
  const legacyStoreStart = host.indexOf('/**\n* Build the durable half of one provider\'s catalog cache');
  const accountStoreStart = host.indexOf('/**\n* The durable half of one NON-default account\'s catalog cache', legacyStoreStart);
  if (legacyStoreStart < 0 || accountStoreStart <= legacyStoreStart) throw new Error('Expected catalog persistence regions');
  host = replace(host, host.slice(legacyStoreStart, accountStoreStart), '');
  host = replace(host, `* The durable half of one NON-default account's catalog cache. The provider
* entry belongs to the default account; every other account keeps its own
* snapshot under \`accounts[provider][account]\`, so a working secondary login
* survives restarts and network failures even when the default login is dead.`, `* Persist one account's snapshot under \`accounts[provider][account]\`.
* The key does not change when the account becomes or ceases to be the default.`);
  host = replace(host, 'function fetchAccountCatalog(adapter, catalog, signal) {', `async function resolveAccountCatalog(adapter, account) {
	const catalog = await adapter.catalogFor(account);
	return catalog?.resolve(signal => fetchAccountCatalog(adapter, catalog, signal));
}

function fetchAccountCatalog(adapter, catalog, signal) {`);

  // The serialized delete is the only authoritative source of the removed key.
  // In particular, an RPC may refer to a legacy alias that no longer resolves
  // once the underlying account has been removed.
  const deleteStart = host.indexOf('async function deleteAccountSession(');
  const deleteEnd = host.indexOf('\n/**', deleteStart);
  if (deleteStart < 0 || deleteEnd < deleteStart) throw new Error('Expected account deletion transaction');
  let deletion = host.slice(deleteStart, deleteEnd);
  const serializeStart = /^\t(?:await|return) serialize\(path, async \(\) => \{$/m.exec(deletion)?.[0];
  if (!serializeStart) throw new Error('Expected serialized catalog invalidation on logout');
  deletion = replace(deletion, serializeStart, '\treturn serialize(path, async () => {');
  deletion = replace(deletion, '\t\tawait writeStore(store, path);\n\t});', '\t\tawait writeStore(store, path);\n\t\treturn account;\n\t});');
  host = replace(host, host.slice(deleteStart, deleteEnd), deletion);
  host = replace(host, `		await deleteAccountSession(provider, account);
		this.lastError.delete(provider);
		this.onAuthChanged(provider, account);`, `		const deleted = await deleteAccountSession(provider, account);
		this.lastError.delete(provider);
		if (deleted !== void 0) this.onAuthChanged(provider, deleted);`);
  host = replace(host, `	async setDefault(provider, account) {
		await setDefaultAccount(provider, account);
		this.onAuthChanged(provider, account);
	}`, `	async setDefault(provider, account) {
		await setDefaultAccount(provider, account);
		this.onAuthChanged(provider, account, true);
	}`);
  host = replace(host, 'const authChanged = (provider, account) => {', 'const authChanged = (provider, account, defaultOnly) => {');
  host = replace(host, 'adapters.get(provider)?.clearAccountCatalog(account);', 'if (!defaultOnly) adapters.get(provider)?.clearAccountCatalog(account);');
  host = replace(host, `	const catalogChanged = () => {
		poolAdapter?.invalidate();
		for (const [route, handle] of handles) handle.replace([route]);
	};`, `	const catalogLifetime = new AbortController();
	ctx.effect(() => () => catalogLifetime.abort());
	const pendingCatalogChanges = new Set();
	const refreshingCatalogs = new Map();
	let publicationQueued = false;
	const publishCatalogChanges = () => {
		if (publicationQueued || catalogLifetime.signal.aborted || ![...pendingCatalogChanges].some(route => !refreshingCatalogs.has(route))) return;
		publicationQueued = true;
		queueMicrotask(() => {
			publicationQueued = false;
			if (catalogLifetime.signal.aborted) return;
			for (const route of [...pendingCatalogChanges]) {
				if (refreshingCatalogs.has(route)) continue;
				pendingCatalogChanges.delete(route);
				try { ctx.emit("llm/models-updated", route); }
				catch { onWarn(route + " model catalog observer failed"); }
			}
		});
	};
	const catalogChanged = (provider) => {
		if (catalogLifetime.signal.aborted) return;
		poolAdapter?.invalidate();
		pendingCatalogChanges.add(provider);
		publishCatalogChanges();
	};`);
  host = replace(host, `	const modelDefaults = {
		async catalog(force = false) {
			if (force) {
				codexVersion.invalidate();
				claudeVersion.invalidate();
				for (const adapter of adapters.values()) adapter.clearAccountCatalog();
				poolAdapter?.invalidate();
				for (const [route, handle] of handles) handle.replace([route]);
			}`, `	const catalogVersions = new Map();
	const refreshProviderCatalog = (provider, adapter, signal, force) => {
		if (signal.aborted || overridden.has(provider)) return;
		const current = refreshingCatalogs.get(provider);
		if (current !== void 0) {
			if (!force || current.force) return current.pending;
			if (!current.sealed) {
				current.force = true;
				current.checkVersion?.();
				return current.pending;
			}
			// The account plan already started. Do not re-request accounts from
			// that plan; acknowledge skipped work explicitly instead.
			return current.skippedFresh
				? current.pending.then(result => result ?? provider + ": automatic refresh already in progress; some fresh accounts were not rechecked")
				: current.pending;
		}
		const batch = { force };
		batch.pending = refreshSubscriptionCatalog(adapter,
			provider === "codex" && config.codexClientVersion === void 0 ? codexVersion : provider === "claude" ? claudeVersion : void 0,
			catalogVersions, provider, signal, onWarn, batch).finally(() => {
			refreshingCatalogs.delete(provider);
			publishCatalogChanges();
		});
		refreshingCatalogs.set(provider, batch);
		return batch.pending;
	};
	const modelDefaults = {
		async catalog(force = false) {
			if (force) assertCatalogRefresh(await Promise.all([...adapters].map(([provider, adapter]) => refreshProviderCatalog(provider, adapter, catalogLifetime.signal, true))));`);
  host = replace(host, `			if (force) {
				if (provider === "codex") codexVersion.invalidate();
				if (provider === "claude") claudeVersion.invalidate();
				adapter.clearAccountCatalog();
				poolAdapter?.invalidate();
			}`, `			if (force) assertCatalogRefresh([await refreshProviderCatalog(provider, adapter, catalogLifetime.signal, true)]);`);
  host = replace(host, '\t\t\tif (force) handles.get(provider)?.replace([provider]);\n', '');
  host = replace(host,
    '\t\t\t\tmodels: await withTimeout((signal) => adapter.listOwnModels(provider, account.key, signal, !force), DISCOVERY_TIMEOUT_MS).catch(() => void 0)',
    '\t\t\t\tmodels: await withTimeout((signal) => adapter.listOwnModels(provider, account.key, signal, true), DISCOVERY_TIMEOUT_MS).catch(() => void 0)');
  host = replace(host, `	ctx.effect(() => startCatalogRefresh(async (signal) => {
		await Promise.all([...adapters].map(async ([provider, adapter]) => {
			if (signal.aborted || overridden.has(provider)) return;
			await adapter.listOwnModels(provider, void 0, signal);
		}));
	}, () => onWarn("background model catalog refresh failed; next automatic attempt is in one hour")), "dsh-plugin-subscriptions: hourly model catalog refresh");`, `	ctx.effect(() => startCatalogRefresh(async (signal) => {
		await Promise.all([...adapters].map(([provider, adapter]) => refreshProviderCatalog(provider, adapter, signal)));
	}, void 0, 60_000), "dsh-plugin-subscriptions: background model catalog refresh");`);

  host = replace(host,
    '\tif (raw.visibleModels !== void 0) {\n\t\tif (!Array.isArray(raw.visibleModels) || raw.visibleModels.some((id) => typeof id !== "string" || !id.trim())) throw new Error("visibleModels must be an array of model ids");\n\t\tresult.visibleModels = [...new Set(raw.visibleModels)];\n\t}',
    '\tif (raw.visibleModels !== void 0) {\n\t\tif (!Array.isArray(raw.visibleModels) || raw.visibleModels.some((id) => typeof id !== "string" || !id.trim())) throw new Error("visibleModels must be an array of model ids");\n\t\tresult.visibleModels = [...new Set(raw.visibleModels)];\n\t}\n\tif (raw.hiddenModels !== void 0) {\n\t\tif (!Array.isArray(raw.hiddenModels) || raw.hiddenModels.some((id) => typeof id !== "string" || !id.trim())) throw new Error("hiddenModels must be an array of model ids");\n\t\tresult.hiddenModels = [...new Set(raw.hiddenModels)];\n\t}');
  host = replace(host,
    '\tvisible(provider, model) {\n\t\tconst selected = this.current.providers[provider]?.visibleModels;\n\t\treturn selected === void 0 || selected.includes(model);\n\t}',
    '\tvisible(provider, model) {\n\t\tconst hidden = this.current.providers[provider]?.hiddenModels;\n\t\tif (hidden !== void 0 && hidden.includes(model)) return false;\n\t\tconst selected = this.current.providers[provider]?.visibleModels;\n\t\treturn selected === void 0 || selected.includes(model);\n\t}');

  host = replace(host,
    '\t\tconst efforts = (entry.supported_reasoning_levels ?? []).filter((level) => typeof level.effort === "string" && level.effort.length > 0 && level.effort !== "ultra").map((level) => ({',
    '\t\tconst efforts = (entry.supported_reasoning_levels ?? []).filter((level) => typeof level.effort === "string" && level.effort.length > 0 && !CODEX_CLIENT_ONLY_EFFORTS.has(level.effort)).map((level) => ({');

  host = replace(host,
    'function codexWireEffort(effort) {\n\treturn effort === "ultra" ? "max" : effort;\n}',
    `const CODEX_CLIENT_ONLY_EFFORTS = new Set(["ultra", "persistent"]);
function sanitizeCodexReasoning(reasoning) {
\tif (reasoning === void 0) return void 0;
\tconst efforts = reasoning.efforts.filter((effort) => !CODEX_CLIENT_ONLY_EFFORTS.has(String(effort.id)));
\tif (efforts.length === 0) return void 0;
\tconst defaultEffort = reasoning.defaultEffort !== void 0 && efforts.some((effort) => effort.id === reasoning.defaultEffort) ? reasoning.defaultEffort : void 0;
\treturn {
\t\tefforts,
\t\t...defaultEffort === void 0 ? {} : { defaultEffort }
\t};
}
function codexWireEffort(effort) {
\treturn CODEX_CLIENT_ONLY_EFFORTS.has(effort) ? "max" : effort;
}`);

  host = replace(host,
    '\t\tconst reasoning = mergeReasoning(this.options.defaultEffortOf?.(model), discovered?.reasoning ?? {\n\t\t\tefforts: CODEX_EFFORTS,\n\t\t\tdefaultEffort: CODEX_DEFAULT_EFFORT\n\t\t}, { extendable: discovered?.reasoning === void 0 });',
    '\t\tconst discoveredReasoning = sanitizeCodexReasoning(discovered?.reasoning);\n\t\tconst reasoning = mergeReasoning(this.options.defaultEffortOf?.(model), discoveredReasoning ?? {\n\t\t\tefforts: CODEX_EFFORTS,\n\t\t\tdefaultEffort: CODEX_DEFAULT_EFFORT\n\t\t}, { extendable: discoveredReasoning === void 0 });');

  return host;
}
