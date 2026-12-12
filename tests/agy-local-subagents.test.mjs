import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { apply as applyGoogle } from '../lib/agy-local-plugin.js';
import { apply as applyCodexTaste } from '../lib/codex-taste-host.js';
import { createTurnHost, ORDINARY_SELECTION } from './fixtures/agy-turn-host.mjs';

const GOOGLE = { provider: 'antigravity', model: 'gemini-3-flash' };
const NEON = { provider: 'antigravity', model: 'gemini-4-neon' };
const nativeTools = ['list_agents', 'send_message', 'subagent', 'wait_agent'];
const text = value => ({ type: 'text', text: value });
const contentText = blocks => blocks.filter(block => block.type === 'text').map(block => block.text).join('\n');
const ok = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const users = events => events.filter(event => event.type === 'user/message' && event.data.source.kind !== 'runtime-context').map(event => event.data);
const end = (h, id) => h.events(id).findLast(event => event.type === 'turn/end')?.data.reason;
const prompts = h => h.acpCalls.filter(call => call.method === 'session/prompt');

async function fixture(t, { acpPrompt, nativeSubagents, ordinaryStream, googleConfig, withCodexTaste = false, ...options }) {
  const opened = new Set(), bindings = new Map();
  const failures = [], started = [], ended = [];
  const h = await createTurnHost(t, {
    ...options, releasedReader: true, desktopRequests: true,
    withWorkingDirectory: true, withCompaction: true, withRetry: true,
    nativeSubagents, ordinaryStream,
    acpPrompt(turn) {
      // Fake ACP only emits protocol notifications from this callback. MCP still
      // crosses the real per-ACP HTTP listener with its in-memory capability.
      Promise.resolve().then(() => acpPrompt?.(turn)).catch(error => {
        failures.push(error);
        turn.error(-32603, 'synthetic ACP test assertion failed');
      });
    },
    async mountSubscription({ scope, root, makeSession }) {
      if (withCodexTaste) await applyCodexTaste(scope, { enabled: true, rootRole: 'main' });
      applyGoogle(scope, { agentsFile: join(root, 'unused-rules.md'), dataDir: join(root, 'agy-data'), mcp: [], ...googleConfig }, () => ({
        async open(signal, { cwd, officialId, mcpServers, onPermission } = {}) {
          const session = makeSession({ signal, cwd, mcpServers, onPermission });
          try { await session.open(officialId); }
          catch (error) { await session.close(); throw error; }
          const close = async () => { try { await session.close(); } finally { opened.delete(close); } };
          opened.add(close);
          return { id: session.id, get options() { return session.options; }, get capabilities() { return session.capabilities; },
            prepare: session.prepare, runTurn: session.runTurn, close };
        },
        readBinding: id => bindings.get(id),
        async writeBinding(id, row) { bindings.set(id, row); },
        async dispose() { await Promise.all([...opened].map(close => close())); },
      }));
    },
  });
  h.ctx.on('subagent/start', event => started.push(event), { global: true });
  h.ctx.on('subagent/end', event => ended.push(event), { global: true });
  function checkAcp() { if (failures.length) throw failures[0]; }
  async function settled(root) {
    const agent = h.agent(root);
    do { await agent.whenIdle(); } while (await h.ctx.subagents.waitForTreeWork(agent));
    checkAcp();
  }
  function bridge(turn) {
    const server = turn.mcpServers?.[0];
    assert.ok(server, 'active synthetic ACP received the real DSH bridge');
    assert.equal(new URL(server.url).hostname, '127.0.0.1');
    return async (method, params) => {
      const response = await fetch(server.url, { method: 'POST', signal: t.signal,
        headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
        body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }),
      });
      assert.equal(response.status, 200);
      return response.json();
    };
  }
  async function cleanup() {
    await h.dispose();
    assert.equal(opened.size, 0);
    const sessions = h.acpCalls.filter(call => call.method === 'session/close').map(call => call.params.sessionId);
    assert.ok(sessions.length > 1, 'catalog and chat were both closed');
    assert.ok(sessions.every(id => h.acpExits.includes(id)), 'all fake ACP transports were reaped');
  }
  return Object.assign(h, { started, ended, bridge, settled, cleanup });
}

async function call(rpc, name, args = {}) {
  const reply = await rpc('tools/call', { name, arguments: args });
  assert.equal(reply.result?.isError, false, JSON.stringify(reply));
  return contentText(reply.result.content);
}

async function listed(rpc) {
  const { result } = await rpc('tools/list');
  assert.ok(Array.isArray(result?.tools));
  assert.deepEqual(result.tools.slice(0, 2).map(tool => tool.name), ['tool_catalog', 'tool_call']);
  return result.tools.slice(2).map(tool => tool.name).sort();
}

async function* answer(value) {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text: value };
  yield { type: 'block-end', index: 0, block: text(value) };
  yield { type: 'finish', reason: { kind: 'stop' } };
}

async function* nativeCall(name, args) {
  const id = randomUUID(), json = JSON.stringify(args);
  yield { type: 'block-start', index: 0, blockType: 'tool-call' };
  yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: json };
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: json } };
  yield { type: 'finish', reason: { kind: 'tool-calls' } };
}

test('Gemini calls native subagent tools and receives the child relay and settled notice', { timeout: 12_000 }, async t => {
  const released = Promise.withResolvers();
  let id, childCalled = false, savedBridge, waited = false;
  t.after(() => released.resolve());
  const h = await fixture(t, {
    nativeSubagents: { spawn: { agentOptions: ORDINARY_SELECTION } },
    async *ordinaryStream(request) {
      assert.notEqual(request.sessionId, id, 'no fallback ordinary response for the owner');
      assert.ok(request.messages.some(message => message.role === 'user' && contentText(message.content).includes('native child assignment')));
      if (!childCalled) {
        childCalled = true;
        await released.promise;
        yield* nativeCall('send_message', { agent: 'lead', message: 'ordinary child relay' });
      } else yield* answer('ordinary child closing output');
    },
    async acpPrompt(turn) {
      const input = contentText(turn.params.prompt);
      if (!savedBridge) {
        assert.match(input, /Gemini owner request/);
        const rpc = savedBridge = h.bridge(turn);
        assert.deepEqual(await listed(rpc), nativeTools);
        const unavailable = await rpc('tools/call', { name: 'interrupt_agent', arguments: { agent: 'lead' } });
        assert.equal(unavailable.error?.code, -32602);
        assert.match(await call(rpc, 'list_agents'), /lead/);
        assert.match(await call(rpc, 'subagent', { name: 'worker', description: 'Run native fixture', prompt: 'native child assignment' }), /started subagent worker/);
        assert.match(await call(rpc, 'list_agents'), /worker/);
        const wait = call(rpc, 'wait_agent', { timeout_ms: 10_000 });
        released.resolve();
        assert.deepEqual(JSON.parse(await wait), { timedOut: false });
        waited = true;
        turn.update('Gemini dispatched native worker');
        turn.reply();
      } else {
        turn.update('Gemini received native response');
        turn.reply();
      }
    },
  });
  id = await h.create();
  ok(await h.select(id, GOOGLE));
  const requestId = randomUUID();
  ok(await h.prompt(id, 'Gemini owner request', { requestId }));
  try { await h.settled(id); }
  finally { released.resolve(); }
  assert.equal(waited, true, 'native wait wakes on agent relay without cancelling the active ACP step');
  assert.equal(h.acpCalls.filter(call => call.method === 'session/cancel').length, 0);
  assert.equal(h.started.length, 1);
  const [child] = h.started;
  assert.equal(child.parentSessionId, id);
  assert.equal(h.agent(child.id), undefined, 'native manager disposed the settled child');
  assert.deepEqual(h.ended.map(({ id, stopReason }) => ({ id, stopReason })), [{ id: child.id, stopReason: 'completed' }]);
  const owner = users(h.events(id));
  assert.deepEqual(owner[0].source, { kind: 'user', rpcId: requestId });
  assert.deepEqual(owner.filter(row => row.source.kind !== 'user').map(row => [row.source.kind, row.source.senderSessionId]), [
    ['agent-message', child.id], ['subagent-settled', child.id],
  ]);
  const delivered = prompts(h).map(call => contentText(call.params.prompt));
  assert.equal(delivered.filter(input => input.includes('ordinary child relay')).length, 1);
  assert.equal(delivered.filter(input => /Background subagent worker finished/.test(input)).length, 1);
  assert.equal(end(h, id).kind, 'completed');
  assert.equal((await savedBridge('tools/call', { name: 'list_agents' })).error?.code, -32602, 'inactive ACP capability cannot call tools');
  await h.cleanup();
  await assert.rejects(savedBridge('tools/list'), TypeError);
});

test('the local desktop carrier can start Gemini and a completed native child wakes the idle parent', { timeout: 12_000 }, async t => {
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const input = [];
  const h = await fixture(t, {
    nativeSubagents: { spawn: { agentOptions: ORDINARY_SELECTION } },
    async *ordinaryStream() {
      await release.promise;
      yield* answer('finished while the parent was idle');
    },
    async acpPrompt(turn) {
      input.push(contentText(turn.params.prompt));
      if (input.length === 1) {
        await call(h.bridge(turn), 'subagent', { name: 'worker', description: 'Background local fixture', prompt: 'Finish in the background.' });
      }
      turn.update('Gemini parent reply');
      turn.reply();
    },
  });
  const id = await h.create();
  ok(await h.select(id, GOOGLE));
  const request = content => ({ request: { sessionId: id, mode: 'queue', requestId: randomUUID(), content: [text(content)] } });
  ok(await h.localCarrierPost('session', 'prompt', request('local desktop message')));
  try {
    await h.idle(id);
    assert.equal(input.length, 1);
    assert.match(input[0], /local desktop message/);
    assert.equal(h.started.length, 1);
  } finally { release.resolve(); }
  await h.settled(id);
  assert.equal(input.length, 2);
  assert.match(input[1], /finished while the parent was idle/);
  assert.equal(end(h, id).kind, 'completed');
  ok(await h.localCarrierPost('session', 'prompt', request('remote authenticated owner message'), 'owner'));
  await h.idle(id);
  assert.equal(input.length, 3, 'an authenticated owner remote/carrier message can reach Gemini');
  await h.cleanup();
});

test('native ordinary parent can spawn, message, and resume a Gemini child', { timeout: 12_000 }, async t => {
  let id, delegated = false, continued = false;
  const h = await fixture(t, {
    nativeSubagents: { spawn: { agentOptions: GOOGLE } },
    async *ordinaryStream(request) {
      assert.equal(request.sessionId, id);
      const latestOwner = request.messages.findLast(message => message.role === 'user' && message.source.kind === 'user' && message.source.rpcId);
      if (!delegated) {
        delegated = true;
        assert.ok(request.tools.some(tool => tool.name === 'subagent'));
        yield* nativeCall('subagent', { name: 'gemworker', description: 'Run Gemini fixture', prompt: 'trusted native child prompt' });
      } else if (!continued && contentText(latestOwner?.content ?? []).includes('Continue the same native child')) {
        continued = true;
        yield* nativeCall('send_message', { agent: 'gemworker', message: 'continue this Gemini child' });
      } else yield* answer('Ordinary parent reviewed output');
    },
    async acpPrompt(turn) {
      const input = contentText(turn.params.prompt);
      const followup = input.includes('continue this Gemini child');
      assert.match(input, followup ? /Agent lead sent a message/ : /trusted native child prompt/);
      const rpc = h.bridge(turn);
      assert.deepEqual(await listed(rpc), nativeTools);
      assert.match(await call(rpc, 'list_agents'), /gemworker/);
      assert.match(await call(rpc, 'send_message', { agent: 'lead', message: followup ? 'Gemini child continued' : 'Gemini child relay' }), /message delivered to agent lead/);
      turn.update('Gemini child closing output');
      turn.reply();
    },
  });
  id = await h.create();
  ok(await h.prompt(id, 'Local owner authorizes native delegation'));
  await h.settled(id);
  assert.equal(h.started.length, 1, JSON.stringify(h.events(id).filter(row => ['tool/result', 'turn/end'].includes(row.type)), null, 2));
  const [child] = h.started;
  assert.equal(prompts(h).length, 1, 'only the Gemini child made an ACP inference request');
  assert.equal(h.started[0].parentSessionId, id);
  assert.deepEqual(h.ended.map(({ id, stopReason }) => ({ id, stopReason })), [{ id: child.id, stopReason: 'completed' }]);
  assert.equal(h.agent(child.id), undefined);
  const reader = await h.ctx.sessionPersistence.open(child.id, 'read');
  try {
    assert.equal(reader.header.origin, 'subagent');
    assert.equal(reader.header.parentSession, id);
    const persisted = await reader.read();
    assert.deepEqual(users(persisted.events)[0].source, h.ctx.get('sessionData')
      ? { kind: 'agent-message', form: 'relay', senderSessionId: id } : { kind: 'user' },
    'native manager child prompt lacks an owner principal or RPC ID');
  } finally { await reader.close(); }
  const parent = users(h.events(id));
  assert.ok(parent.some(row => row.source.kind === 'agent-message' && row.source.senderSessionId === child.id && contentText(row.content).includes('Gemini child relay')));
  assert.ok(parent.some(row => row.source.kind === 'subagent-settled' && row.source.senderSessionId === child.id && row.source.stopReason === 'completed'));

  ok(await h.prompt(id, 'Continue the same native child'));
  await h.settled(id);
  assert.equal(continued, true);
  assert.equal(h.started.length, 2, 'a native message resumes the settled child');
  assert.equal(h.started[1].id, child.id, 'cold resume preserves the durable DSH child identity');
  assert.notEqual(h.started[1].runId, child.runId);
  assert.equal(prompts(h).length, 2, 'exactly one ACP prompt for each child activation');
  assert.equal(prompts(h)[1].params.sessionId, prompts(h)[0].params.sessionId, 'cold resume loads the same ACP conversation');
  assert.equal(h.ended[1].stopReason, 'completed');
  assert.equal(h.agent(child.id), undefined);
  assert.ok(users(h.events(id)).some(row => row.source.kind === 'agent-message' && row.source.senderSessionId === child.id && contentText(row.content).includes('Gemini child continued')));
  await h.cleanup();
});

test('owner RPC resumes a settled child and its result wakes the idle Gemini parent', { timeout: 12_000 }, async t => {
  let h;
  h = await fixture(t, {
    nativeSubagents: { spawn: { agentOptions: ORDINARY_SELECTION } },
    async *ordinaryStream(request) {
      yield* answer(request.messages.some(message => contentText(message.content).includes('Owner follow-up'))
        ? 'Resumed child result' : 'Initial child result');
    },
    async acpPrompt(turn) {
      if (contentText(turn.params.prompt).startsWith('Create the child')) {
        assert.match(await call(h.bridge(turn), 'subagent', { name: 'worker', description: 'Synthetic worker', prompt: 'Initial child work' }), /started subagent/);
      }
      turn.update('Parent replied'); turn.reply();
    },
  });
  const id = await h.create(); ok(await h.select(id, GOOGLE));
  ok(await h.prompt(id, 'Create the child')); await h.settled(id);
  const child = h.started[0];
  assert.equal(h.agent(child.id), undefined);
  assert.equal(h.agent(id).status, 'idle');
  const count = prompts(h).length;
  ok(await h.post('subagents', 'prompt', { request: { childSessionId: child.id, requestId: randomUUID(),
    delivery: 'queue', content: [text('Owner follow-up')] } }));
  await h.settled(id);
  assert.equal(h.started[1]?.id, child.id);
  assert.notEqual(h.started[1]?.runId, child.runId);
  assert.equal(h.ended[1]?.stopReason, 'completed');
  assert.equal(prompts(h).length, count + 1);
  assert.ok(prompts(h).at(-1).params.prompt.some(block => block.text === 'Resumed child result'));
  assert.equal(end(h, id).kind, 'completed');
});

test('native local Google refuses automation and a granted nonowner while allowing authenticated owner remote prompts', { timeout: 12_000 }, async t => {
  const apis = {};
  const accepted = [];
  const h = await fixture(t, {
    nativeSubagents: {}, apis,
    acpPrompt(turn) {
      accepted.push(contentText(turn.params.prompt));
      turn.update('ok');
      turn.reply();
    },
  });
  const id = await h.create();
  ok(await h.select(id, GOOGLE));
  apis.guestSessionId = id;
  const guest = randomUUID(), remoteOwner = randomUUID();
  const request = (requestId, value) => ({ request: { sessionId: id, mode: 'queue', requestId, content: [text(value)] } });
  await h.invoke('session', 'prompt', request(guest, 'guest via valid per-session grant'), 'guest');
  await h.idle(id);
  assert.deepEqual(users(h.events(id)).at(-1)?.source, { kind: 'user', rpcId: guest, principal: { kind: 'fixture-guest' } });
  assert.equal(accepted.length, 0);
  // Native schedule dispatch calls agent.followup(createUserMessage(...)) with this exact attribution.
  h.agent(id).followup(createUserMessage({ content: [text('synthetic schedule')], source: { kind: 'schedule' } }));
  await h.settled(id);
  assert.deepEqual(users(h.events(id)).at(-1)?.source, { kind: 'schedule' });
  assert.equal(accepted.length, 0);
  assert.deepEqual(h.started, []);
  // Authenticated owner via Remote / DSH Go reaches Gemini normally.
  await h.invoke('session', 'prompt', request(remoteOwner, 'owner from remote DSH Go'), 'browser');
  await h.idle(id);
  assert.equal(accepted.length, 1);
  assert.match(accepted[0], /owner from remote DSH Go/);
  await h.cleanup();
});

test('failed subagent-settled appends read-only diagnostics to ACP prompt without mutating DSH session messages', { timeout: 12_000 }, async t => {
  const diagKey = Symbol.for('dsh-harness-enhanced.subagent-diagnostics');
  const seenChildIds = [];
  let mode = 'provide';
  let h;
  h = await fixture(t, {
    withRetry: false,
    nativeSubagents: { spawn: { agentOptions: ORDINARY_SELECTION } },
    async *ordinaryStream() {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH_REQUIRED', message: 'Synthetic child provider error' } } };
    },
    async acpPrompt(turn) {
      const input = contentText(turn.params.prompt);
      if (input.includes('Spawn failing worker')) {
        const name = input.includes('second') ? 'worker-two' : 'worker-one';
        assert.match(await call(h.bridge(turn), 'subagent', { name, description: 'Failing fixture', prompt: 'Trigger failure' }), /started subagent/);
        turn.update('Spawned');
      } else {
        turn.update('Handled settlement');
      }
      turn.reply();
    },
  });
  (h.ctx[Symbol.for('cordis.root')] ?? h.ctx.root)[diagKey] = {
    async resolveDiagnostic(childId) {
      seenChildIds.push(childId);
      if (mode === 'throw') throw new Error('diagnostic lookup failed');
      return `[Subagent error details] child=${childId} code=AUTH_REQUIRED ${'X'.repeat(1200)}`;
    },
  };
  const id = await h.create();
  ok(await h.select(id, GOOGLE));

  // Case 1: Symbol returns diagnostic text -> passes authorize(), delivered in ACP prompt, capped <= 1024 chars, session log untouched.
  ok(await h.prompt(id, 'Spawn failing worker first'));
  await h.settled(id);
  const child1 = h.started[0];
  assert.equal(h.ended[0]?.stopReason, 'error');
  assert.deepEqual(seenChildIds, [child1.id]);
  const settledPrompt1 = prompts(h).at(-1).params.prompt;
  const diagBlock = settledPrompt1.find(block => block.type === 'text' && block.text.startsWith('[Subagent error details]'));
  assert.ok(diagBlock, 'diagnostic text block appended to ACP prompt');
  assert.equal(diagBlock.text.length, 1024, 'diagnostic text is capped at 1024 chars');
  assert.match(diagBlock.text, new RegExp(`child=${child1.id} code=AUTH_REQUIRED`));
  const persistedSettled = users(h.events(id)).findLast(row => row.source.kind === 'subagent-settled');
  assert.doesNotMatch(contentText(persistedSettled.content), /\[Subagent error details\]/, 'durable DSH user/message stays unmodified');
  assert.equal(end(h, id).kind, 'completed');

  // Case 2: resolver throws -> silent ignore, normal settlement delivery unaffected.
  mode = 'throw';
  ok(await h.prompt(id, 'Spawn failing worker second'));
  await h.settled(id);
  const child2 = h.started[1];
  assert.equal(h.ended[1]?.stopReason, 'error');
  assert.deepEqual(seenChildIds, [child1.id, child2.id]);
  const settledPrompt2 = prompts(h).at(-1).params.prompt;
  assert.equal(settledPrompt2.some(block => block.type === 'text' && block.text.includes('[Subagent error details]')), false);
  assert.equal(end(h, id).kind, 'completed');
  await h.cleanup();
});

const neonAcpConfig = [
  { type: 'select', id: 'model', category: 'model', name: 'Model', currentValue: 'gemini-4-neon',
    options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'gemini-3-flash', name: 'Gemini 3 Flash' }] },
  { type: 'select', id: 'thought_level', category: 'thought_level', name: 'Thinking', currentValue: 'high',
    options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }] },
];

async function readChildTurnEnd(h, childId) {
  const reader = await h.ctx.sessionPersistence.open(childId, 'read');
  try {
    const { events } = await reader.read();
    return events.findLast(event => event.type === 'turn/end')?.data.reason;
  } finally { await reader.close(); }
}

for (const [label, source] of [
  ['plugin:harness-enhanced upgrade receipt', { kind: 'plugin:harness-enhanced' }],
  ['plugin:dsh-event-reminder reminder', { kind: 'plugin:dsh-event-reminder', form: 'reminder' }],
]) test(`ordinary Codex parent woken by ${label} resumes a settled Neon child and completes cleanly`, { timeout: 15_000 }, async t => {
  let id, delegated = false, continued = false;
  const h = await fixture(t, {
    withCodexTaste: true,
    acpConfig: neonAcpConfig,
    nativeSubagents: { spawn: { agentOptions: NEON } },
    async *ordinaryStream(request) {
      assert.equal(request.sessionId, id);
      const last = request.messages.findLast(message => message.source?.kind !== 'runtime-context');
      if (!delegated) {
        delegated = true;
        yield* nativeCall('subagent', { name: 'neonworker', description: 'Run Neon fixture', prompt: 'initial neon work' });
      } else if (!continued && last?.source?.kind === source.kind) {
        continued = true;
        yield* nativeCall('send_message', { agent: 'neonworker', message: 'resume neon after plugin wakeup' });
      } else yield* answer('Codex parent finished');
    },
    async acpPrompt(turn) {
      const input = contentText(turn.params.prompt);
      const followup = input.includes('resume neon after plugin wakeup');
      assert.match(input, followup ? /Agent lead sent a message/ : /initial neon work/);
      const rpc = h.bridge(turn);
      assert.match(await call(rpc, 'send_message', { agent: 'lead', message: followup ? 'Neon resumed ok' : 'Neon initial ok' }), /message delivered to agent lead/);
      turn.update(followup ? 'Neon resumed reply' : 'Neon initial reply');
      turn.reply();
    },
  });
  id = await h.create();
  ok(await h.prompt(id, 'Owner establishes Codex parent and dispatches Neon child'));
  await h.settled(id);
  assert.equal(h.started.length, 1);
  const [child] = h.started;
  assert.equal(prompts(h).length, 1);
  assert.equal(h.ended[0]?.stopReason, 'completed');
  assert.equal(h.agent(child.id), undefined);

  h.agent(id).followup(createUserMessage({ content: [text(`Plugin wakeup (${label})`)], source }));
  await h.settled(id);
  assert.equal(continued, true);
  assert.equal(h.started.length, 2, 'plugin wakeup resumed the settled Neon child');
  assert.equal(h.started[1].id, child.id);
  assert.equal(prompts(h).length, 2, 'resumed Neon child reached synthetic ACP');
  assert.equal(prompts(h)[1].params.sessionId, prompts(h)[0].params.sessionId, 'resumed Neon child kept its ACP session');
  assert.equal(h.ended[1]?.stopReason, 'completed', JSON.stringify(await readChildTurnEnd(h, child.id)));
  assert.ok(users(h.events(id)).some(row => row.source.kind === 'agent-message' && row.source.senderSessionId === child.id && contentText(row.content).includes('Neon resumed ok')));
  await h.cleanup();
});

test('allowPluginReminders off and hot-off block Neon continuation from Codex plugin wakeup without breaking Codex or owner chat', { timeout: 15_000 }, async t => {
  let id, enabled = false, step = 'init';
  const childLive = Promise.withResolvers();
  const h = await fixture(t, {
    withCodexTaste: true,
    acpConfig: neonAcpConfig,
    googleConfig: { allowPluginReminders: { get: () => enabled } },
    nativeSubagents: { spawn: { agentOptions: NEON } },
    async *ordinaryStream(request) {
      assert.equal(request.sessionId, id);
      const last = request.messages.findLast(message => message.source?.kind !== 'runtime-context');
      if (step === 'init' && last?.source?.kind === 'user') {
        step = 'done-init';
        yield* nativeCall('subagent', { name: 'neonworker', description: 'Initial Neon child', prompt: 'seed neon child' });
      } else if (step === 'disabled-plugin' && last?.source?.kind === 'plugin:harness-enhanced') {
        step = 'done-disabled-plugin';
        yield* nativeCall('send_message', { agent: 'neonworker', message: 'must not reach ACP when off' });
      } else if (step === 'hot-off-plugin' && last?.source?.kind === 'plugin:dsh-event-reminder') {
        step = 'done-hot-off-plugin';
        yield* nativeCall('send_message', { agent: 'neonworker', message: 'hold for hot disable' });
      } else if (step === 'owner-resume' && last?.source?.kind === 'user') {
        step = 'done-owner-resume';
        yield* nativeCall('send_message', { agent: 'neonworker', message: 'owner still works after off' });
      } else yield* answer('Codex turn completed');
    },
    async acpPrompt(turn) {
      const input = contentText(turn.params.prompt);
      if (input.includes('hold for hot disable')) {
        childLive.resolve(turn);
        return;
      }
      turn.update('Neon reply');
      turn.reply();
    },
  });
  id = await h.create();
  ok(await h.prompt(id, 'Owner seeds Neon child'));
  await h.settled(id);
  const [child] = h.started;
  assert.equal(prompts(h).length, 1);
  assert.equal(h.ended[0]?.stopReason, 'completed');

  // 1. Switch off before wakeup: Codex finishes, Neon child is rejected before ACP.
  step = 'disabled-plugin';
  h.agent(id).followup(createUserMessage({ content: [text('Receipt while disabled')], source: { kind: 'plugin:harness-enhanced' } }));
  await h.settled(id);
  assert.equal(end(h, id).kind, 'completed');
  assert.equal(prompts(h).length, 1, 'disabled allowPluginReminders blocked Neon before ACP');
  assert.equal((await readChildTurnEnd(h, child.id))?.error?.code, 'AGY_CHAT_ONLY');

  // 2. Switch on, then hot-disable while Neon child is streaming -> child tool guard & MCP bridge block it and ACP is aborted.
  enabled = true;
  h.ctx.emit('subscriptions-enhanced/schedule-config');
  step = 'hot-off-plugin';
  h.agent(id).followup(createUserMessage({ content: [text('Reminder for hot off')], source: { kind: 'plugin:dsh-event-reminder', form: 'reminder' } }));
  const liveTurn = await childLive.promise;
  enabled = false;
  assert.match(h.ctx.tools.checkGuards({ agent: h.agent(child.id), name: 'list_agents' })?.reason ?? '', /Antigravity 本机插件事件唤醒已关闭/u);
  const blockedChildTool = await h.bridge(liveTurn)('tools/call', { name: 'list_agents', arguments: {} });
  assert.equal(blockedChildTool.error?.code, -32602, JSON.stringify(blockedChildTool));
  h.ctx.emit('subscriptions-enhanced/schedule-config');
  await h.settled(id);
  assert.ok(h.acpExits.includes(liveTurn.sessionId), 'hot disable terminated the active plugin-origin Neon child');
  assert.equal((await readChildTurnEnd(h, child.id))?.error?.code, 'AGY_CHAT_ONLY');

  // 3. Owner prompt still resumes the same Neon child even with allowPluginReminders off.
  step = 'owner-resume';
  ok(await h.prompt(id, 'Owner resumes Neon while plugin reminders stay off'));
  await h.settled(id);
  assert.equal(prompts(h).length, 3);
  assert.equal(h.ended.at(-1)?.stopReason, 'completed');
  await h.cleanup();
});

test('ordinary Codex parent woken by native schedule or /goal resumes Neon child and respects switches', { timeout: 18_000 }, async t => {
  let id, scheduleOn = true, goalOn = true, mode = 'init';
  const h = await fixture(t, {
    withCodexTaste: true,
    withSchedule: true,
    withGoal: true,
    acpConfig: neonAcpConfig,
    googleConfig: { allowScheduledTasks: { get: () => scheduleOn }, allowGoalContinuation: { get: () => goalOn } },
    nativeSubagents: { spawn: { agentOptions: NEON } },
    async *ordinaryStream(request) {
      assert.equal(request.sessionId, id);
      const last = request.messages.findLast(message => message.source?.kind !== 'runtime-context');
      if (mode === 'init' && last?.source?.kind === 'user') {
        mode = 'idle';
        yield* nativeCall('subagent', { name: 'neonworker', description: 'Seed Neon child', prompt: 'seed neon' });
      } else if (mode === 'schedule' && last?.source?.kind === 'schedule') {
        mode = 'idle';
        yield* nativeCall('send_message', { agent: 'neonworker', message: 'scheduled Codex resume' });
      } else if (mode === 'goal' && last?.source?.kind === 'goal') {
        mode = 'idle';
        yield* nativeCall('send_message', { agent: 'neonworker', message: 'goal Codex resume' });
      } else yield* answer('Codex done');
    },
    async acpPrompt(turn) {
      turn.update('Neon ack');
      turn.reply();
    },
  });
  id = await h.create();
  ok(await h.prompt(id, 'Seed Neon child'));
  await h.settled(id);
  const [child] = h.started;
  assert.equal(prompts(h).length, 1);

  // Native Scheduler on -> allowed.
  const task1 = await h.ctx.schedule.create({ title: 'Codex schedule on', prompt: 'Run scheduled resume',
    target: { kind: 'session', sessionId: id }, timing: { kind: 'after', after_seconds: 300 } });
  mode = 'schedule';
  await h.ctx.schedule.run({ id: task1.id });
  await h.settled(id);
  assert.equal(prompts(h).length, 2, 'native Scheduler on Codex parent resumed Neon');
  assert.equal(h.ended.at(-1)?.stopReason, 'completed');

  // Native Scheduler off -> Codex still runs, Neon blocked with AGY_CHAT_ONLY.
  scheduleOn = false;
  h.ctx.emit('subscriptions-enhanced/schedule-config');
  const task2 = await h.ctx.schedule.create({ title: 'Codex schedule off', prompt: 'Blocked scheduled resume',
    target: { kind: 'session', sessionId: id }, timing: { kind: 'after', after_seconds: 300 } });
  mode = 'schedule';
  await h.ctx.schedule.run({ id: task2.id });
  await h.settled(id);
  assert.equal(end(h, id).kind, 'completed');
  assert.equal(prompts(h).length, 2);
  assert.equal((await readChildTurnEnd(h, child.id))?.error?.code, 'AGY_CHAT_ONLY');

  const waitGoalRound = (targetRound) => {
    const done = Promise.withResolvers();
    const off = h.ctx.on('goal/changed', ({ agent, change }) => {
      if (agent.id === id && change.goal?.roundsStarted === targetRound) { off(); done.resolve(); }
    }, { global: true });
    return done.promise;
  };

  // Native /goal on -> allowed.
  mode = 'goal';
  const goal1Done = waitGoalRound(1);
  const g1 = h.ctx.goals.create(h.agent(id), { objective: 'Codex goal resume', maxGoalRounds: 1 });
  await goal1Done;
  await h.settled(id);
  assert.equal(prompts(h).length, 3, 'native /goal on Codex parent resumed Neon');
  assert.equal(h.ended.at(-1)?.stopReason, 'completed');
  assert.equal(h.ctx.goals.get(h.agent(id)).roundsStarted, 1);
  h.ctx.goals.clear(h.agent(id), h.ctx.goals.get(h.agent(id)));

  // Native /goal off -> Codex's own goal still advances without disarm, Neon blocked with AGY_CHAT_ONLY.
  goalOn = false;
  h.ctx.emit('subscriptions-enhanced/schedule-config');
  mode = 'goal';
  const goal2Done = waitGoalRound(1);
  h.ctx.goals.create(h.agent(id), { objective: 'Codex goal stays alive when AGY goal off', maxGoalRounds: 1 });
  await goal2Done;
  await h.settled(id);
  assert.equal(h.ctx.goals.get(h.agent(id)).roundsStarted, 1, 'Codex goal was not disarmed by AGY switch');
  assert.equal(prompts(h).length, 3);
  assert.equal((await readChildTurnEnd(h, child.id))?.error?.code, 'AGY_CHAT_ONLY');
  await h.cleanup();
});

test('untrusted sources, tampered plugin followups, blank/scheduler-only roots, and subagent plugin wakeups are rejected', { timeout: 20_000 }, async t => {
  let action, blankId, schedOnlyId, ownerId, workerId;
  const holdOwner = Promise.withResolvers(), ownerEntered = Promise.withResolvers();
  const workerLive = Promise.withResolvers();
  t.after(() => holdOwner.resolve());
  const h = await fixture(t, {
    withCodexTaste: true,
    withSchedule: true,
    acpConfig: neonAcpConfig,
    nativeSubagents: { runtime: { maxDepth: 2 }, spawn: { agentOptions: NEON } },
    async *ordinaryStream(request) {
      const last = request.messages.findLast(message => message.source?.kind !== 'runtime-context');
      if (request.sessionId === blankId && last?.source?.kind === 'plugin:harness-enhanced') {
        yield* nativeCall('subagent', { name: 'blankchild', description: 'Denied blank root child', prompt: 'SHOULD_NOT_RUN' });
        return;
      }
      if (request.sessionId === schedOnlyId && last?.source?.kind === 'plugin:harness-enhanced') {
        yield* nativeCall('subagent', { name: 'schedchild', description: 'Denied scheduler-only child', prompt: 'SHOULD_NOT_RUN' });
        return;
      }
      if (request.sessionId === ownerId && action === 'seed' && last?.source?.kind === 'user') {
        action = 'idle';
        yield* nativeCall('subagent', { name: 'neonworker', description: 'Seed Neon child', prompt: 'seed neon' });
        return;
      }
      if (request.sessionId === ownerId && action === 'spawn-codex-child' && last?.source?.kind === 'user') {
        action = 'idle';
        yield* nativeCall('subagent', { name: 'codexchild', description: 'Child boundary test', prompt: 'child boundary ready' });
        return;
      }
      if (request.sessionId === ownerId && action === 'hold-owner' && last?.source?.kind === 'user') {
        ownerEntered.resolve();
        await holdOwner.promise;
        yield* answer('Owner held done');
        return;
      }
      if (request.sessionId === ownerId && action === 'resume-neon' && last?.role !== 'tool') {
        action = 'idle';
        yield* nativeCall('send_message', { agent: 'neonworker', message: 'untrusted resume attempt' });
        return;
      }
      if (request.sessionId === workerId && last?.source?.kind === 'plugin:harness-enhanced') {
        yield* nativeCall('send_message', { agent: 'neonworker', message: 'subagent plugin boundary violation' });
        return;
      }
      yield* answer('Ordinary reply');
    },
    async acpPrompt(turn) {
      if (contentText(turn.params.prompt).includes('child boundary ready')) {
        workerLive.resolve(turn);
        return;
      }
      turn.update('Neon reply');
      turn.reply();
    },
  });

  // 1. Blank Codex root without owner interaction cannot delegate to Neon from plugin wakeup.
  blankId = await h.create();
  h.agent(blankId).followup(createUserMessage({ content: [text('Blank root wakeup')], source: { kind: 'plugin:harness-enhanced' } }));
  await h.settled(blankId);
  assert.equal(prompts(h).length, 0);
  const blankChild = h.started.find(row => row.parentSessionId === blankId);
  assert.ok(blankChild);
  assert.equal((await readChildTurnEnd(h, blankChild.id))?.error?.code, 'AGY_CHAT_ONLY');

  // 2. Scheduler-only Codex root (no owner interaction) cannot delegate to Neon from plugin wakeup.
  schedOnlyId = await h.create();
  const schedTask = await h.ctx.schedule.create({ title: 'No owner root', prompt: 'Run on blank Codex',
    target: { kind: 'session', sessionId: schedOnlyId }, timing: { kind: 'after', after_seconds: 300 } });
  await h.ctx.schedule.run({ id: schedTask.id });
  await h.settled(schedOnlyId);
  h.agent(schedOnlyId).followup(createUserMessage({ content: [text('Scheduler-only plugin wakeup')], source: { kind: 'plugin:harness-enhanced' } }));
  await h.settled(schedOnlyId);
  assert.equal(prompts(h).length, 0);
  const schedChild = h.started.find(row => row.parentSessionId === schedOnlyId);
  assert.ok(schedChild);
  assert.equal((await readChildTurnEnd(h, schedChild.id))?.error?.code, 'AGY_CHAT_ONLY');

  // 3. Owner-established Codex root + settled Neon child.
  ownerId = await h.create();
  action = 'seed';
  ok(await h.prompt(ownerId, 'Owner seeds Neon'));
  await h.settled(ownerId);
  const neonChild = h.started.find(row => row.parentSessionId === ownerId);
  assert.ok(neonChild);
  assert.equal(prompts(h).length, 1);

  const untrustedCases = [
    { kind: 'webhook' },
    { kind: 'schedule' },
    { kind: 'goal' },
    { kind: 'plugin:dsh-subscriptions-enhanced', form: 'instructions' },
    { kind: 'plugin:harness-enhanced', principal: { kind: 'guest' } },
  ];
  for (const source of untrustedCases) {
    action = 'resume-neon';
    h.agent(ownerId).followup(createUserMessage({ content: [text(`Untrusted ${source.kind}`)], source }));
    await h.settled(ownerId);
    assert.equal(prompts(h).length, 1, `untrusted source ${JSON.stringify(source)} must not reach ACP`);
    assert.equal((await readChildTurnEnd(h, neonChild.id))?.error?.code, 'AGY_CHAT_ONLY');
  }

  // Steer (non-next-turn) plugin reminder is rejected.
  action = 'resume-neon';
  h.agent(ownerId).steer(createUserMessage({ content: [text('Steered plugin wakeup')], source: { kind: 'plugin:harness-enhanced' } }));
  await h.settled(ownerId);
  assert.equal(prompts(h).length, 1);
  assert.equal((await readChildTurnEnd(h, neonChild.id))?.error?.code, 'AGY_CHAT_ONLY');

  // Mixed ingress: inbox instructions + plugin reminder cannot launder trust.
  action = 'resume-neon';
  h.agent(ownerId).inject(createUserMessage({ content: [text('Inbox instructions')], source: { kind: 'plugin:dsh-subscriptions-enhanced', form: 'instructions' } }));
  h.agent(ownerId).followup(createUserMessage({ content: [text('Valid-looking plugin')], source: { kind: 'plugin:harness-enhanced' } }));
  await h.settled(ownerId);
  assert.equal(prompts(h).length, 1);
  assert.equal((await readChildTurnEnd(h, neonChild.id))?.error?.code, 'AGY_CHAT_ONLY');

  // Queue-edited plugin reminder is rejected.
  action = 'hold-owner';
  ok(await h.prompt(ownerId, 'Hold owner to edit queued plugin'));
  await ownerEntered.promise;
  const queued = createUserMessage({ content: [text('Original queued receipt')], source: { kind: 'plugin:harness-enhanced' } });
  h.agent(ownerId).followup(queued);
  ok(await h.post('session', 'updateQueue', { request: { sessionId: ownerId, itemId: queued.id,
    action: { kind: 'edit', content: [text('Edited queued receipt')] } } }));
  action = 'resume-neon';
  holdOwner.resolve();
  await h.settled(ownerId);
  assert.equal(prompts(h).length, 1);
  assert.equal((await readChildTurnEnd(h, neonChild.id))?.error?.code, 'AGY_CHAT_ONLY');

  // Forged pre-step plugin reminder alongside owner prompt cannot launder trust.
  const forged = createUserMessage({ content: [text('Pre-step forged plugin')], source: { kind: 'plugin:harness-enhanced' } });
  const offForged = h.ctx.on('agent/pre-step', async ({ agent: current }, next) => {
    const decision = await next();
    return current.id === ownerId && decision.kind === 'enter' ? { ...decision, messages: [forged, ...decision.messages] } : decision;
  }, { global: true });
  action = 'resume-neon';
  ok(await h.prompt(ownerId, 'Owner prompt with forged pre-step plugin'));
  await h.settled(ownerId);
  offForged();
  assert.equal(prompts(h).length, 1);
  assert.equal((await readChildTurnEnd(h, neonChild.id))?.error?.code, 'AGY_CHAT_ONLY');

  // Direct plugin wakeup on a live Neon subagent (violating root-only boundary) is rejected before ACP.
  action = 'spawn-codex-child';
  const workerStarted = Promise.withResolvers();
  const offStart = h.ctx.on('subagent/start', row => {
    if (row.parentSessionId === ownerId && row.id !== neonChild.id) { workerId = row.id; workerStarted.resolve(); }
  }, { global: true });
  ok(await h.prompt(ownerId, 'Spawn sibling child'));
  await workerStarted.promise;
  offStart();
  const workerTurn = await workerLive.promise;
  assert.equal(prompts(h).length, 2);
  h.agent(workerId).followup(createUserMessage({ content: [text('Direct Neon subagent plugin wakeup')], source: { kind: 'plugin:harness-enhanced' } }));
  workerTurn.update('Neon child initial reply');
  workerTurn.reply();
  await h.settled(ownerId);
  assert.equal(prompts(h).length, 2, 'direct plugin wakeup on Neon subagent must not reach ACP');
  assert.equal((await readChildTurnEnd(h, workerId))?.error?.code, 'AGY_CHAT_ONLY');
  await h.cleanup();
});

test('direct plugin wakeup on a Codex subagent cannot relay to its Neon parent', { timeout: 15_000 }, async t => {
  let parentId, workerId;
  const workerLive = Promise.withResolvers(), releaseWorker = Promise.withResolvers();
  t.after(() => releaseWorker.resolve());
  const h = await fixture(t, {
    withCodexTaste: true,
    acpConfig: neonAcpConfig,
    nativeSubagents: { spawn: { agentOptions: ORDINARY_SELECTION } },
    async *ordinaryStream(request) {
      const last = request.messages.findLast(message => message.source?.kind !== 'runtime-context');
      if (last?.role === 'user' && contentText(last.content).includes('hold live codex child')) {
        workerId = request.sessionId;
        workerLive.resolve();
        await releaseWorker.promise;
        yield* answer('Codex child initial done');
        return;
      }
      if (last?.source?.kind === 'plugin:harness-enhanced') {
        yield* nativeCall('send_message', { agent: 'lead', message: 'subagent plugin relay must be denied' });
        return;
      }
      yield* answer('Codex child done');
    },
    async acpPrompt(turn) {
      if (contentText(turn.params.prompt).includes('Spawn Codex worker')) {
        assert.match(await call(h.bridge(turn), 'subagent', { name: 'codexworker', description: 'Live Codex child', prompt: 'hold live codex child' }), /started subagent/);
      }
      turn.update('Neon parent reply');
      turn.reply();
    },
  });
  parentId = await h.create();
  ok(await h.select(parentId, NEON));
  ok(await h.prompt(parentId, 'Spawn Codex worker'));
  await workerLive.promise;
  await h.idle(parentId);
  assert.equal(prompts(h).length, 1);
  // Queue a plugin followup directly onto the subagent while live, then let it finish its initial step.
  h.agent(workerId).followup(createUserMessage({ content: [text('Direct plugin on Codex subagent')], source: { kind: 'plugin:harness-enhanced' } }));
  releaseWorker.resolve();
  await h.settled(parentId);
  // The Codex subagent's plugin-origin relay must be denied before reaching the Neon parent's ACP.
  assert.equal(prompts(h).some(row => contentText(row.params.prompt).includes('subagent plugin relay must be denied')), false);
  assert.equal(end(h, parentId)?.error?.code, 'AGY_CHAT_ONLY');
  await h.cleanup();
});

for (const mode of ['plugin', 'schedule', 'goal']) test(`hot-disabling ${mode} switch leaves Codex parent ordinary tools working while still blocking Neon child`, { timeout: 18_000 }, async t => {
  let id, phase = 'seed', ordinaryCalls = 0, ordinaryResult;
  const switches = { plugin: true, schedule: true, goal: true };
  const turnEntered = Promise.withResolvers(), releaseTurn = Promise.withResolvers();
  t.after(() => releaseTurn.resolve());
  const h = await fixture(t, {
    withCodexTaste: true,
    withSchedule: mode === 'schedule',
    withGoal: mode === 'goal',
    acpConfig: neonAcpConfig,
    googleConfig: {
      allowPluginReminders: { get: () => switches.plugin },
      allowScheduledTasks: { get: () => switches.schedule },
      allowGoalContinuation: { get: () => switches.goal },
    },
    nativeSubagents: { spawn: { agentOptions: NEON } },
    async mountTools({ ctx }) {
      ctx.tools.register({
        name: 'codex_ordinary_tool',
        description: 'Ordinary synthetic tool on Codex parent',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: { schema: { type: 'string' }, render: (_args, value) => [text(value)] },
        execute: () => { ordinaryCalls++; return 'CODEX_ORDINARY_OK'; },
      });
    },
    async *ordinaryStream(request) {
      assert.equal(request.sessionId, id);
      const last = request.messages.findLast(message => message.source?.kind !== 'runtime-context');
      if (phase === 'seed' && last?.source?.kind === 'user') {
        phase = 'wait-wakeup';
        yield* nativeCall('subagent', { name: 'neonworker', description: 'Seed Neon child', prompt: 'seed neon' });
        return;
      }
      const wakeupKind = mode === 'plugin' ? 'plugin:harness-enhanced' : mode;
      if (phase === 'wakeup' && last?.source?.kind === wakeupKind) {
        phase = 'after-ordinary-tool';
        turnEntered.resolve();
        await releaseTurn.promise;
        yield* nativeCall('codex_ordinary_tool', {});
        return;
      }
      if (phase === 'after-ordinary-tool' && last?.role === 'tool') {
        phase = 'done';
        ordinaryResult = contentText(last.content);
        yield* nativeCall('send_message', { agent: 'neonworker', message: 'blocked after hot off' });
        return;
      }
      yield* answer('Codex finished cleanly');
    },
    async acpPrompt(turn) {
      turn.update('Neon reply');
      turn.reply();
    },
  });
  id = await h.create();
  // Start the session on Neon first, then switch to Codex to prove the guard
  // uses this step's actual modelSelection rather than any initial model.
  ok(await h.select(id, NEON));
  ok(await h.select(id, ORDINARY_SELECTION));
  ok(await h.prompt(id, 'Owner establishes Codex root and seeds Neon child'));
  await h.settled(id);
  const [child] = h.started;
  assert.equal(prompts(h).length, 1);
  assert.equal(h.ended[0]?.stopReason, 'completed');

  phase = 'wakeup';
  if (mode === 'plugin') {
    h.agent(id).followup(createUserMessage({ content: [text('Upgrade receipt wakeup')], source: { kind: 'plugin:harness-enhanced' } }));
  } else if (mode === 'schedule') {
    const task = await h.ctx.schedule.create({ title: 'Codex hot-off guard check', prompt: 'Run scheduled turn',
      target: { kind: 'session', sessionId: id }, timing: { kind: 'after', after_seconds: 300 } });
    await h.ctx.schedule.run({ id: task.id });
  } else {
    h.ctx.goals.create(h.agent(id), { objective: 'Codex hot-off guard check', maxGoalRounds: 1 });
  }
  await turnEntered.promise;
  // Hot-disable this switch mid-turn on Codex before it calls its ordinary tool and send_message.
  switches[mode] = false;
  h.ctx.emit('subscriptions-enhanced/schedule-config');
  releaseTurn.resolve();
  await h.settled(id);

  assert.equal(ordinaryCalls, 1, `Codex ordinary tool must still execute when ${mode} switch is hot-disabled`);
  assert.equal(ordinaryResult, 'CODEX_ORDINARY_OK');
  assert.equal(end(h, id).kind, 'completed');
  assert.equal(prompts(h).length, 1, `Neon child must still be blocked before ACP when ${mode} switch is hot-disabled`);
  assert.equal((await readChildTurnEnd(h, child.id))?.error?.code, 'AGY_CHAT_ONLY');
  await h.cleanup();
});
