import assert from 'node:assert/strict';
import { cp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { assertV4RowAdmission } from '@deepseek-ai/dsh-session-format-v3-to-v4';
import { apply } from '../lib/agy-local-plugin.js';
import { HANDOFF_TEXT_BYTES, prepareLocalHistory } from '../lib/agy-local-context.js';
import { Config } from '../lib/index.js';
import { createTurnHost } from './fixtures/agy-turn-host.mjs';

const google = { provider: 'antigravity', model: 'gemini-3-flash' };
const kind = 'plugin:dsh-event-reminder';
const text = text => ({ type: 'text', text });
const reminder = (body, source = { kind, form: 'reminder' }) => createUserMessage({
  content: Array.isArray(body) ? body : [text(`[EVENT INBOX REMINDER]\n${body}`)], source,
});
const end = (h, id) => h.events(id).findLast(row => row.type === 'turn/end')?.data.reason;
const prompts = h => h.acpCalls.filter(row => row.method === 'session/prompt').map(row => row.params);
const promptText = turn => turn.params.prompt.filter(row => row.type === 'text' && !row.text.startsWith('[DSH: Plugin notice')).map(row => row.text).join('\n');
const pluginLabel = text('[DSH: Plugin notice (plugin:dsh-event-reminder)]');
const finish = (turn, answer = 'ACP synthetic reply') => { turn.update(answer); turn.reply(); };
const ok = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const denied = (h, id) => assert.equal(end(h, id)?.error?.code, 'AGY_CHAT_ONLY', JSON.stringify(end(h, id)));
const live = (h, id, ready) => Promise.race([ready.promise, h.idle(id).then(() => assert.fail(JSON.stringify(end(h, id))))]);

async function fixture(t, { enabled, scheduled = false, opened = [], beforeOpen, acpPrompt, ...rest } = {}) {
  const faults = [];
  const h = await createTurnHost(t, { releasedReader: true, desktopRequests: true, withWorkingDirectory: true,
    localPermissions: { mode: 'danger-full-access', approval: 'ask' }, ...rest,
    acpPrompt(turn) {
      Promise.resolve().then(() => acpPrompt ? acpPrompt(turn) : finish(turn)).catch(error => {
        faults.push(error);
        turn.error(-32603, 'synthetic ACP assertion failed');
      });
    },
    async mountSubscription({ scope, root, makeSession }) {
      const sessions = new Set(), bindings = new Map();
      apply(scope, { dataDir: root, allowPluginReminders: enabled, allowScheduledTasks: scheduled }, () => ({
        async open(signal, params = {}) {
          if (params.id) await beforeOpen?.(signal, params);
          const session = makeSession({ ...params, signal });
          sessions.add(session);
          await session.open(params.officialId);
          if (params.id) opened.push({ id: params.id, cwd: params.cwd, mode: params.mode });
          return session;
        },
        readBinding: id => bindings.get(id),
        writeBinding: (id, row) => bindings.set(id, row),
        async dispose() { await Promise.all([...sessions].map(session => session.close())); },
      }));
    },
  });
  return Object.assign(h, { async settled(id) {
    const agent = h.agent(id);
    do { await agent.whenIdle(); } while (await h.ctx.get('subagents')?.waitForTreeWork(agent));
    if (faults.length) throw faults[0];
  } });
}

async function root(h, authorized = true) {
  const id = await h.create();
  ok(await h.select(id, google));
  if (authorized) {
    ok(await h.prompt(id, 'Owner establishes the Gemini root'));
    await h.settled(id);
    assert.equal(end(h, id).kind, 'completed');
  }
  return id;
}

async function call(turn, name, args = {}) {
  const [server] = turn.mcpServers;
  assert.ok(server);
  const response = await fetch(server.url, { method: 'POST', headers: { authorization: server.headers[0].value },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  assert.equal(response.status, 200);
  const reply = await response.json();
  assert.equal(reply.result?.isError, false, JSON.stringify(reply));
  return reply.result.content.map(row => row.text).join('\n');
}

test('Desktop V4: plugin followup keeps all ACP blocks, shares the owner session and policy, and survives cold handoff', { timeout: 15_000 }, async t => {
  const opened = [];
  const h = await fixture(t, { opened, acpPrompt: turn => finish(turn, `Reply ${turn.params.prompt.find(row => row.text !== pluginLabel.text).text}`) });
  const id = await root(h), agent = h.agent(id);
  const body = [text('[EVENT INBOX REMINDER]\n合成邮件：第一行\n第二行'), text('末尾标记 📨')];
  const message = reminder(body);
  agent.followup(message);
  await h.settled(id);
  assert.equal(end(h, id).kind, 'completed', JSON.stringify(end(h, id)));
  const [owner, delivered] = prompts(h);
  assert.deepEqual(delivered.prompt, [pluginLabel, ...body]);
  assert.equal(delivered.sessionId, owner.sessionId);
  assert.deepEqual(opened, [{ id, cwd: h.cwd, mode: 'review' }]);
  await h.ctx.sessions.flush(agent.session);
  const reader = await h.ctx.sessionPersistence.open(id, 'read');
  try {
    assert.equal(reader.header.version, 4);
    const { events } = await reader.read();
    const insertion = events.find(row => row.type === 'agent/inbox/spliced' && row.data.inserted.some(input => input.id === message.id));
    const committed = events.find(row => row.type === 'user/message' && row.data.id === message.id);
    assert.equal(insertion.data.target, 'next-turn');
    assert.deepEqual(insertion.data.inserted, [message]);
    assert.deepEqual(committed.data, message);
    for (const row of [insertion, committed]) assert.doesNotThrow(() => assertV4RowAdmission(row));
    assert.equal(events.findLast(row => row.type === 'assistant/message').data.message.source.provider, 'antigravity');
  } finally { await reader.close(); }
  await h.dispose();

  // No binding is carried across the fixture restart: seed new ACP from the V4 log.
  const cold = await fixture(t, { root: h.root });
  const { agent: restored } = await cold.ctx.sessionController.resolveAgent(id);
  restored.followup(reminder('cold reminder with no form', { kind }));
  await cold.settled(id);
  assert.equal(end(cold, id).kind, 'completed');
  const [handoff] = prompts(cold);
  assert.deepEqual(handoff.prompt[0], pluginLabel);
  assert.deepEqual(handoff.prompt[1], text('[EVENT INBOX REMINDER]\ncold reminder with no form'));
  assert.notEqual(handoff.sessionId, owner.sessionId);
  const history = JSON.parse(handoff.prompt[2].text.split('\n').at(-1));
  assert.deepEqual(history.slice(-2), [
    { role: 'plugin-reminder', text: body.map(block => block.text).join('\n') },
    { role: 'assistant', text: `Reply ${body[0].text}` },
  ]);
});

for (const cold of [false, true]) test(`Desktop V4: harness-restart hands off once on ${cold ? 'cold' : 'same-process'} continuation`, { timeout: 15_000 }, async t => {
  const ready = Promise.withResolvers();
  const h = await fixture(t, { acpPrompt(turn) {
    if (turn.params.prompt[0].text === 'interrupted task') ready.resolve(turn);
    else finish(turn);
  } });
  const id = await root(h), agent = h.agent(id);
  const wrapper = createUserMessage({ source: { kind: 'plugin:harness-restart' }, content: [text('resume after upgrade')] });
  const cause = { kind: 'hook', reason: `harness-restart:${wrapper.id}` };
  ok(await h.prompt(id, 'interrupted task'));
  const turn = await live(h, id, ready);
  if (!cold) {
    const streamed = Promise.withResolvers();
    const off = agent.ctx.on('agent/assistant-stream', ({ frame }) => {
      if (frame.chunk?.type === 'text-delta') streamed.resolve();
    });
    try { turn.update('work in progress'); await live(h, id, streamed); }
    finally { off(); }
  }
  agent.cancel(cause, { keepInbox: true });
  await h.settled(id);
  assert.deepEqual(end(h, id), { kind: 'aborted', reason: cause });
  assert.equal(h.events(id).some(e => e.type === 'assistant/message' && e.data.interrupted), !cold);
  assert.deepEqual(agent.inbox.nextTurn, []);
  let target = h;
  if (cold) {
    await h.ctx.sessions.flush(agent.session);
    await h.dispose();
    target = await fixture(t, { root: h.root });
    await target.ctx.sessionController.resolveAgent(id);
  }
  target.agent(id).followup(wrapper);
  await target.settled(id);
  assert.equal(end(target, id).kind, 'completed');
  const { prompt } = prompts(target).at(-1);
  assert.deepEqual(prompt.slice(0, -1), [text('[DSH: Plugin notice (plugin:harness-restart)]'), ...wrapper.content]);
  const rows = JSON.parse(prompt.at(-1).text.split('\n').at(-1));
  const expected = [{ role: 'user', text: 'interrupted task' }];
  if (!cold) expected.push({ role: 'assistant', text: '[已中断，回复未完整]\nwork in progress' });
  assert.deepEqual(rows.slice(2), expected);
  ok(await target.prompt(id, 'next request')); await target.settled(id);
  assert.deepEqual(prompts(target).at(-1).prompt, [text('next request')]);
});

for (const mode of ['direct', 'after tool', 'during tool', 'tool only']) test(`Desktop V4: consecutive Codex harness-restarts hand off to AGY (${mode})`, { timeout: 15_000 }, async t => {
  const wrappers = [1, 2].map(n => createUserMessage({ source: { kind: 'plugin:harness-restart' }, content: [text(`wrapper${n}`)] }));
  const cancel = wrapper => agent.cancel({ kind: 'hook', reason: `harness-restart:${wrapper.id}` }, { keepInbox: true });
  const beforeTool = mode === 'after tool' || mode === 'during tool';
  const h = await fixture(t, { toolStep() { if (mode === 'during tool') cancel(wrappers[1]); }, async *ordinaryStream(_, n) {
    if (n === 2 && mode !== 'direct') {
      if (beforeTool) {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: 'before_tool' };
        yield { type: 'block-end', index: 0, block: text('before_tool') };
      }
      const index = beforeTool ? 1 : 0;
      const block = { type: 'tool-call', id: 'restart-tool', name: 'fixture_counter', arguments: '{}' };
      yield { type: 'block-start', index, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: '{}' };
      yield { type: 'block-end', index, block };
      yield { type: 'finish', reason: { kind: 'tool-calls' } };
      return;
    }
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: n === 1 ? 'partial1' : 'partial2' };
    cancel(wrappers[n === 1 ? 0 : 1]);
  } });
  const id = await h.create(), agent = h.agent(id);
  ok(await h.prompt(id, 'task')); await h.settled(id);
  agent.followup(wrappers[0]); await h.settled(id);
  assert.equal(end(h, id).kind, 'aborted');
  const interrupted = h.events(id).filter(e => e.type === 'assistant/message' && e.data.interrupted);
  assert.deepEqual(interrupted.map(e => e.data.message.source.provider), mode === 'during tool' ? ['codex'] : ['codex', 'codex']);
  if (mode !== 'direct') assert.ok(h.events(id).some(e => e.type === 'tool/result' && e.data.turn === 2 && e.data.step === 1));
  const replies = [];
  if (beforeTool) replies.push('before_tool');
  if (mode !== 'during tool') replies.push('[已中断，回复未完整]\npartial2');
  const archivePath = join(h.root, 'dsh-history-archive.md');
  await prepareLocalHistory(agent.session, agent.session.seq, 0, { archivePath, prompt: [text('A'.repeat(HANDOFF_TEXT_BYTES))] });
  const archive = await readFile(archivePath, 'utf8');
  assert.match(archive, /## Turn 1.*\[已中断，回复未完整\]\npartial1.*## Turn 2/s);
  assert.equal(archive.split('## Turn 2\n\n')[1].trim(), replies.map(body => `### Assistant\n\n${body}`).join('\n\n\n'));
  assert.doesNotMatch(archive, /wrapper|Local plugin reminder|private tool result/);
  ok(await h.select(id, google));
  agent.followup(wrappers[1]); await h.settled(id);
  assert.equal(end(h, id).kind, 'completed');
  const { prompt } = prompts(h).at(-1);
  assert.deepEqual(JSON.parse(prompt.at(-1).text.split('\n').at(-1)), [
    { role: 'user', text: 'task' }, { role: 'assistant', text: '[已中断，回复未完整]\npartial1' },
    ...replies.map(text => ({ role: 'assistant', text })),
  ]);
});

test('Desktop config and native turns: hot off aborts an active plugin event, denies new ones, and does not disable owner chat', { timeout: 12_000 }, async t => {
  assert.equal(Config({}).google.allowPluginReminders?.get(), true);
  assert.equal(Config({ google: { allowPluginReminders: false } }).google.allowPluginReminders.get(), false);
  let enabled = true;
  const ready = Promise.withResolvers();
  const h = await fixture(t, { enabled: { get: () => enabled }, localMcpMarker: 'existing scoped tool', acpPrompt(turn) {
    if (promptText(turn).startsWith('[EVENT INBOX REMINDER]\nhold reminder')) ready.resolve(turn);
    else finish(turn);
  } });
  const id = await root(h), agent = h.agent(id);
  agent.followup(reminder('hold reminder'));
  const turn = await live(h, id, ready);
  const tool = () => call(turn, 'tool_call', { name: 'mcp__knowledge__dsh_integration_marker', arguments_json: '{}' });
  assert.equal(await tool(), 'existing scoped tool');
  enabled = false;
  h.ctx.emit('subscriptions-enhanced/schedule-config');
  await h.settled(id);
  denied(h, id);
  await assert.rejects(tool(), TypeError);
  agent.followup(reminder('no dispatch when off'));
  await h.settled(id);
  denied(h, id);
  assert.equal(prompts(h).length, 2);
  ok(await h.prompt(id, 'owner remains enabled'));
  await h.settled(id);
  assert.equal(end(h, id).kind, 'completed');
  enabled = true;
  h.ctx.emit('subscriptions-enhanced/schedule-config');
  agent.followup(reminder('new reminder after re-enable'));
  await h.settled(id);
  assert.equal(end(h, id).kind, 'completed');
  assert.equal(prompts(h).length, 4);
});

test('Desktop V4: untouched plugin followup waits behind a running owner turn, but a native queue edit is refused', { timeout: 12_000 }, async t => {
  let ready = Promise.withResolvers();
  const h = await fixture(t, { acpPrompt(turn) {
    if (promptText(turn).startsWith('Hold owner')) ready.resolve(turn);
    else finish(turn);
  } });
  const id = await root(h), agent = h.agent(id);
  for (const edit of [false, true]) {
    ready = Promise.withResolvers();
    ok(await h.prompt(id, 'Hold owner for next-turn case'));
    const owner = await live(h, id, ready);
    const queued = reminder(edit ? 'original, never edit' : 'intact queued reminder');
    agent.followup(queued);
    assert.deepEqual(agent.inbox.nextTurn, [queued]);
    if (edit) ok(await h.post('session', 'updateQueue', { request: { sessionId: id, itemId: queued.id,
      action: { kind: 'edit', content: [text('not the original plugin body')] } } }));
    finish(owner);
    await h.settled(id);
    if (edit) denied(h, id);
    else {
      assert.equal(end(h, id).kind, 'completed');
      assert.deepEqual(prompts(h).at(-1).prompt, [pluginLabel, ...queued.content]);
    }
  }
  assert.equal(prompts(h).length, 4);
});

test('Desktop V4: a pending reminder recovered from disk is claimed without another insertion or an owner turn', { timeout: 15_000 }, async t => {
  const h = await fixture(t);
  const id = await root(h), agent = h.agent(id);
  const gate = Promise.withResolvers();
  const running = agent.runMaintenance(() => gate.promise);
  const message = reminder('restored pending event');
  let cold;
  try {
    agent.followup(message);
    assert.deepEqual(agent.inbox.nextTurn, [message]);
    await h.ctx.sessions.flush(agent.session);
    cold = await fixture(t, { apis: { expectedAcpCwd: h.cwd }, async seedBeforeMount(root) {
      await cp(join(h.root, 'jsonl'), join(root, 'jsonl'), { recursive: true });
      await cp(join(h.root, 'storage'), join(root, 'storage'), { recursive: true,
        filter: source => source !== join(h.root, 'storage', 'session_projcache') });
    } });
  } finally { gate.resolve(); await running; await h.settled(id); await h.dispose(); }
  const { agent: restored } = await cold.ctx.sessionController.resolveAgent(id);
  assert.deepEqual(restored.inbox.nextTurn, [message]);
  let inserted = 0;
  cold.ctx.on('agent/inbox/inserted', ({ message: row }) => { if (row.id === message.id) inserted++; }, { global: true });
  // Activate the restored native driver; do not send a second copy of the input.
  restored.wakeDriver();
  await cold.settled(id);
  assert.deepEqual(prompts(cold).at(-1)?.prompt.slice(0, 2), [pluginLabel, ...message.content]);
  assert.equal(inserted, 0);
  assert.equal(end(cold, id).kind, 'completed');
});

test('Desktop V4: untrusted sources, mixed ingress, and pre-step substitutions cannot spend Gemini', { timeout: 15_000 }, async t => {
  const h = await fixture(t);
  const blank = await root(h, false);
  h.agent(blank).followup(reminder('blank root'));
  await h.settled(blank);
  denied(h, blank);
  const id = await root(h), agent = h.agent(id);
  const cases = [{ kind: 'webhook' }, { kind: 'schedule' }, { kind: 'plugin:dsh-subscriptions-enhanced', form: 'instructions' },
    { kind, form: 'reminder', principal: { kind: 'guest' } }];
  for (const source of cases) {
    agent.followup(reminder('not an eligible event', source));
    await h.settled(id);
    denied(h, id);
    agent.inject(reminder('ineligible inbox input mixed into next step', source));
    agent.followup(reminder('a good message cannot launder the bad one'));
    await h.settled(id);
    denied(h, id);
  }
  agent.steer(reminder('not a next-turn insertion'));
  await h.settled(id);
  denied(h, id);
  const forged = reminder('waterfall injection lacks original inbox occurrence');
  const off = h.ctx.on('agent/pre-step', async ({ agent: current }, next) => {
    const decision = await next();
    return current === agent && decision.kind === 'enter' ? { ...decision, messages: [forged, ...decision.messages] } : decision;
  }, { global: true });
  ok(await h.prompt(id, 'owner cannot launder a pre-step insertion'));
  await h.settled(id);
  denied(h, id);
  off();
  assert.equal(prompts(h).length, 1);

  // A genuine Taste-like pre-step context is persisted but not sent to ACP.
  const instruction = reminder('pre-step only', { kind: 'plugin:dsh-subscriptions-enhanced', form: 'instructions' });
  const stop = h.ctx.on('agent/pre-step', async ({ agent: current }, next) => {
    const decision = await next();
    return current === agent && decision.kind === 'enter' && decision.messages.some(row => row.source.kind === 'user')
      ? { ...decision, messages: [instruction, ...decision.messages] } : decision;
  }, { global: true });
  ok(await h.prompt(id, 'owner with non-reminder context'));
  await h.settled(id);
  stop();
  assert.equal(end(h, id).kind, 'completed');
  assert.deepEqual(prompts(h).at(-1).prompt, [text('owner with non-reminder context')]);
  assert.ok(h.events(id).some(row => row.type === 'user/message' && row.data.id === instruction.id));
});

test('Desktop V4: a successful native Scheduler round alone cannot confer owner authority for plugin followup', { timeout: 12_000 }, async t => {
  const h = await fixture(t, { scheduled: true, withSchedule: true });
  const id = await root(h, false);
  const task = await h.ctx.schedule.create({ title: 'Inspect the native Scheduler boundary', prompt: 'synthetic schedule',
    target: { kind: 'session', sessionId: id }, timing: { kind: 'after', after_seconds: 300 } });
  assert.ok((await h.ctx.schedule.run({ id: task.id })).lastDelivery?.messageId);
  await h.settled(id);
  assert.equal(end(h, id).kind, 'completed');
  h.agent(id).followup(reminder('scheduler trust is not owner interaction'));
  await h.settled(id);
  denied(h, id);
  assert.equal(prompts(h).length, 1);
});

test('Desktop V4: plugin-origin Gemini dispatch, send_message, settlement and native tool-jobs keep ordinary trust', { timeout: 15_000 }, async t => {
  let h, id;
  const job = Promise.withResolvers(), workerActive = Promise.withResolvers(), releaseWorker = Promise.withResolvers();
  const workerEnds = [];
  h = await fixture(t, { nativeSubagents: { spawn: { agentOptions: google } }, withJobs: true, async acpPrompt(turn) {
    const body = promptText(turn);
    if (body.startsWith('[EVENT INBOX REMINDER]\nstart worker')) {
      assert.match(await call(turn, 'subagent', { name: 'worker', description: 'Run a synthetic plugin worker', prompt: 'PLUGIN_WORK_ASSIGNMENT' }), /started subagent worker/u);
      try {
        await workerActive.promise;
        assert.match(await call(turn, 'send_message', { agent: 'worker', message: 'PLUGIN_WORK_CONTINUE' }), /message delivered to agent worker/u);
        h.ctx.jobs.start({ owner: id, label: 'plugin event job', kind: 'pwsh', run(task) {
          task.append('PLUGIN_NATIVE_JOB_OUTPUT');
          return { done: job.promise, cancel: () => job.resolve({ status: 'killed' }) };
        } });
      } finally { releaseWorker.resolve(); }
    } else if (body.split('\n').includes('PLUGIN_WORK_ASSIGNMENT')) {
      workerActive.resolve();
      await releaseWorker.promise;
    } else if (body.includes('PLUGIN_WORK_CONTINUE')) {
      assert.match(await call(turn, 'send_message', { agent: 'lead', message: 'PLUGIN_WORK_RELAY' }), /message delivered to agent lead/u);
    }
    finish(turn);
  } });
  h.ctx.on('subagent/end', row => workerEnds.push(row), { global: true });
  const jobClaim = Promise.withResolvers();
  h.ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (agent.id === id && message.source.kind === 'tool-jobs') jobClaim.resolve();
  }, { global: true });
  id = await root(h);
  h.agent(id).followup(reminder('start worker using the native tool bridge'));
  try {
    await h.settled(id);
    assert.deepEqual(workerEnds.map(row => row.stopReason), ['completed']);
    job.resolve({ status: 'completed' });
    await jobClaim.promise;
    await h.settled(id);
  } finally { releaseWorker.resolve(); job.resolve({ status: 'killed' }); }
  const inputs = prompts(h).map(row => row.prompt.map(block => block.text).join('\n'));
  for (const value of ['PLUGIN_WORK_ASSIGNMENT', 'PLUGIN_WORK_CONTINUE', 'PLUGIN_WORK_RELAY',
    'Background subagent worker finished', 'PLUGIN_NATIVE_JOB_OUTPUT']) assert.ok(inputs.some(body => body.includes(value)), value);
  const sources = h.events(id).filter(row => row.type === 'user/message').map(row => row.data.source.kind);
  for (const value of [kind, 'agent-message', 'subagent-settled', 'tool-jobs']) assert.ok(sources.includes(value), value);
  assert.ok(h.events(id).filter(row => row.type === 'turn/end').every(row => row.data.reason.kind === 'completed'));
});

test('Desktop V4: owner steer during cold-start plugin reminder never carries or promotes reminder content', { timeout: 15_000 }, async t => {
  const h = await fixture(t);
  const id = await root(h);
  await h.ctx.sessions.flush(h.agent(id).session);
  await h.dispose();

  const openBlocked = Promise.withResolvers();
  let chatOpens = 0;
  const cold = await fixture(t, {
    root: h.root,
    async beforeOpen(signal) {
      if (++chatOpens === 1) {
        openBlocked.resolve();
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
    },
  });
  const { agent: restored } = await cold.ctx.sessionController.resolveAgent(id);
  restored.followup(reminder('SECRET_PLUGIN_REMINDER_DO_NOT_PROMOTE'));
  await openBlocked.promise;
  ok(await cold.prompt(id, 'OWNER_STEER_OVER_PLUGIN', { mode: 'steer' }));
  await cold.settled(id);
  assert.equal(end(cold, id).kind, 'completed');
  const sent = prompts(cold);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].prompt[0].text, 'OWNER_STEER_OVER_PLUGIN');
  assert.doesNotMatch(JSON.stringify(sent[0].prompt), /SECRET_PLUGIN_REMINDER_DO_NOT_PROMOTE|EVENT INBOX REMINDER/);
});
