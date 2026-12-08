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
