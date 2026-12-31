import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { AGY_API, AGY_METHOD } from '../lib/agy-ingress.js';
import { apply as applyGoogle } from '../lib/agy-local-plugin.js';
import { createTurnHost, ORDINARY_SELECTION } from './fixtures/agy-turn-host.mjs';

const GOOGLE = { provider: 'antigravity', model: 'gemini-3-flash' };
const text = value => ({ type: 'text', text: value });
const contentText = blocks => blocks.filter(block => block.type === 'text').map(block => block.text).join('\n');
const ok = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const prompts = h => h.acpCalls.filter(call => call.method === 'session/prompt');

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

function makeRpc(t, server) {
  return async (method, params) => {
    const response = await fetch(server.url, {
      method: 'POST', signal: t.signal,
      headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
}

async function createInstalledFixture(t, {
  acpPrompt, nativeSubagents, ordinaryStream, localPermissions, apis = {},
  workspaceState, onLogout,
} = {}) {
  const opened = new Set(), bindings = new Map(), diagLines = [];
  const started = [], ended = [], failures = [], chatOpens = [];
  let googleHost;
  const h = await createTurnHost(t, {
    releasedReader: true, desktopRequests: true,
    withWorkingDirectory: true, withCompaction: true, withRetry: true,
    nativeSubagents, ordinaryStream, localPermissions, apis,
    acpPrompt(turn) {
      Promise.resolve().then(() => acpPrompt?.(turn)).catch(error => {
        failures.push(error);
        turn.error(-32603, 'synthetic ACP test assertion failed');
      });
    },
    async mountSubscription({ scope, root, makeSession }) {
      const origDebug = scope.logger?.debug?.bind(scope.logger);
      if (scope.logger) {
        scope.logger.debug = (...args) => {
          if (typeof args[0] === 'string' && args[0].startsWith('agy-cache-diag ')) {
            diagLines.push(JSON.parse(args[0].slice('agy-cache-diag '.length)));
          }
          origDebug?.(...args);
        };
      }
      googleHost = applyGoogle(scope, { agentsFile: join(root, 'unused-rules.md'), dataDir: join(root, 'agy-data'), mcp: [] }, () => ({
        async open(signal, options = {}) {
          const { cwd, officialId, mcpServers, onPermission, onBackgroundUpdate, onBackgroundPermission, onDisconnect, id } = options;
          const session = makeSession({ signal, cwd, mcpServers, onPermission, onBackgroundUpdate, onBackgroundPermission, onDisconnect });
          try { await session.open(officialId); }
          catch (error) { await session.close(); throw error; }
          const close = async () => { try { await session.close(); } finally { opened.delete(close); } };
          opened.add(close);
          if (id) chatOpens.push({ id, officialId, sessionId: session.id, mcpServers });
          return {
            id: session.id,
            get options() { return session.options; },
            get capabilities() { return session.capabilities; },
            workspaceFingerprint: workspaceState?.stamp,
            workspaceContentFingerprint: workspaceState?.content,
            prepare: session.prepare,
            runTurn: session.runTurn,
            cancelBackground: session.cancelBackground,
            close,
          };
        },
        workspaceFingerprint: () => workspaceState?.stamp,
        workspaceContentFingerprint: () => workspaceState?.content,
        readBinding: id => bindings.get(id),
        async writeBinding(id, row) { bindings.set(id, row); },
        logout: onLogout ?? (async () => {}),
        async dispose() { await Promise.all([...opened].map(close => close())); },
      }));
    },
  });
  h.ctx.on('subagent/start', event => started.push(event), { global: true });
  h.ctx.on('subagent/end', event => ended.push(event), { global: true });
  async function settled(rootId) {
    const agent = h.agent(rootId);
    do { await agent.whenIdle(); } while (h.ctx.subagents && await h.ctx.subagents.waitForTreeWork(agent));
    if (failures.length) throw failures[0];
  }
  return Object.assign(h, { opened, bindings, diagLines, started, ended, chatOpens, settled, get googleHost() { return googleHost; } });
}

test('P0 installed: AgentLoop persists exact cumulative replayState.response.agyUsage while keeping native usage window-bounded', { timeout: 12_000 }, async t => {
  let savedTurn;
  const h = await createInstalledFixture(t, {
    acpPrompt(turn) {
      savedTurn = turn;
      turn.delta({ sessionUpdate: 'usage_update', used: 345_000, size: 1_000_000 });
      turn.update('Multi-loop answer');
      turn.reply('end_turn', {
        usage: { inputTokens: 1_000_000, cachedReadTokens: 650_000, cachedWriteTokens: 0, outputTokens: 10_000, totalTokens: 1_660_000 },
      });
    },
  });
  const id = await h.create();
  ok(await h.select(id, GOOGLE));
  ok(await h.prompt(id, 'Compute exact usage'));
  await h.idle(id);

  const assistants = h.events(id).filter(ev => ev.type === 'assistant/message');
  assert.equal(assistants.length, 1);
  const { usage, message } = assistants[0].data;
  assert.equal(usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens, 345_000);
  assert.equal(usage.outputTokens, 10_000);
  assert.equal(usage.totalTokens, 355_000);
  assert.equal('blocks' in (message.source.replayState ?? {}), false);
  assert.deepEqual(message.source.replayState?.response?.agyUsage, {
    v: 1,
    kind: 'reported',
    inputTokens: 1_000_000,
    outputTokens: 10_000,
    cacheReadTokens: 650_000,
    cacheWriteTokens: 0,
    totalTokens: 1_660_000,
    totalConsistency: 'exact',
    contextUsed: 345_000,
    contextSize: 1_000_000,
  });

  // Trigger a background wave with usage_update only -> must persist kind: 'context-only'.
  const bgDone = new Promise(resolve => {
    const off = h.ctx.on('session/event', (session, ev) => {
      if (session.id === id && ev.type === 'assistant/message' && h.events(id).filter(row => row.type === 'assistant/message').length >= 2) {
        off();
        resolve();
      }
    }, { global: true });
  });
  savedTurn.delta({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Background update' } });
  savedTurn.delta({ sessionUpdate: 'usage_update', used: 350_000, size: 1_000_000 });
  await bgDone;
  await h.idle(id);
  const afterBg = h.events(id).filter(ev => ev.type === 'assistant/message');
  assert.equal(afterBg.length, 2, 'background wave must settle into a second assistant/message');
  assert.deepEqual(afterBg[1].data.message.source.replayState?.response?.agyUsage, {
    v: 1, kind: 'context-only', contextUsed: 350_000, contextSize: 1_000_000,
  });
  await h.dispose();
});

test('P1a+P2b installed: completed subagent parks for 10m, warm-reclaims with zero new spawn/resume on same MCP port, and rejects stale slow MCP request', { timeout: 15_000 }, async t => {
  const realSetTimeout = globalThis.setTimeout;
  const idleTimers = [];
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 10 * 60_000 || ms === 60 * 60_000) idleTimers.push({ ms, fn });
    return realSetTimeout(fn, ms, ...args);
  });

  let rootId, delegated = false, continued = false, thirdRun = false, firstServer, secondServer;
  const h = await createInstalledFixture(t, {
    nativeSubagents: { spawn: { agentOptions: GOOGLE } },
    async *ordinaryStream(request) {
      assert.equal(request.sessionId, rootId);
      const latestOwner = request.messages.findLast(message => message.role === 'user' && message.source.kind === 'user' && message.source.rpcId);
      const ownerBody = contentText(latestOwner?.content ?? []);
      if (!delegated) {
        delegated = true;
        yield* nativeCall('subagent', { name: 'gemworker', description: 'Warm test child', prompt: 'run 1 prompt' });
      } else if (!continued && ownerBody.includes('Continue child')) {
        continued = true;
        yield* nativeCall('send_message', { agent: 'gemworker', message: 'run 2 prompt' });
      } else if (!thirdRun && ownerBody.includes('Third run with slow request')) {
        thirdRun = true;
        yield* nativeCall('send_message', { agent: 'gemworker', message: 'run 3 prompt' });
      } else {
        yield* answer('Parent acknowledged');
      }
    },
    async acpPrompt(turn) {
      const input = contentText(turn.params.prompt);
      const server = turn.mcpServers?.[0];
      assert.ok(server);
      const rpc = makeRpc(t, server);
      if (input.includes('run 1 prompt')) {
        firstServer = server;
        const reply = await rpc('tools/call', { name: 'send_message', arguments: { agent: 'lead', message: 'child run 1' } });
        assert.equal(reply.result?.isError, false);
        turn.update('Run 1 done');
        turn.reply();
      } else if (input.includes('run 2 prompt')) {
        secondServer = server;
        const reply = await rpc('tools/call', { name: 'send_message', arguments: { agent: 'lead', message: 'child run 2' } });
        assert.equal(reply.result?.isError, false);
        turn.update('Run 2 done');
        turn.reply();
      } else {
        turn.update('Run 3 done');
        turn.reply();
      }
    },
  });

  rootId = await h.create();
  ok(await h.prompt(rootId, 'Start child'));
  await h.settled(rootId);

  const child = h.started[0];
  assert.equal(h.ended[0].stopReason, 'completed');
  assert.equal(h.agent(child.id), undefined, 'DSH disposed the subagent handle');
  assert.equal(h.chatOpens.length, 1, 'child opened exactly once');
  assert.equal(h.opened.size, 1, 'parked subagent ACP stays alive after clean subagent/end');
  assert.ok(idleTimers.some(entry => entry.ms === 10 * 60_000), 'parked subagent armed 10m idle timer');
  assert.ok(h.diagLines.some(row => row.event === 'park' && row.outcome === 'parked'));

  // Immediate MCP call while parked must fail closed.
  const parkedRpc = await makeRpc(t, firstServer)('tools/call', { name: 'list_agents', arguments: {} });
  assert.equal(parkedRpc.error?.code, -32602);

  // Follow-up message to the same subagent MUST warm-reclaim with 0 new spawn and 0 resume!
  ok(await h.prompt(rootId, 'Continue child'));
  await h.settled(rootId);

  assert.equal(continued, true);
  assert.equal(h.chatOpens.length, 1, 'warm reclaim did NOT spawn a second ACP process');
  assert.equal(h.acpCalls.filter(call => call.method === 'session/resume' || call.method === 'session/load').length, 0, 'warm reclaim did NOT call session/resume or session/load');
  assert.equal(prompts(h).length, 2);
  assert.equal(prompts(h)[1].params.sessionId, prompts(h)[0].params.sessionId);
  assert.equal(secondServer.url, firstServer.url, 'warm reclaim kept the same MCP loopback port');
  assert.ok(h.diagLines.some(row => row.event === 'open' && row.openMode === 'reuse-parked'));

  // A slow HTTP request whose headers arrive WHILE PARKED causes totalInFlight > 0, so
  // Turn 3 MUST fail-closed evict the parked bridge (closing the stale connection) and reopen cleanly.
  const parsedUrl = new URL(firstServer.url);
  const slowTerminated = Promise.withResolvers();
  const slowReq = http.request({
    hostname: parsedUrl.hostname, port: parsedUrl.port, path: parsedUrl.pathname, method: 'POST',
    headers: Object.fromEntries(firstServer.headers.map(({ name, value }) => [name, value])),
  }, res => {
    const parts = [];
    res.on('data', chunk => parts.push(chunk));
    res.on('end', () => slowTerminated.resolve({ status: res.statusCode, body: Buffer.concat(parts).toString('utf8') }));
    res.on('error', err => slowTerminated.resolve({ error: err.code }));
  });
  slowReq.on('error', err => slowTerminated.resolve({ error: err.code }));
  slowReq.write(' ');
  await new Promise(resolve => realSetTimeout(resolve, 40));

  ok(await h.prompt(rootId, 'Third run with slow request'));
  await h.settled(rootId);
  const slowOutcome = await slowTerminated.promise;
  assert.ok(slowOutcome.error || slowOutcome.body?.includes('-32602'), `stale slow request must be terminated or rejected: ${JSON.stringify(slowOutcome)}`);
  assert.equal(h.chatOpens.length, 2, 'in-flight slow HTTP request caused fail-closed eviction & reopen');
  assert.ok(h.diagLines.some(row => row.event === 'close' && row.closeReason === 'park-reclaim-rejected'));

  // Firing the latest 10m idle timer evicts & closes the parked subagent cleanly.
  const latestSubTimer = idleTimers.findLast(entry => entry.ms === 10 * 60_000);
  latestSubTimer.fn();
  await new Promise(resolve => realSetTimeout(resolve, 100));
  assert.equal(h.opened.size, 0, '10m idle timeout closed parked subagent ACP');
  assert.ok(h.diagLines.some(row => row.event === 'close' && row.closeReason === 'idle-timeout-parked'));

  await h.dispose();
});

test('Parking safety installed: unsolicited parked background permission/update, archive, stop, and logout all evict parked subagents', { timeout: 15_000 }, async t => {
  let rootId, savedTurn, permReply = Promise.withResolvers(), spawnCount = 0, resumeCount = 0;
  const h = await createInstalledFixture(t, {
    nativeSubagents: { spawn: { agentOptions: GOOGLE } },
    apis: {
      onPermissionReply(id, result) {
        if (id === 'parked-perm') permReply.resolve(result);
      },
    },
    async *ordinaryStream(request) {
      const latestOwner = request.messages.findLast(message => message.role === 'user' && message.source.kind === 'user' && message.source.rpcId);
      const body = contentText(latestOwner?.content ?? []);
      if (spawnCount === 0 && body.includes('Spawn child')) {
        spawnCount++;
        yield* nativeCall('subagent', { name: 'worker1', description: 'Worker 1', prompt: 'work 1' });
      } else if (body.startsWith('Resume child ') && Number(body.slice('Resume child '.length)) > resumeCount) {
        resumeCount = Number(body.slice('Resume child '.length));
        yield* nativeCall('send_message', { agent: 'worker1', message: `work ${resumeCount + 1}` });
      } else {
        yield* answer('done');
      }
    },
    acpPrompt(turn) {
      savedTurn = turn;
      turn.update('ok');
      turn.reply();
    },
  });

  rootId = await h.create();
  ok(await h.prompt(rootId, 'Spawn child'));
  await h.settled(rootId);
  assert.equal(h.opened.size, 1);

  // 1. Parked background permission request -> rejected with cancelled AND evicts parked process!
  savedTurn.ask('parked-perm', { toolCallId: 'bg-1', kind: 'edit', title: 'unexpected edit' });
  const outcome = await permReply.promise;
  assert.deepEqual(outcome, { outcome: { outcome: 'cancelled' } });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(h.opened.size, 0, 'parked subagent evicted after unsolicited permission');
  assert.ok(h.diagLines.some(row => row.event === 'close' && row.closeReason === 'parked-background-permission'));

  // Next follow-up MUST reopen via session/resume or session/load with the same officialId (openCount increases to 2).
  const firstOfficialId = h.chatOpens[0].sessionId;
  ok(await h.prompt(rootId, 'Resume child 1'));
  await h.settled(rootId);
  assert.equal(h.chatOpens.length, 2, 'evicted child reopened cleanly via resume');
  assert.equal(h.acpCalls.filter(call => call.method === 'session/resume' || call.method === 'session/load').at(-1)?.params?.sessionId, firstOfficialId);
  assert.ok(h.diagLines.some(row => row.event === 'open' && row.openMode === 'resume'));
  assert.equal(h.opened.size, 1, 'child parked again after clean second run');

  // 1b. Parked unsolicited background update (non-metadata) -> immediately evicts parked process!
  savedTurn.delta({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'autonomous drift' } });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(h.opened.size, 0, 'parked subagent evicted after unsolicited background update');
  assert.ok(h.diagLines.some(row => row.event === 'close' && row.closeReason === 'parked-background-update'));

  // Re-park for archive / stop / logout checks.
  ok(await h.prompt(rootId, 'Resume child 2'));
  await h.settled(rootId);
  assert.equal(h.chatOpens.length, 3);
  assert.equal(h.opened.size, 1);

  // 2. workspace/session-archived on parent/root immediately evicts parked subagent!
  await h.ctx.parallel('workspace/session-archived', { sessionId: rootId });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(h.opened.size, 0, 'parent archive evicted parked subagent');
  assert.ok(h.diagLines.some(row => row.event === 'close' && row.closeReason === 'ancestor-archived'));

  // 3. Resume again, park again, then verify workspace/session-stop evicts it!
  ok(await h.prompt(rootId, 'Resume child 3'));
  await h.settled(rootId);
  assert.equal(h.opened.size, 1);
  const stop = id => h.ctx.parallel('workspace/session-stop', h.ctx.workspaceRegistry.deleteSession
    ? { sessionIds: ['unrelated', id] } : { sessionId: id });
  await stop('another-session');
  assert.equal(h.opened.size, 1, 'unrelated stops leave the parked child usable');
  await stop(rootId);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(h.opened.size, 0, 'parent stop evicted parked subagent');
  assert.ok(h.diagLines.some(row => row.event === 'close' && row.closeReason === 'ancestor-stop'));

  // 4. Resume again, park again, then verify logout() via loopback API closes parked subagent cleanly!
  ok(await h.prompt(rootId, 'Resume child 4'));
  await h.settled(rootId);
  assert.equal(h.opened.size, 1);
  const logoutRes = await h.requestPost(AGY_API, JSON.stringify({
    type: 'client-request', rpcId: randomUUID(), method: AGY_METHOD, payload: { action: 'logout' },
  }), { who: 'browser' });
  assert.equal(logoutRes.status, 200);
  const logoutBody = await logoutRes.json();
  assert.equal(logoutBody.result?.ok, true, JSON.stringify(logoutBody));
  assert.equal(h.opened.size, 0, 'logout closed parked subagent cleanly');

  await h.dispose();
});

test('P1b+P2a installed: content-digest reuse avoids rebuild on stamp churn, full mode ignores writable-root churn, and diagnostics leak zero secrets', { timeout: 15_000 }, async t => {
  const workspaceState = { stamp: 'stamp-1', content: 'digest-A' };
  const realSetTimeout = globalThis.setTimeout;
  const mainDelays = [];
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 60 * 60_000) mainDelays.push(ms);
    return realSetTimeout(fn, ms, ...args);
  });

  const extraRoots = [];
  const h = await createInstalledFixture(t, {
    workspaceState,
    localPermissions: {
      mode: 'danger-full-access',
      approval: 'never',
      additionalWritableRoots: extraRoots,
    },
    acpPrompt(turn) {
      turn.delta({ sessionUpdate: 'usage_update', used: 50_000, size: 1_000_000 });
      turn.update('Stable answer');
      turn.reply('end_turn', { usage: { inputTokens: 10_000, cachedReadTokens: 40_000, outputTokens: 200, totalTokens: 50_200 } });
    },
  });

  const id = await h.create();
  ok(await h.select(id, GOOGLE));
  ok(await h.prompt(id, 'Turn 1'));
  await h.idle(id);
  assert.equal(h.chatOpens.length, 1);
  assert.ok(mainDelays.includes(60 * 60_000), 'main session armed 60m idle timer');

  // Same content digest, new mtime stamp -> MUST reuse live ACP process!
  workspaceState.stamp = 'stamp-2';
  ok(await h.prompt(id, 'Turn 2 after mtime touch'));
  await h.idle(id);
  assert.equal(h.chatOpens.length, 1, 'same content digest reused live ACP process');

  // In full mode, changing additionalWritableRoots with same cwd -> MUST reuse live ACP process!
  extraRoots.push(join(h.cwd, 'extra-folder'));
  h.agent(id).session.append('workspace-root/change', { workspaceRoot: h.cwd });
  await new Promise(resolve => realSetTimeout(resolve, 20));
  ok(await h.prompt(id, 'Turn 3 after full-mode root change'));
  await h.idle(id);
  assert.equal(h.chatOpens.length, 1, 'full-mode workspaceRoot/additionalWritableRoots change reused live ACP process');

  // Real content edit -> MUST rebuild ACP process and log changedFields: ['workspace']!
  workspaceState.stamp = 'stamp-3';
  workspaceState.content = 'digest-B';
  ok(await h.prompt(id, 'Turn 4 after real rule edit'));
  await h.idle(id);
  assert.equal(h.chatOpens.length, 2, 'real workspace content edit rebuilt ACP process');
  assert.ok(h.diagLines.some(row => row.event === 'open' && Array.isArray(row.changedFields) && row.changedFields.includes('workspace')));

  // Verify P2a diagnostics strictly avoid leaking session IDs, paths, or fingerprints.
  const rawDiag = JSON.stringify(h.diagLines);
  assert.ok(h.diagLines.length >= 4);
  assert.equal(rawDiag.includes(id), false, 'diagnostics must not contain raw sessionId');
  assert.equal(rawDiag.includes(h.cwd), false, 'diagnostics must not contain raw cwd');
  assert.equal(rawDiag.includes('stamp-1'), false, 'diagnostics must not contain raw workspaceFingerprint');
  assert.equal(rawDiag.includes('digest-A'), false, 'diagnostics must not contain raw content digest');

  await h.dispose();
});

test('P1b+Parking safety installed: restricted workspace-write still rebuilds on writable-root change, failed subagent never parks, and HMR unload closes parked subagents', { timeout: 15_000 }, async t => {
  // Part 1: workspace-write MUST rebuild when additionalWritableRoots changes.
  const extraRoots = [];
  const hRestricted = await createInstalledFixture(t, {
    localPermissions: {
      mode: 'workspace-write',
      approval: 'never',
      additionalWritableRoots: extraRoots,
    },
    acpPrompt(turn) { turn.update('ok'); turn.reply(); },
  });
  const mainId = await hRestricted.create();
  ok(await hRestricted.select(mainId, GOOGLE));
  ok(await hRestricted.prompt(mainId, 'Restricted turn 1'));
  await hRestricted.idle(mainId);
  assert.equal(hRestricted.chatOpens.length, 1);

  extraRoots.push(join(hRestricted.cwd, 'extra-restricted'));
  hRestricted.agent(mainId).session.append('workspace-root/change', { workspaceRoot: hRestricted.cwd });
  await new Promise(resolve => setTimeout(resolve, 30));
  ok(await hRestricted.prompt(mainId, 'Restricted turn 2'));
  await hRestricted.idle(mainId);
  assert.equal(hRestricted.chatOpens.length, 2, 'restricted workspace-write MUST rebuild on additionalWritableRoots change');
  await hRestricted.dispose();

  // Part 2: failed subagent refuses to park (closes immediately), while completed subagent closes cleanly on HMR unload.
  let rootId, spawnIndex = 0, pluginFiber;
  const opened = new Set(), bindings = new Map(), started = [], ended = [];
  const h = await createTurnHost(t, {
    releasedReader: true, desktopRequests: true,
    withWorkingDirectory: true, withCompaction: true, withRetry: true,
    nativeSubagents: { spawn: { agentOptions: GOOGLE } },
    async *ordinaryStream(request) {
      const latestOwner = request.messages.findLast(m => m.role === 'user' && m.source.kind === 'user' && m.source.rpcId);
      const body = contentText(latestOwner?.content ?? []);
      if (spawnIndex === 0 && body.includes('Fail child')) {
        spawnIndex = 1;
        yield* nativeCall('subagent', { name: 'failer', description: 'Failing child', prompt: 'fail now' });
      } else if (spawnIndex === 1 && body.includes('Good child')) {
        spawnIndex = 2;
        yield* nativeCall('subagent', { name: 'gooder', description: 'Healthy child', prompt: 'succeed now' });
      } else {
        yield* answer('Parent done');
      }
    },
    acpPrompt(turn) {
      const input = contentText(turn.params.prompt);
      if (input.includes('fail now')) {
        turn.error(-32603, 'synthetic child error');
      } else {
        turn.update('Healthy reply');
        turn.reply();
      }
    },
    async mountSubscription({ scope, root, makeSession }) {
      pluginFiber = scope.plugin({
        name: 'hmr-test-agy',
        apply(subScope) {
          applyGoogle(subScope, { agentsFile: join(root, 'u.md'), dataDir: join(root, 'agy'), mcp: [] }, () => ({
            async open(signal, options = {}) {
              const s = makeSession({ signal, cwd: options.cwd, mcpServers: options.mcpServers, onPermission: options.onPermission,
                onBackgroundUpdate: options.onBackgroundUpdate, onBackgroundPermission: options.onBackgroundPermission, onDisconnect: options.onDisconnect });
              try { await s.open(options.officialId); } catch (err) { await s.close(); throw err; }
              const close = async () => { try { await s.close(); } finally { opened.delete(close); } };
              opened.add(close);
              return { id: s.id, get options() { return s.options; }, get capabilities() { return s.capabilities; }, prepare: s.prepare, runTurn: s.runTurn, close };
            },
            readBinding: id => bindings.get(id),
            async writeBinding(id, row) { bindings.set(id, row); },
            async dispose() { await Promise.all([...opened].map(close => close())); },
          }));
        },
      });
      await pluginFiber.await();
    },
  });
  h.ctx.on('subagent/start', ev => started.push(ev), { global: true });
  h.ctx.on('subagent/end', ev => ended.push(ev), { global: true });
  async function waitTree(id) {
    const a = h.agent(id);
    do { await a.whenIdle(); } while (await h.ctx.subagents.waitForTreeWork(a));
  }
  rootId = await h.create();
  ok(await h.prompt(rootId, 'Fail child'));
  await waitTree(rootId);
  assert.equal(ended[0]?.stopReason, 'error');
  assert.equal(opened.size, 0, 'failed subagent MUST NOT park');

  ok(await h.prompt(rootId, 'Good child'));
  await waitTree(rootId);
  assert.equal(ended[1]?.stopReason, 'completed');
  assert.equal(opened.size, 1, 'completed subagent is parked before HMR unload');

  // Simulate HMR plugin unload -> parked subagent MUST close cleanly!
  await pluginFiber.dispose();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(opened.size, 0, 'HMR unload closed parked subagent ACP cleanly');
  await h.dispose();
});

test('Astra review regressions installed: missing diskBinding fails cold, mid-prompt full root change marks dirty, login blocks concurrent stream and closes parked, claiming rejects dirty peer, and LRU caps at 16', { timeout: 25_000 }, async t => {
  let rootId, spawnDone = false, resumeCount = 0, batchCount = 0;
  const authGate = Promise.withResolvers();
  const authStarted = Promise.withResolvers();
  const extraRoots = [];
  let midPromptTrigger = false;
  let prepareHook;
  const opened = new Set(), bindings = new Map(), chatOpens = [], diagLines = [];
  const h = await createTurnHost(t, {
    releasedReader: true, desktopRequests: true,
    withWorkingDirectory: true, withCompaction: true, withRetry: true,
    localPermissions: { mode: 'danger-full-access', approval: 'never', additionalWritableRoots: extraRoots },
    nativeSubagents: { spawn: { agentOptions: GOOGLE } },
    async *ordinaryStream(request) {
      const latestOwner = request.messages.findLast(m => m.role === 'user' && m.source.kind === 'user' && m.source.rpcId);
      const body = contentText(latestOwner?.content ?? []);
      if (!spawnDone && body.includes('Spawn sub')) {
        spawnDone = true;
        yield* nativeCall('subagent', { name: 'sub1', description: 'Sub 1', prompt: 'sub prompt 1' });
      } else if (body.startsWith('Msg sub ') && Number(body.slice('Msg sub '.length)) > resumeCount) {
        resumeCount = Number(body.slice('Msg sub '.length));
        yield* nativeCall('send_message', { agent: 'sub1', message: `sub prompt ${resumeCount + 1}` });
      } else if (body.startsWith('Spawn batch ') && Number(body.slice('Spawn batch '.length)) > batchCount) {
        batchCount = Number(body.slice('Spawn batch '.length));
        yield* nativeCall('subagent', { name: `lru-${batchCount}`, description: `LRU ${batchCount}`, prompt: `lru prompt ${batchCount}` });
      } else {
        yield* answer('ok');
      }
    },
    acpPrompt(turn) {
      if (midPromptTrigger) {
        midPromptTrigger = false;
        extraRoots.push(join(h.cwd, 'mid-prompt-extra'));
        const activeChild = h.agent(h.started[0].id);
        activeChild?.session.append('workspace-root/change', { workspaceRoot: h.cwd });
      }
      turn.update('reply');
      turn.reply();
    },
    async mountSubscription({ scope, root, makeSession }) {
      const origDebug = scope.logger?.debug?.bind(scope.logger);
      if (scope.logger) {
        scope.logger.debug = (...args) => {
          if (typeof args[0] === 'string' && args[0].startsWith('agy-cache-diag ')) {
            diagLines.push(JSON.parse(args[0].slice('agy-cache-diag '.length)));
          }
          origDebug?.(...args);
        };
      }
      applyGoogle(scope, { agentsFile: join(root, 'u.md'), dataDir: join(root, 'agy'), mcp: [] }, () => ({
        async open(signal, options = {}) {
          const s = makeSession({ signal, cwd: options.cwd, mcpServers: options.mcpServers, onPermission: options.onPermission,
            onBackgroundUpdate: options.onBackgroundUpdate, onBackgroundPermission: options.onBackgroundPermission, onDisconnect: options.onDisconnect });
          try { await s.open(options.officialId); } catch (err) { await s.close(); throw err; }
          const close = async () => { try { await s.close(); } finally { opened.delete(close); } };
          opened.add(close);
          if (options.id) chatOpens.push({ id: options.id, officialId: options.officialId, sessionId: s.id, options });
          return {
            id: s.id,
            get options() { return s.options; },
            get capabilities() { return s.capabilities; },
            async prepare(selection, sig) {
              await prepareHook?.(options);
              return s.prepare(selection, sig);
            },
            runTurn: s.runTurn,
            cancelBackground: s.cancelBackground,
            close,
          };
        },
        readBinding: id => bindings.get(id),
        async writeBinding(id, row) { bindings.set(id, row); },
        async authenticate() {
          authStarted.resolve();
          await authGate.promise;
        },
        async dispose() { await Promise.all([...opened].map(close => close())); },
      }));
    },
  });
  const started = [], ended = [];
  h.ctx.on('subagent/start', ev => started.push(ev), { global: true });
  h.ctx.on('subagent/end', ev => ended.push(ev), { global: true });
  h.started = started;
  const waitTree = async id => {
    const a = h.agent(id);
    do { await a.whenIdle(); } while (await h.ctx.subagents.waitForTreeWork(a));
  };
  rootId = await h.create();
  ok(await h.prompt(rootId, 'Spawn sub'));
  await waitTree(rootId);
  assert.equal(ended[0]?.stopReason, 'completed');
  assert.equal(opened.size, 1);

  // 1. Missing/corrupt diskBinding MUST fail closed (close parked ACP and reopen cold, NOT reuse-parked)!
  const opensBeforeMissing = chatOpens.length;
  bindings.delete(started[0].id);
  ok(await h.prompt(rootId, 'Msg sub 1'));
  await waitTree(rootId);
  assert.equal(ended[1]?.stopReason, 'completed');
  assert.equal(chatOpens.length, opensBeforeMissing + 1, 'missing diskBinding forced cold reopen instead of warm reuse');
  assert.ok(diagLines.some(row => row.event === 'close' && row.closeReason === 'park-binding-mismatch'));

  // 2. Mid-prompt workspace-root/change marks dirty so child does NOT park (closes on dispose) and forces reopen next turn!
  midPromptTrigger = true;
  ok(await h.prompt(rootId, 'Msg sub 2'));
  await waitTree(rootId);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(ended[2]?.stopReason, 'completed');
  assert.equal(opened.size, 0, 'mid-prompt root change prevented parking');
  const opensBeforeDirty = chatOpens.length;
  ok(await h.prompt(rootId, 'Msg sub 3'));
  await waitTree(rootId);
  assert.equal(chatOpens.length, opensBeforeDirty + 1, 'dirty route reopened cleanly');
  assert.equal(opened.size, 1);

  // 3. Claiming-phase unsolicited background update during prepare cancels & evicts dirty peer!
  let prepareTriggered = false;
  prepareHook = async openOpts => {
    if (!prepareTriggered && openOpts?.id === started[0].id) {
      prepareTriggered = true;
      openOpts.onBackgroundUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'stale drift during prepare' } });
    }
  };
  ok(await h.prompt(rootId, 'Msg sub 4'));
  await waitTree(rootId);
  prepareHook = undefined;
  assert.equal(prepareTriggered, true);
  assert.equal(ended.at(-1)?.stopReason, 'error', 'unsolicited background update during claiming must fail closed instead of dispatching');
  assert.equal(opened.size, 0, 'invalidated claiming peer was closed and evicted');

  // 4. Re-park cleanly, then verify login() closes parked subagent and blocks concurrent streams!
  ok(await h.prompt(rootId, 'Msg sub 5'));
  await waitTree(rootId);
  assert.equal(ended.at(-1)?.stopReason, 'completed');
  assert.equal(opened.size, 1);
  const loginPromise = h.requestPost(AGY_API, JSON.stringify({
    type: 'client-request', rpcId: randomUUID(), method: AGY_METHOD, payload: { action: 'login' },
  }), { who: 'browser' });
  await authStarted.promise;
  assert.equal(opened.size, 0, 'login closed parked subagent before authenticate');
  ok(await h.prompt(rootId, 'Msg sub 6'));
  await waitTree(rootId);
  assert.equal(ended.at(-1)?.stopReason, 'error', 'authBusy blocked concurrent stream during login');
  authGate.resolve();
  const loginRes = await loginPromise;
  assert.equal(loginRes.status, 200);
  const loginJson = await loginRes.json();
  assert.equal(loginJson.result?.ok, true, JSON.stringify(loginJson));

  // 5. Verify LRU cap = 16: park 17 distinct subagents -> exactly 16 remain parked and 1st is evicted!
  for (let i = 1; i <= 17; i++) {
    ok(await h.prompt(rootId, `Spawn batch ${i}`));
    await waitTree(rootId);
  }
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(opened.size, 16, 'LRU cap strictly keeps at most 16 parked subagents');
  assert.ok(diagLines.some(row => row.event === 'close' && row.closeReason === 'park-lru-evicted'));

  await h.dispose();
});

test('V8 closure isolation installed: parked subagent does not retain disposed first-turn Agent via persistent ACP hooks', { timeout: 15_000, skip: typeof globalThis.gc !== 'function' && 'Run with --expose-gc to verify WeakRef GC' }, async () => {
  const { mountLocalGoogle } = await import('../lib/agy-local-host.js');
  const { markAgentLoopRequest } = await import('@deepseek-ai/dsh-llm');
  const listeners = new Map();
  const root = {
    fiber: { state: 2 },
    on(name, fn) {
      let set = listeners.get(name);
      if (!set) listeners.set(name, set = new Set());
      set.add(fn);
      return () => set.delete(fn);
    },
    emit(name, ...args) { for (const fn of [...(listeners.get(name) ?? [])]) fn(...args); },
    effect(fn) { return fn?.() ?? (() => {}); },
  };
  let registeredAdapter;
  const services = new Map([
    ['agents', {
      map: new Map(),
      get(id) { return this.map.get(id); },
      turnBoundaryOf() { return { openTurnStartSeq: 0, lastStepStartSeq: 0, lastTurn: 1 }; },
    }],
    ['sandboxPolicy', { resolve: () => ({ mode: 'workspace-write', workspaceRoot: process.cwd(), additionalWritableRoots: [] }) }],
    ['approval', { overrideOf: () => 'never', config: { policy: 'never' } }],
    ['workingDirectory', { get: () => process.cwd() }],
  ]);
  const ctx = {
    root, fiber: root.fiber,
    logger: { warn() {}, debug() {}, info() {} },
    llm: { registerAdapter(_p, a) { registeredAdapter = a; return () => {}; } },
    get: k => services.get(k),
    on: (n, fn) => root.on(n, fn),
    emit: (n, ...a) => root.emit(n, ...a),
    effect: fn => fn?.() ?? (() => {}),
  };
  const savedHooks = [], closedChats = [];
  const bindings = new Map();
  const runtime = {
    async open(_sig, opts = {}) {
      if (opts.id) savedHooks.push({
        captureFileLease: opts.captureFileLease,
        checkFileAccess: opts.checkFileAccess,
        onBackgroundUpdate: opts.onBackgroundUpdate,
        onBackgroundPermission: opts.onBackgroundPermission,
        onDisconnect: opts.onDisconnect,
        onPermission: opts.onPermission,
      });
      return {
        id: 'official-gc-1',
        options: { model: { currentValue: 'gemini-3-flash', options: [{ value: 'gemini-3-flash', name: 'Flash' }] } },
        capabilities: { promptCapabilities: { image: false } },
        async prepare() { return this.options; },
        async runTurn(_p, { onDispatch, onDelta, onTerminal }) {
          onDispatch?.();
          onDelta?.('ok');
          onTerminal?.();
          return { status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 10, cachedReadTokens: 0, outputTokens: 2 } };
        },
        async close() { if (opts.id) closedChats.push(opts.id); },
      };
    },
    readBinding: id => bindings.get(id),
    async writeBinding(id, row) { bindings.set(id, row); },
    async dispose() {},
  };
  const host = mountLocalGoogle(ctx, {}, runtime, () => true);
  await host.inspect(true);
  services.get('agents').map.set('root-gc', { id: 'root-gc', session: { id: 'root-gc', header: { origin: 'user', createdAt: 1 } } });

  async function runAndParkChild() {
    const session = {
      id: 'child-gc',
      header: { origin: 'subagent', parentSession: 'root-gc', createdAt: 100, cwd: process.cwd() },
      eventAt: () => ({ type: 'step/start', seq: 0, data: { turn: 1, step: 1 } }),
      snapshotEvents: () => [
        { type: 'step/start', seq: 0, data: { turn: 1, step: 1 } },
        { type: 'user/message', seq: 1, surfaceOp: 'append', data: { id: 'm1', source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: 'hi' }] } },
      ],
    };
    const child = {
      id: 'child-gc',
      session,
      ctx: { get: k => services.get(k), on: () => () => {} },
      model: { current: () => ({ provider: 'antigravity', model: 'gemini-3-flash' }) },
      inbox: { nextStep: [], nextTurn: [], remove() {} },
    };
    const weakAgent = new WeakRef(child);
    const weakSession = new WeakRef(session);
    services.get('agents').map.set('child-gc', child);
    root.emit('subagent/start', { id: 'child-gc', runId: 'run-gc-1', parentSessionId: 'root-gc', local: true });
    const req = markAgentLoopRequest({ provider: 'antigravity', model: 'gemini-3-flash', sessionId: 'child-gc', messages: [] });
    for await (const _chunk of registeredAdapter.stream(req)) {}
    root.emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    services.get('agents').map.delete('child-gc');
    root.emit('agent/disposed', { agent: child });
    root.emit('session/disposed', session);
    root.emit('subagent/end', { id: 'child-gc', runId: 'run-gc-1', parentSessionId: 'root-gc', local: true, stopReason: 'completed' });
    return { weakAgent, weakSession };
  }

  const { weakAgent, weakSession } = await runAndParkChild();
  assert.equal(savedHooks.length, 1, 'all 6 persistent ACP hooks remain strongly retained on the parked session');
  for (let i = 0; i < 10; i++) {
    await new Promise(resolve => setImmediate(resolve));
    globalThis.gc();
  }
  assert.equal(weakAgent.deref(), undefined, 'disposed first-turn Agent must be GCed while ACP session stays parked');
  assert.equal(weakSession.deref(), undefined, 'disposed first-turn Session must be GCed while ACP session stays parked');
  assert.deepEqual(closedChats, []);
  root.emit('workspace/session-stop', { sessionId: 'root-gc' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(closedChats, ['child-gc'], 'legacy single-session stop still evicts the parked child');

  // Also prove real installAgyLineage + missing subagent/end never retains disposed child Agent!
  const { installAgyLineage } = await import('../lib/agy-local-lineage.js');
  const lineageCtx = {
    ...ctx,
    get: k => (k === 'subagents' ? { rootOf: a => (a.session?.header?.origin === 'subagent' ? services.get('agents').get('root-gc') : a) } : services.get(k)),
  };
  const lineageAuth = installAgyLineage(lineageCtx);
  lineageAuth.transfer();
  async function runMissingEndChild() {
    const sess = {
      id: 'child-missing-end',
      header: { origin: 'subagent', parentSession: 'root-gc', delegationDepth: 1, createdAt: 200, cwd: process.cwd() },
    };
    const child = {
      id: 'child-missing-end',
      session: sess,
      ctx: lineageCtx,
      inbox: { nextStep: [], nextTurn: [] },
    };
    const weakMissing = new WeakRef(child);
    services.get('agents').map.set(child.id, child);
    root.emit('subagent/start', { id: child.id, runId: 'run-missing-1', parentSessionId: 'root-gc', local: true });
    services.get('agents').map.delete(child.id);
    root.emit('agent/disposed', { agent: child });
    // Intentionally omit subagent/end!
    return weakMissing;
  }
  const weakMissing = await runMissingEndChild();
  for (let i = 0; i < 10; i++) {
    await new Promise(resolve => setImmediate(resolve));
    globalThis.gc();
  }
  assert.equal(weakMissing.deref(), undefined, 'real installAgyLineage must not retain disposed child Agent even when subagent/end never arrives');
  lineageAuth.dispose();
});

test('Auxiliary auth mutex and claiming onDisconnect before readBinding both fail closed', { timeout: 15_000 }, async () => {
  const { mountLocalGoogle } = await import('../lib/agy-local-host.js');
  const { markAgentLoopRequest } = await import('@deepseek-ai/dsh-llm');
  const listeners = new Map();
  const root = {
    fiber: { state: 2 },
    on(name, fn) {
      let set = listeners.get(name);
      if (!set) listeners.set(name, set = new Set());
      set.add(fn);
      return () => set.delete(fn);
    },
    emit(name, ...args) { for (const fn of [...(listeners.get(name) ?? [])]) fn(...args); },
    effect(fn) { return fn?.() ?? (() => {}); },
  };
  let adapter;
  const services = new Map([
    ['agents', {
      map: new Map(),
      get(id) { return this.map.get(id); },
      turnBoundaryOf() { return { openTurnStartSeq: 0, lastStepStartSeq: 0, lastTurn: 1 }; },
    }],
    ['sessions', { map: new Map(), get(id) { return this.map.get(id); } }],
    ['sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: process.cwd(), additionalWritableRoots: [] }) }],
    ['approval', { overrideOf: () => 'never', config: { policy: 'never' } }],
    ['workingDirectory', { get: () => process.cwd() }],
  ]);
  const ctx = {
    root, fiber: root.fiber,
    logger: { warn() {}, debug() {}, info() {} },
    llm: { registerAdapter(_p, a) { adapter = a; return () => {}; } },
    get: k => services.get(k),
    on: (n, fn) => root.on(n, fn),
    emit: (n, ...a) => root.emit(n, ...a),
    effect: fn => fn?.() ?? (() => {}),
  };

  // Part 1: Auxiliary session-title in prepare blocks login() with AGY_BUSY!
  const auxPrepareStarted = Promise.withResolvers();
  const auxPrepareRelease = Promise.withResolvers();
  let disconnectHook, injectDisconnectOnRead = false;
  const bindings = new Map();
  let promptDispatches = 0;
  const runtime = {
    async open(_sig, opts = {}) {
      if (opts.id) disconnectHook = opts.onDisconnect;
      return {
        id: opts.ephemeral ? 'aux-1' : `off-${promptDispatches + 1}`,
        options: { model: { currentValue: 'gemini-3-flash', options: [{ value: 'gemini-3-flash', name: 'Flash' }] } },
        capabilities: { promptCapabilities: { image: false } },
        async prepare() {
          if (opts.ephemeral) {
            auxPrepareStarted.resolve();
            await auxPrepareRelease.promise;
          }
          return this.options;
        },
        async runTurn(_p, { beforeDispatch, onDispatch, onDelta, onTerminal }) {
          beforeDispatch?.();
          if (!opts.ephemeral) promptDispatches++;
          onDispatch?.();
          onDelta?.('title');
          onTerminal?.();
          return { status: 'completed', stopReason: 'end_turn', usage: { inputTokens: 5, cachedReadTokens: 0, outputTokens: 2 } };
        },
        async close() {},
      };
    },
    async readBinding(id) {
      if (injectDisconnectOnRead) {
        injectDisconnectOnRead = false;
        disconnectHook?.();
      }
      return bindings.get(id);
    },
    async writeBinding(id, row) { bindings.set(id, row); },
    async authenticate() {},
    async dispose() {},
  };
  const host = mountLocalGoogle(ctx, {}, runtime, () => true);
  await host.inspect(true);
  const rootSess = { id: 'root-aux', header: { origin: 'user', createdAt: 1 } };
  services.get('sessions').map.set('root-aux', rootSess);
  services.get('agents').map.set('root-aux', { id: 'root-aux', session: rootSess });

  const auxTask = (async () => {
    for await (const _chunk of adapter.stream({
      provider: 'antigravity', model: 'gemini-3-flash', sessionId: 'root-aux', purpose: 'session-title',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Name this chat' }] }],
    })) {}
  })();
  await auxPrepareStarted.promise;
  await assert.rejects(() => host.login(), err => err?.code === 'AGY_BUSY', 'in-flight auxiliary stream must block login()');
  auxPrepareRelease.resolve();
  await auxTask;

  // Part 2: Claiming onDisconnect fired during readBinding cancels the turn immediately (never silently re-dispatches!).
  const session1 = {
    id: 'child-dc',
    header: { origin: 'subagent', parentSession: 'root-aux', createdAt: 500, cwd: process.cwd() },
    eventAt: () => ({ type: 'step/start', seq: 0, data: { turn: 1, step: 1 } }),
    snapshotEvents: () => [
      { type: 'step/start', seq: 0, data: { turn: 1, step: 1 } },
      { type: 'user/message', seq: 1, surfaceOp: 'append', data: { id: 'm1', source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'text', text: 'run1' }] } },
    ],
  };
  const child1 = {
    id: 'child-dc', session: session1,
    ctx: { get: k => services.get(k), on: () => () => {} },
    model: { current: () => ({ provider: 'antigravity', model: 'gemini-3-flash' }) },
    inbox: { nextStep: [], nextTurn: [], remove() {} },
  };
  services.get('agents').map.set('child-dc', child1);
  root.emit('subagent/start', { id: 'child-dc', runId: 'dc-run-1', parentSessionId: 'root-aux', local: true });
  for await (const _c of adapter.stream(markAgentLoopRequest({ provider: 'antigravity', model: 'gemini-3-flash', sessionId: 'child-dc', messages: [] }))) {}
  root.emit('session/event', session1, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  services.get('agents').map.delete('child-dc');
  root.emit('agent/disposed', { agent: child1 });
  root.emit('session/disposed', session1);
  root.emit('subagent/end', { id: 'child-dc', runId: 'dc-run-1', parentSessionId: 'root-aux', local: true, stopReason: 'completed' });
  assert.equal(promptDispatches, 1);

  // Start Run 2 and fire onDisconnect inside readBinding!
  services.get('agents').turnBoundaryOf = () => ({ openTurnStartSeq: 2, lastStepStartSeq: 2, lastTurn: 2 });
  const session2 = {
    id: 'child-dc',
    header: { origin: 'subagent', parentSession: 'root-aux', createdAt: 500, cwd: process.cwd() },
    eventAt: seq => ({ type: 'step/start', seq, data: { turn: seq === 0 ? 1 : 2, step: 1 } }),
    snapshotEvents: from => [
      { type: 'step/start', seq: 0, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'step/start', seq: 2, data: { turn: 2, step: 1 } },
      { type: 'user/message', seq: 3, surfaceOp: 'append', data: { id: 'm2', source: { kind: 'user', rpcId: 'r2' }, content: [{ type: 'text', text: 'run2' }] } },
    ].filter(ev => ev.seq >= (from ?? 0)),
  };
  const child2 = {
    id: 'child-dc', session: session2,
    ctx: { get: k => services.get(k), on: () => () => {} },
    model: { current: () => ({ provider: 'antigravity', model: 'gemini-3-flash' }) },
    inbox: { nextStep: [], nextTurn: [], remove() {} },
  };
  services.get('agents').map.set('child-dc', child2);
  root.emit('subagent/start', { id: 'child-dc', runId: 'dc-run-2', parentSessionId: 'root-aux', local: true });
  injectDisconnectOnRead = true;
  await assert.rejects(async () => {
    for await (const _c of adapter.stream(markAgentLoopRequest({ provider: 'antigravity', model: 'gemini-3-flash', sessionId: 'child-dc', messages: [] }))) {}
  }, err => err?.code === 'AGY_HANDOFF_FAILED', 'onDisconnect during claiming readBinding must abort with AGY_HANDOFF_FAILED');
  assert.equal(promptDispatches, 1, 'disconnected claiming turn must NEVER silently re-dispatch');
});
