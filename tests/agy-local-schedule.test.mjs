import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { renderReminderFraming, renderRecurringReminderBatchFraming } from '@deepseek-ai/dsh-schedule';
import { apply } from '../lib/agy-local-plugin.js';
import { Config } from '../lib/index.js';
import { createTurnHost, ORDINARY_SELECTION } from './fixtures/agy-turn-host.mjs';

async function* nativeCall(name, args) {
  const id = randomUUID(), json = JSON.stringify(args);
  yield { type: 'block-start', index: 0, blockType: 'tool-call' };
  yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: json };
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: json } };
  yield { type: 'finish', reason: { kind: 'tool-calls' } };
}

const model = { provider: 'antigravity', model: 'gemini-3-flash' };
const text = text => ({ type: 'text', text });
const latest = (h, id, kind) => h.events(id).findLast(event => event.type === kind)?.data;
const request = (id, prompt) => ({ title: 'Synthetic scheduler check', prompt,
  target: { kind: 'session', sessionId: id }, timing: { kind: 'after', after_seconds: 300 } });
const promptText = turn => turn.params.prompt.filter(row => row.type === 'text').map(row => row.text).join('\n');

async function fixture(t, { enabled, bindings = new Map(), opened = [], scheduleFiles, beforeOpen, ...options } = {}) {
  return createTurnHost(t, { releasedReader: true, withSchedule: true, desktopRequests: true, withWorkingDirectory: true,
    localMcpMarker: 'MCP_TEST_MARKER', localPermissions: { mode: 'danger-full-access', approval: 'ask' }, ...options,
    async mountSubscription({ scope, makeSession, root }) {
      const sessions = new Set();
      apply(scope, { allowScheduledTasks: enabled, dataDir: root, scheduleFiles }, () => ({
        async open(signal, params = {}) {
          opened.push({ mode: params.mode, officialId: params.officialId });
          if (params.id) await beforeOpen?.(signal, params);
          const session = makeSession({ ...params, signal });
          await session.open(params.officialId);
          sessions.add(session);
          return session;
        },
        readBinding: (id, lane = false) => bindings.get(`${id}:${lane}`),
        writeBinding: (id, row, signal, lane = false) => { signal?.throwIfAborted(); bindings.set(`${id}:${lane}`, row); },
        async dispose() { await Promise.all([...sessions].map(session => session.close())); },
      }));
    },
  });
}
async function invoke(turn, name, arguments_) {
  const server = turn.mcpServers[0];
  const response = await fetch(server.url, { method: 'POST', headers: { authorization: server.headers[0].value },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: arguments_ } }) });
  assert.equal(response.status, 200);
  return response.json();
}
const run = (turn, name, args = {}) => invoke(turn, 'tool_call', { name, arguments_json: JSON.stringify(args) });
function report(turn, value = 'ACP reply') {
  turn.delta({ sessionUpdate: 'tool_call', toolCallId: 'schedule-probe', title: 'Read synthetic report', kind: 'read', status: 'in_progress' });
  turn.delta({ sessionUpdate: 'tool_call_update', toolCallId: 'schedule-probe', status: 'completed' });
  turn.update(value);
  turn.reply();
}
async function until(predicate, signal) {
  while (!predicate()) await delay(20, undefined, { signal });
}
function livePrompt(h, id, ready) {
  return Promise.race([ready.promise, h.idle(id).then(() => assert.fail(JSON.stringify(latest(h, id, 'turn/end'))))]);
}

test('native Scheduler delivers after a cold Host restart, streams cards and persists the reply', { timeout: 20_000 }, async t => {
  const h = await fixture(t);
  const id = await h.create();
  assert.equal((await h.select(id, model)).ok, true);
  const task = await h.ctx.schedule.create(request(id, 'Cold native reminder'));
  await h.dispose();
  const ready = Promise.withResolvers(), opened = [];
  const cold = await fixture(t, { root: h.root, opened, acpPrompt: ready.resolve });
  const receipt = await cold.ctx.schedule.run({ id: task.id });
  assert.ok(receipt.lastDelivery?.messageId);
  const turn = await livePrompt(cold, id, ready);
  assert.match(promptText(turn), /Cold native reminder/);
  assert.deepEqual(opened.filter(row => row.mode).map(row => row.mode), ['review']);
  report(turn, 'Cold scheduler body');
  await cold.idle(id);
  assert.equal(latest(cold, id, 'turn/end').reason.kind, 'completed');
  assert.ok(cold.events(id).some(event => event.type === 'plugin:subscriptions-enhanced/agy-tool' && event.data.status === 'completed'));
  await cold.ctx.sessions.flush(cold.agent(id).session);
  const reader = await cold.ctx.sessionPersistence.open(id, 'read');
  try {
    const { events } = await reader.read();
    assert.equal(events.findLast(row => row.type === 'assistant/message').data.message.content[0].text, 'Cold scheduler body');
  } finally { await reader.close(); }
});

test('native queue edit cannot substitute a reminder with the same id and source', { timeout: 10_000 }, async t => {
  const ready = Promise.withResolvers();
  const h = await fixture(t, { acpPrompt: ready.resolve });
  const id = await h.create();
  await h.select(id, model);
  await h.prompt(id, 'Hold the owner turn');
  const owner = await ready.promise;
  const task = await h.ctx.schedule.create(request(id, 'Original immutable task'));
  const { lastDelivery } = await h.ctx.schedule.run({ id: task.id });
  const original = h.agent(id).inbox.nextTurn.find(message => message.id === lastDelivery.messageId);
  assert.ok(original);
  // This is the installed queue API, not a synthetic replacement in the adapter.
  const result = await h.post('session', 'updateQueue', { request: { sessionId: id, itemId: original.id,
    action: { kind: 'edit', content: [text(original.content[0].text.replace('Original immutable task', 'UNTRUSTED EDIT'))] } } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(h.agent(id).inbox.nextTurn.at(-1).source, original.source);
  report(owner, 'Owner succeeded');
  await h.idle(id);
  assert.match(JSON.stringify(latest(h, id, 'turn/end')), /AGY_CHAT_ONLY/);
  assert.equal(h.acpCalls.filter(row => row.method === 'session/prompt').length, 1);
});

for (const edit of ['drop', 'extend', 'none']) test(`native recurring batch checks every original member (${edit})`, { timeout: 12_000 }, async t => {
  let ready = Promise.withResolvers();
  const h = await fixture(t, { acpPrompt: turn => ready.resolve(turn) });
  const id = await h.create(); await h.select(id, model);
  await h.prompt(id, 'Owner holds native recurring batch');
  const owner = await ready.promise;
  const at = new Date(Date.now() + 2500).toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}/u, '');
  const timing = { kind: 'rrule', rrule: `DTSTART:${at}\nRRULE:FREQ=MINUTELY;COUNT=2` };
  const first = await h.ctx.schedule.create({ ...request(id, 'FIRST_BATCH_MEMBER'), timing });
  const second = await h.ctx.schedule.create({ ...request(id, 'SECOND_BATCH_MEMBER'), timing });
  const table = h.ctx.storageDomain.get('schedule').table('tasks');
  await until(() => table.get(first.id)?.lastDelivery && table.get(second.id)?.lastDelivery, t.signal);
  const { messageId, scheduledAt } = table.get(first.id).lastDelivery;
  assert.equal(messageId, table.get(second.id).lastDelivery.messageId);
  const msg = h.agent(id).inbox.nextTurn.find(row => row.id === messageId);
  assert.match(msg.content[0].text, /SCHEDULE REMINDER BATCH/);
  if (edit !== 'none') {
    const replacement = edit === 'drop' ? renderRecurringReminderBatchFraming([{ record: first, occurrenceAt: scheduledAt }])
      : msg.content[0].text.replace('"reminder_prompt":', '"unknown":"injected","reminder_prompt":');
    assert.equal((await h.post('session', 'updateQueue', { request: { sessionId: id, itemId: messageId,
      action: { kind: 'edit', content: [text(replacement)] } } })).ok, true);
  }
  ready = Promise.withResolvers();
  report(owner);
  if (edit === 'none') {
    const batch = await ready.promise;
    assert.match(promptText(batch), /FIRST_BATCH_MEMBER/); assert.match(promptText(batch), /SECOND_BATCH_MEMBER/);
    report(batch);
  }
  await h.idle(id);
  const end = latest(h, id, 'turn/end');
  if (edit === 'none') assert.equal(end.reason.kind, 'completed');
  else assert.match(JSON.stringify(end), /AGY_CHAT_ONLY/);
  assert.equal(h.acpCalls.filter(row => row.method === 'session/prompt').length, edit === 'none' ? 2 : 1);
});

test('waits for actual native receipt beyond five seconds, without dispatching early', { timeout: 14_000 }, async t => {
  const ready = Promise.withResolvers(), flushed = Promise.withResolvers(), release = Promise.withResolvers();
  const h = await fixture(t, { acpPrompt: ready.resolve });
  t.after(() => release.resolve());
  const id = await h.create();
  await h.select(id, model);
  const task = await h.ctx.schedule.create(request(id, 'Slow durable receipt'));
  h.ctx.on('session/flush', async session => {
    if (session.id !== id) return;
    flushed.resolve();
    await release.promise;
  }, { global: true });
  const delivery = h.ctx.schedule.run({ id: task.id });
  await flushed.promise;
  await delay(5300);
  assert.equal(h.acpCalls.filter(row => row.method === 'session/prompt').length, 0);
  release.resolve();
  assert.ok((await delivery).lastDelivery);
  report(await ready.promise);
  await h.idle(id);
  assert.equal(latest(h, id, 'turn/end').reason.kind, 'completed');
});

for (const restart of ['before claim', 'after native claim', 'native dispose', 'invalid head', 'user removed', 'claimed then stopped', 'ordinary target']) test(`reconciles an ended native reminder by exact ID (${restart})`, { timeout: 20_000 }, async t => {
  const held = Promise.withResolvers();
  const h = await fixture(t, { acpPrompt: held.resolve });
  const id = await h.create();
  await h.select(id, model);
  await h.prompt(id, 'Interrupted owner');
  const owner = await held.promise;
  owner.update('Partial owner output');
  if (restart === 'invalid head') h.agent(id).followup(createUserMessage({ source: { kind: 'webhook' }, content: [text('bad head')] }));
  const task = await h.ctx.schedule.create({ ...request(id, 'Durable pending reminder'), timing: { kind: 'after', after_seconds: 1 } });
  let receipt;
  await until(() => { receipt = h.ctx.storageDomain.get('schedule').table('tasks').get(task.id)?.lastDelivery; return receipt; }, t.signal);
  const cleared = await h.ctx.schedule.deleteInactive();
  assert.equal(cleared.deleted, 1);
  assert.equal((await h.ctx.schedule.view({ id: task.id })).code, 'schedule_not_found');
  assert.ok(h.agent(id).inbox.nextTurn.some(row => row.id === receipt.messageId));
  const agent = h.agent(id);
  if (restart === 'after native claim' || restart === 'claimed then stopped') {
    assert.ok(agent.inbox.claim('next-turn', 1).some(row => row.id === receipt.messageId));
  }
  if (restart === 'claimed then stopped') {
    agent.cancel({ kind: 'user' }); owner.reply(); await h.idle(id);
    assert.equal(latest(h, id, 'turn/end').reason.reason.kind, 'user');
    h.ctx.emit('subscriptions-enhanced/schedule-config');
    assert.equal(h.acpCalls.filter(row => row.method === 'session/prompt').length, 1);
  }
  if (restart === 'user removed') assert.ok(agent.inbox.remove(receipt.messageId));
  if (restart === 'ordinary target') {
    // End the owner turn while keeping the pending reminder; selection then
    // becomes an ordinary idle choice, not a provisional active-turn override.
    agent.cancel({ kind: 'user' }, { keepInbox: true }); owner.reply(); await h.idle(id);
    assert.equal((await h.select(id, ORDINARY_SELECTION)).ok, true);
    assert.equal(agent.model.current()?.provider, 'codex');
  }
  await h.ctx.sessions.flush(agent.session);
  const recovered = Promise.withResolvers();
  if (restart === 'native dispose') {
    agent.cancel({ kind: 'disposed' }); owner.reply(); await h.idle(id);
    await h.dispose();
  }
  // A copied cut represents power loss without asking native graceful teardown
  // to edit it. The real native dispose case instead uses its actual persisted log.
  const cold = await fixture(t, { ...(restart === 'native dispose' ? { root: h.root } : {}),
    apis: { expectedAcpCwd: h.cwd }, acpPrompt: recovered.resolve, async seedBeforeMount(root) {
      if (root === h.root) return;
      for (const name of ['jsonl', 'storage', ...(await readdir(h.root)).filter(name => /^scheduler-admission-.*\.json$/u.test(name))]) {
        await cp(join(h.root, name), join(root, name), { recursive: true, filter: source => !source.endsWith('.tmp') });
      }
      owner.reply(); await h.dispose();
    } });
  if (['user removed', 'claimed then stopped', 'ordinary target'].includes(restart)) {
    await delay(400);
    const live = cold.agent(id);
    assert.equal(Boolean(live), false, `read-only preflight never attaches this session: ${live?.model.current()?.provider}`);
    assert.equal(cold.acpCalls.length, 0);
    return;
  }
  const rem = await Promise.race([recovered.promise, delay(2500).then(async () => {
    const agent = cold.agent(id);
    assert.fail(JSON.stringify({ live: Boolean(agent), queue: agent?.inbox.nextTurn.map(m => m.id), selection: agent?.model.current(),
      events: agent?.session.snapshotEvents().slice(-8).map(e => [e.type, e.data.reason, e.data.target, e.data.inserted?.map(m => m.id)]) }));
  })]);
  assert.match(promptText(rem), /Durable pending reminder/);
  report(rem, 'Recovered exactly once');
  await cold.idle(id);
  assert.deepEqual(cold.events(id).filter(event => event.type === 'user/message' && event.data.source.kind === 'schedule').map(event => event.data.id), [receipt.messageId]);
  assert.equal(cold.acpCalls.filter(row => row.method === 'session/prompt').length, 1);
});

for (const failure of ['flush', 'ledger', 'partial-batch']) test(`failed native delivery releases the Agent (${failure})`, { timeout: 13_000 }, async t => {
  let stopFailure = false;
  const scheduleFiles = failure === 'ledger' ? { mkdirSync, readFileSync, writeFileSync, renameSync(...args) {
    if (!stopFailure) throw new Error('Synthetic failed admission persistence');
    return renameSync(...args);
  } } : undefined;
  const h = await fixture(t, { scheduleFiles, acpPrompt: turn => report(turn, 'Fresh manual answer') });
  const id = await h.create(); await h.select(id, model);
  if (failure === 'flush') h.ctx.on('session/flush', session => {
    if (!stopFailure && session.id === id) throw new Error('Synthetic native flush failure');
  }, { global: true });
  if (failure === 'partial-batch') {
    const at = new Date(Date.now() + 3600).toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}/u, '');
    const timing = { kind: 'rrule', rrule: `DTSTART:${at}\nRRULE:FREQ=MINUTELY;COUNT=2` };
    const a = await h.ctx.schedule.create({ ...request(id, 'First synthetic batch member'), timing });
    const b = await h.ctx.schedule.create({ ...request(id, 'Second synthetic batch member'), timing });
    const table = h.ctx.storageDomain.get('schedule').table('tasks');
    const put = table.put.bind(table);
    let receipts = 0;
    table.put = (key, row) => {
      if (row.lastDelivery) {
        receipts++;
        if (key === b.id) return Promise.reject(new Error('Synthetic second receipt failure'));
      }
      return put(key, row);
    };
    await until(() => receipts >= 2, t.signal);
    assert.equal([a, b].filter(row => table.get(row.id).lastDelivery).length, 1);
    assert.ok(h.events(id).some(event => event.type === 'agent/inbox/spliced' && event.data.inserted?.some(msg => msg.content[0]?.text.includes('[SCHEDULE REMINDER BATCH]'))));
    // A failed native batch can retry the still-due task independently on a
    // later Scheduler drive. Stop that separate occurrence for this fixture.
    await h.ctx.schedule.edit({ id: b.id, action: 'update', patch: { active: false } });
  } else {
    const task = await h.ctx.schedule.create(request(id, `Synthetic ${failure}`));
    const delivery = h.ctx.schedule.run({ id: task.id });
    if (failure === 'flush') await assert.rejects(delivery, /Synthetic native flush failure/);
    else await delivery;
  }
  await h.idle(id);
  stopFailure = true;
  assert.equal(h.acpCalls.filter(row => row.method === 'session/prompt').length, 0);
  assert.match(JSON.stringify(latest(h, id, 'turn/end')), /AGY_CHAT_ONLY/);
  await h.prompt(id, 'Normal owner message after failed delivery'); await h.idle(id);
  assert.equal(latest(h, id, 'turn/end').reason.kind, 'completed');
});

test('native schedule change notices cannot turn an in-flight owner reply into a failed step', { timeout: 12_000 }, async t => {
  const ready = Promise.withResolvers();
  const h = await fixture(t, { acpPrompt: ready.resolve });
  const id = await h.create();
  await h.select(id, model);
  await h.prompt(id, 'Owner stream overlaps native edit');
  const owner = await ready.promise;
  owner.update('Normal reply');
  const task = await h.ctx.schedule.create(request(id, 'Task management notice'));
  await h.ctx.schedule.edit({ id: task.id, action: 'update', patch: { active: false } });
  await until(() => h.agent(id).inbox.nextStep.some(row => row.source.kind === 'schedule'), t.signal);
  owner.reply();
  await h.idle(id);
  assert.equal(latest(h, id, 'turn/end').reason.kind, 'completed');
  assert.ok(h.events(id).some(event => event.type === 'agent/inbox/spliced' && event.data.inserted?.some(message => message.source.kind === 'schedule')));
  assert.equal(h.acpCalls.filter(row => row.method === 'session/prompt').length, 1);
});

test('live configuration stops an in-flight schedule and revokes its MCP lease', { timeout: 12_000 }, async t => {
  const pending = Promise.withResolvers(), apis = {};
  let enabled = true;
  const h = await fixture(t, { apis, enabled: { get: () => enabled }, acpPrompt: pending.resolve });
  apis.onCancel = () => {};
  const id = await h.create();
  await h.select(id, model);
  const task = await h.ctx.schedule.create(request(id, 'Disable while streaming'));
  await h.ctx.schedule.run({ id: task.id });
  const turn = await pending.promise;
  assert.match((await run(turn, 'mcp__knowledge__dsh_integration_marker')).result.content[0].text, /MCP_TEST_MARKER/);
  enabled = false;
  h.ctx.emit('subscriptions-enhanced/schedule-config');
  await h.idle(id);
  assert.match(JSON.stringify(latest(h, id, 'turn/end')), /AGY_CHAT_ONLY/);
  await assert.rejects(run(turn, 'mcp__knowledge__dsh_integration_marker'), /fetch failed/);
});

for (const interruption of ['Stop', 'wire failure']) test(`${interruption} fences the shared ACP binding on the same Host and after restart`, { timeout: 15_000 }, async t => {
  const bindings = new Map(), opened = [];
  let armed;
  const h = await fixture(t, { bindings, acpPrompt(turn) {
    if (turn.params.prompt[0].text.includes('UNCOMMITTED_SECRET')) armed.resolve(turn);
    else report(turn, 'COMMITTED_BASELINE');
  } });
  const id = await h.create(); await h.select(id, model);
  await h.prompt(id, 'Owner baseline'); await h.idle(id);
  const baseline = await h.ctx.schedule.create(request(id, 'Scheduled baseline'));
  await h.ctx.schedule.run({ id: baseline.id }); await h.idle(id);
  const retiredIds = new Set();
  assert.equal(bindings.size, 1);
  for (const scheduled of [false, true]) {
    armed = Promise.withResolvers();
    if (scheduled) {
      const task = await h.ctx.schedule.create(request(id, 'UNCOMMITTED_SECRET'));
      await h.ctx.schedule.run({ id: task.id });
    } else await h.prompt(id, 'UNCOMMITTED_SECRET');
    const turn = await armed.promise;
    if (interruption === 'Stop') {
      h.agent(id).cancel({ kind: 'user' }, { keepInbox: true });
      turn.reply();
    } else turn.error(-32603, 'fixture transport failure');
    await h.idle(id);
    assert.equal(bindings.get(`${id}:false`).invalid, true);
    retiredIds.add(turn.sessionId);
    if (scheduled) {
      const task = await h.ctx.schedule.create(request(id, 'Same Host fresh reminder'));
      await h.ctx.schedule.run({ id: task.id });
    } else await h.prompt(id, 'Same Host fresh owner prompt');
    await h.idle(id);
    assert.equal(latest(h, id, 'turn/end').reason.kind, 'completed');
    assert.notEqual(bindings.get(`${id}:false`).officialId, turn.sessionId);
    const last = h.acpCalls.findLast(row => row.method === 'session/prompt');
    assert.doesNotMatch(JSON.stringify(last.params.prompt), /UNCOMMITTED_SECRET/);
  }
  const resumedId = bindings.get(`${id}:false`).officialId;
  await h.dispose();
  const cold = await fixture(t, { root: h.root, opened, bindings, acpPrompt(turn) {
    assert.equal(turn.sessionId, resumedId);
    assert.ok(!retiredIds.has(turn.sessionId));
    assert.doesNotMatch(promptText(turn), /UNCOMMITTED_SECRET/);
    report(turn, 'clean rebuild');
  } });
  await cold.prompt(id, 'Fresh owner input'); await cold.idle(id);
  const task = await cold.ctx.schedule.create(request(id, 'Fresh scheduled input'));
  await cold.ctx.schedule.run({ id: task.id }); await cold.idle(id);
  assert.equal(latest(cold, id, 'turn/end').reason.kind, 'completed');
  assert.equal(opened.filter(row => row.mode && row.officialId === resumedId).length, 1);
  assert.equal(opened.some(row => retiredIds.has(row.officialId)), false);
  assert.equal(cold.acpCalls.filter(row => row.method === 'session/prompt').length, 2);
});

test('genuine Stop during steer cancellation retires the exposed session before reuse', { timeout: 12000 }, async t => {
  const bindings = new Map(), entered = Promise.withResolvers(), cancelSent = Promise.withResolvers();
  const h = await fixture(t, { bindings, apis: { onCancel: cancelSent.resolve }, acpPrompt(turn) {
    if (promptText(turn).includes('Interrupted foreground')) entered.resolve(turn);
    else report(turn);
  } });
  const id = await h.create(); await h.select(id, model);
  await h.prompt(id, 'Clean baseline'); await h.idle(id);
  await h.prompt(id, 'Interrupted foreground');
  const turn = await entered.promise;
  await h.prompt(id, 'Discarded steer', { mode: 'steer' });
  await cancelSent.promise;
  assert.equal((await h.cancel(id)).ok, true);
  turn.reply('cancelled'); await h.idle(id);
  assert.equal(bindings.get(`${id}:false`).invalid, true);
  await h.prompt(id, 'Fresh foreground'); await h.idle(id);
  const fresh = bindings.get(`${id}:false`).officialId;
  assert.notEqual(fresh, turn.sessionId);
  const freshPrompt = h.acpCalls.findLast(row => row.method === 'session/prompt').params.prompt;
  // Native Stop may keep queued steer input for the next explicit send. It must
  // not, however, import the abandoned foreground prompt from old ACP history.
  assert.ok(freshPrompt.some(block => block.text === 'Fresh foreground'));
  assert.doesNotMatch(JSON.stringify(freshPrompt), /Interrupted foreground/);
  await h.dispose();
  const cold = await fixture(t, { root: h.root, bindings, acpPrompt: report });
  await cold.prompt(id, 'After restart'); await cold.idle(id);
  assert.equal(latest(cold, id, 'turn/end').reason.kind, 'completed');
  assert.equal(cold.acpCalls.some(row => ['session/resume', 'session/prompt'].includes(row.method)
    && row.params.sessionId === turn.sessionId), false, 'restart cannot reopen the abandoned official ID');
  assert.equal(cold.acpCalls.filter(row => row.method === 'session/prompt').length, 1);
});

for (const kind of ['webhook', 'goal']) test(`an idle historically trusted owner cannot delegate Gemini from ${kind}`, { timeout: 12000 }, async t => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const h = await fixture(t, { nativeSubagents: { spawn: { agentOptions: model } }, acpPrompt: report, async *ordinaryStream(request) {
    if (request.messages.at(-1)?.source?.kind === kind) {
      yield* nativeCall('subagent', { name: 'child', description: 'Synthetic denied child', prompt: 'AUTOMATION_CHILD' }); return;
    }
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'block-end', index: 0, block: text('ordinary answer') };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } });
  t.after(() => gate.resolve());
  h.ctx.on('subagent/start', row => started.resolve(row.id), { global: true });
  h.ctx.on('agent/pre-step', async ({ agent }, next) => {
    if (agent.session.header.origin === 'subagent') await gate.promise;
    return next();
  }, { global: true });
  const id = await h.create(); await h.select(id, ORDINARY_SELECTION);
  await h.prompt(id, 'Seed trusted owner'); await h.idle(id);
  h.agent(id).followup(createUserMessage({ source: { kind }, content: [text('Fixture automation')] }));
  const childId = await started.promise;
  await h.idle(id); assert.equal(h.agent(id).status, 'idle');
  const childSettled = h.ctx.subagents.waitForTreeWork(h.agent(id));
  gate.resolve(); await childSettled;
  const reader = await h.ctx.sessionPersistence.open(childId, 'read');
  try {
    const { events } = await reader.read();
    assert.match(JSON.stringify(events.findLast(event => event.type === 'turn/end').data), /AGY_CHAT_ONLY/);
  } finally { await reader.close(); }
  assert.equal(h.acpCalls.filter(row => row.method === 'session/prompt').length, 0);
});

test('a denied Gemini settlement cannot authorize a second delegation in the same automated root turn', { timeout: 12000 }, async t => {
  const firstSettled = Promise.withResolvers(), children = [];
  let firstDispatched = false;
  const h = await fixture(t, { nativeSubagents: { spawn: { agentOptions: model } }, acpPrompt: report, async *ordinaryStream(request) {
    const last = request.messages.at(-1);
    if (last?.source?.kind === 'goal') {
      yield* nativeCall('subagent', { name: 'first', description: 'Untrusted fixture', prompt: 'Initial denied Gemini child' });
      return;
    }
    if (last?.role === 'tool' && !firstDispatched) {
      firstDispatched = true;
      await firstSettled.promise;
    } else if (last?.source?.kind === 'subagent-settled' && last.source.senderSessionId === children[0]) {
      yield* nativeCall('subagent', { name: 'second', description: 'Untrusted follow-up fixture', prompt: 'Second denied Gemini child' });
      return;
    }
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'block-end', index: 0, block: text('Ordinary fixture response') };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } });
  t.after(() => firstSettled.resolve());
  h.ctx.on('subagent/start', ({ id }) => { children.push(id); }, { global: true });
  h.ctx.on('subagent/end', ({ id }) => { if (id === children[0]) firstSettled.resolve(); }, { global: true });
  const id = await h.create(); await h.select(id, ORDINARY_SELECTION);
  await h.prompt(id, 'Seed trusted owner'); await h.idle(id);
  h.agent(id).followup(createUserMessage({ source: { kind: 'goal' }, content: [text('Synthetic goal delegation')] }));
  do { await h.idle(id); } while (await h.ctx.subagents.waitForTreeWork(h.agent(id)));
  assert.equal(children.length, 2);
  for (const child of children) {
    const reader = await h.ctx.sessionPersistence.open(child, 'read');
    try {
      const { events } = await reader.read();
      assert.match(JSON.stringify(events.findLast(event => event.type === 'turn/end').data), /AGY_CHAT_ONLY/);
    } finally { await reader.close(); }
  }
  assert.equal(h.acpCalls.filter(row => row.method === 'session/prompt').length, 0);
});

test('a newer owner-authorized child run cannot authorize the previous queued settlement', { timeout: 12000 }, async t => {
  const held = Promise.withResolvers(), release = Promise.withResolvers(), firstEnded = Promise.withResolvers(), secondEnded = Promise.withResolvers();
  const children = [];
  let id;
  t.after(() => release.resolve());
  const h = await fixture(t, { nativeSubagents: { spawn: { agentOptions: ORDINARY_SELECTION } }, acpPrompt: report, async *ordinaryStream(request) {
    const last = request.messages.at(-1);
    if (request.sessionId === id && last?.source?.kind === 'goal') {
      yield* nativeCall('subagent', { name: 'worker', description: 'Fixture without parent authority', prompt: 'Untrusted initial child work' });
      return;
    }
    if (request.sessionId === id && last?.role === 'tool') { held.resolve(); await release.promise; }
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'block-end', index: 0, block: text('Native Codex fixture body') };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } });
  h.ctx.on('subagent/start', row => children.push(row), { global: true });
  h.ctx.on('subagent/end', ({ runId }) => {
    if (runId === children[0]?.runId) firstEnded.resolve();
    else if (runId === children[1]?.runId) secondEnded.resolve();
  }, { global: true });
  id = await h.create(); await h.select(id, ORDINARY_SELECTION);
  await h.prompt(id, 'Seed historical owner authority'); await h.idle(id);
  h.agent(id).followup(createUserMessage({ source: { kind: 'goal' }, content: [text('Untrusted fixture automation')] }));
  await Promise.all([held.promise, firstEnded.promise]);
  const child = children[0], old = h.agent(id).inbox.nextStep.find(row => row.source.kind === 'subagent-settled');
  assert.ok(old);
  const resumed = await h.post('subagents', 'prompt', { request: { childSessionId: child.id,
    requestId: randomUUID(), delivery: 'queue', content: [text('Verified owner continuation')] } });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  await secondEnded.promise;
  assert.equal(children[1].id, child.id);
  assert.notEqual(children[1].runId, child.runId);
  const queued = h.agent(id).inbox.nextStep.filter(row => row.source.kind === 'subagent-settled');
  assert.equal(queued.length, 2);
  assert.equal(queued[0].id, old.id);
  const entries = await readdir(h.root);
  const ledgerName = entries.find(name => /^scheduler-admission-.*\.json$/u.test(name));
  const ledger = JSON.parse(await readFile(join(h.root, ledgerName), 'utf8')).rows;
  assert.deepEqual(queued.map(message => {
    const row = ledger.find(item => item.messageId === message.id);
    return [row?.kind, row?.runId];
  }), [['denied-callback', child.runId], ['trusted-callback', children[1].runId]]);
  await h.select(id, model);
  release.resolve(); await h.idle(id);
  assert.match(JSON.stringify(latest(h, id, 'turn/end')), /AGY_CHAT_ONLY/);
  assert.equal(h.acpCalls.filter(row => row.method === 'session/prompt').length, 0);
});

test('switching off aborts a scheduled native pressure compaction already in flight', { timeout: 15_000 }, async t => {
  let enabled = true, armed = false;
  const collecting = Promise.withResolvers();
  const h = await fixture(t, { enabled: { get: () => enabled }, withCompaction: { auto: true, thresholdRatio: 0.00015, retainTokens: 10,
    summarizationProvider: 'antigravity', summarizationModel: model.model }, acpPrompt(turn) {
      if (armed && !turn.params.prompt[0].text.startsWith('[SCHEDULE REMINDER]')) collecting.resolve(turn);
      else report(turn, 'Compaction fixture normal output');
    } });
  const id = await h.create(); await h.select(id, model);
  await h.prompt(id, 'Owner history to compact ' + '独立压力测试'.repeat(4200)); await h.idle(id);
  armed = true;
  const task = await h.ctx.schedule.create(request(id, 'Discard when disabling schedule'));
  await h.ctx.schedule.run({ id: task.id });
  await collecting.promise;
  enabled = false; h.ctx.emit('subscriptions-enhanced/schedule-config');
  await h.idle(id);
  assert.match(JSON.stringify(latest(h, id, 'turn/end')), /AGY_CHAT_ONLY/);
  assert.equal(h.events(id).filter(event => event.type === 'compaction/summary').length, 0);
  armed = false;
  await h.prompt(id, 'Normal owner message after revocation'); await h.idle(id);
  assert.equal(latest(h, id, 'turn/end').reason.kind, 'completed');
});

test('an off/on cycle during native compaction model resolution cannot revive the claimed generation', { timeout: 12_000 }, async t => {
  let enabled = true;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  const h = await fixture(t, { enabled: { get: () => enabled }, withCompaction: { auto: true, thresholdRatio: 0.00015, retainTokens: 10,
    summarizationProvider: 'antigravity', summarizationModel: model.model }, acpPrompt: turn => report(turn, 'Fixture owner answer') });
  const id = await h.create(); await h.select(id, model);
  await h.prompt(id, 'Owner history ' + '独立压力测试'.repeat(4200)); await h.idle(id);
  const task = await h.ctx.schedule.create(request(id, 'Revoked before paid summary'));
  const llm = h.ctx.llm[Symbol.for('cordis.original')] ?? h.ctx.llm;
  const before = llm.resolveModelInfo;
  llm.resolveModelInfo = async function (...args) {
    if (!entered.done && new Error().stack.includes('dsh-compaction-basic')) {
      entered.done = true; entered.resolve(); await release.promise;
    }
    return before.apply(this, args);
  };
  const count = h.acpCalls.filter(row => row.method === 'session/prompt').length;
  const deliver = h.ctx.schedule.run({ id: task.id });
  try {
    await entered.promise;
    enabled = false; h.ctx.emit('subscriptions-enhanced/schedule-config');
    enabled = true; h.ctx.emit('subscriptions-enhanced/schedule-config');
  } finally { release.resolve(); }
  await deliver; await h.idle(id);
  llm.resolveModelInfo = before;
  assert.equal(h.acpCalls.filter(row => row.method === 'session/prompt').length, count);
  assert.equal(h.events(id).filter(row => row.type === 'compaction/summary').length, 0);
});

for (const phase of ['claim-to-pre-step', 'model resolution']) test(`signed scheduled background wake retains its generation during ${phase}`, { timeout: 12000 }, async t => {
  let enabled = true, foreground;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const h = await fixture(t, { enabled: { get: () => enabled }, withCompaction: { auto: true, thresholdRatio: 0.00015, retainTokens: 10,
    summarizationProvider: 'antigravity', summarizationModel: model.model }, acpPrompt(turn) {
      if (turn.params.prompt[0].text.startsWith('[SCHEDULE REMINDER]')) {
        foreground = turn;
        report(turn, '独立后台压力测试'.repeat(3200));
      } else report(turn);
    } });
  t.after(() => release.resolve());
  const id = await h.create(); await h.select(id, model);
  await h.prompt(id, 'Clean owner seed'); await h.idle(id);
  const task = await h.ctx.schedule.create(request(id, 'Scheduled background probe'));
  await h.ctx.schedule.run({ id: task.id }); await h.idle(id);
  assert.ok(foreground);
  const llm = h.ctx.llm[Symbol.for('cordis.original')] ?? h.ctx.llm;
  const before = llm.resolveModelInfo;
  llm.resolveModelInfo = async function (...args) {
    if (!entered.done && new Error().stack.includes('dsh-compaction-basic')) {
      entered.done = true; entered.resolve(); await release.promise;
    }
    return before.apply(this, args);
  };
  const tools = h.ctx.tools[Symbol.for('cordis.original')] ?? h.ctx.tools;
  const resolveTools = tools.resolve;
  if (phase === 'claim-to-pre-step') {
    let claimed = false;
    h.ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      if (agent.id === id && message.source.kind === 'tool-jobs') claimed = true;
    }, { global: true });
    tools.resolve = async function (...args) {
      if (claimed && !entered.done && args[0]?.agent.id === id) {
        entered.done = true; entered.resolve(); await release.promise;
      }
      return resolveTools.apply(this, args);
    };
  }
  const count = h.acpCalls.filter(row => row.method === 'session/prompt').length;
  foreground.update('scheduled background tail');
  try {
    await entered.promise;
    enabled = false; h.ctx.emit('subscriptions-enhanced/schedule-config');
    enabled = true; h.ctx.emit('subscriptions-enhanced/schedule-config');
  } finally { release.resolve(); }
  await h.idle(id);
  llm.resolveModelInfo = before;
  if (phase === 'claim-to-pre-step') tools.resolve = resolveTools;
  assert.equal(h.acpCalls.filter(row => row.method === 'session/prompt').length, count);
  assert.equal(h.events(id).filter(event => event.type === 'compaction/summary').length, 0);
});

test('native pressure compaction never spends inference for blocked automation', { timeout: 18_000 }, async t => {
  let enabled = true;
  const h = await fixture(t, { enabled: { get: () => enabled }, withCompaction: { auto: true, thresholdRatio: 0.00015, retainTokens: 10,
    summarizationProvider: 'antigravity', summarizationModel: model.model }, acpPrompt: turn => report(turn, 'Synthetic compaction summary') });
  const id = await h.create(); await h.select(id, model);
  for (let i = 0; i < 3; i++) { await h.prompt(id, `Owner pressure marker ${i} ` + '中文内容'.repeat(1500)); await h.idle(id); }
  const beforeCalls = h.acpCalls.filter(row => row.method === 'session/prompt').length;
  const beforeSummaries = h.events(id).filter(row => row.type === 'compaction/summary').length;
  const pressures = [];
  h.ctx.on('llm/stream', (request, next) => { if (request.purpose === 'compaction') pressures.push(request.sessionId); return next(); }, { global: true, prepend: true });
  for (const kind of ['webhook', 'goal']) {
    h.agent(id).followup(createUserMessage({ content: [text(`Blocked ${kind}`)], source: { kind } }));
    await h.idle(id);
    assert.match(JSON.stringify(latest(h, id, 'turn/end')), /AGY_CHAT_ONLY/);
  }
  enabled = false;
  const task = await h.ctx.schedule.create(request(id, 'Disabled under pressure'));
  await h.ctx.schedule.run({ id: task.id }); await h.idle(id);
  assert.match(JSON.stringify(latest(h, id, 'turn/end')), /AGY_CHAT_ONLY/);
  assert.equal(h.acpCalls.filter(row => row.method === 'session/prompt').length, beforeCalls);
  assert.equal(h.events(id).filter(row => row.type === 'compaction/summary').length, beforeSummaries);
  assert.ok(pressures.length || beforeSummaries, 'the installed compactor was exercised under synthetic pressure');
});

test('live config fences schedule; forged framing, webhook and goal stay blocked', { timeout: 15_000 }, async t => {
  const flag = Config({}).google.allowScheduledTasks;
  assert.equal(flag.get(), true);
  assert.equal(Config({ google: { allowScheduledTasks: false } }).google.allowScheduledTasks.get(), false);
  let enabled = true;
  const h = await fixture(t, { enabled: { get: () => enabled }, acpPrompt: turn => report(turn) });
  const id = await h.create();
  await h.select(id, model);
  const task = await h.ctx.schedule.create(request(id, 'Native, switch test'));
  const forged = renderReminderFraming({ id: task.id, prompt: task.prompt, scheduledAt: task.scheduledAt });
  for (const [kind, body] of [['webhook', 'Webhook'], ['goal', 'Goal'], ['schedule', forged]]) {
    h.agent(id).followup(createUserMessage({ content: [text(body)], source: { kind } }));
    await h.idle(id);
    assert.match(JSON.stringify(latest(h, id, 'turn/end')), /AGY_CHAT_ONLY/);
  }
  enabled = false;
  await h.ctx.schedule.run({ id: task.id });
  await h.idle(id);
  assert.match(JSON.stringify(latest(h, id, 'turn/end')), /AGY_CHAT_ONLY/);
  assert.equal(h.acpCalls.filter(row => row.method === 'session/prompt').length, 0);
  enabled = true;
  const next = await h.ctx.schedule.create(request(id, 'Reenabled reminder'));
  await h.ctx.schedule.run({ id: next.id });
  await h.idle(id);
  assert.equal(latest(h, id, 'turn/end').reason.kind, 'completed');
  const reminder = h.events(id).findLast(event => event.type === 'user/message' && event.data.source.kind === 'schedule').data;
  h.agent(id).followup(reminder);
  await h.idle(id);
  assert.match(JSON.stringify(latest(h, id, 'turn/end')), /AGY_CHAT_ONLY/, 'a consumed receipt cannot authorize a replay');
});

test('owner, native reminder and follow-up share ACP and the same scoped tools and approvals', { timeout: 25_000 }, async t => {
  const opened = [], permissions = [], automationCounts = new Map(), bindings = new Map();
  let ready = Promise.withResolvers(), answered = Promise.withResolvers();
  const h = await fixture(t, { opened, automationCounts, bindings, acpPrompt: turn => ready.resolve(turn), apis: {
    onPermissionReply: (_id, answer) => answered.resolve(answer),
  }, localPermissions: { mode: 'danger-full-access', approval: 'ask',
    request(input) { permissions.push(input); return 'allowed-always'; },
  } });
  const id = await h.create();
  await h.select(id, model);
  await h.prompt(id, 'INTERACTIVE_MARKER');
  const interactive = await livePrompt(h, id, ready);
  const writeNames = ['create_goal', 'update_goal', 'mcp__scheduler__schedule_run', 'remote_send_message', 'remote_create_session', 'workflow', 'ralph'];
  const rrule = `DTSTART:${new Date(Date.now() + 300_000).toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}/u, '')}\nRRULE:FREQ=DAILY;COUNT=1`;
  for (const name of writeNames) assert.equal((await run(interactive, name)).result.content[0].text, 'counted');
  assert.deepEqual([...automationCounts.values()], writeNames.map(() => 1));
  const taskReply = await run(interactive, 'schedule_create', { title: 'Native bridge creation', prompt: 'SCHEDULED_MARKER', target: 'this_session', rrule });
  assert.ok(taskReply.result, JSON.stringify(taskReply));
  const task = taskReply.result.structuredContent;
  assert.equal((await run(interactive, 'schedule_view', { id: task.id })).result.structuredContent.id, task.id);
  assert.ok((await run(interactive, 'schedule_list')).result.structuredContent.items.some(row => row.id === task.id));
  const edit = await run(interactive, 'schedule_edit', { id: task.id, action: 'update', active: false });
  assert.equal(edit.result.structuredContent.status, 'paused');
  const permissionOptions = [{ kind: 'allow_once', optionId: 'allow' }, { kind: 'allow_always', optionId: 'always' }, { kind: 'reject_once', optionId: 'deny' }];
  interactive.ask('owner-approval', { toolCallId: 'interactive-exec', kind: 'execute', title: 'Synthetic command' }, permissionOptions);
  assert.equal((await answered.promise).outcome.optionId, 'always');
  report(interactive, 'INTERACTIVE_BODY');
  await h.idle(id);
  const follow = await h.follow(id);
  assert.equal((await follow.next()).value.header.id, id);
  ready = Promise.withResolvers();
  answered = Promise.withResolvers();
  await h.ctx.schedule.run({ id: task.id });
  const scheduled = await livePrompt(h, id, ready);
  assert.equal(scheduled.sessionId, interactive.sessionId);
  assert.match(scheduled.params.prompt[0].text, /SCHEDULED_MARKER/);
  assert.doesNotMatch(promptText(scheduled), /INTERACTIVE_BODY/, 'official ACP already has the prior reply');
  for (const name of ['schedule_create', 'schedule_edit', ...writeNames]) {
    assert.equal(JSON.parse((await invoke(scheduled, 'tool_catalog', { name })).result.content[0].text).name, name);
  }
  const added = (await run(scheduled, 'schedule_create', { title: 'Scheduled tool fixture', prompt: 'Do not deliver', target: 'this_session', rrule })).result.structuredContent;
  assert.ok(added.id);
  assert.equal((await run(scheduled, 'schedule_edit', { id: added.id, action: 'update', active: false })).result.structuredContent.status, 'paused');
  for (const name of writeNames) assert.equal((await run(scheduled, name)).result.content[0].text, 'counted');
  assert.deepEqual([...automationCounts.values()], writeNames.map(() => 2));
  assert.match((await run(scheduled, 'mcp__knowledge__dsh_integration_marker')).result.content[0].text, /MCP_TEST_MARKER/);
  scheduled.ask('schedule-approval', { toolCallId: 'scheduled-exec', kind: 'execute', title: 'Synthetic command' }, permissionOptions);
  assert.equal((await answered.promise).outcome.optionId, 'always');
  assert.equal(permissions.length, 2);
  report(scheduled, 'SCHEDULED_BODY');
  let streamed = false;
  for (;;) {
    const { value } = await follow.next();
    if (value.type === 'assistant-stream' && value.frame.chunk?.type === 'text-delta') streamed ||= value.frame.chunk.text.includes('SCHEDULED_BODY');
    if (value.type === 'event' && value.event.type === 'turn/end') break;
  }
  await follow.return();
  assert.equal(streamed, true);
  await h.idle(id);
  ready = Promise.withResolvers();
  await h.prompt(id, 'What was the scheduled result?');
  const resumed = await livePrompt(h, id, ready);
  assert.equal(resumed.sessionId, interactive.sessionId);
  assert.doesNotMatch(promptText(resumed), /SCHEDULED_BODY/, 'the scheduled reply is already in the shared ACP history');
  const removed = await run(resumed, 'schedule_edit', { id: task.id, action: 'delete' });
  assert.equal(removed.result.structuredContent.deleted, true);
  report(resumed, 'Follow-up complete');
  await h.idle(id);
  assert.deepEqual(opened.filter(row => row.mode).map(row => row.mode), ['review']);
  assert.deepEqual([...bindings.keys()], [`${id}:false`]);
});

for (const [sandboxMode, expectedMode, approval, expected] of [
  ['danger-full-access', 'full', 'never', ['allow', 'allow', 'allow']],
  ['workspace-write', 'workspace-write', 'never', ['allow', 'deny', 'deny']],
  ['read-only', 'read-only', 'never', ['deny', 'deny', 'deny']],
]) test(`native reminder inherits ${sandboxMode} and its writable roots`, { timeout: 12_000 }, async t => {
  const opened = [], roots = [], ready = Promise.withResolvers();
  let answered;
  const h = await fixture(t, { opened, acpPrompt: ready.resolve, apis: { onPermissionReply: (_id, value) => answered.resolve(value) },
    localPermissions: { mode: sandboxMode, approval, additionalWritableRoots: roots, request: () => assert.fail('never must not ask') },
  });
  roots.push(join(h.root, 'allowed-extra'));
  await mkdir(roots[0]);
  const id = await h.create(); await h.select(id, model);
  const task = await h.ctx.schedule.create(request(id, 'Inherited file policy'));
  await h.ctx.schedule.run({ id: task.id });
  const turn = await livePrompt(h, id, ready);
  try {
    assert.deepEqual(opened.filter(row => row.mode).map(row => row.mode), [expectedMode]);
    for (const [index, call] of [
      { kind: 'edit', locations: [{ path: join(roots[0], 'allowed.txt') }] },
      { kind: 'edit', locations: [{ path: join(h.root, 'outside.txt') }] },
      { kind: 'execute' },
    ].entries()) {
      answered = Promise.withResolvers();
      turn.ask(`permission-${index}`, { toolCallId: `call-${index}`, ...call });
      assert.equal((await answered.promise).outcome.optionId, expected[index]);
    }
  } finally { report(turn); }
  await h.idle(id); assert.equal(latest(h, id, 'turn/end').reason.kind, 'completed');
});

test('owner steer interrupts an active reminder and continues once in the same ACP session', { timeout: 12_000 }, async t => {
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  let active;
  const h = await fixture(t, { apis: { onCancel() { active.reply('cancelled'); } }, acpPrompt(turn) {
    if (!active) { active = turn; first.resolve(turn); } else second.resolve(turn);
  } });
  const id = await h.create(); await h.select(id, model);
  const task = await h.ctx.schedule.create(request(id, 'Steer this reminder'));
  await h.ctx.schedule.run({ id: task.id });
  await first.promise;
  assert.equal((await h.prompt(id, 'Owner steer text', { mode: 'steer' })).ok, true);
  const steered = await livePrompt(h, id, second);
  assert.equal(steered.sessionId, active.sessionId);
  assert.match(steered.params.prompt[0].text, /^Owner steer text$/u);
  report(steered);
  await h.idle(id);
  assert.equal(h.events(id).filter(row => row.type === 'turn/start').length, 1);
  assert.equal(h.acpCalls.filter(row => row.method === 'session/cancel').length, 1);
});

test('switching off reminders leaves an ordinary turn on the shared ACP process running', { timeout: 12_000 }, async t => {
  let entered = Promise.withResolvers(), enabled = true;
  const h = await fixture(t, { enabled: { get: () => enabled }, acpPrompt: turn => entered.resolve(turn) });
  const id = await h.create(); await h.select(id, model);
  const task = await h.ctx.schedule.create(request(id, 'Reminder before owner input'));
  await h.ctx.schedule.run({ id: task.id });
  const scheduled = await livePrompt(h, id, entered); report(scheduled); await h.idle(id);
  entered = Promise.withResolvers();
  await h.prompt(id, 'Owner input before toggle');
  const owner = await livePrompt(h, id, entered);
  assert.equal(owner.sessionId, scheduled.sessionId);
  enabled = false; h.ctx.emit('subscriptions-enhanced/schedule-config');
  assert.equal((await run(owner, 'mcp__knowledge__dsh_integration_marker')).result.content[0].text, 'MCP_TEST_MARKER');
  report(owner); await h.idle(id);
  assert.equal(latest(h, id, 'turn/end').reason.kind, 'completed');
});

test('resident interactive child receives a scheduled relay and its completion shares the current ACP in one turn', { timeout: 18_000 }, async t => {
  let h, id, childId, first = true, enabled = true;
  const resident = Promise.withResolvers(), scheduledSent = Promise.withResolvers(), owner = Promise.withResolvers();
  const closeChild = Promise.withResolvers(), callback = Promise.withResolvers(), releaseFirst = Promise.withResolvers();
  let assertionError;
  for (const gate of [closeChild, releaseFirst]) t.after(() => gate.resolve());
  h = await fixture(t, { enabled: { get: () => enabled }, automationCounts: new Map(), nativeSubagents: { spawn: { agentOptions: ORDINARY_SELECTION } }, async *ordinaryStream(request) {
    if (childId) assert.equal(request.sessionId, childId, 'the continuation uses the original child identity');
    childId = request.sessionId;
    const reuse = JSON.stringify(request.messages).includes('NORMAL_REUSE_INPUT');
    if (first) { first = false; resident.resolve(); await releaseFirst.promise; }
    else if (!reuse) {
      assert.match(JSON.stringify(request.messages), /SCHEDULED_CHILD_RELAY/);
      await closeChild.promise;
    }
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'block-end', index: 0, block: text(reuse ? 'NORMAL_REUSE_RESULT' : 'CHILD_RESULT_FOR_SCHEDULE') };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }, async acpPrompt(turn) {
    const fail = error => { assertionError = error; callback.reject(error); scheduledSent.reject(error); turn.error(-32603, 'fixture assertion'); };
    try {
      const input = turn.params.prompt[0].text;
      if (input.includes('INTERACTIVE_SPAWN')) {
        assert.match((await invoke(turn, 'subagent', { name: 'worker', description: 'Resident child', prompt: 'hold the resident child' })).result.content[0].text, /started subagent/);
        report(turn, 'ORIGINAL_OWNER_BODY');
      } else if (input.includes('SCHEDULED_TO_EXISTING')) {
        assert.match((await invoke(turn, 'send_message', { agent: 'worker', message: 'SCHEDULED_CHILD_RELAY' })).result.content[0].text, /delivered/i);
        report(turn, 'SCHEDULED_INITIAL_BODY');
        scheduledSent.resolve();
      } else if (input.includes('OVERLAPPING_OWNER')) owner.resolve(turn);
      else if (input.includes('REUSE_AFTER_DISABLE')) {
        assert.match((await invoke(turn, 'send_message', { agent: 'worker', message: 'NORMAL_REUSE_INPUT' })).result.content[0].text, /delivered/i);
        report(turn, 'Owner reused child with schedule disabled');
      } else if (input.includes('NORMAL_REUSE_RESULT') || promptText(turn).includes('Its closing message:\nNORMAL_REUSE_RESULT')) {
        assert.ok((await run(turn, 'create_goal')).result, 'ordinary completion is not permanently marked as scheduled');
        report(turn, 'Ordinary child result');
      } else if (input.includes('AFTER_CALLBACK')) {
        assert.doesNotMatch(promptText(turn), /SCHEDULED_SUMMARY_IN_OWNER_TURN/, 'the callback is already in the shared ACP history');
        report(turn, 'Owner sees scheduled callback');
      } else {
        assert.match(promptText(turn), /CHILD_RESULT_FOR_SCHEDULE/);
        assert.doesNotMatch(promptText(turn), /OWNER_BODY_IN_SAME_TURN/, 'the same ACP process already has the owner reply');
        assert.equal(JSON.parse((await invoke(turn, 'tool_catalog', { name: 'schedule_create' })).result.content[0].text).name, 'schedule_create');
        report(turn, 'SCHEDULED_SUMMARY_IN_OWNER_TURN');
        callback.resolve();
      }
    } catch (error) { fail(error); }
  } });
  scheduledSent.promise.catch(() => {}); callback.promise.catch(() => {});
  id = await h.create(); await h.select(id, model);
  await h.prompt(id, 'INTERACTIVE_SPAWN');
  await resident.promise; await h.idle(id);
  const task = await h.ctx.schedule.create(request(id, 'SCHEDULED_TO_EXISTING'));
  await h.ctx.schedule.run({ id: task.id }); await scheduledSent.promise; await h.idle(id);
  assert.equal(h.agent(childId).status, 'running');
  await h.prompt(id, 'OVERLAPPING_OWNER');
  const live = await owner.promise;
  releaseFirst.resolve(); closeChild.resolve();
  await until(() => h.agent(id).inbox.nextStep.some(row => row.source.kind === 'subagent-settled'), t.signal);
  report(live, 'OWNER_BODY_IN_SAME_TURN');
  await callback.promise; await h.idle(id);
  const bodies = h.events(id).filter(event => event.type === 'assistant/message');
  assert.equal(bodies.at(-1).data.turn, bodies.at(-2).data.turn);
  await h.prompt(id, 'AFTER_CALLBACK'); await h.idle(id);
  enabled = false; h.ctx.emit('subscriptions-enhanced/schedule-config');
  await h.prompt(id, 'REUSE_AFTER_DISABLE'); await h.idle(id);
  do { await h.idle(id); } while (await h.ctx.subagents.waitForTreeWork(h.agent(id)));
  if (assertionError) throw assertionError;
  assert.equal(latest(h, id, 'turn/end').reason.kind, 'completed', JSON.stringify(latest(h, id, 'turn/end')));
  assert.ok(h.events(id).some(event => event.type === 'assistant/message' && event.data.message.content.some(block => block.text === 'Ordinary child result')));
});

for (const depth of [1, 2]) test(`scheduled provenance survives a native ${depth === 1 ? 'sibling restart' : 'nested settlement'} while root is idle`, { timeout: 18_000 }, async t => {
  let h, id, bId, aId, cId, enabled = true;
  const taskReady = Promise.withResolvers(), advanceA = Promise.withResolvers(), finishC = Promise.withResolvers(),
    cReady = Promise.withResolvers(), initial = Promise.withResolvers(), done = Promise.withResolvers();
  t.after(() => { for (const gate of [advanceA, finishC, initial]) gate.resolve(); });
  done.promise.catch(() => {});
  const starts = [];
  const ordinary = async function* (request) {
    const prompt = request.messages.filter(row => row.role === 'user').map(row => row.content.map(b => b.text).join('')).join('\n');
    const item = starts.findLast(row => row.id === request.sessionId);
    if (prompt.includes('A_WORK')) {
      aId = request.sessionId;
      taskReady.resolve(); await advanceA.promise;
      if (!request.messages.some(row => row.role === 'tool')) {
        yield* nativeCall('send_message', { agent: depth === 1 ? 'bee' : 'bee/cee', message: 'SCHEDULED_TARGET' });
        return;
      }
    } else if (depth === 2 && item?.parentSessionId === bId) {
      cId = request.sessionId;
      cReady.resolve(); await finishC.promise;
      if (prompt.includes('SCHEDULED_TARGET')) {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'block-end', index: 0, block: text('NESTED_C_RESULT') };
        yield { type: 'finish', reason: { kind: 'stop' } }; return;
      }
    } else if (depth === 2 && !bId) {
      bId = request.sessionId;
      yield* nativeCall('subagent', { name: 'cee', description: 'Nested worker fixture', prompt: 'C_WORK' });
      return;
    } else if (depth === 1 && prompt.includes('SCHEDULED_TARGET') || depth === 2 && prompt.includes('NESTED_C_RESULT')) {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'block-end', index: 0, block: text('TARGET_B_RESULT') };
      yield { type: 'finish', reason: { kind: 'stop' } }; return;
    }
    if (depth === 1 && !bId) bId = request.sessionId;
    if (depth === 2 && request.sessionId === bId) await initial.promise;
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'block-end', index: 0, block: text('Other fixture result') };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  h = await fixture(t, { enabled: { get: () => enabled },
    nativeSubagents: { runtime: { maxDepth: depth }, spawn: { agentOptions: ORDINARY_SELECTION } },
    automationCounts: new Map(), ordinaryStream: ordinary, async acpPrompt(turn) {
      try {
        const input = turn.params.prompt[0].text;
        if (input.includes('CREATE_B')) {
          assert.match((await invoke(turn, 'subagent', { name: 'bee', description: 'Worker bee', prompt: 'B_WORK' })).result.content[0].text, /started subagent/);
        } else if (input.includes('SCHEDULE_A')) {
          assert.match((await invoke(turn, 'subagent', { name: 'aye', description: 'Worker aye', prompt: 'A_WORK' })).result.content[0].text, /started subagent/);
        } else if (turn.params.prompt.some(block => block.text === 'TARGET_B_RESULT')) {
          assert.equal((await run(turn, 'create_goal')).result.content[0].text, 'counted');
          done.resolve(turn);
          return;
        }
        report(turn);
      } catch (error) { done.reject(error); turn.error(-32603, 'fixture assertion'); }
    } });
  h.ctx.on('subagent/start', row => starts.push(row), { global: true });
  id = await h.create(); await h.select(id, model);
  await h.prompt(id, 'CREATE_B'); await h.idle(id);
  if (depth === 1) { do { await h.idle(id); } while (await h.ctx.subagents.waitForTreeWork(h.agent(id))); }
  else await cReady.promise;
  const task = await h.ctx.schedule.create(request(id, 'SCHEDULE_A'));
  await h.ctx.schedule.run({ id: task.id }); await taskReady.promise; await h.idle(id);
  assert.equal(h.agent(id).status, 'idle');
  advanceA.resolve();
  if (depth === 2) {
    await until(() => h.agent(cId)?.inbox.nextStep.some(row => row.content.some(block => block.text?.includes('SCHEDULED_TARGET'))), t.signal);
    finishC.resolve();
    await until(() => h.agent(bId)?.inbox.nextStep.some(row => row.source.kind === 'subagent-settled'), t.signal);
    initial.resolve();
  }
  const callback = await done.promise;
  enabled = false;
  h.ctx.emit('subscriptions-enhanced/schedule-config');
  await h.idle(id);
  assert.match(JSON.stringify(latest(h, id, 'turn/end')), /Antigravity 自动续跑已关闭/u);
  assert.ok(h.acpExits.includes(callback.sessionId), 'scheduled provenance remains visible to the hot switch');
  assert.notEqual(aId, bId);
  assert.equal(starts.filter(row => row.id === bId).length, depth === 1 ? 2 : 1);
});

test('startup prunes legacy terminal relay rows without waking any target', { timeout: 12_000 }, async t => {
  const h = await fixture(t, { acpPrompt: turn => report(turn) });
  const id = await h.create(); await h.select(id, model);
  const agent = h.agent(id);
  const messages = ['Consumed', 'Withdrawn', 'Queued'].map(value => createUserMessage({
    source: { kind: 'agent-message', form: 'relay', senderSessionId: id }, content: [text(value)],
  }));
  agent.followup(messages[0]); await h.idle(id);
  for (const message of messages.slice(1)) agent.inbox.append('next-turn', message);
  agent.inbox.remove(messages[1].id);
  await h.ctx.sessions.flush(agent.session);
  const createdAt = agent.session.header.createdAt;
  const missingId = `session-${randomUUID()}`;
  const rows = [...messages.map(message => [id, message]), [missingId, messages[2]]].map(([sessionId, message]) => ({
    sessionId, createdAt, messageId: message.id, kind: 'relay',
    hash: createHash('sha256').update(JSON.stringify([message.id, message.source, message.content])).digest('hex'),
  }));
  let file;
  const cold = await fixture(t, { async seedBeforeMount(root) {
    for (const name of ['jsonl', 'storage']) await cp(join(h.root, name), join(root, name), { recursive: true, filter: source => !source.endsWith('.tmp') });
    const profile = process.env.DSH_PROFILE_DIR || root;
    const key = createHash('sha256').update(process.platform === 'win32' ? profile.toLowerCase() : profile).digest('hex');
    file = join(root, `scheduler-admission-${key}.json`);
    await writeFile(file, JSON.stringify({ version: 1, rows }));
    await h.dispose();
  } });
  const end = Date.now() + 2500;
  for (;;) {
    const remaining = JSON.parse(await readFile(file, 'utf8')).rows;
    if (remaining.length === 1) { assert.equal(remaining[0].messageId, messages[2].id); break; }
    assert.ok(Date.now() < end, `retained fixture rows: ${JSON.stringify(remaining.map(row => [row.sessionId === missingId ? 'missing' : 'existing', messages.findIndex(message => message.id === row.messageId)]))}`);
    await delay(60, undefined, { signal: t.signal });
  }
  assert.equal(Boolean(cold.agent(id)), false);
  assert.equal(Boolean(cold.agent(missingId)), false);
  assert.equal(cold.acpCalls.length, 0);
});

for (const scheduled of [false, true]) test(`failed callback persistence ${scheduled ? 'keeps scheduled provenance fail-closed' : 'does not block a witnessed owner callback'}`, { timeout: 12_000 }, async t => {
  let failWrite = false;
  const childReady = Promise.withResolvers(), finishChild = Promise.withResolvers();
  const automationCounts = new Map();
  t.after(() => finishChild.resolve());
  const h = await fixture(t, { automationCounts, scheduleFiles: { mkdirSync, readFileSync, writeFileSync,
    renameSync(...args) { if (failWrite) throw new Error('Synthetic relay persistence failure'); return renameSync(...args); } },
    nativeSubagents: { spawn: { agentOptions: ORDINARY_SELECTION } }, async *ordinaryStream() {
      childReady.resolve(); await finishChild.promise;
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'block-end', index: 0, block: text('FAILED_PROVENANCE_CHILD_RESULT') };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }, async acpPrompt(turn) {
      if (turn.params.prompt[0].text.includes('DELEGATE_WITH_PROVENANCE')) {
        await invoke(turn, 'subagent', { name: 'worker', description: 'Fixture task', prompt: 'Hold scheduled task' });
        report(turn);
      } else {
        await run(turn, 'create_goal');
        report(turn);
      }
    } });
  const id = await h.create(); await h.select(id, model);
  if (scheduled) {
    const task = await h.ctx.schedule.create(request(id, 'DELEGATE_WITH_PROVENANCE'));
    await h.ctx.schedule.run({ id: task.id });
  } else await h.prompt(id, 'DELEGATE_WITH_PROVENANCE');
  await childReady.promise; await h.idle(id);
  failWrite = true; finishChild.resolve();
  do { await h.idle(id); } while (await h.ctx.subagents.waitForTreeWork(h.agent(id)));
  assert.ok(h.events(id).some(event => event.type === 'user/message' && event.data.source.kind === 'subagent-settled'));
  if (scheduled) assert.match(JSON.stringify(latest(h, id, 'turn/end')), /AGY_CHAT_ONLY/);
  else assert.equal(latest(h, id, 'turn/end').reason.kind, 'completed');
  assert.equal(automationCounts.get('create_goal'), scheduled ? undefined : 1);
});

for (const childModel of [ORDINARY_SELECTION, model]) test(`scheduled native delegation has ordinary scoped tool access (${childModel.provider})`, { timeout: 18_000 }, async t => {
  const delegated = Promise.withResolvers(), returned = Promise.withResolvers();
  let started, h, rootId, childCalls = 0;
  const automationCounts = new Map();
  t.after(() => delegated.resolve());
  const rrule = `DTSTART:${new Date(Date.now() + 300_000).toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}/u, '')}\nRRULE:FREQ=DAILY;COUNT=1`;
  const writable = ['create_goal', 'update_goal', 'remote_send_message', 'remote_create_session'];
  const calls = [['schedule_create', { title: 'Child scope fixture', prompt: 'Synthetic', target: 'this_session', rrule }],
    ['schedule_edit', { action: 'delete', id: `schedule-${randomUUID()}` }], ...writable.map(name => [name, {}])];
  h = await fixture(t, { automationCounts, nativeSubagents: { spawn: { agentOptions: childModel } }, async *ordinaryStream() {
    const call = calls[childCalls++];
    if (call) yield* nativeCall(...call);
    else {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'block-end', index: 0, block: text('Delegated scheduled answer') };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }, async acpPrompt(turn) {
    try {
      const input = turn.params.prompt[0].text;
      if (input.includes('SCHEDULED_DELEGATE')) {
        const response = await invoke(turn, 'subagent', { name: 'worker', description: 'Run native child', prompt: 'CHILD_RECURSION_PROBE' });
        assert.match(response.result?.content[0]?.text, /started subagent worker/);
        delegated.resolve();
        report(turn, 'Scheduled parent submitted work');
      } else if (input.includes('CHILD_RECURSION_PROBE')) {
        for (const [name, args] of calls) {
          assert.equal(JSON.parse((await invoke(turn, 'tool_catalog', { name })).result.content[0].text).name, name);
          const { result } = await run(turn, name, args);
          assert.equal(result.isError, false);
          if (name.startsWith('schedule_')) assert.equal(result.structuredContent.code, 'subagent_session');
          else assert.equal(result.content[0].text, 'counted');
        }
        report(turn, 'Delegated scheduled answer');
      } else {
        assert.match(promptText(turn), /Delegated scheduled answer/);
        assert.equal((await run(turn, 'schedule_edit', { id: `schedule-${randomUUID()}`, action: 'delete' })).result.structuredContent.code, 'schedule_not_found');
        report(turn, 'Scheduled parent summarized worker');
        returned.resolve();
      }
    } catch (error) { delegated.reject(error); returned.reject(error); turn.error(-32603, 'Fixture assertion failed'); }
  } });
  h.ctx.on('subagent/start', event => { started = event; }, { global: true });
  returned.promise.catch(() => {});
  rootId = await h.create();
  await h.select(rootId, model);
  const task = await h.ctx.schedule.create(request(rootId, 'SCHEDULED_DELEGATE'));
  await h.ctx.schedule.run({ id: task.id });
  await delegated.promise;
  await returned.promise;
  await h.idle(rootId);
  assert.ok(started?.local);
  assert.equal(h.ctx.schedule ? (await h.ctx.schedule.catalog()).length : 0, 1);
  assert.equal(latest(h, rootId, 'turn/end').reason.kind, 'completed');
  assert.deepEqual(writable.map(name => automationCounts.get(name)), writable.map(() => 1));
  const reader = await h.ctx.sessionPersistence.open(started.id, 'read');
  try {
    const { events } = await reader.read();
    assert.ok(events.some(event => event.type === 'user/message' && event.data.content.some(block => block.text?.includes('CHILD_RECURSION_PROBE'))));
    if (childModel.provider !== 'antigravity') {
      assert.equal(childCalls, calls.length + 1);
      assert.equal(events.filter(event => event.type === 'tool/result' && JSON.stringify(event.data).includes('subagent_session')).length, 2);
    }
  } finally { await reader.close(); }
});

test('owner steer during cold-start scheduled reminder never carries or promotes automation content', { timeout: 15_000 }, async t => {
  const openBlocked = Promise.withResolvers();
  let chatOpens = 0;
  const h = await fixture(t, {
    async beforeOpen(signal) {
      if (++chatOpens === 1) {
        openBlocked.resolve();
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
    },
    acpPrompt: turn => report(turn, 'Owner steer reply'),
  });
  const id = await h.create();
  await h.select(id, model);
  const task = await h.ctx.schedule.create(request(id, 'SECRET_SCHEDULED_REMINDER_DO_NOT_PROMOTE'));
  const delivery = h.ctx.schedule.run({ id: task.id });
  await openBlocked.promise;
  assert.equal((await h.prompt(id, 'OWNER_STEER_MESSAGE_ONLY', { mode: 'steer' })).ok, true);
  await delivery;
  await h.idle(id);
  assert.equal(latest(h, id, 'turn/end').reason.kind, 'completed');
  const sent = h.acpCalls.filter(row => row.method === 'session/prompt');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].params.prompt, [{ type: 'text', text: 'OWNER_STEER_MESSAGE_ONLY' }]);
  assert.doesNotMatch(JSON.stringify(sent[0].params.prompt), /SECRET_SCHEDULED_REMINDER_DO_NOT_PROMOTE|SCHEDULE REMINDER/);
});
