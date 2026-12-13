import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { zstdCompress } from 'node:zlib';
import { patchCatalogFreshness } from '../scripts/catalog-freshness-patch.mjs';
import { patchCodexUltrafastHost } from '../scripts/codex-ultrafast-patch.mjs';
import { retireAntigravityHost } from '../scripts/retire-antigravity.mjs';

const require = createRequire(import.meta.url);
const builtHost = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8');

function extractRegion(source, name) {
  const marker = `//#region ${name}\n`;
  const start = source.indexOf(marker);
  const end = source.indexOf('\n//#endregion', start);
  assert.ok(start !== -1 && end > start, `region ${name} should exist`);
  return source.slice(start + marker.length, end);
}

function loadVersionHelpers(source) {
  const npmRegion = extractRegion(source, 'src/providers/npm-cli-version.ts');
  const codexVersionRegion = extractRegion(source, 'src/providers/codex-client-version.ts');
  const floorMatch = source.match(/const CODEX_CLIENT_VERSION = "([^"]+)";/);
  assert.ok(floorMatch, 'CODEX_CLIENT_VERSION constant should exist');
  const factory = new Function('proxiedFetch', `
    const CODEX_CLIENT_VERSION = ${JSON.stringify(floorMatch[1])};
    ${npmRegion}
    ${codexVersionRegion}
    return { CODEX_CLIENT_VERSION, NpmCliVersionCache, CodexClientVersionCache };
  `);
  return factory(() => { throw new Error('unexpected default fetch'); });
}

function loadProviderSettings(source) {
  const region = extractRegion(source, 'src/provider-settings.ts');
  const factory = new Function('deps', `
    const { readFileSync, mkdir, dirname, writeFile, rename, rm } = deps;
    const PROVIDER_IDS = ["codex", "claude", "grok", "copilot"];
    const ARCHIVED_PROVIDER = "antigravity";
    const parseJsonText = (text) => JSON.parse(text);
    const dshHomePath = (...parts) => parts.join("/");
    ${region}
    return { validatePreferences, ProviderSettingsStore };
  `);
  return factory({ readFileSync, mkdir, dirname, writeFile, rename, rm });
}

test('patchCatalogFreshness validates unique seams and rejects missing ones', async () => {
  const upstreamDir = process.env.SUBSCRIPTIONS_UPSTREAM_DIR ?? dirname(require.resolve('dsh-plugin-subscriptions/package.json'));
  const upstreamHost = await readFile(join(upstreamDir, 'lib/index.js'), 'utf8');
  const retired = retireAntigravityHost(upstreamHost);
  const replaceOnce = (source, old, next) => {
    if (source.split(old).length !== 2) throw new Error(`Expected one seam: ${old.slice(0, 60)}`);
    return source.replace(old, () => next);
  };
  const enhanced = patchCodexUltrafastHost(retired, replaceOnce);
  const patched = patchCatalogFreshness(enhanced, replaceOnce);
  assert.match(patched, /this\.expiresAt = this\.now\(\) \+ 60 \* 6e4;/);
  assert.doesNotMatch(patched, /this\.expiresAt = this\.now\(\) \+ 360 \* 6e4;/);
  assert.match(patched, /const CODEX_CLIENT_VERSION = "0\.177\.3";/);
  assert.match(patched, /startCatalogRefresh\(async \(signal\) => \{\n\t\tawait Promise\.all\(\[\.\.\.adapters\].*refreshProviderCatalog/);
  assert.throws(() => patchCatalogFreshness(retired.replace('360 * 6e4', '120 * 6e4'), replaceOnce), /Expected one seam/);
  assert.throws(() => patchCatalogFreshness(retired.replace('const CODEX_CLIENT_VERSION = "0.153.4";', ''), replaceOnce), /Expected one seam/);
});

test('NpmCliVersionCache caches npm responses for 1 hour and respects invalidate()', async () => {
  const { NpmCliVersionCache } = loadVersionHelpers(builtHost);
  let now = 1_000_000;
  let calls = 0;
  const responses = ['0.180.0', '0.181.0', '0.182.0'];
  const cache = new NpmCliVersionCache({
    url: 'https://registry.npmjs.org/@openai%2fcodex/latest',
    label: 'Codex',
    floor: () => ({ version: '0.177.3', source: 'fallback' }),
    now: () => now,
    fetchFn: async () => Response.json({ version: responses[calls++] }),
  });

  assert.equal(await cache.resolve(), '0.180.0');
  assert.equal(calls, 1);

  // Still cached 1ms before 1 hour elapses.
  now += 60 * 6e4 - 1;
  assert.equal(await cache.resolve(), '0.180.0');
  assert.equal(calls, 1);

  // Expired at exactly 1 hour (60 * 6e4 ms), fetching the newly released CLI version.
  now += 1;
  assert.equal(await cache.resolve(), '0.181.0');
  assert.equal(calls, 2);

  // Explicit invalidate() forces immediate re-fetch even within the 1 hour window.
  now += 1_000;
  cache.invalidate();
  assert.equal(await cache.resolve(), '0.182.0');
  assert.equal(calls, 3);
});

test('CODEX_CLIENT_VERSION fallback floor is 0.177.3 while npm newer version still takes precedence', async () => {
  const { CODEX_CLIENT_VERSION, CodexClientVersionCache } = loadVersionHelpers(builtHost);
  assert.equal(CODEX_CLIENT_VERSION, '0.177.3');

  // Offline / unreachable npm falls back to 0.177.3.
  const offline = new CodexClientVersionCache(async () => { throw new Error('offline'); }, () => 10_000);
  assert.equal(await offline.resolve(), '0.177.3');
  assert.deepEqual(offline.current(), { version: '0.177.3', source: 'fallback' });

  // Older npm version does not downgrade below the 0.177.3 floor.
  const older = new CodexClientVersionCache(async () => Response.json({ version: '0.170.0' }), () => 10_000);
  assert.equal(await older.resolve(), '0.177.3');
  assert.deepEqual(older.current(), { version: '0.177.3', source: 'fallback' });

  // Newer npm version is dynamically preferred.
  const newer = new CodexClientVersionCache(async () => Response.json({ version: '0.178.2' }), () => 10_000);
  assert.equal(await newer.resolve(), '0.178.2');
  assert.deepEqual(newer.current(), { version: '0.178.2', source: 'npm' });
});

test('catalog recovery backoff is bounded and never undercuts provider Retry-After', () => {
  const region = extractRegion(builtHost, 'src/providers/catalog-refresh.ts');
  const delay = new Function('isMissingOrInvalidCredential', 'isDiscoveryAuthFailure', `
    ${region}
    return catalogFailureDelay;
  `)(error => error?.code === 'INVALID_CREDENTIAL', error => error?.status === 401);
  const minute = 60_000;
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(attempt => delay(new Error('network'), attempt)),
    [5, 10, 20, 40, 60, 60].map(interval => interval * minute));
  assert.equal(delay({ status: 401 }, 1), 60 * minute);
  assert.equal(delay({ code: 'INVALID_CREDENTIAL' }, 1), 60 * minute);
  assert.equal(delay({ status: 429, retryAfterMs: 100 * minute }, 1), 100 * minute);
  assert.equal(delay({ failure: { status: 429, providerRetryAfterMs: 80 * minute } }, 1), 80 * minute);
});

test('concurrent force promotes a background version check even when account catalogs are fresh', async () => {
  const refreshRegion = extractRegion(builtHost, 'src/providers/catalog-refresh.ts');
  const start = builtHost.indexOf('const catalogVersions = new Map();');
  const end = builtHost.indexOf('\n\tconst modelDefaults = {', start);
  assert.ok(start !== -1 && end > start, 'refreshProviderCatalog wiring must exist');
  let invalidateCount = 0;
  let resolveCount = 0;
  let requestCount = 0;
  let finishVersion, beginVersion;
  const heldVersion = new Promise(resolve => { finishVersion = resolve; });
  const versionStarted = new Promise(resolve => { beginVersion = resolve; });
  const version = {
    invalidate() { ++invalidateCount; },
    resolve() { ++resolveCount; beginVersion(); return heldVersion; },
  };
  const cache = {
    refreshed: true,
    entry: { at: Date.now(), models: [{ id: 'known' }] },
    async ensureSeeded() {},
    async refresh() { ++requestCount; },
  };
  const adapter = {
    options: { discovery: true, tokens: { list: async () => [{ key: 'fixture' }] } },
    catalogFor: async () => cache,
  };
  const factory = new Function('codexVersion', `
    const config = {}, overridden = new Set(), refreshingCatalogs = new Map();
    const publishCatalogChanges = () => {};
    const onWarn = () => {};
    const withAbortSignal = async (work) => work();
    ${refreshRegion}
    ${builtHost.slice(start, end)}
    return refreshProviderCatalog;
  `);
  const refresh = factory(version);
  const signal = new AbortController().signal;
  const background = refresh('codex', adapter, signal);
  await versionStarted;
  const manual = refresh('codex', adapter, signal, true);
  assert.equal(refresh('codex', adapter, signal, true), manual, 'concurrent force callers share one batch');
  assert.equal(invalidateCount, 1, 'force requests a new version check without duplicating the outstanding fetch');
  assert.equal(resolveCount, 2, 'manual joins the already active version lookup');
  finishVersion('1.0.0');
  await Promise.all([background, manual]);
  assert.equal(requestCount, 1, 'force does not get swallowed by the fresh-catalog shortcut');
});

test('catalog cache deduplicates requests, keeps the last good rows through timeouts and ignores late disposal results', async () => {
  const cacheRegion = extractRegion(builtHost, 'src/providers/common.ts');
  const refreshRegion = extractRegion(builtHost, 'src/providers/catalog-refresh.ts');
  const { ModelCatalogCache } = new Function('isDeepStrictEqual', 'LlmError', `
    ${cacheRegion.replace('const DISCOVERY_TIMEOUT_MS = 1e4;', 'const DISCOVERY_TIMEOUT_MS = 20;')}
    ${refreshRegion}
    return { ModelCatalogCache };
  `)(isDeepStrictEqual, class LlmError extends Error {});
  const lifetime = new AbortController();
  const initial = [{ id: 'old', name: 'Old' }];
  const snapshots = [];
  let updates = 0;
  let now = 1_000_000;
  const realNow = Date.now;
  const cache = new ModelCatalogCache({
    async load() { return { at: 0, models: initial }; },
    async save(snapshot) { snapshots.push(snapshot.models); },
  }, 0, () => ++updates, lifetime.signal);
  try {
    Date.now = () => now;
    await cache.ensureSeeded();
    let calls = 0;
    const hangs = () => { ++calls; return new Promise(() => {}); };
    const a = cache.refresh(hangs);
    const b = cache.refresh(hangs);
    assert.equal(a, b);
    const keepEventLoop = setTimeout(() => {}, 1_000);
    try { await assert.rejects(a, { name: 'TimeoutError' }); }
    finally { clearTimeout(keepEventLoop); }
    assert.equal(calls, 1);
    assert.deepEqual(cache.lastKnown(), initial);
    await assert.rejects(cache.refresh(hangs), { name: 'TimeoutError' });
    assert.equal(calls, 1, 'cooldown prevents a new request');

    now += 5 * 60_000;
    await cache.refresh(async () => [{ name: 'Old', id: 'old' }]);
    assert.equal(updates, 0, 'reordered object keys are not a model change');
    assert.equal(snapshots.length, 1);
    let complete;
    const pending = cache.refresh(() => new Promise(resolve => { complete = resolve; }));
    await Promise.resolve();
    lifetime.abort();
    complete([{ id: 'late', name: 'Late' }]);
    await assert.rejects(pending, { name: 'AbortError' });
    assert.deepEqual(cache.lastKnown(), initial);
    assert.equal(snapshots.length, 1);
    assert.equal(updates, 0);
  } finally { Date.now = realNow; }
});

for (const provider of ['codex', 'claude', 'grok', 'copilot']) {
  test(`${provider} discovery keeps old default, new default and on-disk seeds isolated`, { timeout: 3_000 }, async () => {
    const CacheCode = extractRegion(builtHost, 'src/providers/common.ts');
    const StoreCode = extractRegion(builtHost, 'src/providers/catalog-store.ts');
    const RefreshCode = extractRegion(builtHost, 'src/providers/catalog-refresh.ts');
    const ProviderCode = extractRegion(builtHost, `src/providers/${provider}.ts`);
    const className = `${provider[0].toUpperCase()}${provider.slice(1)}Adapter`;
    const { Adapter, catalogStore, accountCatalogStore, refresh, resolve, drainWrites } = new Function('deps', `
      const { isDeepStrictEqual, readFile, writeFile, mkdir, rename, rm, dirname, promisify, zstdCompress } = deps;
      const LlmAdapter = class {}, LlmError = class extends Error {};
      const ReasoningEffortId = id => id;
      const parseJsonText = JSON.parse;
      ${CacheCode}
      ${StoreCode}
      ${RefreshCode}
      ${ProviderCode}
      return { Adapter: ${className}, catalogStore: typeof catalogStore === 'function' ? catalogStore : undefined, accountCatalogStore,
        refresh: refreshSubscriptionCatalog, resolve: resolveAccountCatalog, drainWrites: path => catalogWrites.get(path) };
    `)({ isDeepStrictEqual, readFile, writeFile, mkdir, rename, rm, dirname, promisify, zstdCompress });
    const home = await mkdtemp(join(tmpdir(), 'dsh-model-owner-'));
    const path = join(home, 'models.json');
    const rows = id => [{ id, name: id }];
    const at = Date.now();
    await writeFile(path, JSON.stringify({
      [provider]: { at, models: rows('legacy-unknown-owner') },
      accounts: { [provider]: {
        a: { at, models: rows('a-seed') }, b: { at, models: rows('b-seed') },
      } },
    }));
    let primary = 'a';
    let holdNextBSeed = false;
    let bSeedStarted, releaseBSeed;
    const bSeed = new Promise(resolve => { releaseBSeed = resolve; });
    const bWaiting = new Promise(resolve => { bSeedStarted = resolve; });
    const wire = [];
    const createAdapter = () => {
      const adapter = new Adapter({
        discovery: true,
        tokens: {
          defaultAccount: async () => primary,
          resolveAccount: async account => account === 'alias-a' ? 'a' : account,
          list: async () => [primary, primary === 'a' ? 'b' : 'a'].map(key => ({ key })),
        },
        catalogStore: catalogStore?.(provider, path),
        accountCatalogStore: account => {
          const persistence = accountCatalogStore(provider, account, path);
          if (account === 'b' && holdNextBSeed) {
            holdNextBSeed = false;
            const load = persistence.load;
            persistence.load = async () => {
              bSeedStarted();
              await bSeed;
              return load();
            };
          }
          return persistence;
        },
      });
      adapter.fetchCatalog = async account => {
        wire.push(account);
        return rows(`${account}-wire`);
      };
      return adapter;
    };
    const lifetime = new AbortController();
    try {
      const adapter = createAdapter();
      holdNextBSeed = true;
      const a = await adapter.catalogFor('a');
      await a.ensureSeeded();
      const batch = refresh(adapter, undefined, new Map(), provider, lifetime.signal, () => {}, { force: true });
      await bWaiting;
      const originalASeed = a.lastKnown();
      primary = 'b';
      // Model a stale cache still owned by a previously acquired batch while
      // the default changes and the caller replaces B's login/cache.
      adapter.clearAccountCatalog('b');
      const b = await adapter.catalogFor('b');
      const watchdog = setTimeout(releaseBSeed, 250);
      const outcome = await batch;
      clearTimeout(watchdog);
      releaseBSeed();
      assert.deepEqual(await resolve(adapter, 'b'), rows('b-wire'), 'B must never get A data from a preclaimed batch');
      assert.match(outcome, /1\/2 account catalogs not refreshed/, 'retired B claim must be reported, not counted as refreshed');
      assert.deepEqual(originalASeed, rows('a-seed'), 'unattributed legacy defaults must never seed A');
      assert.equal(await adapter.catalogFor('a'), a, 'default change must not transfer or drop A cache');
      assert.equal(await adapter.catalogFor('alias-a'), a, 'one account key owns one cache');
      assert.notEqual(a, b);
      assert.deepEqual(wire.sort(), ['a', 'b'], 'retired B claim must not perform an extra request');
      await drainWrites(path);
      const persisted = JSON.parse(await readFile(path, 'utf8'));
      assert.deepEqual(persisted[provider].models, rows('legacy-unknown-owner'), 'legacy ownerless data is retained but never read or rewritten');
      assert.deepEqual(persisted.accounts[provider].a.models, rows('a-wire'));
      assert.deepEqual(persisted.accounts[provider].b.models, rows('b-wire'));
      const reloaded = createAdapter();
      assert.deepEqual(await resolve(reloaded, undefined), rows('b-wire'));
      assert.deepEqual(await resolve(reloaded, 'a'), rows('a-wire'));
      assert.deepEqual(wire.sort(), ['a', 'b'], 'warm account-scoped seeds require no wire request');
    } finally {
      lifetime.abort();
      releaseBSeed();
      await drainWrites(path);
      await rm(home, { recursive: true, force: true });
    }
  });
}

test('provider-settings validates hiddenModels and filters models without blocking newly released models', async () => {
  const { validatePreferences, ProviderSettingsStore } = loadProviderSettings(builtHost);

  // Validation: deduplication, empty array, and error rejection.
  assert.deepEqual(
    validatePreferences('codex', { hiddenModels: ['gpt-5.1', 'gpt-5.2', 'gpt-5.1'] }),
    { hiddenModels: ['gpt-5.1', 'gpt-5.2'] },
  );
  assert.deepEqual(validatePreferences('codex', { hiddenModels: [] }), { hiddenModels: [] });
  for (const invalid of ['gpt-5.1', 42, null, [''], ['   '], [123]]) {
    assert.throws(
      () => validatePreferences('codex', { hiddenModels: invalid }),
      /hiddenModels must be an array of model ids/,
    );
  }

  const dir = await mkdtemp(join(tmpdir(), 'dsh-hidden-models-'));
  const file = join(dir, 'provider-settings.json');
  try {
    const store = new ProviderSettingsStore(file);

    // Default (no visibleModels / hiddenModels): all models visible.
    assert.equal(store.visible('codex', 'gpt-6.3-astra'), true);

    // Blacklist mode: hides specified old models while automatically allowing newly released models.
    await store.set('codex', { hiddenModels: ['gpt-5.1', 'gpt-5.2', 'gpt-5.1'] });
    assert.deepEqual(store.get('codex'), { hiddenModels: ['gpt-5.1', 'gpt-5.2'] });
    assert.equal(store.visible('codex', 'gpt-5.1'), false);
    assert.equal(store.visible('codex', 'gpt-5.2'), false);
    assert.equal(store.visible('codex', 'gpt-6.2-astra'), true);
    assert.equal(store.visible('codex', 'gpt-6.3-astra'), true);

    // Reload from disk preserves hiddenModels cleanly.
    const reloaded = new ProviderSettingsStore(file);
    assert.deepEqual(reloaded.get('codex'), { hiddenModels: ['gpt-5.1', 'gpt-5.2'] });
    assert.equal(reloaded.visible('codex', 'gpt-5.1'), false);
    assert.equal(reloaded.visible('codex', 'gpt-6.3-astra'), true);

    // Legacy whitelist mode: visibleModels still works when configured.
    await reloaded.set('codex', { visibleModels: ['gpt-6.2-sol'] });
    assert.equal(reloaded.visible('codex', 'gpt-6.2-sol'), true);
    assert.equal(reloaded.visible('codex', 'gpt-6.3-astra'), false);

    // Combined mode: hiddenModels takes priority over visibleModels.
    await reloaded.set('codex', {
      visibleModels: ['gpt-6.2-sol', 'gpt-6.2-astra'],
      hiddenModels: ['gpt-6.2-sol'],
    });
    assert.equal(reloaded.visible('codex', 'gpt-6.2-sol'), false);
    assert.equal(reloaded.visible('codex', 'gpt-6.2-astra'), true);
    assert.equal(reloaded.visible('codex', 'gpt-6.3-astra'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const installedSkip = process.versions.electron && process.env.DSH_INSTALL_DIR && process.env.DSH_PROFILE_DIR
  ? false : 'requires DSH desktop in Node mode with scripts/runtime-hook.mjs';

test('installed Host recovers version-gated Codex discovery without changing account or visibility policy', { skip: installedSkip }, async (t) => {
  const { Context, Service } = await import('@deepseek-ai/cordis');
  const { default: LlmRuntime } = await import('@deepseek-ai/dsh-llm');
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-freshness-host-')));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const routes = new Map();
  const ctx = new Context();
  let base, plugin;
  try {
    const account = 'workspace-freshness';
    const sibling = 'workspace-freshness-two';
    const siblingAlias = 'prior-workspace-freshness-two';
    const staticAccount = 'workspace-static';
    const auth = join(home, 'plugins', 'subscriptions', 'auth.json');
    await mkdir(dirname(auth), { recursive: true });
    await writeFile(auth, JSON.stringify({
      codex: {
        default: account,
        aliases: { [siblingAlias]: sibling },
        accounts: Object.fromEntries([account, sibling].map(key => [key, {
          accountId: key,
          accessToken: `fixture-valid-${key}`,
          refreshToken: `fixture-refresh-${key}`,
          expiresAt: Date.now() + 24 * 3_600_000,
          planType: 'pro',
        }])),
      },
      claude: {
        default: staticAccount,
        accounts: {
          [staticAccount]: {
            accessToken: 'fixture-static-access',
            refreshToken: 'fixture-static-refresh',
            expiresAt: Date.now() + 24 * 3_600_000,
          },
        },
      },
    }));

    const seenClientVersions = [];
    const fetchAttempts = [];
    const siblingAttempts = [];
    const modelUpdates = [];
    const unexpected = [];
    const minute = 60_000;
    let now = Date.now();
    let registryOnline = false;
    let catalogOnline = true;
    let discoveredNew = false;
    const scheduledTicks = new Set();
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    t.mock.method(Date, 'now', () => now);
    t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) => {
      if (delay !== minute && delay !== 60 * minute) return realSetTimeout(fn, delay, ...args);
      const tick = { at: now + delay, run: () => fn(...args), unref() {} };
      scheduledTicks.add(tick);
      return tick;
    });
    t.mock.method(globalThis, 'clearTimeout', (tick) => {
      if (!scheduledTicks.delete(tick)) realClearTimeout(tick);
    });
    const settle = async () => {
      for (let i = 0; i < 5; ++i) await new Promise(resolve => realSetTimeout(resolve, 25));
    };
    const advance = async (minutes) => {
      for (let i = 0; i < minutes; ++i) {
        now += minute;
        for (const tick of [...scheduledTicks]) if (tick.at <= now) {
          scheduledTicks.delete(tick);
          tick.run();
        }
        await new Promise(resolve => realSetTimeout(resolve, 15));
      }
      await settle();
    };
    t.mock.method(globalThis, 'fetch', async (input, init) => {
      const url = new URL(input);
      if (url.hostname === 'registry.npmjs.org') {
        if (!url.pathname.includes('codex')) unexpected.push(url.pathname);
        if (!registryOnline) throw new Error('simulated offline npm registry');
        return Response.json({ version: '0.181.0' });
      }
      if (url.pathname === '/backend-api/codex/models') {
        const version = url.searchParams.get('client_version');
        seenClientVersions.push(version);
        const accountId = new Headers(init.headers).get('chatgpt-account-id');
        if (accountId === sibling) {
          siblingAttempts.push(now);
          await new Promise(resolve => realSetTimeout(resolve, 30));
          return Response.json({ models: [{ slug: 'secondary-model', display_name: 'Secondary', visibility: 'list', priority: 10 }] });
        }
        assert.equal(accountId, account);
        fetchAttempts.push(now);
        if (!catalogOnline) return new Response('{}', { status: 503 });
        return Response.json({
          models: [
            { slug: 'gpt-5.1-legacy', display_name: 'GPT-5.1 Legacy', visibility: 'list', priority: 20 },
            { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra', visibility: 'list', priority: 1 },
            ...(discoveredNew && version === '0.181.0' ? [{ slug: 'new-model', display_name: 'New', visibility: 'list', priority: 2 }] : []),
          ],
        });
      }
      unexpected.push(url.pathname);
      throw new Error(`Unexpected fixture fetch: ${url.href}`);
    });

    base = ctx.plugin({
      apply(scope) {
        new LlmRuntime(scope);
        scope.provide('tools', { register() { return () => {}; } });
        Object.assign(new Service(scope, 'connection', true), {
          fetch: {
            register(route) {
              routes.set(route.path, route);
              return () => routes.delete(route.path);
            },
          },
        });
      },
    });
    while (base.inertia) await base.inertia;
    if (base.state === 3) throw base._error;

    const observerReads = [];
    ctx.on('llm/models-updated', provider => {
      modelUpdates.push(provider);
      observerReads.push(ctx.llm.listModels(provider));
    }, { global: true });
    const subscriptions = await import('../lib/index.js');
    plugin = ctx.plugin(subscriptions, {
      providers: ['codex', 'claude'],
      models: { claude: [{ id: 'manual-model', inputModalities: ['text'] }] },
      pool: { enabled: false },
      remoteQuotaPort: 0,
    });
    while (plugin.inertia) await plugin.inertia;
    if (plugin.state === 3) throw plugin._error;

    const initialModels = (await ctx.llm.listModels('codex')).map(m => m.id);
    assert.deepEqual(initialModels, ['gpt-6.3-astra', 'secondary-model', 'gpt-5.1-legacy']);
    assert.deepEqual((await ctx.llm.listModels('claude')).map(m => m.id), ['manual-model']);
    assert.ok(seenClientVersions.length >= 1, 'should fetch codex models catalog');
    assert.ok(seenClientVersions.every(v => v === '0.177.3'), `expected fallback 0.177.3, got ${seenClientVersions}`);

    const setRoute = routes.get('/api/subscriptions-auth.setProviderSettings');
    const getRoute = routes.get('/api/subscriptions-auth.providerSettings');
    assert.ok(setRoute && getRoute);

    const rpcResult = async (route, method, payload) => {
      const res = await route.fetch(new Request(`https://fixture.invalid${route.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: method, method, payload }),
      }));
      return (await res.json()).result;
    };
    const callRpc = async (...args) => {
      const result = await rpcResult(...args);
      assert.equal(result.ok, true, JSON.stringify(result.error));
      return result.value;
    };

    await callRpc(setRoute, 'subscriptions-auth.setProviderSettings', {
      provider: 'codex',
      settings: { hiddenModels: ['gpt-5.1-legacy'] },
    });

    const filteredModels = (await ctx.llm.listModels('codex')).map(m => m.id);
    assert.deepEqual(filteredModels, ['gpt-6.3-astra', 'secondary-model']);

    const settingsResp = await callRpc(getRoute, 'subscriptions-auth.providerSettings', { provider: 'codex' });
    assert.deepEqual(settingsResp.settings.hiddenModels, ['gpt-5.1-legacy']);

    await settle();
    assert.equal(fetchAttempts.length, 1, 'startup and menu reads should share one account request');
    assert.deepEqual(modelUpdates, ['codex'], 'discovery should publish one model update, not change provider topology');
    const start = now;
    registryOnline = true;
    discoveredNew = true;
    catalogOnline = false;
    await advance(5);
    assert.deepEqual(fetchAttempts, [start, start + 5 * minute], 'retry discovery once the CLI-version gate advances');
    assert.deepEqual((await ctx.llm.listModels('codex')).map(m => m.id), ['gpt-6.3-astra', 'secondary-model']);
    const [failedManual, staticManual] = await Promise.all([
      rpcResult(getRoute, 'subscriptions-auth.providerSettings', { provider: 'codex', force: true }),
      callRpc(getRoute, 'subscriptions-auth.providerSettings', { provider: 'claude', force: true }),
    ]);
    assert.deepEqual(staticManual.models.map(m => m.id), ['manual-model']);
    assert.equal(failedManual.ok, false, 'manual refresh must report partial failure');
    assert.match(failedManual.error.message, /codex: 1\/2/);
    assert.match(failedManual.error.message, /HTTP 503/);
    const defaultsRoute = routes.get('/api/subscriptions-auth.modelDefaults');
    const oldForce = await rpcResult(defaultsRoute, 'subscriptions-auth.modelDefaults', { force: true });
    assert.equal(oldForce.ok, false, 'legacy force endpoint must also report failure');
    assert.match(oldForce.error.message, /codex: 1\/2/);
    const lastKnown = await callRpc(getRoute, 'subscriptions-auth.providerSettings', { provider: 'codex' });
    assert.deepEqual(lastKnown.models.map(m => m.id), ['gpt-6.3-astra', 'secondary-model', 'gpt-5.1-legacy'], 'failed manual refresh must retain last-known discovery');
    assert.equal(siblingAttempts.length, 4, 'startup, version bump and two distinct force actions each fetch the healthy sibling once');
    assert.deepEqual(modelUpdates, ['codex'], 'failed discovery does not announce a data change');
    assert.equal(fetchAttempts.length, 2, 'menus and manual refresh must not bypass account failure cooldown');

    catalogOnline = true;
    await advance(5);
    assert.deepEqual(fetchAttempts, [start, start + 5 * minute, start + 10 * minute]);
    assert.deepEqual((await ctx.llm.listModels('codex')).map(m => m.id), ['gpt-6.3-astra', 'new-model', 'secondary-model']);
    assert.equal(siblingAttempts.length, 4, 'retrying one account never repeats a healthy sibling');
    assert.deepEqual(modelUpdates, ['codex', 'codex']);
    await advance(55);
    assert.equal(fetchAttempts.length, 3, 'unchanged healthy catalog remains hourly');
    await advance(7);
    assert.equal(fetchAttempts.length, 4, 'healthy account refreshes within two timer ticks of its hourly boundary');
    assert.deepEqual(modelUpdates, ['codex', 'codex'], 'unchanged refresh is not published');
    assert.deepEqual((await Promise.all(observerReads)).at(-1).map(model => model.id), ['gpt-6.3-astra', 'new-model', 'secondary-model']);

    const setDefaultRoute = routes.get('/api/subscriptions-auth.setDefault');
    const logoutRoute = routes.get('/api/subscriptions-auth.logout');
    const topologyEvents = [];
    ctx.on('llm/adapters-updated', () => { topologyEvents.push(true); }, { global: true });
    const beforeSwitch = [fetchAttempts.length, siblingAttempts.length];
    await callRpc(setDefaultRoute, 'subscriptions-auth.setDefault', { provider: 'codex', account: siblingAlias });
    const switched = await callRpc(getRoute, 'subscriptions-auth.providerSettings', { provider: 'codex' });
    assert.equal(switched.accounts[0].key, sibling);
    assert.deepEqual(switched.accounts[0].models.map(model => model.id), ['secondary-model']);
    assert.deepEqual([fetchAttempts.length, siblingAttempts.length], beforeSwitch, 'default-only switch reuses both warm account snapshots');
    assert.equal(topologyEvents.length, 2, 'default switch still publishes provider projections');

    await callRpc(logoutRoute, 'subscriptions-auth.logout', { provider: 'codex', account: siblingAlias });
    await settle();
    assert.deepEqual((await ctx.llm.listModels('codex')).map(model => model.id), ['gpt-6.3-astra', 'new-model']);
    const modelsPath = join(dirname(auth), 'models.json');
    const disk = JSON.parse(await readFile(modelsPath, 'utf8'));
    assert.equal(disk.accounts.codex[sibling], undefined, 'alias logout removes the canonical account snapshot');
    assert.ok(disk.accounts.codex[account], 'logout does not erase the remaining account snapshot');
    assert.deepEqual(unexpected, [], 'static provider never performs discovery; fixture makes no other network calls');
  } finally {
    if (plugin) await plugin.dispose();
    if (base) await base.dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test('Codex discovery, cached reasoning sanitization and wire effort filter out client-only persistent and ultra', () => {
  const start = builtHost.indexOf('const CODEX_CLIENT_ONLY_EFFORTS = ');
  assert.ok(start > 0, 'CODEX_CLIENT_ONLY_EFFORTS must be emitted into built lib/index.js');
  const end = builtHost.indexOf('\n/**', start);
  const { CODEX_CLIENT_ONLY_EFFORTS, sanitizeCodexReasoning, codexWireEffort } = new Function(
    `${builtHost.slice(start, end)}; return { CODEX_CLIENT_ONLY_EFFORTS, sanitizeCodexReasoning, codexWireEffort };`
  )();
  assert.equal(CODEX_CLIENT_ONLY_EFFORTS.has('persistent'), true);
  assert.equal(CODEX_CLIENT_ONLY_EFFORTS.has('ultra'), true);
  assert.equal(codexWireEffort('persistent'), 'max');
  assert.equal(codexWireEffort('ultra'), 'max');
  assert.equal(codexWireEffort('xhigh'), 'xhigh');
  assert.equal(codexWireEffort('max'), 'max');
  assert.deepEqual(sanitizeCodexReasoning({
    efforts: [{ id: 'low', name: 'Low' }, { id: 'xhigh', name: 'Extra High' }, { id: 'max', name: 'Max' }, { id: 'persistent', name: 'Persistent' }, { id: 'ultra', name: 'Ultra' }],
    defaultEffort: 'persistent',
  }), {
    efforts: [{ id: 'low', name: 'Low' }, { id: 'xhigh', name: 'Extra High' }, { id: 'max', name: 'Max' }],
  });
  assert.deepEqual(sanitizeCodexReasoning({
    efforts: [{ id: 'medium', name: 'Medium' }, { id: 'persistent', name: 'Persistent' }],
    defaultEffort: 'medium',
  }), {
    efforts: [{ id: 'medium', name: 'Medium' }],
    defaultEffort: 'medium',
  });
  assert.equal(sanitizeCodexReasoning({ efforts: [{ id: 'persistent', name: 'Persistent' }], defaultEffort: 'persistent' }), undefined);
  assert.ok(builtHost.includes('!CODEX_CLIENT_ONLY_EFFORTS.has(level.effort)'), 'discovery must filter client-only efforts');
  assert.ok(builtHost.includes('const discoveredReasoning = sanitizeCodexReasoning(discovered?.reasoning);'), 'cached reasoning must be sanitized');
});
