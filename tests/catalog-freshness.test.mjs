import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { patchCatalogFreshness } from '../scripts/catalog-freshness-patch.mjs';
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
  const patched = patchCatalogFreshness(retired, replaceOnce);
  assert.match(patched, /this\.expiresAt = this\.now\(\) \+ 60 \* 6e4;/);
  assert.doesNotMatch(patched, /this\.expiresAt = this\.now\(\) \+ 360 \* 6e4;/);
  assert.match(patched, /const CODEX_CLIENT_VERSION = "0\.177\.3";/);
  assert.match(patched, /startCatalogRefresh\(async \(signal\) => \{\n\t\tcodexVersion\.invalidate\(\);\n\t\tclaudeVersion\.invalidate\(\);/);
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

test('hourly startCatalogRefresh callback invalidates codexVersion and claudeVersion before refreshing adapters', async () => {
  const match = builtHost.match(/ctx\.effect\(\(\) => startCatalogRefresh\((async \(signal\) => \{[\s\S]*?\n\t\}), \(\) => onWarn\(/);
  assert.ok(match, 'startCatalogRefresh callback should be present in built host');
  const order = [];
  const callback = new Function('codexVersion', 'claudeVersion', 'overridden', 'adapters', `return (${match[1]});`)(
    { invalidate: () => order.push('invalidate:codex') },
    { invalidate: () => order.push('invalidate:claude') },
    new Set(),
    new Map([
      ['codex', { listOwnModels: async (provider) => { order.push(`list:${provider}`); } }],
      ['claude', { listOwnModels: async (provider) => { order.push(`list:${provider}`); } }],
    ]),
  );

  await callback(new AbortController().signal);
  assert.deepEqual(order.slice(0, 2), ['invalidate:codex', 'invalidate:claude']);
  assert.deepEqual(order.slice(2).sort(), ['list:claude', 'list:codex']);
});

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

test('installed Host discovers Codex models with 0.177.3 fallback and honors hiddenModels via RPC', { skip: installedSkip }, async (t) => {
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
    const auth = join(home, 'plugins', 'subscriptions', 'auth.json');
    await mkdir(dirname(auth), { recursive: true });
    await writeFile(auth, JSON.stringify({
      codex: {
        default: account,
        accounts: {
          [account]: {
            accountId: account,
            accessToken: 'fixture-valid-token',
            refreshToken: 'fixture-refresh-token',
            expiresAt: Date.now() + 3_600_000,
            planType: 'pro',
          },
        },
      },
    }));

    const seenClientVersions = [];
    t.mock.method(globalThis, 'fetch', async (input) => {
      const url = new URL(input);
      if (url.hostname === 'registry.npmjs.org') {
        throw new Error('simulated offline npm registry');
      }
      if (url.pathname === '/backend-api/codex/models') {
        seenClientVersions.push(url.searchParams.get('client_version'));
        return Response.json({
          models: [
            { slug: 'gpt-5.1-legacy', display_name: 'GPT-5.1 Legacy', visibility: 'list', priority: 20 },
            { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra', visibility: 'list', priority: 1 },
          ],
        });
      }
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

    const subscriptions = await import('../lib/index.js');
    plugin = ctx.plugin(subscriptions, {
      providers: ['codex'],
      pool: { enabled: false },
      remoteQuotaPort: 0,
    });
    while (plugin.inertia) await plugin.inertia;
    if (plugin.state === 3) throw plugin._error;

    const initialModels = (await ctx.llm.listModels('codex')).map(m => m.id);
    assert.deepEqual(initialModels, ['gpt-6.3-astra', 'gpt-5.1-legacy']);
    assert.ok(seenClientVersions.length >= 1, 'should fetch codex models catalog');
    assert.ok(seenClientVersions.every(v => v === '0.177.3'), `expected fallback 0.177.3, got ${seenClientVersions}`);

    const setRoute = routes.get('/api/subscriptions-auth.setProviderSettings');
    const getRoute = routes.get('/api/subscriptions-auth.providerSettings');
    assert.ok(setRoute && getRoute);

    const callRpc = async (route, method, payload) => {
      const res = await route.fetch(new Request(`https://fixture.invalid${route.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: method, method, payload }),
      }));
      const body = await res.json();
      assert.equal(body.result.ok, true, JSON.stringify(body.result.error));
      return body.result.value;
    };

    await callRpc(setRoute, 'subscriptions-auth.setProviderSettings', {
      provider: 'codex',
      settings: { hiddenModels: ['gpt-5.1-legacy'] },
    });

    const filteredModels = (await ctx.llm.listModels('codex')).map(m => m.id);
    assert.deepEqual(filteredModels, ['gpt-6.3-astra']);

    const settingsResp = await callRpc(getRoute, 'subscriptions-auth.providerSettings', { provider: 'codex' });
    assert.deepEqual(settingsResp.settings.hiddenModels, ['gpt-5.1-legacy']);
  } finally {
    if (plugin) await plugin.dispose();
    if (base) await base.dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});
