import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { Context, Service } from '@deepseek-ai/cordis';
import LlmRuntime from '@deepseek-ai/dsh-llm';

// Check the generated Host, not a copy of the source patch.
const source = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8');
const probe = source.replace(/"\.\/(?:writing-host|agy-local-plugin|codex-taste-host|subscription-quota|remote-quota-host)\.js"/g, match =>
  JSON.stringify(new URL(`../lib/${JSON.parse(match).slice(2)}`, import.meta.url).href));
const exports = '\nexport { classifyPoolFailure, LlmError, PoolHealthRegistry };\n';
const built = await import(`data:text/javascript;base64,${Buffer.from(probe + exports).toString('base64')}`);
const { classifyPoolFailure, LlmError, PoolHealthRegistry } = built;

test('generated subscription pool retains upstream classifications on remaining providers', () => {
  const failure = new LlmError('fixture quota', 'RATE_LIMIT', { status: 429 });
  assert.equal(classifyPoolFailure(failure, 'codex').cooldownMs, 300000);
  assert.equal(classifyPoolFailure(failure, 'claude').cooldownMs, 300000);
  assert.equal(classifyPoolFailure(failure, 'grok').scope, 'account');
});

test('build mounts Google ACP and retains other subscriptions without old Google endpoints', () => {
  assert.match(source, /ctx\.plugin\(writing, \{ localGoogle: true \}\);\s*const google = ctx\.plugin\(agy, \{ \.\.\.config\.google, configOwner: ctx \}\);/);
  assert.doesNotMatch(source, /agentPresets\.select\(|AntigravityAdapter|cloudcode-pa|googleusercontent\.com|accounts\.google\.com|generateContent|enhancedRetryPolicy|geminiSystemPrompt|node:tls|proxy-account\.json/);
  assert.match(source, /new AccountTokenManager/);
});

test('mounted Desktop Host refresh reads real tracker, honors cooldown, and never clears pool health', { timeout: 10_000 }, async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-remote-quota-')));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const ctx = new Context(), routes = new Map();
  let core, plugin;
  const hold = createServer();
  try {
    hold.listen(0, '127.0.0.1');
    await once(hold, 'listening');
    const port = hold.address().port;
    await new Promise(resolve => hold.close(resolve));
    const auth = join(home, 'plugins', 'subscriptions', 'auth.json');
    const account = 'fixture-remote-quota';
    const session = { accountId: account, accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresAt: Date.now() + 3_600_000, planType: 'plus' };
    await mkdir(dirname(auth), { recursive: true });
    await writeFile(auth, JSON.stringify({ codex: { default: account, accounts: { [account]: session } } }));
    const clear = t.mock.method(PoolHealthRegistry.prototype, 'clear');
    let upstream = 0, fails = false;
    t.mock.method(globalThis, 'fetch', async (input, init) => {
      const url = new URL(input);
      if (url.port === String(port) && url.hostname === '127.0.0.1') return originalFetch(input, init);
      if (url.pathname === '/backend-api/wham/usage') {
        upstream++;
        if (fails) return new Response('fixture raw 429 detail', { status: 429, headers: { 'Retry-After': '120' } });
        return Response.json({ plan_type: 'plus', credits: { balance: 998733771 }, rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 18000 } } });
      }
      if (url.pathname === '/backend-api/wham/rate-limit-reset-credits') return Response.json({ credits: [] });
      assert.fail(`unexpected fixture endpoint ${url.pathname}`);
    });
    core = ctx.plugin({ apply(scope) {
      new LlmRuntime(scope);
      Object.assign(new Service(scope, 'connection', true), { fetch: { register(route) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      } } });
    } });
    while (core.inertia) await core.inertia;
    assert.equal(built.Config['~standard'].validate({}).value.remoteQuotaPort, 48619);
    for (const value of [0, 1024, 65535]) assert.equal(built.Config['~standard'].validate({ remoteQuotaPort: value }).value.remoteQuotaPort, value);
    for (const value of [-1, 1, 1023, 48619.5, 65536, '48619']) assert.ok(built.Config['~standard'].validate({ remoteQuotaPort: value }).issues?.length, String(value));
    plugin = ctx.plugin(built, { remoteQuotaPort: port, providers: ['codex'], models: { codex: [{ id: 'gpt-fixture', inputModalities: ['text'] }] } });
    while (plugin.inertia) await plugin.inertia;
    if (plugin.state === 3) throw plugin._error;
    assert.equal(plugin.state, 2);
    const base = `http://127.0.0.1:${port}/quota`;
    const read = async predicate => {
      let result;
      for (let i = 0; i < 50; i++) {
        result = await fetch(base).then(reply => reply.json(), () => undefined);
        if (result && predicate(result)) return result;
        await wait(10);
      }
      assert.fail(`quota snapshot did not converge: ${JSON.stringify(result)}`);
    };
    const refresh = () => fetch(base + '/refresh', { method: 'POST', body: '{"scope":"subscriptions","provider":"codex"}' });
    const codex = snapshot => snapshot.subscriptions.providers[0].accounts[0];
    for (let i = 0; i < 50 && !upstream; i++) await wait(10);
    assert.equal(upstream, 1, 'the background scheduler populates usage without a client request');
    const automatic = codex(await read(value => codex(value)?.status === 'ok'));
    assert.equal(automatic.windows[0].usedPercent, 12);
    assert.equal(upstream, 1, 'GET does not leave the memory cache');
    const accepted = await refresh();
    assert.equal(accepted.status, 202);
    assert.equal((await accepted.json()).refreshing, true);
    const fresh = codex(await read(value => !value.refreshing));
    assert.equal(fresh.windows[0].usedPercent, 12);
    assert.equal(fresh.status, 'ok');
    assert.equal(upstream, 2, 'a forced refresh after automatic population uses one additional request');
    assert.doesNotMatch(JSON.stringify(fresh), /fixture|998733771|credit|token/i);
    assert.equal(clear.mock.callCount(), 0);
    fails = true;
    await (await refresh()).json();
    const stale = codex(await read(value => !value.refreshing));
    assert.equal(stale.status, 'stale');
    assert.equal(stale.refreshFailed, true);
    assert.equal(stale.fetchedAt, fresh.fetchedAt);
    assert.ok(stale.retryAt > Date.now());
    await (await refresh()).json();
    await read(value => !value.refreshing);
    assert.equal(upstream, 3, 'forcing a refresh does not bypass the tracker negative cache');
    assert.equal(clear.mock.callCount(), 0, 'remote force never invokes the local onUsageForced callback');

    const endpoint = 'subscriptions-auth.usage';
    const route = routes.get(`/api/${endpoint}`);
    const local = await route.fetch(new Request(`https://fixture.invalid${route.path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: endpoint, method: endpoint, payload: { provider: 'codex', account, force: true } }),
    }));
    assert.equal((await local.json()).result.ok, true);
    assert.equal(clear.mock.callCount(), 1, 'the spy detects the unchanged local force path');
    await plugin.dispose();
    plugin = undefined;
    await assert.rejects(fetch(base));
  } finally {
    if (hold.listening) await new Promise(resolve => hold.close(resolve));
    await plugin?.dispose();
    await core?.dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

const originalFetch = globalThis.fetch;
