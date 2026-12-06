import assert from 'node:assert/strict';
import test from 'node:test';
import { createRemoteQuotaCache, installRemoteQuotaClient, remoteQuotaOwner } from '../src/remote-quota-client.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const agy = { scope: 'antigravity' }, codex = { scope: 'subscriptions', provider: 'codex' };
const account = (usedPercent, status = 'ok') => ({ status, stale: status === 'stale', windows: [{ usedPercent }] });
function snapshot({ used, percent, stale = false, refreshing = false, retryAt } = {}) {
  return { schemaVersion: 1, refreshing, antigravity: { status: percent === undefined ? 'unavailable' : stale ? 'stale' : 'ok', busy: refreshing,
    quota: percent === undefined ? null : { windows: [{ remainingPercent: percent }] } },
    subscriptions: { busy: refreshing, providers: [{ provider: 'codex', accounts: used === undefined ? [] : [{ ...account(used, stale ? 'stale' : 'ok'), retryAt }] }] } };
}
function fixture() {
  const calls = [], owners = { s1: 'A', s2: 'A', s3: 'B' }, timers = new Map();
  let time = 100_000, sequence = 0;
  function issue(action, id, signal, options) {
    const out = Promise.withResolvers();
    const call = { ...out, action, id, signal, options, reply(value) { out.resolve({ ok: true, isRemote: true, hostId: owners[id], snapshot: value }); } };
    calls.push(call);
    return out.promise;
  }
  const service = { read: (id, signal) => issue('read', id, signal),
    refresh: (id, options, signal) => issue('refresh', id, signal, options), ownerOf: id => ({ hostId: owners[id], isRemote: true }) };
  const cache = createRemoteQuotaCache({ now: () => time,
    schedule: (fn, ms) => { timers.set(++sequence, { fn, at: time + ms }); return sequence; }, cancel: id => timers.delete(id) });
  function advance(ms) {
    time += ms;
    for (const [id, timer] of [...timers]) if (timer.at <= time) { timers.delete(id); timer.fn(); }
  }
  return { cache, service, owners, calls, advance, timers, time: () => time,
    watch: (id, target) => cache.watch(service, id, owners[id], target), latest: () => calls.at(-1) };
}

test('remote Google quota reads the cache and follows only a requested refresh', async () => {
  const f = fixture(), watch = f.watch('s1', agy);
  assert.equal(f.latest().action, 'read');
  f.latest().reply(snapshot({ used: 32 }));
  await tick();
  assert.equal(f.calls.length, 1, 'opening a session does not query Google');
  assert.equal(f.timers.size, 0);
  watch.refresh();
  assert.deepEqual(f.latest().options, agy);
  f.latest().reply(snapshot({ percent: 41, stale: true, refreshing: true }));
  await tick();
  assert.equal(f.cache.host('A').getSnapshot().refreshing, true);
  f.advance(1500);
  assert.equal(f.latest().action, 'read');
  f.latest().reply(snapshot({ percent: 55, refreshing: false }));
  await tick();
  assert.equal(f.cache.host('A').getSnapshot().snapshot.antigravity.quota.windows[0].remainingPercent, 55);
  assert.equal(f.cache.host('A').getSnapshot().refreshing, false);
  f.advance(15_000);
  assert.equal(f.calls.length, 3);
  watch.dispose();
});

test('same host reuses its last value; switching sessions aborts requests and rejects late or mismatched replies', async () => {
  const f = fixture(), first = f.watch('s1', codex);
  f.latest().reply(snapshot({ used: 24 }));
  await tick();
  assert.equal(f.cache.host('A').getSnapshot().snapshot.subscriptions.providers[0].accounts[0].windows[0].usedPercent, 24);
  first.refresh();
  const stale = f.latest();
  assert.equal(stale.id, 's1');
  first.dispose();
  assert.equal(stale.signal.aborted, true);
  const same = f.watch('s2', codex);
  assert.equal(f.cache.host('A').getSnapshot().snapshot.subscriptions.providers[0].accounts[0].windows[0].usedPercent, 24);
  stale.reply(snapshot({ used: 99 }));
  await tick();
  assert.equal(f.cache.host('A').getSnapshot().snapshot.subscriptions.providers[0].accounts[0].windows[0].usedPercent, 24);
  same.dispose();
  const other = f.watch('s3', codex);
  assert.equal(f.cache.host('B').getSnapshot().snapshot, undefined);
  f.latest().resolve({ ok: true, isRemote: true, hostId: 'A', snapshot: snapshot({ used: 88 }) });
  await tick();
  assert.equal(f.cache.host('B').getSnapshot().snapshot, undefined);
  assert.equal(f.cache.host('B').getSnapshot().reason, 'unavailable');
  other.dispose();
});

test('manual refresh coalesces, preserves old data on failures, and does not auto-refresh through cooldown or on every switch', async () => {
  const f = fixture(), first = f.watch('s1', codex);
  f.latest().reply(snapshot({ used: 25, stale: true, retryAt: f.time() + 10_000 }));
  await tick();
  assert.equal(f.calls.length, 1, 'auto refresh respects the Host retry hint');
  first.refresh(); first.refresh();
  const manual = f.latest();
  assert.deepEqual(manual.options, { scope: 'subscriptions' }, 'manual button refreshes all subscription providers');
  assert.equal(f.calls.length, 2);
  manual.resolve({ ok: false, isRemote: true, hostId: 'A', reason: 'port-not-allowed', port: 48620, message: 'secret upstream error' });
  await tick();
  const state = f.cache.host('A').getSnapshot();
  assert.equal(state.snapshot.subscriptions.providers[0].accounts[0].windows[0].usedPercent, 25);
  assert.equal(state.reason, 'port-not-allowed');
  assert.equal(state.port, 48620);
  assert.doesNotMatch(JSON.stringify(state), /secret upstream error/);
  first.dispose();
  const second = f.watch('s2', codex);
  f.latest().reply(snapshot({ used: 25, stale: true }));
  await tick();
  assert.deepEqual(f.latest().options, codex);
  f.latest().reply(snapshot({ used: 25, stale: true, refreshing: false }));
  await tick();
  second.dispose();
  const third = f.watch('s1', codex);
  f.latest().reply(snapshot({ used: 25, stale: true }));
  await tick();
  assert.equal(f.calls.filter(call => call.action === 'refresh').length, 2);
  third.dispose();
});

test('an already refreshing Host polls with a bounded deadline and resumes on another visit', async () => {
  const f = fixture(), first = f.watch('s1', codex);
  f.latest().reply(snapshot({ used: 25, refreshing: true }));
  await tick();
  assert.equal(f.calls.length, 1);
  f.advance(1500);
  const poll = f.latest();
  f.advance(25_000);
  assert.equal(poll.signal.aborted, true);
  assert.equal(f.cache.host('A').getSnapshot().reason, 'timeout');
  assert.equal(f.cache.host('A').getSnapshot().refreshing, false);
  first.dispose();
  const second = f.watch('s2', codex);
  f.latest().reply(snapshot({ used: 10, refreshing: false }));
  await tick();
  assert.equal(f.cache.host('A').getSnapshot().reason, undefined);
  second.dispose();
  assert.equal(f.timers.size, 0);
});

test('optional service wins for raw and federated ownership; absence uses stock status and fails closed for peer IDs', async () => {
  const statuses = [], effects = [], bindings = new Map(), events = new Map();
  const connection = { isLoopback: true, rpc: { call(channel, method, payload, signal) {
    assert.equal(channel, '/ds-harness-remote'); assert.equal(method, 'status'); assert.deepEqual(payload, {});
    const request = Promise.withResolvers(); statuses.push({ ...request, signal }); return request.promise;
  } } };
  const state = installRemoteQuotaClient({ effect(factory) { effects.push(factory()); }, on(name, fn) { events.set(name, fn); },
    inject([name], fn) { bindings.set(name, fn); } }, connection);
  const readOwner = id => remoteQuotaOwner(state.getSnapshot(), id);
  assert.equal(readOwner('raw'), undefined, 'never guess local while stock mode is unknown');
  assert.equal(readOwner('dsh-peer:malformed'), undefined);
  statuses.at(-1).resolve({ ok: true, value: { mode: 'remote', target: { deviceId: 'A', name: 'PC-A' } } });
  await tick();
  assert.deepEqual(readOwner('raw'), { isRemote: true, hostId: 'A', hostName: 'PC-A' });
  const unsub = () => { subscribed = undefined; };
  let subscribed;
  const svc = { ownerOf: id => ({ isRemote: true, hostId: id === 'raw' ? 'A' : 'B' }), subscribe(fn) { subscribed = fn; return unsub; }, read() {}, refresh() {} };
  let unload;
  bindings.get('remoteSubscriptionQuota')({ get: () => svc, effect(factory) { unload = factory(); } });
  assert.equal(readOwner('dsh-peer:peer').hostId, 'B');
  const prior = state.getSnapshot();
  subscribed();
  assert.notEqual(state.getSnapshot(), prior);
  unload();
  assert.equal(subscribed, undefined);
  assert.equal(readOwner('raw')?.isRemote, true, 'unloading does not briefly relabel the former remote as local');
  statuses.at(-1).reject(new Error('transport failure for /ds-harness-remote/status: HTTP 404'));
  await tick();
  assert.equal(readOwner('raw').isRemote, false);
  assert.equal(readOwner('dsh-peer:peer'), undefined);
  const count = statuses.length;
  events.get('connection/reset')();
  assert.equal(statuses.length, count + 1);
  for (const off of effects) off();
  assert.equal(statuses.at(-1).signal.aborted, true);
});
