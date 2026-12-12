import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { AGY_API, AGY_METHOD } from '../lib/agy-ingress.js';
import { apply } from '../lib/agy-local-plugin.js';
import { Config } from '../lib/index.js';
import { createSubscriptionQuota, registerSubscriptionQuota } from '../src/subscription-quota.js';
import { createTurnHost, ORDINARY_SELECTION } from './fixtures/agy-turn-host.mjs';

const GOOGLE = { provider: 'antigravity', model: 'gemini-3-flash' };
const text = text => ({ type: 'text', text });
const prompts = h => h.acpCalls.filter(row => row.method === 'session/prompt');
const content = turn => turn.params.prompt.filter(row => row.type === 'text').map(row => row.text).join('\n');
const end = (h, id) => h.events(id).findLast(row => row.type === 'turn/end')?.data.reason;
const users = (h, id, kind) => h.events(id).filter(row => row.type === 'user/message' && row.data.source.kind === kind).map(row => row.data);
const good = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const finish = (turn, answer = 'Synthetic ACP reply') => { turn.update(answer); turn.reply(); };
async function copyColdHost(from, to) {
  await cp(join(from, 'jsonl'), join(to, 'jsonl'), { recursive: true });
  // Native projections can be rebuilt from JSONL; their cache can be in the
  // middle of an atomic rename at this simulated crash boundary.
  await cp(join(from, 'storage'), join(to, 'storage'), { recursive: true,
    filter: source => source !== join(from, 'storage', 'session_projcache') });
}

async function rpc(turn, method, params) {
  const server = turn.mcpServers?.[0];
  assert.ok(server);
  const res = await fetch(server.url, { method: 'POST', headers: { authorization: server.headers[0].value },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  assert.equal(res.status, 200);
  return res.json();
}
const call = (turn, name, args = {}) => rpc(turn, 'tools/call', { name, arguments: args });
const invoke = (turn, name, args = {}) => call(turn, 'tool_call', { name, arguments_json: JSON.stringify(args) });
const result = response => { assert.equal(response.result?.isError, false, JSON.stringify(response)); return response.result; };
const catalog = (turn, name) => call(turn, 'tool_catalog', { name });
const responseText = response => result(response).content.map(row => row.text).join('\n');

async function fixture(t, { config, opened = [], acpPrompt, fetchQuota, ...rest } = {}) {
  const sessions = new Set(), bindings = new Map(), errors = [];
  const h = await createTurnHost(t, { releasedReader: true, desktopRequests: true, withWorkingDirectory: true, ...rest,
    acpPrompt(turn) {
      Promise.resolve().then(() => acpPrompt ? acpPrompt(turn) : finish(turn)).catch(error => {
        errors.push(error);
        turn.error(-32603, 'fixture assertion failed');
      });
    },
    async mountSubscription({ scope, root, makeSession }) {
      apply(scope, { dataDir: root, ...config }, () => ({
        async open(signal, params = {}) {
          opened.push({ id: params.id, cwd: params.cwd, mode: params.mode });
          const session = makeSession({ ...params, signal });
          await session.open(params.officialId);
          sessions.add(session);
          return session;
        },
        readBinding: (id, lane) => bindings.get(`${id}:${lane}`),
        writeBinding: (id, row, _signal, lane) => bindings.set(`${id}:${lane}`, row),
        async dispose() { await Promise.all([...sessions].map(session => session.close())); },
        fetchQuota,
      }));
    },
  });
  return Object.assign(h, { async settled(id) {
    const agent = h.agent(id);
    do { await agent.whenIdle(); } while (await h.ctx.get('subagents')?.waitForTreeWork(agent));
    if (errors.length) throw errors[0];
  } });
}

function marker(name, execute = () => 'synthetic-ok', description = name) {
  return { name, description, parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [text(value)] }, execute };
}

test('installed Windows tools reveal on the same DSH step and restricted sessions can use native file and terminal tools', { timeout: 12_000, skip: process.platform !== 'win32' }, async t => {
  const pluginPath = join(process.env.DSH_WINDOWS_MCP_TEST_DIR ?? join(process.env.DSH_PROFILE_DIR, 'node_modules', 'dsh-windows-mcp'), 'lib', 'index.js');
  const desktopNames = ['App', 'Click', 'Clipboard', 'Drag', 'FileSystem', 'Move', 'Process', 'Registry', 'Screenshot',
    'Scroll', 'Shortcut', 'Snapshot', 'Type', 'WaitFor', 'Window', 'ControlStatus', 'Key', 'Dialog'].map(name => `mcp__windows__${name}`);
  const first = Promise.withResolvers();
  let invoked = 0;
  const h = await fixture(t, { localPermissions: { mode: 'read-only', approval: 'never' },
    async mountTools({ mount, ctx, root }) {
      // Load the installed reveal/gate implementation, but do not launch a
      // desktop process, read the normal settings or enable its update check.
      await writeFile(join(root, 'dsh-windows-mcp.settings.json'), JSON.stringify({ plugin: { defaultGrant: true, lazyTools: true, autoCheckUpdates: false } }));
      const prior = process.env.DSH_HOME;
      process.env.DSH_HOME = root;
      try {
        const plugin = await import(`${pathToFileURL(pluginPath).href}?isolated-v0418`);
        await mount(plugin.default);
      } finally {
        if (prior === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = prior;
      }
      for (const name of desktopNames) ctx.tools.register(marker(name, () => { invoked++; return 'synthetic Windows reply'; }));
      for (const name of ['read', 'write', 'edit', 'glob', 'grep', 'pwsh', 'bash', 'terminal_open']) ctx.tools.register(marker(name));
      for (const name of ['web_search', 'web_fetch']) ctx.tools.register(marker(name, () => assert.fail(`overlapping tool executed: ${name}`)));
      ctx.tools.register(marker('other_market_plugin', () => 'marketplace tool worked'));
    }, acpPrompt: first.resolve,
  });
  const id = await h.create(); good(await h.select(id, GOOGLE)); good(await h.prompt(id, 'Check same-step discovery'));
  const turn = await first.promise;
  try {
    assert.deepEqual((await rpc(turn, 'tools/list')).result.tools.map(row => row.name), ['tool_catalog', 'tool_call', 'bash', 'pwsh', 'windows_desktop']);
    for (const name of ['windows_desktop', 'windows_mcp_doctor', 'other_market_plugin', 'read', 'write', 'edit', 'glob', 'grep', 'pwsh', 'bash', 'terminal_open']) {
      assert.equal(JSON.parse(responseText(await catalog(turn, name))).name, name);
    }
    assert.equal(responseText(await invoke(turn, 'pwsh')), 'synthetic-ok');
    for (const name of ['web_search', 'web_fetch', 'run_code', ...desktopNames]) {
      assert.equal((await catalog(turn, name)).error.code, -32602, name);
    }
    assert.equal((await invoke(turn, desktopNames[0])).error.code, -32602);
    assert.match(responseText(await invoke(turn, 'windows_desktop')), /Revealed 18 desktop capability/);
    for (const name of desktopNames) assert.equal(JSON.parse(responseText(await catalog(turn, name))).name, name);
    assert.equal(responseText(await invoke(turn, 'mcp__windows__Screenshot')), 'synthetic Windows reply');
    assert.equal(responseText(await invoke(turn, 'other_market_plugin')), 'marketplace tool worked');
    assert.equal(invoked, 1);
  } finally { finish(turn); }
  await h.settled(id);
  assert.equal(prompts(h).length, 1);
  assert.equal(end(h, id).kind, 'completed');
});

const snapshotOf = turn => {
  const entries = turn.params.prompt.filter(row => row.type === 'text' && row.text.startsWith('<current_goal>\n'));
  assert.equal(entries.length, 1, content(turn));
  return JSON.parse(entries[0].text.split('\n')[1]);
};

test('installed native goal tools and driver complete a Gemini goal with one fresh snapshot per prompt', { timeout: 14_000 }, async t => {
  const completed = Promise.withResolvers(), opened = [];
  const rrule = `DTSTART:${new Date(Date.now() + 300_000).toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}/u, '')}\nRRULE:FREQ=DAILY;COUNT=1`;
  let initial, ref, recheck = false;
  const h = await fixture(t, { withGoal: true, withSchedule: true, opened,
    localPermissions: { mode: 'danger-full-access', approval: 'never' },
    async mountTools({ ctx }) {
      // Another plugin may already render this section. ACP should still
      // consume exactly one current snapshot on every prompt.
      ctx.systemPrompt.context({ name: 'fixture:goal-awareness', order: 130, text: () => '<current_goal>OLD DSH CONTEXT</current_goal>' });
    }, async acpPrompt(turn) {
      if (!initial) {
        initial = turn;
        assert.doesNotMatch(content(turn), /<current_goal>/u);
        for (const name of ['get_goal', 'create_goal', 'update_goal', 'schedule_create']) assert.ok(result(await catalog(turn, name)));
        assert.equal(result(await invoke(turn, 'get_goal')).structuredContent.goal, null);
        ref = result(await invoke(turn, 'create_goal', { objective: '目标 / synthetic objective', max_goal_rounds: 2 })).structuredContent.goal;
        finish(turn, 'Goal created');
      } else if (content(turn).startsWith('<goal_round>')) {
        assert.deepEqual(snapshotOf(turn), { id: ref.id, revision: 1, phase: 'active', activation: 'armed', objective: ref.objective });
        assert.doesNotMatch(content(turn), /OLD DSH CONTEXT/u);
        const fetched = result(await invoke(turn, 'get_goal')).structuredContent.goal;
        assert.equal(fetched.roundsStarted, 1);
        assert.equal(turn.sessionId, initial.sessionId);
        assert.ok(result(await catalog(turn, 'schedule_create')));
        const task = result(await invoke(turn, 'schedule_create', { title: 'Goal can use Schedule', prompt: 'Do not deliver', rrule, target: 'this_session' })).structuredContent;
        assert.ok(task.id);
        assert.equal(result(await invoke(turn, 'schedule_edit', { id: task.id, action: 'delete' })).structuredContent.deleted, true);
        assert.equal((await invoke(turn, 'create_goal', { objective: 'not human input' })).result.isError, true);
        const changed = result(await invoke(turn, 'update_goal', { goal_id: ref.id, revision: ref.revision, action: 'complete' }));
        assert.equal(changed.structuredContent.goal.phase, 'complete');
        assert.match(changed.content.map(row => row.text).join('\n'), /<goal_complete>/u);
        finish(turn, 'Verified and completed');
        completed.resolve();
      } else {
        assert.doesNotMatch(content(turn), /<current_goal>/u);
        assert.equal(turn.sessionId, initial.sessionId);
        recheck = true;
        finish(turn);
      }
    },
  });
  const id = await h.create(); good(await h.select(id, GOOGLE)); good(await h.prompt(id, 'Create a native goal'));
  await completed.promise; await h.settled(id);
  assert.equal(h.ctx.goals.get(h.agent(id)).phase, 'complete');
  assert.deepEqual(users(h, id, 'goal').map(row => row.source.round), [1]);
  assert.deepEqual(opened.filter(row => row.id === id).map(row => row.mode), ['full']);
  assert.equal(end(h, id).kind, 'completed');
  good(await h.prompt(id, 'Fresh ordinary question')); await h.settled(id);
  assert.equal(recheck, true);
});

test('native /goal respects round cap and the hot owner switch, while fake goal and webhook cannot wake ACP', { timeout: 16_000 }, async t => {
  const config = Config({}).google;
  assert.equal(config.allowGoalContinuation.get(), true);
  assert.equal(Config({ google: { allowGoalContinuation: false } }).google.allowGoalContinuation.get(), false);
  let goalEnabled = true, next = Promise.withResolvers();
  const entry = {};
  const configOwner = { fiber: { entry }, get: name => name === 'configEditor' ? { async edit(target, change) {
    assert.equal(target, entry);
    const result = change({ google: { allowScheduledTasks: true, allowGoalContinuation: goalEnabled } });
    assert.equal(result.google.allowScheduledTasks, true);
    goalEnabled = result.google.allowGoalContinuation;
  } } : undefined };
  const h = await fixture(t, { withGoal: true, config: { configOwner, allowGoalContinuation: { get: () => goalEnabled } },
    acpPrompt(turn) { next.resolve(turn); },
  });
  const id = await h.create(); good(await h.select(id, GOOGLE));
  const exec = line => h.ctx.commands.execute(h.agent(id), line, [], t.signal);
  const switchGoal = async enabled => {
    const res = await h.requestPost(AGY_API, JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: AGY_METHOD,
      payload: { action: 'set-goal', enabled } }));
    return good((await res.json()).result);
  };
  assert.equal((await exec('/goal Verify a cold goal without an owner message')).result.kind, 'success');
  const active = await next.promise;
  assert.match(content(active), /^<goal_round>/u);
  assert.equal(snapshotOf(active).activation, 'armed');
  assert.equal((await switchGoal(false)).enabled, false);
  await h.settled(id);
  assert.equal(prompts(h).length, 1, 'turn is fenced and not retried');
  assert.notEqual(h.ctx.goals.get(h.agent(id)).activation, 'armed');
  const stopped = h.ctx.goals.get(h.agent(id));
  assert.ok(stopped.roundsStarted <= 1);
  assert.equal((await exec('/goal clear')).result.kind, 'success');
  const watch = fn => {
    const done = Promise.withResolvers();
    const off = h.ctx.on('goal/changed', ({ agent, change }) => {
      if (agent.id === id && fn(change.goal)) { off(); done.resolve(change.goal); }
    }, { global: true });
    return done.promise;
  };
  const goal = h.ctx.goals.create(h.agent(id), { objective: 'Disabled native round', maxGoalRounds: 1 });
  const agent = h.agent(id);
  // Wait for native flush + admission; the blocked switch must not consume quota.
  const blocked = Promise.withResolvers();
  const off = h.ctx.on('agent/status', ({ agent: current, status }) => {
    if (current === agent && status === 'idle') { off(); blocked.resolve(); }
  }, { global: true });
  await blocked.promise;
  assert.equal(h.ctx.goals.get(agent).roundsStarted, 0);
  assert.equal(h.ctx.goals.get(agent).activation, 'disarmed');
  assert.equal(prompts(h).length, 1);
  assert.equal((await switchGoal(true)).enabled, true);
  next = Promise.withResolvers();
  const terminal = watch(view => view?.blockedReason?.code === 'round-limit');
  h.ctx.goals.resume(agent, goal);
  const cap = await next.promise;
  assert.equal(snapshotOf(cap).revision, 2);
  finish(cap);
  assert.equal((await terminal).roundsStarted, 1);
  await h.settled(id);
  next = Promise.withResolvers();
  good(await h.prompt(id, 'Check blocked snapshot'));
  const ordinary = await next.promise;
  assert.equal(snapshotOf(ordinary).blocked_reason.code, 'round-limit');
  finish(ordinary); await h.settled(id);
  const before = prompts(h).length;
  for (const source of [{ kind: 'goal', goalId: goal.id, revision: 3, round: 2 }, { kind: 'webhook' }]) {
    agent.followup(createUserMessage({ source, content: [text('Untrusted automation')] })); await h.settled(id);
  }
  assert.equal(prompts(h).length, before);
  assert.equal(end(h, id).error?.code, 'AGY_CHAT_ONLY');
});

test('native /goal uses the same approval and ACP binding after owner steer', { timeout: 12_000 }, async t => {
  const pending = Promise.withResolvers(), steered = Promise.withResolvers(), approval = Promise.withResolvers();
  let active;
  const h = await fixture(t, { withGoal: true, localPermissions: { mode: 'danger-full-access', approval: 'ask', request: () => 'allowed-always' },
    apis: { onCancel() { active.reply('cancelled'); }, onPermissionReply(_id, value) { approval.resolve(value); } },
    acpPrompt(turn) {
      if (content(turn).startsWith('<goal_round>')) { active = turn; pending.resolve(turn); }
      else steered.resolve(turn);
    },
  });
  const id = await h.create(); good(await h.select(id, GOOGLE));
  assert.equal((await h.ctx.commands.execute(h.agent(id), '/goal Synthetic goal steer', [], t.signal)).result.kind, 'success');
  await pending.promise;
  active.ask('goal-approval', { toolCallId: 'goal-command', kind: 'execute', title: 'Synthetic command' }, [
    { kind: 'allow_once', optionId: 'allow' }, { kind: 'allow_always', optionId: 'always' }, { kind: 'reject_once', optionId: 'deny' },
  ]);
  assert.equal((await approval.promise).outcome.optionId, 'always');
  good(await h.prompt(id, 'Verified; finish the goal', { mode: 'steer' }));
  const next = await steered.promise;
  try {
    assert.equal(next.sessionId, active.sessionId);
    assert.match(content(next), /^Verified; finish the goal/u);
    const goal = snapshotOf(next);
    assert.equal(result(await invoke(next, 'update_goal', { goal_id: goal.id, revision: goal.revision, action: 'complete' })).structuredContent.goal.phase, 'complete');
  } finally { finish(next); }
  await h.settled(id);
  assert.equal(h.events(id).filter(row => row.type === 'turn/start').length, 1);
  assert.equal(h.acpCalls.filter(row => row.method === 'session/cancel').length, 1);
  assert.equal(end(h, id).kind, 'completed');
});

for (const [mode, approval, expected] of [['read-only', 'never', false], ['read-only', 'ask', true], ['danger-full-access', 'never', true]]) {
  test(`ACP plugin_manager honors native authorization (${mode}, ${approval})`, { timeout: 12_000 }, async t => {
    const ready = Promise.withResolvers();
    let invocations = 0, approvals = 0;
    const h = await fixture(t, { localPermissions: { mode, approval, native: true, request({ toolName }) {
      assert.equal(toolName, 'plugin_manager'); approvals++; return 'allowed-once';
    } }, acpPrompt: ready.resolve,
    async mountTools({ mount }) {
      await mount({ apply(scope) {
        scope.provide('pluginManager', { async listPlugins() { invocations++; return [{ id: 'synthetic-test-plugin' }]; } });
      } });
      await mount(await import('@deepseek-ai/dsh-plugin-manager/tools'));
    } });
    const id = await h.create(); good(await h.select(id, GOOGLE)); good(await h.prompt(id, 'Check native permission for plugin inventory'));
    const turn = await ready.promise;
    try {
      assert.ok(result(await catalog(turn, 'plugin_manager')));
      const answer = await invoke(turn, 'plugin_manager', { action: 'list_plugins' });
      assert.equal(answer.result?.isError, !expected, JSON.stringify(answer));
      if (expected) assert.deepEqual(JSON.parse(answer.result.content[0].text).entries, [{ id: 'synthetic-test-plugin' }]);
      assert.equal(invocations, Number(expected));
      assert.equal(approvals, approval === 'ask' ? 1 : 0);
    } finally { finish(turn); }
    await h.settled(id);
  });
}

test('ACP interrupt_agent runs the installed ancestor authorization', { timeout: 12_000 }, async t => {
  const ready = Promise.withResolvers(), started = Promise.withResolvers();
  const h = await fixture(t, { nativeSubagents: { spawn: { agentOptions: ORDINARY_SELECTION } },
    acpPrompt(turn) { if (content(turn).startsWith('Interrupt from the owner')) ready.resolve(turn); else finish(turn); },
    async *ordinaryStream({ signal }) {
      started.resolve();
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
  });
  const id = await h.create(); good(await h.select(id, GOOGLE)); good(await h.prompt(id, 'Interrupt from the owner'));
  const turn = await ready.promise;
  try {
    assert.ok(result(await catalog(turn, 'interrupt_agent')));
    assert.equal((await invoke(turn, 'interrupt_agent', { agent: 'lead' })).result.isError, true);
    assert.match(responseText(await call(turn, 'subagent', { name: 'worker', description: 'Wait for synthetic cancellation', prompt: 'Stay active' })), /started subagent/u);
    await started.promise;
    assert.match(responseText(await invoke(turn, 'interrupt_agent', { agent: 'worker' })), /interrupt requested for agent worker/u);
  } finally { finish(turn); }
  await h.settled(id);
  assert.equal(end(h, id).kind, 'completed');
});

async function* nativeCall(name, args) {
  const id = randomUUID(), json = JSON.stringify(args);
  yield { type: 'block-start', index: 0, blockType: 'tool-call' };
  yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: json };
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: json } };
  yield { type: 'finish', reason: { kind: 'tool-calls' } };
}
async function* ordinary(textValue) {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'block-end', index: 0, block: text(textValue) };
  yield { type: 'finish', reason: { kind: 'stop' } };
}

function startJob(ctx, id, label, completion) {
  return ctx.jobs.start({ owner: id, label, kind: 'pwsh', run(job) {
    job.append('synthetic background output');
    return { done: completion.promise, cancel: () => completion.resolve({ status: 'killed' }) };
  } });
}

test('ASAR Codex child keeps relay authority after a real job notice; the active Gemini parent accepts its own job notice', { timeout: 14_000 }, async t => {
  let h, id, sent = false;
  const rootJob = Promise.withResolvers(), childJob = Promise.withResolvers(), rootNotified = Promise.withResolvers(), childNotified = Promise.withResolvers();
  const nativeSubagents = { spawn: { agentOptions: ORDINARY_SELECTION } };
  h = await fixture(t, { nativeSubagents, withJobs: true,
    async mountTools({ mount }) {
      await mount({ apply(scope) {
        // Run the actual Desktop pwsh tool and job lifecycle. Only the shell
        // process is synthetic so the test has no machine side effects.
        const readFrom = offset => ({ text: '', nextOffset: offset, lossy: false });
        scope.provide('shellEnv', { collect: () => ({}) });
        scope.provide('shell', {
          resolve: request => ({ ...request, timeoutMs: request.timeoutMs ?? 30_000 }),
          async execute(spec) {
            assert.equal(spec.command, 'Write-Output synthetic');
            return { done: childJob.promise, kill: () => childJob.resolve(), status: 'completed', exitCode: 0,
              observed: { stdout: { readFrom }, stderr: { readFrom } } };
          },
        });
      } });
      await mount(await import('@deepseek-ai/dsh-tool-pwsh'));
    }, async *ordinaryStream(request) {
      const last = request.messages.findLast(row => row.source?.kind !== 'runtime-context');
      if (last?.role === 'user' && last.content.some(row => row.text?.includes('Child jobs fixture'))) return yield* nativeCall('pwsh', {
        description: 'Run a harmless fixture job', command: 'Write-Output synthetic', run_in_background: true,
      });
      if (last.role === 'tool' && !sent) {
        assert.match(last.content[0].text, /started background job pwsh-/u);
        childJob.resolve(); await childNotified.promise;
      }
      if (last.source?.kind === 'tool-jobs') {
        sent = true;
        return yield* nativeCall('send_message', { agent: 'lead', message: 'RELAY_AFTER_DSH_JOB' });
      }
      yield* ordinary('child finished');
    }, async acpPrompt(turn) {
      if (prompts(h).length === 1) {
        startJob(h.ctx, id, 'root job', rootJob);
        rootJob.resolve({ status: 'completed' });
        await rootNotified.promise;
        assert.match(responseText(await call(turn, 'subagent', { name: 'worker', description: 'Run background job', prompt: 'Child jobs fixture' })), /started subagent/u);
      }
      finish(turn);
    },
  });
  h.ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (message.source.kind !== 'tool-jobs') return;
    (agent.id === id ? rootNotified : childNotified).resolve();
  }, { global: true });
  id = await h.create(); good(await h.select(id, GOOGLE)); good(await h.prompt(id, 'Owner starts jobs'));
  await h.settled(id);
  assert.ok(sent);
  assert.ok(users(h, id, 'tool-jobs').some(msg => msg.content[0].text.includes('root job')));
  assert.ok(users(h, id, 'agent-message').some(msg => msg.content.some(row => row.text.includes('RELAY_AFTER_DSH_JOB'))));
  assert.ok(prompts(h).some(turn => turn.params.prompt.some(row => row.text?.includes('RELAY_AFTER_DSH_JOB'))));
  assert.ok(prompts(h).some(turn => turn.params.prompt.some(row => row.text?.includes('root job'))));
  assert.ok(h.events(id).filter(row => row.type === 'turn/end').every(row => row.data.reason.kind === 'completed'));
});

test('cold ASAR Host restores native child relay/settlement and a persisted owned job notice without a new root owner prompt', { timeout: 18_000 }, async t => {
  const nativeSubagents = { spawn: { agentOptions: ORDINARY_SELECTION } };
  let h, heldJob = Promise.withResolvers(), held = Promise.withResolvers();
  const child = Promise.withResolvers(), notice = Promise.withResolvers();
  h = await fixture(t, { nativeSubagents, withJobs: true, async acpPrompt(turn) {
    if (content(turn).startsWith('Create the historical tree')) {
      assert.match(responseText(await call(turn, 'subagent', { name: 'worker', description: 'Persist child', prompt: 'Synthetic child baseline' })), /started subagent/u);
    } else if (content(turn).startsWith('Create recoverable job')) {
      startJob(h.ctx, id, 'cold root job', heldJob);
      held.resolve(turn);
      return;
    }
    finish(turn);
  } });
  h.ctx.on('subagent/start', row => child.resolve(row.id), { global: true });
  const id = await h.create(); good(await h.select(id, GOOGLE)); good(await h.prompt(id, 'Create the historical tree'));
  await h.settled(id);
  const childId = await child.promise;
  good(await h.prompt(id, 'Create recoverable job'));
  const active = await held.promise;
  h.ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (agent.id === id && message.source.kind === 'tool-jobs') notice.resolve(message);
  }, { global: true });
  heldJob.resolve({ status: 'completed' });
  const persistedNotice = await notice.promise;
  // Copy the power-loss cut with the inbox notice still pending. Graceful
  // teardown of the original Host is not a substitute for this snapshot.
  await h.ctx.sessions.flush(h.agent(id).session);
  const cold = await fixture(t, { nativeSubagents, withJobs: true, apis: { expectedAcpCwd: h.cwd },
    async seedBeforeMount(root) {
      await copyColdHost(h.root, root);
      finish(active); await h.dispose();
    }, async *ordinaryStream(request) {
      if (request.messages.at(-1).source?.kind === 'user') return yield* nativeCall('send_message', { agent: 'lead', message: 'COLD_CHILD_RELAY' });
      yield* ordinary('COLD_CHILD_SETTLED');
    },
  });
  const { agent } = await cold.ctx.sessionController.resolveAgent(id);
  assert.equal(agent.inbox.nextStep.some(msg => msg.id === persistedNotice.id), true);
  // The real native continuation path reopens the child using the persisted
  // parent catalog and descriptor; no new owner prompt is sent to the root.
  good(await cold.post('subagents', 'prompt', { request: { childSessionId: childId, requestId: randomUUID(), delivery: 'queue', content: [text('Continue historical child')] } }));
  await cold.settled(id);
  assert.equal(users(cold, id, 'user').length, 2);
  assert.ok(prompts(cold).some(turn => turn.params.prompt.some(row => row.text?.includes('COLD_CHILD_RELAY'))));
  assert.ok(prompts(cold).some(turn => turn.params.prompt.some(row => row.text?.includes('cold root job'))));
  assert.ok(users(cold, id, 'subagent-settled').some(row => row.source.senderSessionId === childId));
  assert.equal(end(cold, id).kind, 'completed');
  const before = prompts(cold).length;
  // A replay with a fresh id still cannot claim the same completed job.
  agent.followup(createUserMessage({ source: persistedNotice.source, content: persistedNotice.content }));
  await cold.settled(id);
  assert.equal(end(cold, id).error?.code, 'AGY_CHAT_ONLY');
  agent.followup(createUserMessage({ source: { kind: 'webhook' }, content: [text('cold forged webhook')] }));
  await cold.settled(id);
  assert.equal(end(cold, id).error?.code, 'AGY_CHAT_ONLY');
  assert.equal(prompts(cold).length, before);
});

test('cold ASAR Codex child resumes a pending native job notice and relays without a new owner prompt', { timeout: 16_000 }, async t => {
  let h, childId, startedJob = false;
  const nativeSubagents = { spawn: { agentOptions: ORDINARY_SELECTION } };
  const job = Promise.withResolvers(), notice = Promise.withResolvers(), releaseOldStream = Promise.withResolvers();
  t.after(() => releaseOldStream.resolve());
  h = await fixture(t, { nativeSubagents, withJobs: true,
    async *ordinaryStream(request) {
      if (!childId || startedJob) return yield* ordinary('Old reply');
      startedJob = true;
      startJob(h.ctx, request.sessionId, 'cold delegated job', job);
      job.resolve({ status: 'completed' });
      await releaseOldStream.promise;
      yield* ordinary('Old child stopped');
    },
    async acpPrompt(turn) {
      if (content(turn).startsWith('Delegate')) result(await call(turn, 'subagent', {
        name: 'worker', description: 'Native Codex job', prompt: 'Start delegated job',
      }));
      finish(turn);
    },
  });
  h.ctx.on('subagent/start', row => { childId = row.id; }, { global: true });
  h.ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (agent.id === childId && message.source.kind === 'tool-jobs') notice.resolve(message);
  }, { global: true });
  const id = await h.create(); good(await h.select(id, GOOGLE)); good(await h.prompt(id, 'Delegate the background check'));
  const pending = await notice.promise;
  const activeChild = h.agent(childId);
  const childInput = h.events(childId).find(event => event.type === 'user/message' && event.data.content.some(block => block.text?.includes('Start delegated job')));
  assert.deepEqual(childInput.data.source, h.ctx.get('sessionData') ? { kind: 'agent-message', form: 'relay', senderSessionId: id }
    : { kind: 'user' }, 'delegated prompt is not an owner RPC');
  assert.ok(h.events(childId).some(event => event.type === 'plugin:subscriptions-enhanced/agy-job-origin' && event.data.origin === 'trusted'));
  await h.idle(id);
  await h.ctx.sessions.flush(h.agent(id).session); await h.ctx.sessions.flush(activeChild.session);
  let recoveredJob = false, relayed = false;
  const cold = await fixture(t, { nativeSubagents, withJobs: true, apis: { expectedAcpCwd: h.cwd },
    async seedBeforeMount(root) {
      await copyColdHost(h.root, root);
      releaseOldStream.resolve(); await h.settled(id); await h.dispose();
    }, async *ordinaryStream(request) {
      if (!relayed) {
        recoveredJob = request.messages.some(row => row.id === pending.id && row.source.kind === 'tool-jobs');
        relayed = true;
        yield* nativeCall('send_message', { agent: 'lead', message: 'DELIVERED_AFTER_COLD_CODEX_JOB' });
      } else yield* ordinary('Cold Codex completed');
    },
  });
  await cold.ctx.sessionController.resolveAgent(id);
  // DSH restores the child through its native manager. Only the child gets
  // the resume request; no new root owner message can mask a denied relay.
  // A denied job notice would still taint the child's whole claimed batch.
  good(await cold.post('subagents', 'prompt', { request: { childSessionId: childId, requestId: randomUUID(),
    delivery: 'queue', content: [text('Resume the child after restart')] } }));
  await cold.settled(id);
  assert.ok(recoveredJob);
  assert.ok(prompts(cold).some(turn => content(turn).includes('DELIVERED_AFTER_COLD_CODEX_JOB')));
  assert.equal(end(cold, id).kind, 'completed');
});

for (const mixed of [false, true]) test(`cold ASAR queue restores exact native owner input (${mixed ? 'edited' : 'original'})`, { timeout: 12_000 }, async t => {
  const hold = Promise.withResolvers(), requestId = randomUUID();
  const h = await fixture(t, { acpPrompt: hold.resolve });
  const id = await h.create(); good(await h.select(id, GOOGLE)); good(await h.prompt(id, 'Existing foreground work'));
  const active = await hold.promise;
  good(await h.prompt(id, 'Persisted owner text', { requestId }));
  const [entry] = h.agent(id).inbox.nextTurn;
  const expected = mixed ? 'Edited by owner before restart' : 'Persisted owner text';
  if (mixed) good(await h.post('session', 'updateQueue', { request: { sessionId: id, itemId: entry.id,
    action: { kind: 'edit', content: [text(expected)] } } }));
  await h.ctx.sessions.flush(h.agent(id).session);
  const cold = await fixture(t, { apis: { expectedAcpCwd: h.cwd }, async seedBeforeMount(root) {
    await copyColdHost(h.root, root);
    finish(active); await h.dispose();
  } });
  const inserted = [], claimed = [];
  cold.ctx.on('agent/inbox/inserted', ({ message }) => inserted.push(message.id), { global: true });
  cold.ctx.on('agent/inbox/claimed', ({ message }) => claimed.push(message.id), { global: true });
  const { agent } = await cold.ctx.sessionController.resolveAgent(id);
  assert.equal(agent.inbox.nextTurn[0]?.id, entry.id);
  agent.wakeDriver(); await cold.settled(id);
  assert.ok(claimed.includes(entry.id));
  assert.ok(!inserted.includes(entry.id));
  assert.equal(prompts(cold).length, 1);
  assert.equal(content(prompts(cold)[0]).split('\n')[0], expected);
  assert.equal(end(cold, id).kind, 'completed');
});

for (const mixed of [false, true]) test(`native working-directory change closes normally ${mixed ? 'with same-step steer' : 'as a display-only notice'}`, { timeout: 12_000 }, async t => {
  const changed = Promise.withResolvers(), letFinish = Promise.withResolvers(), opened = [], apis = {};
  let directory, sequence = 0;
  const h = await fixture(t, { nativeWorkingDirectory: true, opened, apis,
    async mountTools({ mount, cwd, ctx }) {
      directory = apis.expectedAcpCwd = join(cwd, 'next');
      await mkdir(directory);
      if (!ctx.get('sessionData')) await mount(await import('@deepseek-ai/dsh-tool-working-directory'));
    }, async acpPrompt(turn) {
      if (++sequence === 1) {
        try {
          if (h.ctx.get('sessionData')) {
            // The model tool was removed. Exercise the Host's actual change and inbox notice instead.
            assert.equal(await h.ctx.workingDirectory.set(h.agent(id), directory, t.signal), directory);
            assert.ok(h.events(id).some(row => row.type === 'workspace-root/change' && row.data.cwd === directory));
          } else assert.equal(responseText(await invoke(turn, 'working_directory', { cd: directory })), directory);
        }
        catch (error) { changed.reject(error); throw error; }
        changed.resolve(); await letFinish.promise;
      }
      finish(turn);
    },
  });
  const id = await h.create(); good(await h.select(id, GOOGLE));
  good(await h.prompt(id, 'Change directories')); await changed.promise;
  assert.ok(h.agent(id).inbox.nextStep.some(row => row.source.kind === 'working-directory'));
  try { if (mixed) good(await h.prompt(id, 'Keep this input', { mode: 'steer' })); }
  finally { letFinish.resolve(); }
  await h.settled(id);
  assert.equal(end(h, id).kind, 'completed');
  assert.equal(h.ctx.workingDirectory.get(h.agent(id).session), directory);
  assert.equal(prompts(h).length, mixed ? 2 : 1);
  if (mixed) {
    assert.match(content(prompts(h)[1]), /^Keep this input/u);
    assert.doesNotMatch(content(prompts(h)[1]), /The working directory changed/u);
    assert.equal(opened.at(-1).cwd, directory);
  }
});

test('native /goal child and relay keep native tools; hot disable reaps an active Gemini descendant', { timeout: 15_000 }, async t => {
  let h, enabled = true, count = 0, round = 0, childId;
  const active = Promise.withResolvers();
  const opened = [], nativeSubagents = { spawn: { agentOptions: GOOGLE } };
  h = await fixture(t, { withGoal: true, withSchedule: true, nativeSubagents, opened,
    config: { allowGoalContinuation: { get: () => enabled } }, localPermissions: { mode: 'danger-full-access' },
    async acpPrompt(turn) {
      const prompt = content(turn);
      if (prompt.startsWith('<goal_round>')) {
        result(await call(turn, 'subagent', { name: `worker${++round}`, description: 'Delegate in goal round', prompt: 'GOAL_CHILD_START' }));
        finish(turn);
      } else if (prompt.split('\n').includes('GOAL_CHILD_START')) {
        assert.ok(result(await catalog(turn, 'schedule_create')));
        const rrule = `DTSTART:${new Date(Date.now() + 300_000).toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}/u, '')}\nRRULE:FREQ=DAILY;COUNT=1`;
        const attempted = result(await invoke(turn, 'schedule_create', { title: 'Goal child scope', prompt: 'Do not deliver', rrule, target: 'this_session' }));
        assert.equal(attempted.structuredContent.code, 'subagent_session');
        if (++count === 1) {
          result(await call(turn, 'send_message', { agent: 'lead', message: 'GOAL_CHILD_RELAY' }));
          finish(turn);
        } else active.resolve(turn); // remains live until the hot switch closes
      } else {
        assert.match(prompt, /(?:GOAL_CHILD_RELAY|Background subagent worker)/u);
        assert.ok(result(await catalog(turn, 'schedule_create')));
        finish(turn);
      }
    },
  });
  h.ctx.on('subagent/start', row => { childId = row.id; }, { global: true });
  const id = await h.create(); good(await h.select(id, GOOGLE));
  const agent = h.agent(id);
  assert.equal((await h.ctx.commands.execute(agent, '/goal Keep the delegated work in goal mode', [], t.signal)).result.kind, 'success');
  const turn = await active.promise;
  assert.ok(opened.some(row => row.id === childId && row.mode === 'full'));
  enabled = false; h.ctx.emit('subscriptions-enhanced/schedule-config');
  await h.settled(id);
  assert.ok(h.acpExits.includes(turn.sessionId));
  assert.ok(prompts(h).some(row => content(row).includes('GOAL_CHILD_RELAY')));
  assert.equal(h.agent(childId), undefined);
  assert.notEqual(h.ctx.goals.get(agent).activation, 'armed');
});

test('same native quota contract is available in the DSH turn and slotless AGY MCP, with no provider fetch', { timeout: 12_000 }, async t => {
  let calls = 0, h, id, peek;
  const fetchedAt = new Date().toISOString(), resetAt = new Date(Date.now() + 60_000).toISOString();
  h = await fixture(t, { fetchQuota() {
    calls++;
    return { windows: [{ group: 'Gemini Models', label: 'Weekly Limit Remaining', remainingPercent: 52, resetAt }],
      credits: { remaining: 987654 }, fetchedAt };
  }, async mountTools({ ctx }) {
    const quota = createSubscriptionQuota({ googlePeek: now => ctx.get('antigravityQuota')?.peek(now), googleRoutes: () => ctx.get('antigravityQuota')?.publicRoutes() });
    peek = quota.peek;
    registerSubscriptionQuota(ctx.tools, peek);
  }, async *ordinaryStream(request) {
    const last = request.messages.findLast(row => row.source?.kind !== 'runtime-context');
    if (last?.source?.kind === 'user') return yield* nativeCall('subscription_quota_status', { provider: 'antigravity' });
    assert.match(last.content[0].text, /52% left/u);
    yield* ordinary('native quota read');
  }, async acpPrompt(turn) {
    assert.ok((await rpc(turn, 'tools/list')).result.tools.some(row => row.name === 'subscription_quota_status'));
    const rows = result(await call(turn, 'subscription_quota_status')).structuredContent;
    assert.equal(rows.providers.find(row => row.provider === 'antigravity').windows[0].remainingPercent, 52);
    assert.equal(rows.providers.find(row => row.provider === 'copilot').status, 'unsupported');
    assert.deepEqual(result(await invoke(turn, 'subscription_quota_status', { provider: 'antigravity' })).structuredContent.providers, peek('antigravity').providers);
    assert.doesNotMatch(JSON.stringify(rows), /987654|credits|token|~account:|@/iu);
    assert.equal(calls, 1);
    finish(turn);
  } });
  const response = await h.requestPost(AGY_API, JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: AGY_METHOD, payload: { action: 'quota' } }));
  good((await response.json()).result);
  id = await h.create();
  good(await h.prompt(id, 'Read native quota')); await h.settled(id);
  assert.match(h.events(id).find(row => row.type === 'tool/result').data.message.content[0].text, /52% left/u);
  good(await h.select(id, GOOGLE)); good(await h.prompt(id, 'Read MCP quota')); await h.settled(id);
  assert.equal(end(h, id).kind, 'completed');
  assert.equal(calls, 1);
});
