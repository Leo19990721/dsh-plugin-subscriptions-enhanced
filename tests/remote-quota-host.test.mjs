import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { createRemoteQuotaState, redactRemoteGoogleQuota, remoteGoogleQuotaView, startRemoteQuotaServer } from '../src/remote-quota-host.js';

const now = Date.parse('2026-11-30T12:00:00.000Z');
const fetchedAt = '2026-11-30T11:58:00.000Z';
const resetAt = '2026-11-30T17:00:00.000Z';
const privateValue = 'fixture-secret@example.invalid';
const rawGoogle = { fetchedAt, token: privateValue, credits: { remaining: 1234, upgradeUrl: privateValue, billing: privateValue }, windows: [
  { group: 'Gemini Models', label: 'Five Hour Limit Remaining', remainingPercent: 80, resetAt, Cookie: privateValue },
  { group: `~account:${privateValue}`, label: privateValue, remainingPercent: 25, resetAt },
  { group: 'Gemini', label: 'Weekly limit', remainingPercent: 83, resetAt: privateValue },
  { group: 'Claude and GPT models', label: 'Weekly Limit Remaining', remainingPercent: 100, resetAt: null },
  { group: 'Claude and GPT models', label: 'Five Hour Limit Remaining', remainingPercent: 100, resetAt: null, detail: privateValue },
  null,
] };
const tick = () => new Promise(resolve => setImmediate(resolve));
const localURL = port => `http://127.0.0.1:${port}`;

async function bind(t) {
  const held = createServer();
  const { listenLocalHttp } = await import('../src/agy-local-http.js');
  await listenLocalHttp(held);
  t.after(() => held.listening && new Promise(resolve => held.close(resolve)));
  return { held, port: held.address().port, release: () => new Promise(resolve => held.close(resolve)) };
}

function fixture(overrides = {}) {
  const accounts = { codex: [{ key: privateValue, plan: 'Pro' }], claude: [{ key: 'private-2', plan: privateValue }, { key: 'private-3', plan: 'Max' }],
    grok: [{ key: 'private-4' }], copilot: [{ key: 'private-5' }] };
  return createRemoteQuotaState({ now: () => now, listAccounts: async provider => accounts[provider],
    googlePeek: (time) => remoteGoogleQuotaView(redactRemoteGoogleQuota(rawGoogle), false, false, time),
    poolPeek: () => undefined, poolRefresh: async () => {}, googleRefresh: async () => {}, ...overrides });
}

function post(port, body) {
  return fetch(`${localURL(port)}/quota/refresh`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
}

function rawPost(port, chunks) {
  return new Promise((resolve, reject) => {
    const req = request(`${localURL(port)}/quota/refresh`, { method: 'POST' }, res => {
      res.resume(); res.once('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

test('GET exposes exactly the v1 anonymous snapshot and never calls any loader', async t => {
  const { port, release } = await bind(t);
  await release();
  let listCalls = 0;
  const state = fixture({ listAccounts: async provider => {
    listCalls++;
    return [{ key: `~account:${privateValue}`, account: privateValue, alias: privateValue, plan: provider === 'codex' ? 'pro' : privateValue, accessToken: privateValue }];
  }, poolPeek: provider => ({ supported: provider !== 'copilot', ...(provider === 'copilot' ? {} : {
    fetchedAt: now - 1000, retryAt: Infinity, plan: provider === 'claude' ? 'Max' : privateValue,
    credits: { balance: '998877665544' }, resetCredits: privateValue, detail: privateValue, cookie: privateValue, stack: privateValue,
    windows: [{ kind: 'session', scope: provider === 'claude' ? 'Claude Opus 4.6' : privateValue, usedPercent: 25, resetsAt: now + 18e6, durationMs: 18e6, key: privateValue },
      { kind: privateValue, scope: privateValue, usedPercent: 10, resetsAt: privateValue, durationMs: privateValue }],
  }) }), googleRefresh: () => assert.fail('GET must never refresh Google'), poolRefresh: () => assert.fail('GET must never refresh pool usage') });
  await state.syncAccounts();
  const { server, close } = startRemoteQuotaServer(state, port);
  t.after(close);
  await once(server, 'listening');
  assert.deepEqual(server.address(), { address: '127.0.0.1', family: 'IPv4', port });
  const response = await fetch(`${localURL(port)}/quota`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  const raw = await response.text(), data = JSON.parse(raw);
  const account = (plan, scope) => ({ id: 'account-1', label: 'Account 1', isDefault: true, plan, status: 'ok', loadFailed: false, stale: false,
    refreshFailed: false, fetchedAt: now - 1000, retryAt: null, windows: [
      { kind: 'session', scope, usedPercent: 25, resetsAt: now + 18e6, durationMs: 18e6 },
      { kind: 'other', scope: '', usedPercent: 10, resetsAt: null, durationMs: null },
    ] });
  assert.deepEqual(data, { schemaVersion: 1, generatedAt: new Date(now).toISOString(), refreshing: false,
    antigravity: { status: 'ok', busy: false, failed: false, quota: { fetchedAt, credits: { remaining: 1234 }, windows: [
      { group: 'Gemini', label: '5-hour limit', remainingPercent: 80, resetAt },
      { group: 'Other', label: 'Limit', remainingPercent: 25, resetAt },
      { group: 'Claude and GPT models', label: 'Weekly limit', remainingPercent: 100, resetAt: null },
      { group: 'Claude and GPT models', label: '5-hour limit', remainingPercent: 100, resetAt: null },
    ] } },
    subscriptions: { busy: false, providers: [
      { provider: 'codex', accounts: [account('pro', '')] },
      { provider: 'claude', accounts: [account('max', 'Opus')] },
      { provider: 'grok', accounts: [account(null, '')] },
      { provider: 'copilot', accounts: [{ id: 'account-1', label: 'Account 1', isDefault: true, plan: null,
        status: 'unsupported', loadFailed: false, stale: false, refreshFailed: false, fetchedAt: null, retryAt: null, windows: [] }] },
    ] },
  });
  assert.doesNotMatch(raw, /fixture-secret|~account:|upgradeUrl|detail|998877665544|Cookie|private/);
  assert.equal(listCalls, 4);
});

test('HTTP refresh returns 202 before blocked providers settle; overlapping scopes merge without losing disjoint work', async t => {
  const { port, release } = await bind(t);
  await release();
  const google = Promise.withResolvers(), usage = Promise.withResolvers(), calls = [], authReads = [];
  const state = fixture({ googleRefresh: () => { calls.push('antigravity'); return google.promise; },
    listAccounts: async provider => { authReads.push(provider); return [{ key: `private-${provider}` }]; },
    poolRefresh: (provider, key, force) => { calls.push([provider, key, force]); return usage.promise; },
  });
  const { server, close } = startRemoteQuotaServer(state, port);
  t.after(close);
  await once(server, 'listening');
  const one = await post(port, '{"scope":"subscriptions","provider":"codex"}');
  assert.equal(one.status, 202);
  assert.equal(one.headers.get('cache-control'), 'no-store');
  const reply = await one.json();
  assert.deepEqual(Object.keys(reply), ['accepted', 'refreshing', 'snapshot']);
  assert.equal(reply.accepted, true);
  assert.equal(reply.refreshing, true);
  assert.equal(reply.snapshot.subscriptions.busy, true);
  for (const body of [undefined, '{}', '{"scope":"all"}', '{"scope":"antigravity"}', '{"provider":"antigravity"}', '{"scope":"subscriptions","provider":"claude"}']) {
    const response = await post(port, body);
    assert.equal(response.status, 202);
    await response.json();
  }
  assert.deepEqual(calls, [['codex', 'private-codex', true], 'antigravity', ['claude', 'private-claude', true], ['grok', 'private-grok', true]]);
  assert.equal(authReads.length, 4, 'one roster read per provider, and no Copilot upstream usage');
  const mid = await (await fetch(`${localURL(port)}/quota`)).json();
  assert.equal(mid.refreshing, true);
  assert.equal(mid.antigravity.busy, true);
  assert.equal(mid.subscriptions.busy, true);
  google.resolve();
  usage.resolve();
  await tick();
  const done = await (await fetch(`${localURL(port)}/quota`)).json();
  assert.equal(done.refreshing, false);
  assert.equal(done.subscriptions.providers[0].accounts[0].status, 'unavailable');
});

test('HTTP uses fixed paths, methods, localhost authority and a byte-bound JSON body', async t => {
  const { port, release } = await bind(t);
  await release();
  const state = fixture({ poolRefresh: () => assert.fail('invalid request cannot refresh') });
  const { server, close } = startRemoteQuotaServer(state, port);
  t.after(close);
  await once(server, 'listening');
  for (const path of ['/api', '/quota/', '/quota?x=1', '/quota/refresh/extra']) {
    assert.equal((await fetch(localURL(port) + path)).status, 404);
  }
  for (const [method, path, allow] of [['HEAD', '/quota', 'GET'], ['PUT', '/quota', 'GET'], ['POST', '/quota', 'GET'], ['GET', '/quota/refresh', 'POST']]) {
    const response = await fetch(localURL(port) + path, { method });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), allow);
  }
  for (const value of ['null', '[]', 'false', 'broken', '{"scope":"wrong"}', '{"provider":"unknown"}', '{"account":"private"}']) {
    assert.equal((await post(port, value)).status, 400, value);
  }
  assert.equal((await fetch(`${localURL(port)}/quota`, { headers: { origin: 'https://unrelated.invalid' } })).status, 403);
  const foreignHost = await new Promise((resolve, reject) => {
    request(`${localURL(port)}/quota`, { headers: { host: 'unrelated.invalid' } }, res => {
      res.resume(); res.once('end', () => resolve(res.statusCode));
    }).on('error', reject).end();
  });
  assert.equal(foreignHost, 403);
  assert.equal((await post(port, ' '.repeat(4097))).status, 413);
  assert.equal(await rawPost(port, [' '.repeat(4095), '界']), 413);
  const max = await post(port, `{"scope":"antigravity"}${' '.repeat(4096 - '{"scope":"antigravity"}'.length)}`);
  assert.equal(max.status, 202, '4096 bytes are accepted');
});

test('read preserves old subscription rows on refresh failure and removes confirmed logged-out accounts', async () => {
  const rows = [{ key: privateValue }, { key: 'different-account' }];
  let fail = false;
  const state = fixture({ listAccounts: async provider => provider === 'claude' ? rows : [],
    poolPeek: () => ({ fetchedAt: now - 100, windows: [{ kind: 'weekly', usedPercent: 52, resetsAt: now + 18e6 }], retryAt: now + 1000 }),
    poolRefresh: async () => { if (fail) throw new Error(privateValue); } });
  await state.syncAccounts();
  const accounts = () => state.peek().subscriptions.providers[1].accounts;
  assert.deepEqual(accounts().map(({ id, label, isDefault }) => [id, label, isDefault]), [['account-1', 'Account 1', true], ['account-2', 'Account 2', false]]);
  fail = true;
  state.refresh({ scope: 'subscriptions', provider: 'claude' });
  await tick();
  assert.equal(accounts()[0].status, 'stale');
  assert.equal(accounts()[0].refreshFailed, true);
  assert.equal(accounts()[0].loadFailed, false);
  assert.equal(accounts()[0].retryAt, now + 1000);
  assert.equal(accounts()[0].windows[0].usedPercent, 52);
  assert.doesNotMatch(JSON.stringify(state.peek()), /fixture-secret/);
  rows.shift();
  await state.syncAccounts('claude');
  assert.equal(accounts().length, 1);
});

test('occupied port warns and disables the listener; disposal closes even an unfinished HTTP request', async t => {
  const { port, release } = await bind(t);
  const warnings = [];
  const first = startRemoteQuotaServer(fixture(), port, warning => warnings.push(warning));
  t.after(first.close);
  await once(first.server, 'error');
  assert.equal(first.server.listening, false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /occupied|in use/i);
  await first.close();
  assert.equal(startRemoteQuotaServer(fixture(), 0), undefined);
  await release();
  const second = startRemoteQuotaServer(fixture(), port);
  t.after(second.close);
  await once(second.server, 'listening');
  const open = request(`${localURL(port)}/quota/refresh`, { method: 'POST', headers: { 'content-length': '5' } });
  const ended = once(open, 'error');
  const admitted = once(second.server, 'request');
  open.write('{');
  await admitted;
  await second.close();
  await ended;
  const third = startRemoteQuotaServer(fixture(), port);
  t.after(third.close);
  await once(third.server, 'listening');
  assert.equal((await fetch(`${localURL(port)}/quota`)).status, 200);
});
