import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs, { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { AGY_API, AGY_METHOD } from '../lib/agy-ingress.js';
import { AgyAcpClient } from '../lib/agy-acp-client.js';
import { agyStateKey } from '../lib/agy-local-lifecycle.js';
import { apply, inject } from '../lib/agy-local-plugin.js';
import { createLocalAgy } from '../lib/agy-local-runtime.js';
import { installScheduleAdmission } from '../lib/agy-local-schedule.js';
import { createTurnHost, ORDINARY_SELECTION } from './fixtures/agy-turn-host.mjs';

const cli = fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url));
const model = { provider: 'antigravity', model: 'gemini-3-flash' };
const text = text => ({ type: 'text', text });
const permissions = [{ kind: 'allow_once', optionId: 'allow' }, { kind: 'reject_once', optionId: 'deny' }];
const get = async result => { const reply = await result; assert.equal(reply.ok, true, JSON.stringify(reply)); return reply.value; };
const end = session => session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason;
async function missing(path) {
  for (let i = 0; i < 30; i++) {
    try { await lstat(path); }
    catch (error) { assert.equal(error.code, 'ENOENT'); return; }
    await delay(25);
  }
  assert.fail('the retired disk lease was not removed');
}
const processEvents = ['SIGINT', 'SIGTERM', 'disconnect', 'exit'];
const png = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAF0lEQVR4nGP4z8BAEiJN9aiGUQ1DSgMAkPn/Afnh+ngAAAAASUVORK5CYII=';

async function deadline(work, ms, message) {
  const timer = new AbortController();
  try {
    return await Promise.race([work, delay(ms, undefined, { signal: timer.signal, ref: false }).then(() => assert.fail(message))]);
  } finally { timer.abort(); }
}
const promptDeadline = work => deadline(work, 3_500, 'ACP cleanup waited for ordinary cancellation');
const processCounts = () => processEvents.map(name => process.listenerCount(name));

async function fixture(t, { ignoreCancel = false, closeTimeouts, beforeOpen, beforeAuth, ...extra } = {}) {
  const baseline = processCounts(), children = [], approvals = [], turns = new Map(), wire = [];
  const settings = { schedule: true, goal: true, reminders: true };
  const config = { allowScheduledTasks: { get: () => settings.schedule }, allowGoalContinuation: { get: () => settings.goal },
    allowPluginReminders: { get: () => settings.reminders } };
  const gate = key => turns.get(key) ?? turns.set(key, Promise.withResolvers()).get(key);
  const mount = ({ scope, root }, generation) => {
    const dataDir = join(root, 'agy');
    const disposed = Promise.withResolvers();
    const runtime = createLocalAgy({ dataDir }, {
      verify: () => process.execPath, resolveProxy: () => ({}),
      parentEnv: { DSH_HOME: join(root, 'empty-dsh-home'), LOCALAPPDATA: root, SystemRoot: process.env.SystemRoot ?? root },
      timeLimits: { open: 5000, cancel: ignoreCancel ? 8000 : 500 },
      makeTransport(options) {
        const row = { generation, permission: undefined, fileHook: options.env.DSH_AGY_HOOK_URL };
        const client = new AgyAcpClient({ ...options, closeTimeouts,
          onUpdate(message) {
            if (message.update?.sessionUpdate === 'test/drain-ready') gate(message.update.text).resolve(row);
            else if (message.update?.sessionUpdate === 'test/drain-permission-result') row.permission.resolve(message.update.decision);
            else options.onUpdate(message);
          },
          spawnFactory(executable, _args, opts) {
            const child = row.child = spawn(executable, [cli, 'drain'], { ...opts,
              env: { ...opts.env, ...(process.versions.electron && { ELECTRON_RUN_AS_NODE: '1' }),
                ...(ignoreCancel && { DSH_FIXTURE_IGNORE_CANCEL: '1' }) } });
            row.exited = once(child, 'exit');
            children.push(row);
            return child;
          },
        });
        const logout = client.logout.bind(client);
        client.logout = () => { beforeAuth?.('logout'); wire.push({ row, method: 'logout' }); return logout(); };
        const authenticate = client.authenticate.bind(client);
        client.authenticate = (...args) => { beforeAuth?.('login'); return authenticate(...args); };
        row.finish = () => client.notify('test/drain-finish');
        row.delayClose = ms => client.request('test/drain-close-delay', { ms });
        row.background = text => client.request('test/drain-background', { text });
        row.stayAlive = () => client.request('test/drain-stubborn');
        row.ask = toolCall => {
          row.permission = Promise.withResolvers();
          return client.notify('test/drain-permission', { toolCall, options: permissions }).then(() => row.permission.promise);
        };
        const request = client.request.bind(client);
        client.request = async (method, params, opts) => {
          wire.push({ row, method, params });
          const setup = method === 'session/new' || method === 'session/resume';
          if (setup) row.server = params.mcpServers[0];
          const result = await request(method, params, opts);
          if (setup) row.officialId = result.sessionId;
          return result;
        };
        return client;
      },
    });
    apply(scope, { dataDir, mcp: ['*'], ...config }, () => ({
      ...runtime,
      async open(signal, params) {
        if (params?.id) await beforeOpen?.(signal, { generation, ...params });
        return runtime.open(signal, params);
      },
      async dispose(...args) {
        await runtime.dispose(...args);
        disposed.resolve();
      },
    }));
    return disposed.promise;
  };
  let old, pluginScope, nextDisposal;
  const h = await createTurnHost(t, { releasedReader: true, desktopRequests: true, localAttachments: true, ...extra,
    localPermissions: { native: true, mode: 'workspace-write', approval: 'ask', request(input) {
      approvals.push(input);
      return 'allowed-once';
    } }, nativeSubagents: { spawn: { agentOptions: ORDINARY_SELECTION } },
    async mountTools({ mount, ctx }) {
      const image = await ctx.get('attachments').saveImage({ data: Buffer.from(png, 'base64'), mediaType: 'image/png' });
      await mount({ inject: ['tools'], apply(scope) {
        scope.tools.register(defineTool({ name: 'read', description: 'Read a file through the native DSH pipeline.', parameters: {},
          output: { schema: { type: 'string' }, render: (_args, value) => [text(value), { type: 'image', attachment: image }] },
          execute(_args, exec) { return readFile(join(exec.agent.session.header.cwd, 'marker.txt'), 'utf8'); } }));
      } });
    },
    mountSubscription(args) { pluginScope = args.scope; old = mount(args, 1); },
  });
  t.after(async () => {
    for (const { child, exited } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
  });
  await writeFile(join(h.cwd, 'marker.txt'), 'MCP across reload');
  const data = join(h.root, 'agy');
  const binding = id => readFile(join(data, agyStateKey(id), 'binding.json'), 'utf8').then(JSON.parse);
  const lease = id => join(data, '_shared', 'leases', agyStateKey(id));
  const ready = label => gate(`hold:${label}`).promise;
  const start = async (label, id) => {
    id ??= await h.create();
    await get(h.select(id, model));
    await get(h.prompt(id, `hold:${label}`));
    return { id, ...await ready(label) };
  };
  const rpc = async (server, name, args) => (await fetch(server.url, { method: 'POST', signal: t.signal,
    headers: { authorization: server.headers[0].value }, body: JSON.stringify({ jsonrpc: '2.0', id: 1,
      method: 'tools/call', params: { name, arguments: args } }) })).json();
  async function auth(action = 'logout') {
    const response = await h.requestPost(AGY_API, JSON.stringify({ type: 'client-request', rpcId: randomUUID(),
      method: AGY_METHOD, payload: { action } }));
    assert.equal(response.status, 200);
    return (await response.json()).result;
  }
  return { ...h, baseline, approvals, children, lease, binding, ready, start, rpc, old, pluginScope, wire, logout: auth, login: () => auth('login'),
    disable(kind) { settings[kind] = false; h.ctx.emit('subscriptions-enhanced/schedule-config'); },
    nextDisposal: () => nextDisposal,
    unload: () => pluginScope.fiber.dispose(),
    async reload() {
      await pluginScope.fiber.dispose();
      const next = h.ctx.plugin({ inject, apply(scope) { nextDisposal = mount({ scope, root: h.root }, 2); } });
      await next.await();
      return next;
    },
  };
}

async function closed(h, row) {
  await row.exited;
  await missing(h.lease(row.id));
  await assert.rejects(h.rpc(row.server, 'tool_catalog'), TypeError);
  await assert.rejects(fetch(row.fileHook, { method: 'POST' }), TypeError);
}

test('Cordis hot unload preserves concurrent active ACP and hands the completed disk lease to a fresh instance', { timeout: 15_000 }, async t => {
  const h = await fixture(t);
  const [a, b, idle] = await Promise.all([h.start('a'), h.start('b'), h.start('idle')]);
  await idle.delayClose(1_800);
  await idle.finish(); await h.idle(idle.id);
  const auxiliary = await h.create();
  const auxiliaryWork = ['session-title', 'compaction'].map(purpose => {
    const request = Array.fromAsync(h.ctx.llm.stream({ ...model, sessionId: auxiliary, purpose,
      messages: [{ role: 'user', content: [text(`hold:${purpose}`)] }] }));
    return Promise.all([h.ready(purpose), request.then(chunks => {
      assert.equal(chunks.at(-1).reason.kind, 'aborted');
      assert.equal(chunks.at(-1).reason.failure.code, 'ABORTED');
    })]);
  });
  await Promise.all(['session-title', 'compaction'].map(h.ready));
  const oldOfficial = (await h.binding(a.id)).officialId;
  const next = await deadline(h.reload(), 800, 'hot reload waited for a slow armed ACP');
  assert.equal(idle.child.exitCode, null, 'new adapter mounts before the old armed ACP exits');
  for (const [row] of await promptDeadline(Promise.all(auxiliaryWork))) await row.exited;
  await closed(h, idle);
  assert.equal(a.child.exitCode, null, 'active ACP must still be running after dispose and remount');
  assert.equal(b.child.exitCode, null);
  const tools = await h.rpc(a.server, 'tool_call', { name: 'read', arguments_json: '{}' });
  assert.deepEqual(tools.result?.content[0], text('MCP across reload'));
  assert.ok(tools.result.content.some(block => block.type === 'image' && block.mimeType === 'image/png'
    && Buffer.from(block.data, 'base64').subarray(0, 8).equals(Buffer.from(png, 'base64').subarray(0, 8))));
  assert.match(JSON.stringify(await h.rpc(a.server, 'list_agents', {})), /lead/);
  assert.match(JSON.stringify(await h.rpc(a.server, 'subagent', {
    name: 'worker', description: 'Local drain fixture', prompt: 'Complete a native child during reload.',
  })), /started subagent worker/);
  await h.ctx.subagents.waitForTreeWork(h.agent(a.id));
  assert.deepEqual(await a.ask({ toolCallId: 'edit', kind: 'edit', locations: [{ path: join(h.cwd, 'marker.txt') }] }),
    { outcome: { outcome: 'selected', optionId: 'allow' } });
  assert.equal(h.approvals.length, 1);
  const file = paths => fetch(a.fileHook, { method: 'POST', body: JSON.stringify({ read: true, paths }) });
  assert.equal((await file([join(h.cwd, 'marker.txt')])).status, 204);
  assert.equal((await file([join(h.root, 'outside.txt')])).status, 403);
  const fresh = await h.start('fresh');
  assert.equal(fresh.generation, 2);
  await fresh.finish(); await h.idle(fresh.id);
  assert.ok(h.agent(a.id).inbox.nextStep.some(message => message.source.kind === 'subagent-settled'));
  await a.finish();
  await promptDeadline(h.idle(a.id));
  assert.equal(end(h.agent(a.id).session).kind, 'completed');
  assert.equal((await h.binding(a.id)).officialId, oldOfficial);
  assert.ok(h.children.some(row => row.generation === 2 && row.officialId === oldOfficial));
  await a.exited;
  await assert.rejects(h.rpc(a.server, 'tool_catalog'), TypeError);
  assert.equal(b.child.exitCode, null, 'one completion must not dispose the remaining stream');
  const steeredOfficial = (await h.binding(b.id)).officialId;
  await get(h.prompt(b.id, 'steer into the new instance', { mode: 'steer' }));
  await promptDeadline(h.idle(b.id));
  assert.equal(end(h.agent(b.id).session).kind, 'completed');
  assert.equal((await h.binding(b.id)).officialId, steeredOfficial);
  assert.ok(h.children.some(row => row.generation === 2 && row.officialId === steeredOfficial));
  await promptDeadline(b.exited);
  await promptDeadline(h.old);
  await next.dispose();
  await promptDeadline(h.nextDisposal());
  assert.deepEqual(processCounts(), h.baseline);
});

test('Stop and native agent disposal each reap only their own draining ACP', { timeout: 12_000 }, async t => {
  const h = await fixture(t, { ignoreCancel: true });
  const owned = await h.ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: h.cwd } });
  const [stopped, disposed, other] = await Promise.all([h.start('stopped'), h.start('disposed', owned.agent.id), h.start('other')]);
  const oldRecord = h.agent(stopped.id).session;
  await h.reload();
  await get(h.cancel(stopped.id));
  await promptDeadline(h.idle(stopped.id));
  assert.equal(end(oldRecord).kind, 'aborted');
  assert.equal((await h.binding(stopped.id)).invalid, true);
  await closed(h, stopped);
  assert.equal(other.child.exitCode, null);
  await promptDeadline(owned.dispose());
  assert.equal(h.agent(disposed.id), undefined);
  assert.equal(end(owned.agent.session).kind, 'aborted');
  await closed(h, disposed);
  assert.equal(other.child.exitCode, null);
  await other.finish();
  await promptDeadline(h.idle(other.id));
  assert.equal(end(h.agent(other.id).session).kind, 'completed');
  await Promise.all([closed(h, other), h.old]);
});

for (const afterUnload of [false, true]) test(`root disposal hard-stops ACP ${afterUnload ? 'after hot unload' : 'while mounted'}`, { timeout: 12_000 }, async t => {
  const h = await fixture(t, { ignoreCancel: true });
  const [a, b] = await Promise.all([h.start('a'), h.start('b')]);
  if (afterUnload) {
    await h.unload();
    assert.equal(a.child.exitCode, null);
  }
  const blocked = Promise.withResolvers(), release = Promise.withResolvers();
  const kills = [];
  for (const row of [a, b]) {
    const kill = row.child.kill.bind(row.child);
    row.child.kill = signal => { kills.push([row.id, signal]); return kill(signal); };
  }
  h.ctx.provide('drainRootDependency', {});
  const dependent = h.ctx.plugin({ inject: ['drainRootDependency'], apply(ctx) {
    ctx.effect(() => () => { blocked.resolve(); return release.promise; });
  } });
  await dependent.await();
  const shutdown = h.ctx.fiber.dispose();
  try {
    assert.equal(h.ctx.fiber.state, 5);
    assert.deepEqual(new Set(kills.filter(([, sig]) => sig === 'SIGKILL').map(([id]) => id)), new Set([a.id, b.id]));
    await blocked.promise;
    await promptDeadline(Promise.all([a.exited, b.exited, h.old]));
    await Promise.all([closed(h, a), closed(h, b)]);
  } finally { release.resolve(); await shutdown; }
  assert.deepEqual(processCounts(), h.baseline);
});

test('replacement preserves the group-owned LLM, Agents, Tools and attachment services', { timeout: 12_000 }, async t => {
  const isolatedServices = ['llm', 'agents', 'tools', 'attachments'];
  const h = await fixture(t, { isolatedServices });
  for (const name of isolatedServices) {
    assert.ok(h.ctx.get(name));
    assert.equal((h.ctx[Symbol.for('cordis.root')] ?? h.ctx.root).get(name), undefined);
  }
  const row = await h.start('isolated');
  await h.reload();
  const { result } = await h.rpc(row.server, 'tool_call', { name: 'read', arguments_json: '{}' });
  assert.deepEqual(result.content[0], text('MCP across reload'));
  assert.equal(result.content[1].data, png);
  await row.finish(); await h.idle(row.id); await h.old;
  assert.equal(end(h.agent(row.id).session).kind, 'completed');
  const fresh = await h.start('isolated-new');
  assert.equal(fresh.generation, 2);
  await fresh.finish(); await h.idle(fresh.id);
});

test('a delayed schedule prune loses write ownership on hot reload', { timeout: 12_000 }, async t => {
  const h = await fixture(t);
  await h.unload(); await h.old;
  const dataDir = join(h.root, 'agy');
  const mount = async () => {
    let admission;
    const fiber = h.ctx.plugin({ apply(scope) { admission = installScheduleAdmission(scope, dataDir, () => true, h.root); } });
    await fiber.await();
    return { fiber, admission };
  };
  const old = await mount();
  const id = await h.create(), agent = h.agent(id);
  const message = value => createUserMessage({ source: { kind: 'agent-message', form: 'relay', senderSessionId: id },
    content: [text(value)] });
  const consumed = message('consumed'), replacement = message('new-generation');
  assert.equal(old.admission.markRelay(agent, consumed), true);
  const releaseCallbacks = old.admission.retainCallbacks();
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const off = h.ctx.on('session/flush', session => {
    if (session === agent.session) { entered.resolve(); return release.promise; }
  }, { global: true });
  try {
    agent.followup(consumed);
    await entered.promise;
    await old.fiber.dispose();
    const next = await mount();
    assert.equal(next.admission.markRelay(agent, replacement), true);
    release.resolve(); await h.ctx.sessions.flush(agent.session);
    const file = (await readdir(dataDir)).find(name => name.startsWith('scheduler-admission-'));
    const { rows } = JSON.parse(await readFile(join(dataDir, file), 'utf8'));
    assert.ok(rows.some(row => row.messageId === replacement.id));
    assert.ok(rows.some(row => row.messageId === consumed.id), 'the old prune cannot edit the shared ledger');
  } finally { release.resolve(); off(); releaseCallbacks(); }
});

test('replacement settings stop draining automation by kind and guard logout until the last chat ends', { timeout: 14_000 }, async t => {
  const h = await fixture(t, { ignoreCancel: true, withGoal: true, withSchedule: true });
  const owner = await h.start('owner');
  await owner.finish(); await h.idle(owner.id);
  h.agent(owner.id).followup(createUserMessage({ source: { kind: 'plugin:drain-test', form: 'reminder' },
    content: [text('hold:reminder')] }));
  const reminder = { ...await h.ready('reminder'), id: owner.id };
  const goalId = await h.create(); await get(h.select(goalId, model));
  assert.equal((await h.ctx.commands.execute(h.agent(goalId), '/goal Hold the native round', [], t.signal)).result.kind, 'success');
  const goal = { ...await h.ready('goal'), id: goalId };
  const scheduleId = await h.create(); await get(h.select(scheduleId, model));
  const task = await h.ctx.schedule.create({ title: 'Drain schedule fixture', prompt: 'hold:schedule',
    target: { kind: 'session', sessionId: scheduleId }, timing: { kind: 'after', after_seconds: 300 } });
  const deliver = h.ctx.schedule.run({ id: task.id });
  const scheduled = { ...await h.ready('schedule'), id: scheduleId };
  assert.ok((await deliver).lastDelivery?.messageId);
  const ordinary = await h.start('manual');
  await h.reload();
  for (const [kind, row, stillRunning] of [['reminders', reminder, goal], ['goal', goal, scheduled], ['schedule', scheduled, ordinary]]) {
    assert.equal((await h.logout()).error?.code, 'AGY_BUSY');
    h.disable(kind);
    assert.equal(row.child.killed, true, `the replacement cancels ${kind} synchronously`);
    assert.equal(stillRunning.child.killed, false);
    await h.idle(row.id); await closed(h, row);
  }
  assert.equal((await h.logout()).error?.code, 'AGY_BUSY');
  await ordinary.finish(); await h.idle(ordinary.id); await h.old;
  await get(h.logout());
  assert.equal(h.wire.filter(row => row.method === 'logout').length, 1);
});

test('installed Remote ACP: only idle Antigravity is recycled before subscription login/logout', { timeout: 25_000 }, async t => {
  const entry = join(process.env.DSH_PROFILE_DIR, 'node_modules', 'ds-harness-remote', 'dist', 'index.js');
  try { await lstat(entry); } catch (error) { if (error.code === 'ENOENT') return t.skip('Remote not installed'); throw error; }
  const { AcpRemoteGateway } = await import(pathToFileURL(entry));
  const backend = id => ({ id, enabled: true, command: process.execPath, args: [cli, 'drain'] });
  const cfg = { enabled: true, backends: [backend('antigravity'), backend('claude')] };
  const gateway = new AcpRemoteGateway(cfg, { info() {}, warn() {}, error() {}, debug() {} });
  t.after(() => gateway.close());
  await gateway.start();
  const client = id => gateway.backendInstances.get(id)?.client;
  const id = 'antigravity';
  assert.equal(client(id)?.isReady(), true);
  const other = client('claude');
  assert.ok(other?.isReady());
  let old = client(id).process;
  const order = [];
  const h = await fixture(t, { beforeAuth(action) {
    assert.equal(client(id), undefined);
    assert.ok(old.exitCode !== null || old.signalCode !== null, 'old child must exit before auth');
    assert.equal(client('claude'), other);
    order.push(action);
  } });
  h.ctx.provide('dsHarnessRemote', { acp: gateway, backendUpdate: Promise.resolve() });
  gateway.promptsInProgress.set('busy', { backend: id });
  assert.equal((await h.logout()).error?.code, 'AGY_BUSY');
  assert.equal(client(id).process, old);
  gateway.promptsInProgress.clear();
  gateway.approvals.set('approval', { backend: id });
  assert.equal((await h.login()).error?.code, 'AGY_BUSY');
  gateway.approvals.clear();
  gateway.terminalOwners.set('acp:session/terminal', 'owner');
  assert.equal((await h.logout()).error?.code, 'AGY_BUSY');
  gateway.terminalOwners.clear();
  gateway.sessionCwds.set('watch', { backend: id });
  gateway.peers.set('observer', { hasStreamFor: sid => sid === 'watch' });
  assert.equal((await h.login()).error?.code, 'AGY_BUSY');
  gateway.peers.clear();
  assert.equal(client(id).process, old);
  await get(h.logout());
  assert.notEqual(client(id)?.process, old);
  assert.equal(client(id)?.isReady(), true);
  old = client(id).process;
  await get(h.login());
  assert.notEqual(client(id)?.process, old);
  assert.equal(client(id)?.isReady(), true);
  assert.equal(client('claude'), other);
  assert.equal(gateway.config, cfg);
  assert.deepEqual(order, ['logout', 'login']);
});

test('an idle Agent rolls back and releases a draining chat when append(turn/end) fails', { timeout: 12_000 }, async t => {
  const h = await fixture(t);
  const row = await h.start('failed-end');
  const agent = h.agent(row.id);
  const append = agent.session.append.bind(agent.session);
  t.mock.method(agent.session, 'append', (type, ...args) => {
    if (type === 'turn/end') throw new Error('fixture turn/end append failure');
    return append(type, ...args);
  });
  await h.unload();
  await row.finish(); await h.idle(row.id);
  assert.equal(end(agent.session), undefined);
  await promptDeadline(h.old);
  assert.equal((await h.binding(row.id)).invalid, true);
  await closed(h, row);
  assert.deepEqual(processCounts(), h.baseline);
});

test('the replacement retries the retired lease and can reopen after Windows releases the record', { timeout: 12_000 }, async t => {
  const h = await fixture(t);
  const row = await h.start('retry-lease');
  const lock = h.lease(row.id), record = join(lock, (await readdir(lock))[0]);
  const denied = Promise.withResolvers();
  const unlink = fs.unlink;
  let blocked = true, attempts = 0;
  fs.unlink = async file => {
    if (file === record) {
      attempts++;
      if (blocked) { denied.resolve(); throw Object.assign(new Error('fixture sharing violation'), { code: 'EPERM' }); }
    }
    return unlink(file);
  };
  syncBuiltinESMExports();
  try {
    await h.reload();
    await row.finish();
    await denied.promise;
    await h.idle(row.id);
    assert.ok((await lstat(record)).isFile());
    await get(h.prompt(row.id, 'lease still locked'));
    await h.idle(row.id);
    assert.equal(end(h.agent(row.id).session).error?.code, 'AGY_HANDOFF_FAILED');
    assert.ok(attempts > 1);
    blocked = false;
    await get(h.prompt(row.id, 'reopen this lease'));
    await h.idle(row.id);
    assert.equal(end(h.agent(row.id).session).kind, 'completed');
    assert.equal((await h.binding(row.id)).officialId, row.officialId);
  } finally { fs.unlink = unlink; syncBuiltinESMExports(); }
});

test('a new Session object waits for the old disk rollback before choosing its binding', { timeout: 12_000 }, async t => {
  const h = await fixture(t);
  const owned = await h.ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: h.cwd } });
  const old = await h.start('late-rollback', owned.agent.id);
  const agent = owned.agent, path = join(h.root, 'agy', agyStateKey(old.id), 'binding.json');
  const stopping = Promise.withResolvers(), blocked = Promise.withResolvers(), release = Promise.withResolvers();
  agent.ctx.on('agent/turn-stopping', ({ signal }) => {
    stopping.resolve();
    return new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  });
  const rename = fs.rename;
  let delayed = false;
  fs.rename = async (from, to) => {
    if (!delayed && to === path && JSON.parse(await readFile(from, 'utf8')).invalid) {
      delayed = true; blocked.resolve(); await release.promise;
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await h.reload();
    await old.finish(); await stopping.promise;
    await get(h.cancel(old.id));
    await blocked.promise;
    await owned.dispose();
    assert.equal(h.agent(old.id), undefined);
    const { agent: restored } = await h.ctx.agents.resume({ resumeSessionId: old.id });
    assert.notEqual(restored.session, agent.session);
    await get(h.prompt(old.id, 'hold:replacement'));
    await assert.rejects(deadline(h.ready('replacement'), 200, 'rollback pending'), /rollback pending/u);
    release.resolve();
    const next = await h.ready('replacement');
    assert.notEqual(next.officialId, old.officialId);
    await next.finish(); await h.idle(old.id);
    assert.deepEqual({ id: (await h.binding(old.id)).officialId, invalid: (await h.binding(old.id)).invalid },
      { id: next.officialId, invalid: undefined });
  } finally { release.resolve(); fs.rename = rename; syncBuiltinESMExports(); }
});

test('Stop after same-turn handoff rolls back once and keeps the next turn usable', { timeout: 12_000 }, async t => {
  const h = await fixture(t);
  const first = await h.start('first-step'), agent = h.agent(first.id);
  const stop = Promise.withResolvers();
  agent.ctx.once('agent/turn-stopping', ({ signal }) => {
    stop.resolve();
    return new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  });
  await h.reload();
  await get(h.prompt(first.id, 'hold:second-step', { mode: 'steer' }));
  const second = await h.ready('second-step');
  assert.equal(second.generation, 2);
  assert.equal(second.officialId, first.officialId);
  const pending = await h.binding(first.id);
  await second.finish(); await stop.promise;
  const final = await h.binding(first.id);
  assert.equal(final.throughTurn, pending.throughTurn);
  assert.ok(final.throughStep > pending.throughStep);
  const rename = fs.rename;
  const path = join(h.root, 'agy', agyStateKey(first.id), 'binding.json');
  let rollbacks = 0;
  fs.rename = async (from, to) => {
    if (to === path && JSON.parse(await readFile(from, 'utf8')).invalid) {
      rollbacks++;
      throw Object.assign(new Error('fixture rollback sharing violation'), { code: 'EPERM' });
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await get(h.cancel(first.id));
    await deadline(Promise.all([h.idle(first.id), second.exited, h.old, missing(h.lease(first.id))]), 2_000,
      `same-turn rollback did not retire its lease (Stop attempts: ${rollbacks})`);
    assert.equal(end(agent.session).kind, 'aborted');
    assert.equal(rollbacks, 1, 'only the current binding owner attempts rollback');
  } finally { fs.rename = rename; syncBuiltinESMExports(); }
  await get(h.prompt(first.id, 'hold:after-stop'));
  const next = await h.ready('after-stop');
  assert.notEqual(next.officialId, second.officialId);
  await next.finish(); await h.idle(first.id);
  assert.equal(end(agent.session).kind, 'completed');
});

test('hot unload aborts a pre-dispatch request when its old ACP gains a background wave', { timeout: 12_000 }, async t => {
  const h = await fixture(t);
  const first = await h.start('initial');
  await first.finish(); await h.idle(first.id);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const readFileBefore = fs.readFile;
  const path = join(h.root, 'agy', agyStateKey(first.id), 'binding.json');
  let gated = false;
  fs.readFile = async (file, ...args) => {
    if (!gated && file === path) { gated = true; entered.resolve(); await release.promise; }
    return readFileBefore(file, ...args);
  };
  syncBuiltinESMExports();
  try {
    await get(h.prompt(first.id, 'pre-dispatch owner input'));
    await entered.promise;
    await first.background('late output from the old background wave');
    assert.ok(h.agent(first.id).inbox.nextTurn.some(message => message.source.kind === 'tool-jobs'));
    await deadline(h.reload(), 800, 'hot unload waited for pre-dispatch input');
    release.resolve();
    await Promise.all([h.idle(first.id), h.old]);
    assert.equal(h.wire.filter(row => row.method === 'session/prompt' && row.row.child === first.child).length, 1);
    assert.doesNotMatch(JSON.stringify(h.events(first.id).filter(event => event.type === 'assistant/message')), /late output from the old background wave/u);
    await closed(h, first);
    await get(h.prompt(first.id, 'hold:clean-peer'));
    const next = await h.ready('clean-peer');
    assert.notEqual(next.child.pid, first.child.pid);
    await next.finish(); await h.idle(first.id);
    assert.equal(end(h.agent(first.id).session).kind, 'completed');
  } finally { release.resolve(); fs.readFile = readFileBefore; syncBuiltinESMExports(); }
});

for (const mountBeforeFinish of [true, false]) test(`native scheduled settlement survives the gap with mount ${mountBeforeFinish ? 'before' : 'after'} parent finish`, { timeout: 12_000 }, async t => {
  const childEntered = Promise.withResolvers(), childFinish = Promise.withResolvers();
  t.after(() => childFinish.resolve());
  const h = await fixture(t, { withSchedule: true, async ordinaryPrompt() {
    childEntered.resolve(); await childFinish.promise;
  } });
  const id = await h.create(); await get(h.select(id, model));
  const task = await h.ctx.schedule.create({ title: 'HMR settlement fixture', prompt: 'hold:schedule',
    target: { kind: 'session', sessionId: id }, timing: { kind: 'after', after_seconds: 300 } });
  const delivery = h.ctx.schedule.run({ id: task.id });
  const parent = await h.ready('schedule'); await delivery;
  const tool = await h.rpc(parent.server, 'tool_call', { name: 'subagent', arguments_json: JSON.stringify({
    name: 'worker', description: 'Finish in the unload gap', prompt: 'Produce a settled native callback.',
  }) });
  assert.match(tool.result.content[0].text, /started subagent worker/u);
  await childEntered.promise;
  await h.unload();
  childFinish.resolve();
  const agent = h.agent(id);
  await h.ctx.subagents.waitForTreeWork(agent);
  const message = h.events(id).findLast(event => event.type === 'agent/inbox/spliced'
    && event.data.target === 'next-step' && event.data.inserted.some(row => row.source.kind === 'subagent-settled'))
    ?.data.inserted.find(row => row.source.kind === 'subagent-settled');
  assert.ok(message, 'native settlement arrives while the old turn is still active');
  const data = join(h.root, 'agy');
  const file = (await readdir(data)).find(name => name.startsWith('scheduler-admission-'));
  const { rows } = JSON.parse(await readFile(join(data, file), 'utf8'));
  assert.equal(rows.find(row => row.messageId === message.id)?.kind, 'relay');
  const replied = Promise.withResolvers();
  const consumed = () => h.events(id).filter(event => event.type === 'user/message' && event.data.id === message.id);
  agent.ctx.on('session/event', (session, event) => {
    if (session === agent.session && event.type === 'assistant/message' && consumed().length) replied.resolve();
  });
  if (mountBeforeFinish) await h.reload();
  await parent.finish();
  if (!mountBeforeFinish) {
    await h.idle(id); await h.old;
    assert.equal(end(agent.session).kind, 'completed', 'the old reply completes without attempting a step on a missing adapter');
    assert.equal(consumed().length, 0, 'the old driver must leave the settlement unconsumed');
    await h.reload();
  }
  await deadline(replied.promise, 3_000, 'replacement did not answer the original settlement');
  await h.idle(id);
  assert.equal(end(agent.session).kind, 'completed');
  assert.equal(consumed().length, 1);
  assert.equal(h.wire.filter(row => row.method === 'session/prompt' && row.row.generation === 2).length, 1);
});

test('a deferred scheduled settlement survives a sibling steer NO_ADAPTER failure in the unload gap', { timeout: 12_000 }, async t => {
  const childEntered = Promise.withResolvers(), childFinish = Promise.withResolvers();
  t.after(() => childFinish.resolve());
  const h = await fixture(t, { withSchedule: true, async ordinaryPrompt() {
    childEntered.resolve(); await childFinish.promise;
  } });
  const id = await h.create(); await get(h.select(id, model));
  const task = await h.ctx.schedule.create({ title: 'HMR steer settlement fixture', prompt: 'hold:schedule',
    target: { kind: 'session', sessionId: id }, timing: { kind: 'after', after_seconds: 300 } });
  const delivery = h.ctx.schedule.run({ id: task.id });
  const parent = await h.ready('schedule'); await delivery;
  const tool = await h.rpc(parent.server, 'tool_call', { name: 'subagent', arguments_json: JSON.stringify({
    name: 'worker', description: 'Finish before steer in unload gap', prompt: 'Produce a settled native callback.',
  }) });
  assert.match(tool.result.content[0].text, /started subagent worker/u);
  await childEntered.promise;
  await h.unload();
  childFinish.resolve();
  const agent = h.agent(id);
  await h.ctx.subagents.waitForTreeWork(agent);
  const message = h.events(id).findLast(event => event.type === 'agent/inbox/spliced'
    && event.data.target === 'next-step' && event.data.inserted.some(row => row.source.kind === 'subagent-settled'))
    ?.data.inserted.find(row => row.source.kind === 'subagent-settled');
  assert.ok(message, 'native settlement arrives while the old turn is still active');
  const replied = Promise.withResolvers();
  const consumed = () => h.events(id).filter(event => event.type === 'user/message' && event.data.id === message.id);
  agent.ctx.on('session/event', (session, event) => {
    if (session === agent.session && event.type === 'assistant/message' && consumed().length) replied.resolve();
  });
  await get(h.prompt(id, 'steer during unload gap', { mode: 'steer' }));
  await h.idle(id); await h.old;
  assert.equal(end(agent.session).kind, 'error');
  assert.equal(end(agent.session).error?.code, 'NO_ADAPTER');
  assert.equal(consumed().length, 0, 'the deferred settlement must remain unconsumed after sibling steer NO_ADAPTER');
  await h.reload();
  await deadline(replied.promise, 3_000, 'replacement did not recover the deferred settlement after steer NO_ADAPTER');
  await h.idle(id);
  assert.equal(end(agent.session).kind, 'completed');
  assert.equal(consumed().length, 1);
  assert.equal(h.wire.filter(row => row.method === 'session/prompt' && row.row.generation === 2).length, 1);
});

for (const boundary of ['settle', 'mount', 'shutdown']) test(`an idle scheduled parent's retired observers release on ${boundary}`, { timeout: 12_000 }, async t => {
  const childEntered = Promise.withResolvers(), childFinish = Promise.withResolvers();
  t.after(() => childFinish.resolve());
  const h = await fixture(t, { withSchedule: true, async ordinaryPrompt() {
    childEntered.resolve(); await childFinish.promise;
  } });
  const id = await h.create(); await get(h.select(id, model));
  const agent = h.agent(id), settlement = Promise.withResolvers(), replied = Promise.withResolvers();
  agent.ctx.on('agent/inbox/inserted', ({ message }) => {
    if (message.source.kind === 'subagent-settled') settlement.resolve(message);
  });
  let runId;
  h.ctx.once('subagent/start', run => { runId = run.runId; }, { global: true });
  const task = await h.ctx.schedule.create({ title: 'Retired parent fixture', prompt: 'hold:schedule',
    target: { kind: 'session', sessionId: id }, timing: { kind: 'after', after_seconds: 300 } });
  const delivery = h.ctx.schedule.run({ id: task.id });
  const parent = { id, ...await h.ready('schedule') }; await delivery;
  const tool = await h.rpc(parent.server, 'tool_call', { name: 'subagent', arguments_json: JSON.stringify({
    name: 'worker', description: 'Settle after the parent ends', prompt: 'Return an authorized late answer.',
  }) });
  assert.match(tool.result.content[0].text, /started subagent worker/u);
  await childEntered.promise;
  await parent.finish(); await h.idle(id);
  assert.equal(end(agent.session).kind, 'completed');
  await h.unload(); await h.old; await closed(h, parent);
  const labels = ['ctx.on("agent/inbox/inserted")', 'ctx.on("subagent/end")', 'ctx.on("internal/status")'];
  const effects = () => h.ctx.fiber.getEffects();
  const retired = effects().filter(effect => labels.includes(effect.label));
  const released = () => assert.ok(retired.every(effect => !effects().includes(effect)), `old observers survived ${boundary}`);
  if (boundary === 'shutdown') {
    for (const label of labels) assert.ok(retired.some(effect => effect.label === label));
    const shutdown = h.ctx.fiber.dispose();
    try { released(); } finally { childFinish.resolve(); await shutdown; }
    return;
  }
  agent.ctx.on('session/event', (session, event) => {
    if (session === agent.session && event.type === 'assistant/message' && event.data.message.source?.provider === model.provider) replied.resolve();
  });
  if (boundary === 'mount') { await h.reload(); released(); }
  childFinish.resolve();
  await h.ctx.subagents.waitForTreeWork(agent);
  const message = await settlement.promise;
  if (boundary === 'settle') {
    const data = join(h.root, 'agy');
    const file = (await readdir(data)).find(name => name.startsWith('scheduler-admission-'));
    const { rows } = JSON.parse(await readFile(join(data, file), 'utf8'));
    const row = rows.find(row => row.messageId === message.id);
    assert.equal(row?.kind, 'relay');
    assert.equal(row.runId, runId);
    assert.ok(agent.inbox.nextTurn.includes(message), 'the original notice is parked for the replacement');
    released();
    await h.reload();
  }
  for (const label of labels) assert.ok(retired.some(effect => effect.label === label));
  await deadline(replied.promise, 3_000, 'replacement did not consume the sealed settlement');
  await h.idle(id);
  assert.equal(end(agent.session).kind, 'completed');
  assert.equal(h.events(id).filter(event => event.type === 'user/message' && event.data.id === message.id).length, 1);
  assert.equal(h.wire.filter(row => row.method === 'session/prompt' && row.row.generation === 2).length, 1);
});

test('Desktop hard-stops a still-live ACP after its retiring adapter timed out', { timeout: 12_000 }, async t => {
  const h = await fixture(t, { closeTimeouts: { eof: 60, term: 60, kill: 60 } });
  const row = await h.start('stubborn');
  await row.stayAlive();
  const kill = row.child.kill.bind(row.child), attempts = [];
  let allowKill = false;
  row.child.kill = signal => { attempts.push(signal); return allowKill && kill(signal); };
  try {
    await h.unload();
    await row.finish(); await h.idle(row.id); await h.old;
    assert.ok(attempts.includes('SIGKILL'));
    assert.equal(row.child.exitCode, null);
    assert.equal(row.child.signalCode, null);
    assert.ok((await lstat(h.lease(row.id))).isDirectory());
    assert.equal(process.listenerCount('exit'), h.baseline.at(-1) + 1, 'only Host retirement keeps the exit listener');
    const count = attempts.length;
    allowKill = true;
    const shutdown = h.ctx.fiber.dispose();
    assert.equal(attempts[count], 'SIGKILL', 'UNLOADING signals the retired child synchronously');
    await shutdown;
    await closed(h, row);
    assert.deepEqual(processCounts(), h.baseline);
  } finally { row.child.kill = kill; if (row.child.exitCode === null && row.child.signalCode === null) kill('SIGKILL'); }
});

test('duplicate adapter startup rolls back root lineage observers', { timeout: 10_000 }, async t => {
  const h = await fixture(t);
  await h.unload(); await h.old;
  const register = h.ctx.llm.registerAdapter([model.provider], new LlmAdapter());
  const lineageEffects = () => h.ctx.fiber.getEffects().map(effect => effect.label).filter(label => /^ctx\.on\(/u.test(label));
  const before = lineageEffects();
  const next = h.ctx.plugin({ inject, apply(scope) { apply(scope, { dataDir: join(h.root, 'agy') }); } });
  try {
    await assert.rejects(next.await(), { code: 'DUPLICATE_ADAPTER' });
    assert.deepEqual(lineageEffects(), before);
  } finally { await next.dispose(); register(); }
  assert.deepEqual(processCounts(), h.baseline);
});

test('HMR reload during pre-dispatch steer preserves owner.undispatched so generation 2 sends both messages', { timeout: 15_000 }, async t => {
  const openBlocked = Promise.withResolvers(), steeredInOpen = Promise.withResolvers(), releaseOpen = Promise.withResolvers();
  let blockedOnce = false;
  const h = await fixture(t, {
    async beforeOpen(signal, { generation }) {
      if (generation === 1 && !blockedOnce) {
        blockedOnce = true;
        openBlocked.resolve();
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        steeredInOpen.resolve();
        await releaseOpen.promise;
        signal.throwIfAborted();
      }
    },
  });
  const id = await h.create();
  await get(h.select(id, model));
  try {
    await get(h.prompt(id, 'hold:hmr-undispatched-first'));
    await openBlocked.promise;
    await get(h.prompt(id, 'hmr-steer-second', { mode: 'steer' }));
    await steeredInOpen.promise;
    const next = await h.reload();
    releaseOpen.resolve();
    const sent = await promptDeadline(Promise.race([
      h.ready('hmr-undispatched-first'),
      h.idle(id).then(() => assert.fail(`idle before ready: end=${JSON.stringify(end(h.agent(id).session))} wire=${JSON.stringify(h.wire.map(w => [w.row.generation, w.method, w.params?.prompt]))}`)),
    ]));
    assert.equal(sent.generation, 2);
    await sent.finish();
    await promptDeadline(h.idle(id));
    await promptDeadline(h.old);
    assert.equal(end(h.agent(id).session).kind, 'completed');
    const prompts = h.wire.filter(row => row.method === 'session/prompt');
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].row.generation, 2);
    assert.deepEqual(prompts[0].params.prompt, [
      { type: 'text', text: 'hold:hmr-undispatched-first' },
      { type: 'text', text: 'hmr-steer-second' },
    ]);
    await next.dispose();
    await promptDeadline(h.nextDisposal());
  } finally {
    releaseOpen.resolve();
  }
  assert.deepEqual(processCounts(), h.baseline);
});
