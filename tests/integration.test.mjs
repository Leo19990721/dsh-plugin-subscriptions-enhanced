import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { listenLocalHttp } from '../lib/agy-local-http.js';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { Context, Service } from '@deepseek-ai/cordis';
import LlmRuntime from '@deepseek-ai/dsh-llm';

// Check the generated Host, not a copy of the source patch.
const source = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8');
const probe = source.replace(/"\.\/(?:session-window|office-policy|retired-preset|agy-local-plugin|codex-taste-host|subscription-quota|remote-quota-host|agy-local-http)\.js"/g, match =>
  JSON.stringify(new URL(`../lib/${JSON.parse(match).slice(2)}`, import.meta.url).href));
const exports = '\nexport { listen, classifyPoolFailure, LlmError, PoolHealthRegistry, PoolAdapter, memberLabel, AccountTokenManager, AccountPreferencesAdapter, authFilePath, saveAccountSession, deleteAccountSession };\n';
const built = await import(`data:text/javascript;base64,${Buffer.from(probe + exports).toString('base64')}`);
const { classifyPoolFailure, LlmError, PoolHealthRegistry } = built;

test('Grok and both Copilot protocols send above 20 MiB and only retire prior images on 413', async t => {
  // Intercept before the proxy can select its own undici dispatcher.
  const transport = 'async function proxiedFetch(input, init = {}) {';
  assert.equal(probe.split(transport).length, 2);
  const isolated = probe.replace(transport, `${transport} return globalThis.fetch(input, init);`)
    + '\nexport { GrokAdapter, CopilotAdapter };';
  const { GrokAdapter, CopilotAdapter } = await import(`data:text/javascript;base64,${Buffer.from(isolated).toString('base64')}`);
  let status = 200, calls = 0, wireBytes, vision, target;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    calls++;
    wireBytes = init.body.length;
    vision = init.headers['copilot-vision-request'];
    return new Response('fixture', { status });
  });
  const image = (id, bytes = 12) => ({ type: 'image', attachment: {
    attachmentId: id, width: 1024, height: 1024, bytes, mediaType: 'image/png',
  } });
  const user = (...content) => ({ role: 'user', source: { kind: 'user' }, content });
  const reply = { role: 'assistant', content: [{ type: 'text', text: 'ok' }] };
  const old = user(image('old'));
  const batch = user(...Array.from({ length: 8 }, (_, i) => image(String(i), 2 * 1024 * 1024)));
  const current = user(image('new'));
  const caption = user({ type: 'text', text: 'explain' });
  const adapter = { options: {
    resolveAttachments: () => ({
      readImage: async ref => ({ data: Buffer.alloc(ref.bytes, 1), ref }),
      readImageRequest: async (ref, size) => {
        target = size;
        return { data: Buffer.alloc(8), attachment: ref, mediaType: 'image/jpeg' };
      },
    }),
    fetchFn: async () => Response.json(['1.110.0']),
  } };
  for (const [Adapter, wire] of [[GrokAdapter], [CopilotAdapter, 'responses'], [CopilotAdapter, 'chat']]) {
    const request = messages => Adapter.prototype.request.call(adapter, { model: 'fixture', messages }, { accessToken: 'fixture' }, undefined, wire);
    status = 200;
    const before = calls;
    assert.equal((await request([old, reply, batch])).status, 200);
    assert.ok(wireBytes > 20 * 1024 * 1024);
    if (wire) assert.equal(vision, 'true');
    target = undefined;
    const large = image('wide');
    large.attachment.width = 4096;
    assert.equal((await request([user(large)])).status, 200);
    assert.deepEqual(target, { width: 2000, height: 500, maxPixels: 1_000_000,
      maxBytes: 3_750_000, maxImageBytes: 3_750_000, imageTargetBytes: 3_750_000 });
    status = 413;
    await assert.rejects(request([old, reply, current, caption]), err =>
      err.failure?.code === 'IMAGE_OFFLOAD_REQUIRED' && err.failure.offloadImages === 1);
    assert.equal((await request([current, caption])).status, 413);
    status = 429;
    assert.equal((await request([old, reply, current])).status, 429);
    assert.equal(calls - before, 5);
  }
});

test('MCP, file hook and OAuth never publish blocked ephemeral HTTP ports', async t => {
  const { Server } = await import('node:http');
  const { openAgyMcp } = await import('../lib/agy-local-mcp.js');
  const { openAgyFileHook } = await import('../lib/agy-local-file-hook.js');
  const fake = 'http://127.0.0.1:6666';
  await assert.rejects(fetch(fake), error => error.cause?.message === 'bad port');
  const address = Server.prototype.address;
  let remaining = 1;
  t.mock.method(Server.prototype, 'address', function () {
    const allocated = address.call(this);
    if (!allocated || !remaining) return allocated;
    remaining--;
    return { ...allocated, port: 6666 };
  });
  for (const create of [() => openAgyMcp({}), () => openAgyFileHook({}, () => false), async () => {
    const { servers, port } = await built.listen(() => {}, { ports: [0], host: '127.0.0.1' });
    return { port, close: () => servers.forEach(server => server.close()) };
  }]) {
    remaining = 1;
    const live = await create();
    try {
      const actual = live.port ?? Number(new URL(live.servers?.[0].url ?? live.env.DSH_AGY_HOOK_URL).port);
      assert.notEqual(actual, 6666);
      assert.equal(remaining, 0);
    } finally { await live.close(); }
  }
});

test('a late session refresh cannot undo logout, overwrite a replacement or send on stale authority', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-account-race-')));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    assert.equal(built.authFilePath(), join(home, 'plugins', 'subscriptions', 'auth.json'));
    const account = 'test-race', row = { accountId: account, accessToken: 'before', refreshToken: 'fake', expiresAt: Date.now() + 120_000 };
    const next = { ...row, accessToken: 'late' }, replacement = { ...row, accessToken: 'replacement' };
    for (const action of ['logout', 'replace', 'retained']) for (const result of ['success', 'permanent', 'temporary']) {
      await built.saveAccountSession('codex', account, row);
      const started = Promise.withResolvers(), finish = Promise.withResolvers();
      let removed = 0;
      const manager = new built.AccountTokenManager({ provider: 'codex', displayName: 'fixture', onAccountRemoved: () => removed++,
        makeOptions: () => ({ preemptMs: 300_000, isPermanent: err => err.code === 'test-permanent',
          refresh: async () => { started.resolve(); return finish.promise; } }),
      });
      const pending = manager.session(account);
      await started.promise;
      if (action === 'logout') await built.deleteAccountSession('codex', account);
      if (action === 'replace') await built.saveAccountSession('codex', account, replacement);
      if (result === 'success') finish.resolve(next);
      else finish.reject(Object.assign(new Error('fixture'), { code: `test-${result}` }));
      const outcome = await Promise.allSettled([pending]);
      const expected = action === 'logout' ? undefined : action === 'replace' ? replacement : result === 'permanent' ? undefined : result === 'success' ? next : row;
      assert.deepEqual(await manager.peek(account), expected, `${action}/${result}: persisted login`);
      assert.equal(removed, action === 'retained' && result === 'permanent' ? 1 : 0, `${action}/${result}: removal notification`);
      if (action !== 'retained' || result === 'permanent') assert.equal(outcome[0].status, 'rejected', `${action}/${result}: an obsolete request must not proceed`);
      else assert.deepEqual(outcome[0].value, expected);
    }
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    if (dirname(home) === await realpath(tmpdir()) && home.startsWith(join(dirname(home), 'dsh-account-race-'))) await rm(home, { recursive: true, force: true });
  }
});

test('simultaneous alias and canonical refresh waiters share one rejection, removal and notice', async () => {
  const original = { accessToken: 'test', refreshToken: 'test-refresh', expiresAt: Date.now() + 5000 };
  const finish = Promise.withResolvers();
  let removals = 0, notices = 0, exchanges = 0;
  const manager = new built.AccountTokenManager({ provider: 'codex', displayName: 'fixture', io: {
    get: async () => original,
    resolve: async key => key === 'alias' ? 'canonical' : key,
    remove: async (key, expected) => { assert.equal(key, 'canonical'); assert.equal(expected, original); removals++; },
  }, onAccountRemoved: key => { assert.equal(key, 'canonical'); notices++; },
  makeOptions: () => ({ preemptMs: 120_000, isPermanent: () => true,
    refresh: async () => { exchanges++; return finish.promise; } }),
  });
  const settled = Promise.allSettled(['alias', 'canonical', 'alias'].map((key, i) => manager.session(key, i === 1)));
  await new Promise(resolve => setImmediate(resolve));
  finish.reject(new Error('fixture refusal'));
  const outcomes = await settled;
  assert.deepEqual(outcomes.map(r => r.reason?.code), Array(3).fill('INVALID_CREDENTIAL'));
  assert.deepEqual({ exchanges, removals, notices }, { exchanges: 1, removals: 1, notices: 1 });
});

// Replace only the external boundaries. These tests must never read a real CLI
// login, contact a provider, or use the running Desktop store.
async function isolatedAuth(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-auth-claim-')));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    if (dirname(home) === await realpath(tmpdir()) && home.startsWith(join(dirname(home), 'dsh-auth-claim-'))) await rm(home, { recursive: true, force: true });
  });
  const testSource = probe.replace('function readClaudeCodeCredentials() {', 'function readClaudeCodeCredentials() { return mock.read();')
    .replace('function writeBackClaudeCodeCredentials(next, expectedPriorAccessToken) {', 'function writeBackClaudeCodeCredentials(next, expectedPriorAccessToken) { return mock.write(next, expectedPriorAccessToken);')
    .replace('async function completeCopilotLogin(githubToken, fetchFn = proxiedFetch) {', 'async function completeCopilotLogin(githubToken, fetchFn = proxiedFetch) { return mock.finish();');
  assert.equal(testSource.match(/return mock\.(read|write|finish)\(/gu)?.length, 3);
  const extra = '\nexport const mock = {}; export { refreshClaudeSynced, accountKeyOf, listAccounts, serialize };';
  const api = await import(`data:text/javascript;base64,${Buffer.from(testSource + exports + extra).toString('base64')}#${encodeURIComponent(home)}`);
  assert.equal(api.authFilePath(), join(home, 'plugins', 'subscriptions', 'auth.json'));
  return api;
}

test('a Codex refresh cannot reconcile a fallback onto a different durable login', async t => {
  const api = await isolatedAuth(t);
  const old = { accountId: 'workspace', emailAddress: 'a@example.invalid', accessToken: 'before', refreshToken: 'old', expiresAt: 1 };
  const jwt = id => 'fixture.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_user_id: id } })).toString('base64url') + '.fixture';
  const current = { ...old, accessToken: 'new-login', refreshToken: 'new', idToken: jwt('user-1') };
  const key = row => api.accountKeyOf('codex', row);
  const save = row => api.saveAccountSession('codex', key(row), row);
  await save(current);
  await save(old);
  const before = await api.listAccounts('codex');
  assert.equal(before.length, 2);
  for (const [start, next] of [[old, current], [current, { ...current, idToken: jwt('user-2') }], [old, { ...old, accountId: 'different' }]]) {
    await assert.rejects(api.saveAccountSession('codex', key(start), { ...next, accessToken: 'late' }, undefined, start), { name: 'AbortError' });
    assert.deepEqual(await api.listAccounts('codex'), before);
  }
  await api.saveAccountSession('codex', key(current), { ...current, accessToken: 'refreshed' }, undefined, current);
  assert.equal((await api.listAccounts('codex')).length, 2, 'a stable refresh cannot remove a separate fallback row');
  await api.deleteAccountSession('codex', key(current));
  await api.saveAccountSession('codex', key(old), current, undefined, old);
  const [rotated] = await api.listAccounts('codex');
  assert.deepEqual(rotated, { key: key(old), session: current }, 'refresh must preserve durable account preference keys');
  const settings = { get: () => ({ accounts: { [key(old)]: { poolEnabled: false, independentEntry: true } } }) };
  const policy = new built.AccountPreferencesAdapter({ provider: 'codex', settings });
  assert.equal(policy.preference(rotated.key).poolEnabled, false);
  assert.equal(policy.preference(rotated.key).independentEntry, true);
  await assert.rejects(api.saveAccountSession('codex', rotated.key, { ...current, idToken: jwt('user-2') }, undefined, current), { name: 'AbortError' });
  const notifications = [];
  const login = new api.SubscriptionsAuthController({ pending() {}, start: async () => ({ waitCode: async () => 'fixture', authorizeUrl: 'https://example.invalid' }) }, { pending() {} }, (...args) => notifications.push(args));
  login.exchange = async () => ({ ...current, accessToken: 'reconnected' });
  await login.login('codex');
  await login.settled('codex');
  assert.deepEqual(notifications, [['codex', rotated.key]], 'a new login for the same user retains the pool policy and invalidates the correct catalog');
  assert.deepEqual((await api.listAccounts('codex')).map(row => row.key), [rotated.key]);
  const another = { ...current, idToken: jwt('user-2') };
  await save(another);
  assert.deepEqual((await api.listAccounts('codex')).map(row => row.key), [rotated.key, key(another)], 'different stable users sharing an email remain separate');
});

test('unidentified legacy workspace keys do not acquire a new user identity during refresh', async t => {
  const api = await isolatedAuth(t);
  const old = { accountId: 'legacy', accessToken: 'before', refreshToken: 'old', expiresAt: 1 };
  const next = { ...old, accessToken: 'next', idToken: 'fixture.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { user_id: 'first' } })).toString('base64url') };
  await api.saveAccountSession('codex', old.accountId, old);
  await assert.rejects(api.saveAccountSession('codex', old.accountId, next, undefined, old), { name: 'AbortError' });
  assert.deepEqual(await api.listAccounts('codex'), [{ key: old.accountId, session: old }]);
});

test('OAuth cancellation during startup releases the attempted callback without an unhandled promise', async t => {
  const api = await isolatedAuth(t);
  const callback = Promise.withResolvers(), pending = Promise.withResolvers();
  const flows = { pending() {}, start: () => pending.promise };
  let consumed = false;
  const auth = new api.SubscriptionsAuthController(flows, { pending() {} }, () => assert.fail('cancelled'));
  const login = auth.login('codex');
  await auth.cancel('codex');
  pending.resolve({ waitCode() { consumed = true; return callback.promise; }, cancel: () => callback.reject(new Error('login cancelled')) });
  await assert.rejects(login, { name: 'AbortError' });
  // Observe even the broken implementation's rejection so the test process can continue.
  await assert.rejects(callback.promise, /cancelled/);
  assert.equal(consumed, true);
});

test('device login is revocable before device code, during exchange and before serialized publication', async t => {
  const api = await isolatedAuth(t);
  const session = { account: 'fixture', accessToken: 'new', refreshToken: 'device', expiresAt: 1 };
  for (const stage of ['starting', 'exchange', 'save', 'accepted']) {
    const started = Promise.withResolvers(), pending = Promise.withResolvers(), done = Promise.withResolvers();
    const delay = async name => { if (stage === name) { started.resolve(); await pending.promise; } };
    const device = { pending() {}, isBusy: () => false, start: async () => {
      await delay('starting');
      return { cancel() {}, waitToken: async () => 'synthetic', userCode: 'code', verificationUrl: 'https://example.invalid' };
    } };
    let notifications = 0;
    const auth = new api.SubscriptionsAuthController({ pending() {}, isBusy: () => false }, device, () => notifications++);
    api.mock.finish = async () => { await delay('exchange'); return session; };
    const persist = auth.persist.bind(auth);
    auth.persist = (...args) => { const result = persist(...args); if (stage === 'save') started.resolve(); return result; };
    const end = auth.endFinalizing.bind(auth);
    auth.endFinalizing = provider => { end(provider); done.resolve(); };
    const lock = stage === 'save' && api.serialize(api.authFilePath(), () => pending.promise);
    const login = auth.login('copilot').catch(error => { assert.match(error.message, /cancel|abort/i); });
    if (stage !== 'accepted') {
      await started.promise;
      await auth.cancel('copilot');
      pending.resolve();
    }
    await login;
    await lock;
    if (stage !== 'starting' || auth.finalizing.has('copilot')) await done.promise;
    assert.equal(notifications, Number(stage === 'accepted'), stage);
    assert.equal((await api.listAccounts('copilot')).length, notifications);
    assert.equal((await auth.status('copilot')).busy, false);
  }
});

test('external Claude Code login changes never rebind an existing DSH account', async t => {
  const api = await isolatedAuth(t);
  const own = { emailAddress: 'a@example.invalid', refreshToken: 'a', accessToken: 'first', expiresAt: 1, keychainBound: true };
  const fresh = { ...own, refreshToken: 'a2', accessToken: 'second', expiresAt: Date.now() + 900000 };
  const other = { ...fresh, emailAddress: 'b@example.invalid' };
  let changed, writes = 0, network = 0, writable = true;
  api.mock.read = () => changed;
  api.mock.write = (next, expected) => { if (!writable || changed.accessToken !== expected) return false; writes++; changed = next; return true; };
  const exchange = async () => { network++; return fresh; };
  const save = next => api.saveAccountSession('claude', own.emailAddress, next, undefined, own);
  for (changed of [other, { ...fresh, emailAddress: undefined }, undefined]) {
    await assert.rejects(api.refreshClaudeSynced(own, exchange), /import/i);
  }
  assert.equal(writes, 0); assert.equal(network, 0);
  changed = { ...fresh, keychainBound: undefined };
  assert.deepEqual(await api.refreshClaudeSynced(own, exchange), fresh);
  for (const stage of ['external', 'logout', 'write-refused', 'accepted']) {
    await api.saveAccountSession('claude', own.emailAddress, own);
    changed = own;
    const pending = api.refreshClaudeSynced(own, exchange);
    if (stage === 'external') changed = other;
    if (stage === 'logout') await api.deleteAccountSession('claude', own.emailAddress);
    writable = stage !== 'write-refused';
    if (stage === 'accepted') await pending.then(save);
    else await assert.rejects(pending.then(save));
    assert.equal(writes, Number(stage === 'accepted'), stage);
    assert.deepEqual((await api.listAccounts('claude'))[0]?.session, stage === 'logout' ? undefined : stage === 'accepted' ? fresh : own);
  }
});

test('pool failures expose classification but not account labels, raw causes or upstream messages', async () => {
  const warnings = [], member = { provider: 'codex', account: 'canary-hidden', model: 'model' };
  const adapter = new built.AccountPreferencesAdapter({ provider: 'codex', accounts: async () => [] });
  await assert.rejects(adapter.requireAccount(member.account, member.model, false), error => !error.message.includes(member.account) && error.code === 'NO_ADAPTER');
  const raw = new LlmError('canary-upstream', 'SERVER', { status: 503, cause: new Error('canary-cause') });
  const pool = new built.PoolAdapter({ onWarn: line => warnings.push(line), adapters: {
    codex: { resolveOwnModel: async () => { throw raw; } },
  }, health: { earliestRecoveryRecord: () => undefined } });
  pool.pools = async () => new Map([['codex/model', { members: [member] }]]);
  await assert.rejects(pool.prepareCall('codex', 'model'), error => error.code === 'NO_ADAPTER' && error.cause === undefined);
  const error = pool.exhausted('model', [member], { member, error: raw }, 1);
  assert.equal(error.cause, undefined); assert.equal(error.failure.status, 503);
  assert.match(warnings[0], /SERVER.*503/);
  assert.doesNotMatch(JSON.stringify([warnings, error.message, error.failure]), /canary/);
});

test('pool cooldown and failed requests keep recovery data without exposing account keys', () => {
  const member = { provider: 'codex', account: '["tenant-fixture","user","account-fixture"]', model: 'fixture-model' };
  const key = `codex/${member.account}/${member.model}`;
  const warnings = [];
  const pool = new built.PoolAdapter({ onWarn: line => warnings.push(line), health: {
    earliestRecoveryRecord(keys) {
      assert.ok(keys.has(key), 'private keys still drive cooldown selection');
      return { key, unavailableUntil: Date.now() + 120000, reason: 'SERVER' };
    },
  } });
  for (const last of [undefined, { member, error: new LlmError('temporary failure', 'SERVER', { status: 503 }) }]) {
    const failure = pool.exhausted(member.model, [member], last, last ? 1 : 0);
    assert.equal(failure.code, 'SERVER');
    assert.match(failure.message, /fixture-model.*SERVER.*recovers in/);
    assert.doesNotMatch(failure.message, /account-fixture|tenant-fixture/);
  }
  assert.equal(built.memberLabel(member), 'codex/fixture-model');
  assert.equal(warnings.length, 2);
  assert.doesNotMatch(warnings.join(' '), /account-fixture|tenant-fixture/);
});

test('generated subscription pool retains upstream classifications on remaining providers', () => {
  const failure = new LlmError('fixture quota', 'RATE_LIMIT', { status: 429 });
  assert.equal(classifyPoolFailure(failure, 'codex').cooldownMs, 300000);
  assert.equal(classifyPoolFailure(failure, 'claude').cooldownMs, 300000);
  assert.equal(classifyPoolFailure(failure, 'grok').scope, 'account');
});

test('build mounts Google ACP and retains other subscriptions without old Google endpoints', () => {
  assert.match(source, /const google = ctx\.plugin\(agy, \{ \.\.\.config\.google, configOwner: ctx \}\);/);
  assert.doesNotMatch(source, /ctx\.plugin\(writing|writing-host\.js/);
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
    await listenLocalHttp(hold);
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
    assert.equal(built.Config['~standard'].validate({}).value.remoteQuotaPort, undefined, 'profile decides the default at mount');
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
