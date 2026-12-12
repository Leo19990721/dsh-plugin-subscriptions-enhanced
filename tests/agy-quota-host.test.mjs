import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// Exercise the actual Host with a synthetic CLI; only its DSH imports are
// stubbed so these cancellation checks also run in the portable suite.
const hostUrl = new URL('../lib/agy-local-host.js?quota-test', import.meta.url).href;
const mcpUrl = new URL('../lib/agy-local-mcp.js', import.meta.url).href;
const stubs = new Map([
  ['@deepseek-ai/dsh-llm', 'export class LlmAdapter {}\nexport class LlmError extends Error { constructor(message, code) { super(message); this.code = code; } }\nexport const createUserMessage = null, isAgentLoopRequest = null, resolveRetryPolicy = options => options;'],
  ['@deepseek-ai/dsh-tools', 'export const projectToolSchema = null;'],
  ['@deepseek-ai/dsh-tools/pipeline', 'export const executeToolBatch = null, ToolExecutionPipeline = null;'],
]);
const hooks = registerHooks({ resolve(id, context, next) {
  if (id === './agy-local-mcp.js' && context.parentURL === hostUrl) return { url: `${mcpUrl}?quota-test`, shortCircuit: true };
  const stub = [hostUrl, `${mcpUrl}?quota-test`].includes(context.parentURL) && stubs.get(id);
  return stub ? { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true } : next(id, context);
} });
let mountLocalGoogle;
try { ({ mountLocalGoogle } = await import(hostUrl)); }
finally { hooks.deregister(); }

const expectedError = { code: 'AGY_QUOTA_FAILED' };
const quota = { windows: [], credits: { remaining: 0 }, fetchedAt: '2026-11-22T00:00:00Z' };

function fixture(t) {
  const effects = [], calls = [];
  const runtime = {
    fetchQuota(signal) {
      const result = Promise.withResolvers();
      calls.push({ signal, ...result });
      signal.addEventListener('abort', () => result.reject(signal.reason), { once: true });
      return result.promise;
    },
    dispose() {},
  };
  const ctx = { on() { return () => {}; }, effect(create) { effects.push(create()); }, llm: { registerAdapter() {} } };
  const host = mountLocalGoogle(ctx, {}, runtime);
  let disposing;
  const dispose = () => disposing ??= effects.at(-1)();
  t.after(dispose);
  return { host, calls, dispose };
}

test('local catalog retains three fallback efforts for both Claude families after an incomplete probe', async t => {
  const ids = ['gemini-4-neon', 'claude-opus-5-5', 'claude-sonnet-5-5'];
  const attempted = [], effects = [];
  let adapter, closed = false;
  const ctx = { on() { return () => {}; }, effect(create) { effects.push(create()); }, llm: { registerAdapter(_providers, value) { adapter = value; } } };
  mountLocalGoogle(ctx, {}, {
    async open() {
      return {
        get options() { return attempted.length ? undefined : { model: { currentValue: ids[0], options: ids.map(value => ({ value, name: value })) } }; },
        async prepare({ model }) { attempted.push(model); throw new Error('synthetic fenced config'); },
        async close() { closed = true; },
      };
    },
    async dispose() {},
  });
  t.after(effects.at(-1));
  const rows = await adapter.listModels();
  assert.deepEqual(rows.map(({ id }) => id), ids);
  assert.deepEqual(attempted, ['claude-opus-5-5']);
  for (const { reasoning } of rows.slice(1)) {
    assert.deepEqual(reasoning, {
      efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
      defaultEffort: 'high',
    });
  }
  assert.equal(closed, true);
});

test('concurrent Host quota callers share the in-flight query; aborting one leaves the survivor', async t => {
  const { host, calls } = fixture(t);
  const first = new AbortController(), second = new AbortController();
  const cancelled = assert.rejects(host.fetchQuota(first.signal), expectedError);
  const surviving = host.fetchQuota(second.signal);
  await Promise.resolve();
  assert.equal(calls.length, 1);
  first.abort();
  await cancelled;
  assert.equal(calls[0].signal.aborted, false);
  const late = host.fetchQuota();
  assert.equal(calls.length, 1);
  calls[0].resolve(quota);
  assert.equal(await surviving, quota);
  assert.equal(await late, quota);
  assert.equal(calls[0].signal.aborted, false);
  const next = host.fetchQuota();
  await Promise.resolve();
  assert.equal(calls.length, 2, 'only in-flight work is shared');
  calls[1].resolve(quota);
  assert.equal(await next, quota);
});

test('the Host retains the last successful remote Google quota and signals initial and later failures', async t => {
  const { host, calls } = fixture(t);
  const now = Date.parse('2026-11-22T00:01:00Z');
  const view = () => host.peekRemoteQuota(now);
  const first = host.fetchQuota();
  const rejected = assert.rejects(first, expectedError);
  await Promise.resolve();
  assert.deepEqual(view(), { status: 'unavailable', busy: true, failed: false, quota: null });
  calls[0].reject(new Error('fixture account error'));
  await rejected;
  assert.deepEqual(view(), { status: 'unavailable', busy: false, failed: true, quota: null });
  const second = host.fetchQuota();
  await Promise.resolve();
  const sample = { ...quota, windows: [{ group: 'Gemini Models', label: 'Weekly Limit Remaining', remainingPercent: 62, resetAt: '2026-11-29T00:00:00.000Z' }],
    credits: { remaining: 12, upgradeUrl: 'fixture-private' } };
  calls[1].resolve(sample);
  await second;
  const success = view();
  assert.equal(success.status, 'ok');
  assert.equal(success.failed, false);
  assert.deepEqual(success.quota.credits, { remaining: 12 });
  assert.equal(success.quota.windows[0].remainingPercent, 62);
  assert.equal(success.quota.fetchedAt, '2026-11-22T00:00:00.000Z');
  const third = assert.rejects(host.fetchQuota(), expectedError);
  await Promise.resolve();
  assert.equal(view().busy, true);
  calls[2].reject(new Error('fixture failure'));
  await third;
  assert.deepEqual(view(), { ...success, status: 'stale', failed: true });
});

test('background quota validates readiness at startup and discovers a same-route reconnect without UI', async t => {
  const effects = [], updates = [];
  const lifetime = new AbortController();
  let openCount = 0, quotaCount = 0, now = Date.parse(quota.fetchedAt), offline = true;
  t.mock.method(Date, 'now', () => now);
  const model = { currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini' }] };
  const host = mountLocalGoogle({ on() { return () => {}; }, effect(create) { effects.push(create()); },
    llm: { registerAdapter() {} }, emit(_name, provider) { updates.push(provider); } }, {}, {
    async open() {
      openCount++;
      if (offline) throw new Error('offline');
      return { options: { model }, async close() {} };
    },
    async fetchQuota() {
      quotaCount++;
      return { ...quota, fetchedAt: new Date(now).toISOString(), windows: [
        { group: 'Gemini', label: 'Weekly', remainingPercent: 10, resetAt: '2026-11-29T00:00:00Z' },
      ] };
    },
    async dispose() {},
  });
  t.after(effects.at(-1));
  const tick = () => host.refreshQuotaInBackground(lifetime.signal);
  await tick();
  assert.equal(openCount, 1);
  assert.equal(quotaCount, 0);
  assert.deepEqual(host.peekHealth(), { status: 'unavailable', errorCode: 'AGY_CONNECTION_FAILED' });
  offline = false;
  now += 60_000;
  await tick();
  assert.equal(openCount, 1, 'unavailable health checks are rate-limited on an unchanged route');
  now += 4 * 60_000;
  await tick();
  assert.deepEqual(updates, ['antigravity', 'antigravity']);
  assert.equal(openCount, 2);
  assert.equal(quotaCount, 1);
  assert.equal(host.peekQuota(now).status, 'ok');
  await tick();
  assert.equal(quotaCount, 1, 'a fresh snapshot never causes another background request');
  lifetime.abort();
  now += 5 * 60_000;
  await tick();
  assert.equal(quotaCount, 1, 'a stopped loop does no work');
});

test('a quota failure triggers a bounded health recheck; missing login clears old quota without opening login', async t => {
  const effects = [];
  let now = Date.parse(quota.fetchedAt), openCount = 0, queryCount = 0, signedIn = true, quotaWorks = true;
  t.mock.method(Date, 'now', () => now);
  const model = { currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini' }] };
  const host = mountLocalGoogle({ on() { return () => {}; }, effect(create) { effects.push(create()); },
    llm: { registerAdapter() {} }, emit() {} }, {}, {
    async open() {
      openCount++;
      if (!signedIn) throw Object.assign(new Error('fixture sign-in required'), { code: 'auth-required' });
      return { options: { model }, async close() {} };
    },
    async fetchQuota() {
      queryCount++;
      if (!quotaWorks) throw new Error('fixture CLI quota failure');
      return { ...quota, fetchedAt: new Date(now).toISOString(), windows: [
        { group: 'Gemini', label: 'Weekly', remainingPercent: 10, resetAt: '2026-11-29T00:00:00Z' },
      ] };
    },
    authenticate() { assert.fail('background health must not initiate login'); },
    async dispose() {},
  });
  t.after(effects.at(-1));
  const tick = () => host.refreshQuotaInBackground(new AbortController().signal);
  await tick();
  quotaWorks = false;
  now += 5 * 60_000;
  await tick();
  assert.equal(host.peekQuota(now).status, 'stale');
  assert.equal(host.peekHealth().quotaFailed, true);
  assert.equal(queryCount, 2);
  signedIn = false;
  now += 60_000;
  await tick();
  assert.deepEqual(host.peekHealth(), { status: 'signed-out', errorCode: 'AGY_LOGIN_REQUIRED' });
  assert.equal(host.peekQuota(now).status, 'unavailable');
  assert.equal(queryCount, 2);
  assert.equal(openCount, 2);
  now += 60_000;
  await tick();
  assert.equal(openCount, 2, 'a confirmed signed-out account does not immediately spawn more checks');
  signedIn = quotaWorks = true;
  now += 9 * 60_000;
  await tick();
  assert.equal(openCount, 3);
  assert.equal(queryCount, 3, 'a later login observed by the CLI fills a clean cache');
  assert.equal(host.peekQuota(now).status, 'ok');
});

test('ready catalogs discover model changes on an hourly clock independent of successful quota reads', async t => {
  const effects = [], updates = [];
  const lifetime = new AbortController();
  let now = Date.parse(quota.fetchedAt), probes = 0, quotaReads = 0;
  let ids = ['gemini-4-neon'], pauseProbe;
  t.mock.method(Date, 'now', () => now);
  const host = mountLocalGoogle({ on() { return () => {}; }, effect(create) { effects.push(create()); },
    llm: { registerAdapter() {} }, emit(_name, provider) { updates.push(provider); } }, {}, {
    async open() {
      probes++;
      await pauseProbe?.promise;
      return { options: { model: { currentValue: ids[0], options: ids.map(value => ({ value, name: value })) } },
        async prepare() { return {}; }, async close() {} };
    },
    async fetchQuota() {
      quotaReads++;
      return { ...quota, fetchedAt: new Date(now).toISOString(), windows: [
        { group: 'Gemini', label: 'Weekly', remainingPercent: 10, resetAt: '2026-11-29T00:00:00Z' },
      ] };
    },
    async dispose() {},
  });
  t.after(effects.at(-1));
  const tick = () => host.refreshQuotaInBackground(lifetime.signal);
  await tick();
  ids = ['gemini-4-neon', 'claude-opus-5-5'];
  for (let i = 0; i < 11; i++) { now += 5 * 60_000; await tick(); }
  assert.equal(quotaReads, 12);
  assert.equal(probes, 1);
  assert.deepEqual(host.publicRoutes(), ['gemini-4-neon']);
  now += 5 * 60_000;
  pauseProbe = Promise.withResolvers();
  const second = tick();
  await new Promise(setImmediate);
  try {
    assert.equal(probes, 2);
    assert.deepEqual(await Promise.race([host.inspect(false, true), new Promise(resolve => setImmediate(() => resolve('send blocked')))]),
      { status: 'ready', modelCount: 1 });
  } finally { pauseProbe.resolve(); pauseProbe = undefined; await second; }
  assert.equal(quotaReads, 13);
  assert.deepEqual(host.publicRoutes(), ids);
  assert.deepEqual(updates, ['antigravity', 'antigravity']);
  now += 60 * 60_000;
  await tick();
  assert.equal(probes, 3);
  assert.equal(updates.length, 2, 'unchanged catalogs do not republish');
});

test('a slow startup health probe does not block the shared model catalog', async t => {
  const effects = [], opened = Promise.withResolvers(), pending = Promise.withResolvers();
  const lifetime = new AbortController();
  let adapter, probes = 0;
  const host = mountLocalGoogle({ on() { return () => {}; }, effect(create) { effects.push(create()); }, emit() {},
    llm: { registerAdapter(_providers, value) { adapter = value; } } }, {}, {
    async open(signal) {
      probes++;
      signal.addEventListener('abort', () => pending.reject(signal.reason), { once: true });
      opened.resolve();
      return pending.promise;
    },
    async fetchQuota() { assert.fail('missing CLI never triggers a quota query'); },
    async dispose() {},
  });
  t.after(() => { lifetime.abort(); return effects.at(-1)(); });
  const tick = host.refreshQuotaInBackground(lifetime.signal);
  await opened.promise;
  assert.equal(host.refreshQuotaInBackground(lifetime.signal), tick, 'concurrent ticks share the attempt');
  const timeout = new Promise(resolve => setImmediate(() => resolve('catalog blocked')));
  assert.deepEqual(await Promise.race([adapter.listModels(), timeout]), []);
  pending.reject(Object.assign(new Error('fixture missing CLI'), { code: 'missing-cli' }));
  await tick;
  assert.equal(host.peekHealth().status, 'missing-cli');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 3_600_000);
  await host.refreshQuotaInBackground(lifetime.signal);
  assert.equal(probes, 1, 'a never-configured missing CLI does not trigger repeating probes');
});

test('an explicit logout pauses background reads until the user checks a ready CLI again', async t => {
  const effects = [];
  const lifetime = new AbortController();
  let now = Date.parse(quota.fetchedAt), probes = 0, signedIn = true, quotaReads = 0;
  const model = { currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini' }] };
  t.mock.method(Date, 'now', () => now);
  const host = mountLocalGoogle({ on() { return () => {}; }, effect(create) { effects.push(create()); }, emit() {},
    llm: { registerAdapter() {} } }, {}, {
    async open() {
      probes++;
      if (!signedIn) throw Object.assign(new Error('fixture sign-in required'), { code: 'auth-required' });
      return { options: { model }, async close() {} };
    },
    async logout() { signedIn = false; },
    async fetchQuota() {
      quotaReads++;
      return { ...quota, fetchedAt: new Date(now).toISOString(), windows: [
        { group: 'Gemini', label: 'Weekly', remainingPercent: 10, resetAt: '2026-11-29T00:00:00Z' },
      ] };
    },
    async dispose() {},
  });
  t.after(effects.at(-1));
  await host.refreshQuotaInBackground(lifetime.signal);
  await host.logout();
  assert.equal(host.peekHealth().status, 'signed-out');
  signedIn = true;
  now += 3_600_000;
  await host.refreshQuotaInBackground(lifetime.signal);
  assert.equal(probes, 2);
  assert.equal(quotaReads, 1);
  await host.inspect(true);
  await host.refreshQuotaInBackground(lifetime.signal);
  assert.equal(quotaReads, 2);
  assert.equal(host.peekQuota(now).status, 'ok');
});

test('the last waiter or Host disposal cancels the underlying query', async t => {
  const { host, calls, dispose } = fixture(t);
  await assert.rejects(host.fetchQuota(AbortSignal.abort()), expectedError);
  assert.equal(calls.length, 0);
  const first = new AbortController(), second = new AbortController();
  const cancelled = [first, second].map(waiter => assert.rejects(host.fetchQuota(waiter.signal), expectedError));
  await Promise.resolve();
  assert.equal(calls.length, 1);
  first.abort();
  assert.equal(calls[0].signal.aborted, false);
  second.abort();
  assert.equal(calls[0].signal.aborted, true);
  // Start the replacement before the cancelled flight's rejection settles.
  const active = assert.rejects(host.fetchQuota(), expectedError);
  await Promise.all(cancelled);
  assert.equal(calls.length, 2);
  const alsoActive = assert.rejects(host.fetchQuota(), expectedError);
  await Promise.resolve();
  assert.equal(calls.length, 2, 'old flight cannot clear the replacement');
  await dispose();
  await Promise.all([active, alsoActive]);
  assert.equal(calls[1].signal.aborted, true);
  await assert.rejects(host.fetchQuota(), expectedError);
  assert.equal(calls.length, 2);
});
