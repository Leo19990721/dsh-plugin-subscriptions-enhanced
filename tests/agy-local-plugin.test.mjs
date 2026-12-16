import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AGY_API, AGY_METHOD } from '../lib/agy-ingress.js';
import { apply } from '../lib/agy-local-plugin.js';
import { withRemoteAgyPaused } from '../lib/agy-local-remote-auth.js';
import { agyMcpDeclarations, agyMcpTools } from '../lib/agy-local-mcp.js';

function remoteFixture() {
  const original = { enabled: true, backends: [{ id: 'antigravity', enabled: true }] };
  const acp = { config: original, pendingReconfiguration: new Set(),
    ...Object.fromEntries(['backendInstances', 'launching', 'startingClients', 'backendHistoryChains', 'restartTimers',
      'promptsInProgress', 'approvals', 'sessionOperations', 'terminalOwners', 'peers'].map(k => [k, new Map()])),
    async reconfigure(cfg) { this.config = cfg; this.backendInstances.clear(); } };
  const host = { backendUpdate: Promise.resolve(), acp };
  const controller = new AbortController(), pending = new Set();
  const run = (change, current = () => host) => withRemoteAgyPaused(current, controller.signal, change, undefined, pending);
  return { acp, host, original, controller, run };
}

test('Remote auth: require confirmed exit even after failed cleanup, retries and detached services', async () => {
  const { run, acp } = remoteFixture();
  const child = { exitCode: null, signalCode: null, killed: true };
  const client = { backend: 'antigravity', isReady: () => true, process: child, modelBusy: new Set(),
    rpc: { pending: new Map() }, loads: new Map(), closingSessions: new Map(), retiringHistoryStops: new Set() };
  acp.backendInstances.set('antigravity', { client });
  const noop = () => assert.fail('must not change credentials');
  const unsafe = { code: 'agy-remote-unsafe' };
  child.spawnfile = 'C:\\Windows\\System32\\cmd.exe';
  await assert.rejects(run(noop), unsafe);
  assert.equal(acp.backendInstances.get('antigravity').client, client);
  child.spawnfile = 'agy.exe';
  await assert.rejects(run(noop), unsafe);
  await assert.rejects(run(noop), unsafe);
  await assert.rejects(run(noop, () => undefined), unsafe);
  child.signalCode = 'SIGTERM';
  assert.equal(await run(() => 1), 1);
  acp.config = { enabled: false, backends: [] };
  acp.pendingReconfiguration.add('antigravity');
  await assert.rejects(run(noop), { code: 'agy-remote-busy' });
  acp.pendingReconfiguration.clear();
  acp.backendInstances.set('antigravity', { client });
  await assert.rejects(run(noop), unsafe);
  acp.backendInstances.clear();
  assert.equal(await run(() => 2), 2);
});

test('Remote auth: cancellation restores before queued settings; do not overwrite replacement', async () => {
  const { run, acp, host, original, controller } = remoteFixture();
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const changing = run(async () => { started.resolve(); await finish.promise; controller.signal.throwIfAborted(); });
  await started.promise;
  assert.equal(acp.config.backends[0].enabled, false);
  const edit = host.backendUpdate.then(() => { assert.equal(acp.config, original); });
  controller.abort(); finish.resolve();
  await assert.rejects(changing, { name: 'AbortError' });
  await edit;
  const next = remoteFixture();
  const replacement = { enabled: false, backends: [] };
  await next.run(() => { next.acp.config = replacement; });
  assert.equal(next.acp.config, replacement);
  let remote;
  await assert.rejects(next.run(() => { remote = host; }, () => remote), { code: 'agy-remote-changed' });
  await assert.rejects(next.run(() => { next.host.closed = true; }), { code: 'agy-remote-changed' });
});

test('Remote bridge only exposes tools in the current session tool set', () => {
  const agent = {}, toolSet = {};
  const knowledge = { name: 'mcp__knowledge__knowledge_search', parameters: {} };
  const remote = { name: 'remote_workspaces', parameters: {} };
  const localSess = { name: 'local_list_sessions', parameters: {} };
  const winDesktop = { name: 'windows_desktop', parameters: {} };
  const winDoctor = { name: 'windows_mcp_doctor', parameters: {} };
  const winMcp = { name: 'mcp__windows__screenshot', parameters: {} };
  let available = [knowledge];
  const ctx = { tools: { definitions(current, resolved) {
    assert.equal(current, agent);
    assert.equal(resolved, toolSet);
    return available;
  }, executable(name, current, resolved) {
    assert.equal(current, agent);
    assert.equal(resolved, toolSet);
    return available.find(tool => tool.name === name && !tool.disabled);
  } } };
  assert.equal(agyMcpTools(ctx, agent, toolSet, ['remote']).size, 0);
  const custom = { name: 'mcp__my-server__read', parameters: {} };
  available = [knowledge, remote, localSess, custom, { name: 'pwsh', parameters: {} }, { name: 'read', parameters: {} }];
  // Full-mode shell exposure: pwsh is bridged in all modes while DSH file tools stay restricted-only.
  assert.deepEqual([...agyMcpTools(ctx, agent, toolSet).keys()], [knowledge.name, remote.name, localSess.name, custom.name, 'pwsh']);
  assert.deepEqual([...agyMcpTools(ctx, agent, toolSet, ['my-server']).keys()], [custom.name]);
  assert.deepEqual([...agyMcpTools(ctx, agent, toolSet, ['remote'])], [[remote.name, remote], [localSess.name, localSess]]);
  assert.deepEqual([...agyMcpTools(ctx, agent, toolSet, ['local'])], [[localSess.name, localSess]]);
  assert.deepEqual([...agyMcpTools(ctx, agent, toolSet, ['knowledge'])], [[knowledge.name, knowledge]]);
  assert.equal(agyMcpTools(ctx, agent, toolSet, []).size, 0);

  // Windows allowlist maps to mcp__windows__*, windows_desktop and windows_mcp_doctor; windows_desktop is direct eager.
  available = [knowledge, winDesktop, winDoctor, winMcp, { name: 'windows_desktop_other', parameters: {} }];
  const winTools = agyMcpTools(ctx, agent, toolSet, ['windows']);
  assert.deepEqual([...winTools.keys()], [winDesktop.name, winDoctor.name, winMcp.name]);
  const winDecls = agyMcpDeclarations(winTools);
  assert.deepEqual(winDecls.map(tool => tool.name), ['windows_desktop']);
  assert.equal(winDecls[0]._meta['antigravity/alwaysLoad'], true);

  // Subscription media/search tools: read_image and pwsh are always bridged regardless of image_generate availability.
  const imageGen = { name: 'image_generate', parameters: {} }, readImg = { name: 'read_image', parameters: {} };
  const videoGen = { name: 'video_generate', parameters: {} }, xSearch = { name: 'x_search', parameters: {} };
  available = [knowledge, readImg, videoGen, xSearch, { name: 'pwsh', parameters: {} }];
  assert.deepEqual([...agyMcpTools(ctx, agent, toolSet).keys()], [knowledge.name, readImg.name, videoGen.name, xSearch.name, 'pwsh']);
  available = [knowledge, imageGen, readImg, videoGen, xSearch, { name: 'pwsh', parameters: {} }];
  assert.deepEqual([...agyMcpTools(ctx, agent, toolSet).keys()], [knowledge.name, imageGen.name, readImg.name, videoGen.name, xSearch.name, 'pwsh']);
  assert.deepEqual([...agyMcpTools(ctx, agent, toolSet, ['*']).keys()], [knowledge.name, imageGen.name, readImg.name, videoGen.name, xSearch.name, 'pwsh']);
  assert.equal(agyMcpTools(ctx, agent, toolSet, []).size, 0);
});

test('quota RPC queries only for a live exact loopback browser witness', async () => {
  const browserPeer = { id: 'browser', principal: { kind: 'owner' }, signal: new AbortController().signal };
  let route, ingress, fail = false;
  const queries = [];
  const quota = { windows: [{ group: 'Gemini', label: 'Weekly', remainingPercent: 63, resetAt: '2026-11-28T15:02:14Z' }],
    credits: { remaining: 0 }, fetchedAt: '2026-11-22T00:00:00Z' };
  const ctx = {
    webServer: { host: '127.0.0.1' },
    connection: {
      browserPeer, allowsRemoteAuthorities: false,
      admit: req => ({ peer: req.peer }),
      fetch: { register(value) { route = value; } },
    },
    llm: { registerAdapter: () => () => {} },
    get: () => undefined,
    effect: fn => fn(),
    on(event, handler) { if (event === 'connection/request') ingress = handler; return () => {}; },
  };
  let allowed = true, saves = 0;
  const entry = {};
  const configOwner = { fiber: { entry }, get: key => key === 'configEditor' ? { async edit(target, update) {
    assert.equal(target, entry);
    const config = update({ unaffected: 1, google: { proxy: 'auto' } });
    assert.deepEqual(config, { unaffected: 1, google: { proxy: 'auto', allowScheduledTasks: false } });
    allowed = config.google.allowScheduledTasks;
    saves++;
  } } : undefined };
  apply(ctx, { configOwner, allowScheduledTasks: { get: () => allowed } }, () => ({
    open: () => assert.fail('quota must not open ACP'),
    async fetchQuota(signal) {
      queries.push(signal);
      if (fail) throw new Error('private query details');
      return quota;
    },
  }));
  assert.equal(route.path, AGY_API);
  const rpcId = randomUUID();
  const request = ({ peer = browserPeer, address = '127.0.0.1', site = 'same-origin', witness = true,
    signal, payload = { action: 'quota' } } = {}) => {
    const headers = { 'content-type': 'application/json', 'sec-fetch-site': site };
    const raw = { method: 'POST', url: AGY_API, socket: { remoteAddress: address }, headers, peer };
    const call = () => route.fetch(new Request(`http://127.0.0.1${AGY_API}`, {
      method: 'POST', headers, signal, body: JSON.stringify({ type: 'client-request', rpcId, method: AGY_METHOD, payload }),
    }));
    return witness ? ingress(raw, null, call) : call();
  };
  assert.equal((await request({ peer: { ...browserPeer } })).status, 403, 'same ID is not the same peer');
  assert.equal((await request({ address: '10.1.1.1' })).status, 403);
  assert.equal((await request({ site: 'cross-site' })).status, 403);
  assert.equal((await request({ witness: false })).status, 403);
  assert.equal((await request({ signal: AbortSignal.abort() })).status, 403);
  ctx.connection.allowsRemoteAuthorities = true;
  assert.equal((await request()).status, 403);
  ctx.connection.allowsRemoteAuthorities = false;
  assert.equal((await request({ payload: { action: 'quota', executable: 'not-allowed' } })).status, 400);
  assert.equal((await request({ payload: { action: 'open-terminal' } })).status, 400);
  assert.equal(queries.length, 0);

  const scheduleAction = { action: 'set-schedule', enabled: false };
  assert.equal((await request({ witness: false, payload: scheduleAction })).status, 403);
  assert.equal((await request({ payload: { ...scheduleAction, enabled: 'false' } })).status, 400);
  assert.equal(saves, 0);
  assert.equal((await (await request({ payload: { action: 'schedule-status' } })).json()).result.value.enabled, true);
  assert.equal((await (await request({ payload: scheduleAction })).json()).result.value.enabled, false);
  assert.equal(saves, 1);

  const ok = await request();
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await ok.json(), { type: 'server-response', rpcId, result: { ok: true, value: quota } });
  assert.equal(queries.length, 1);
  assert.ok(queries[0] instanceof AbortSignal);

  fail = true;
  const reply = await (await request()).json();
  assert.equal(reply.rpcId, rpcId);
  assert.equal(reply.result.ok, false);
  assert.equal(reply.result.error.code, 'AGY_QUOTA_FAILED');
  assert.doesNotMatch(JSON.stringify(reply), /private query details/);
});
