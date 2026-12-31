import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, lstat, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';
import { createRequire, registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as zod from 'zod';
import { setTimeout as delay } from 'node:timers/promises';
import { Script } from 'node:vm';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { AGY_API, AGY_METHOD } from '../lib/agy-ingress.js';
import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy';
import { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval';
import { apply as applyGoogle } from '../lib/agy-local-plugin.js';
import { agyMcpDeclarations, agyMcpTerminalTools, agyMcpTools, captureAgyToolSet, mcpToolResult } from '../lib/agy-local-mcp.js';
import { localPrompt } from '../lib/agy-local-context.js';
import { mountLocalGoogle } from '../lib/agy-local-host.js';
import { AGY_TOOL_CARD, AGY_TOOL_RECORD } from '../lib/agy-local-tool-data.js';
import { agyToolDefinition } from '../src/agy-tool-cards-client.js';
import { createTurnHost, ORDINARY_SELECTION } from './fixtures/agy-turn-host.mjs';

const selection = { provider: 'antigravity', model: 'gemini-3-flash' };
const address = sessionId => ({ kind: 'session', sessionId });
const ok = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const config = options => ({ ...options, agentsFile: '' });
const asTool = (toolCallId, status, rest = {}) => ({ sessionUpdate: 'tool_call_update', toolCallId, status, ...rest });

function mountLocal(options) {
  return ({ scope, makeSession }) => applyGoogle(scope, config(options), () => ({
    async open(signal, params = {}) {
      const session = makeSession({ ...params, signal });
      await session.open(params.officialId);
      return session;
    },
    async dispose() {},
  }));
}

async function capability(h, who) {
  return h.requestPost(AGY_API, JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: AGY_METHOD,
    payload: { action: 'tool-cards-v1' } }), who);
}

// Use the installed client bundle's real registration, placement and assembly
// classes with DOM-only imports inert. No browser profile or app modification.
async function conversationAssembly() {
  const require = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const React = { createContext: value => ({ value }), createElement: () => null,
    forwardRef: render => render, memo: render => render, createRef: () => ({ current: null }) };
  async function load(pkg, expose = []) {
    let source = await readFile(require.resolve(`@deepseek-ai/${pkg}/client`), 'utf8');
    // Export existing DOM-free registration helpers only in this in-memory copy.
    if (expose.length) {
      assert.equal(source.split('return module.exports').length, 2);
      source = source.replace('return module.exports', `${expose.map(name => `exports.${name}=${name};`).join('')}return module.exports`);
    }
    let descriptor;
    new Script(source).runInNewContext({ window: { __ModuleLoader__: { load: value => { descriptor = value; } } } });
    const lookup = id => {
      if (id === 'react') return React;
      if (id === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null };
      if (id === 'zod') return zod;
      if (id === '@deepseek-ai/cordis') return { Service: class {} };
      if (id === '@deepseek-ai/dsh-client-store') return { defineStore: value => value, notifySubscribers: values => values.forEach(fn => fn()) };
      return {};
    };
    lookup.asset = name => name;
    return descriptor.factory(lookup);
  }
  const { ConversationEventRegistry, ConversationViewRegistry, ConversationNodeAssembler } = await load('dsh-client-ui-conversation');
  const names = ['registerChatConversationView', 'registerAssistantConversationNode', 'registerTurnProcess', 'registerToolConversationNode'];
  const chat = await load('dsh-client-ui-chat', names);
  const events = new ConversationEventRegistry(new Context());
  const views = new ConversationViewRegistry(new Context());
  for (const name of names) chat[name]({ uiConversation: { events, views } });
  events.register(agyToolDefinition());
  return new ConversationNodeAssembler(events, views);
}

test('installed Desktop persists and follows one lifecycle card, pages it after reopen, and passes clean context to a different model', { timeout: 20_000 }, async t => {
  const prompting = Promise.withResolvers();
  const h = await createTurnHost(t, { releasedReader: true, desktopRequests: true, withCompaction: true,
    mountSubscription: mountLocal({ backgroundTiming: { shortMs: 12, longMs: 500 } }), acpPrompt: prompting.resolve });
  const id = await h.create();
  assert.equal((await capability(h, 'api')).status, 403);
  const response = await capability(h);
  assert.equal(response.status, 200);
  assert.deepEqual(ok((await response.json()).result), { enabled: true });
  ok(await h.select(id, selection));
  const feed = await h.follow(id);
  t.after(() => feed.return());
  await feed.next();
  ok(await h.prompt(id, 'Run one synthetic tool'));
  const turn = await prompting.promise;
  turn.delta({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Synthetic reasoning only' } });
  turn.delta(asTool('edit-x', 'in_progress', { title: 'Edit fixture', kind: 'edit', locations: [{ path: 'fixture.txt' }] }));
  let live;
  for (;;) {
    const { value, done } = await feed.next();
    assert.equal(done, false);
    if (value.type !== 'event') continue;
    if (value.event.type === 'turn/end') assert.fail(JSON.stringify(value.event));
    if (value.event.type === AGY_TOOL_RECORD) { live = value.event; break; }
  }
  assert.equal(live.data.status, 'in_progress');
  assert.equal(live.surfaceOp, undefined);
  turn.update('Synthetic Gemini answer'); turn.reply();
  await h.idle(id); await feed.return();
  const all = h.events(id);
  assert.equal(all.filter(e => e.type === AGY_TOOL_RECORD).length, 1);
  assert.deepEqual(all.filter(e => e.type === 'assistant/message').at(-1).data.message.content.map(b => [b.type, b.text]), [
    ['reasoning', 'Synthetic reasoning only'], ['text', 'Synthetic Gemini answer'],
  ]);
  assert.ok(!all.some(e => ['tool/call', 'tool/result'].includes(e.type)));
  assert.ok(!h.agent(id).session.deriveMessages().some(message => message.role === 'tool'));
  // A post-terminal ACP update gets a separate DSH wakeup turn, but must
  // settle the original card rather than publishing a second row.
  turn.delta(asTool('edit-x', 'completed', { content: [{ type: 'diff', path: 'fixture.txt', oldText: 'before', newText: 'after' }] }));
  turn.update('Synthetic background answer');
  turn.delta({ sessionUpdate: 'usage_update', used: 15 });
  await h.idle(id);
  assert.equal(h.events(id).findLast(e => e.type === AGY_TOOL_RECORD).data.status, 'completed');
  ok(await h.select(id, ORDINARY_SELECTION));
  ok(await h.prompt(id, 'Switch to the ordinary model'));
  await h.idle(id);
  assert.ok(!h.ordinaryCalls.at(-1).messages.some(message => message.role === 'tool'));
  assert.doesNotMatch(JSON.stringify(h.ordinaryCalls.at(-1).messages), /fixture\.txt|edit-x/);
  await h.ctx.sessionPersistence.flush();
  await h.dispose();

  // Torn down Host and session store; new Host reads the same durable JSONL,
  // while Session Query/SQLite and SessionController provide the public page.
  const cold = await createTurnHost(t, { root: h.root, releasedReader: true });
  assert.equal(cold.agent(id), undefined, 'run a cold public history read, not a live in-memory snapshot');
  const method = typeof cold.ctx.sessionController.events === 'function' ? 'events' : 'page';
  const wire = (await cold.invoke('session', method, { request: { address: address(id), maxMessages: 20 } })).records;
  const replay = wire.filter(e => e.event.type === AGY_TOOL_RECORD).map(e => e.event);
  assert.deepEqual(replay.map(e => e.data.status), ['in_progress', 'completed']);
  assert.equal(replay[0].data.id, replay[1].data.id);
  assert.ok(replay.every(e => e.ignorable === true && !e.surfaceOp));
  const assembly = await conversationAssembly();
  assembly.activateTarget('chat');
  assembly.replaceWindow(wire.filter(e => e.event.seq <= live.seq), true); assembly.flush();
  const view = () => {
    const snapshot = assembly.snapshot('chat');
    return Array.from(snapshot.order, key => snapshot.nodes.get(key)).filter(node => node.kind === AGY_TOOL_CARD);
  };
  assert.equal(view().length, 1);
  assert.equal(view()[0].data.state.status, 'in_progress');
  assert.equal(view()[0].location.kind, 'step');
  const key = view()[0].key;
  for (const entry of wire.filter(e => e.event.seq > live.seq)) assembly.append(entry);
  assembly.flush();
  assert.deepEqual(view().map(node => [node.key, node.data.state.status, node.data.state.diffs[0].newPreview]), [[key, 'completed', 'after']]);
  assembly.replaceWindow(wire, false); assembly.flush();
  assert.deepEqual(view().map(node => [node.key, node.data.state.status]), [[key, 'completed']]);
  assert.equal(assembly.snapshot('chat').nodes.get(key).location.turn.data.get('turn-process').toolCallCount, 0,
    'native process counts are not falsified by display-only ACP cards');
  await t.test('installed remote_read_session preserves the opaque envelope without activating the session', async remoteTest => {
    const profile = createRequire(join(process.env.DSH_PROFILE_DIR, 'package.json'));
    let entry;
    try { entry = profile.resolve('ds-harness-remote'); }
    catch (error) { if (error.code === 'MODULE_NOT_FOUND') return remoteTest.skip('optional Desktop Remote package not present'); throw error; }
    const entryUrl = pathToFileURL(entry).href;
    const source = await readFile(entry, 'utf8');
    if (!/\b(?:var|let|const|class) RemoteSessionTools\b/.test(source)) return remoteTest.skip('installed Remote bundle does not expose the test seam');
    // The shipped Remote entry bundles its private client dependencies. Make
    // just the tool class visible in memory, without applying or installing it.
    let RemoteSessionTools;
    const hooks = registerHooks({ load(url, state, next) {
      if (url !== `${entryUrl}?agy-tool-test`) return next(url, state);
      return { format: 'module', source: `${source}\nexport { RemoteSessionTools as FixtureRemoteSessionTools };`, shortCircuit: true };
    } });
    try { ({ FixtureRemoteSessionTools: RemoteSessionTools } = await import(`${entryUrl}?agy-tool-test`)); }
    finally { hooks.deregister(); }
    const listeners = new Set();
    const requests = [];
    const client = {
      onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); }, onClose: () => () => {},
      async rpc(method, payload, signal) {
        if (method === 'harness.transport.describe') return {};
        if (method === 'harness.remote.stream.close') return {};
        requests.push([method, payload.endpoint]);
        const [namespace, operation] = payload.endpoint.split('/');
        if (method === 'harness.remote.call') return { ok: true, value: await cold.invoke(namespace, operation, payload.payload.args) };
        assert.equal(method, 'harness.remote.stream.open');
        const stream = await cold.ctx.typertGateway.wireStream.open(payload.endpoint, payload.payload, (async function* () {})(),
          cold.ctx.connection.browserPeer, signal);
        for await (const value of stream) {
          for (const fn of listeners) fn({ event: 'harness.remote.frame', data: { streamId: payload.streamId, hasValue: true, value } });
          break;
        }
        return {};
      },
    };
    const remote = new RemoteSessionTools((host, signal, callback) => {
      assert.equal(host, 'fixture-host');
      return callback({ features: { remoteGateway: true }, client }, signal);
    });
    const result = await remote.run('remote_read_session', { hostId: 'fixture-host', backend: 'harness',
      workspaceId: cold.workspace.id, sessionId: id }, remoteTest.signal);
    assert.ok(requests.some(([, endpoint]) => endpoint === 'session/follow'));
    assert.equal(cold.agent(id), undefined);
    const reported = result.records.filter(e => e.type === AGY_TOOL_RECORD);
    assert.equal(reported.length, 2);
    assert.ok(reported.every(e => e.truncated === false));
    assert.deepEqual(reported.map(e => JSON.parse(e.json).event), replay);
  });
});

const required = ['todo_write', 'ask_user_question', 'present', 'office_render', 'office_convert', 'office_recalculate',
  'session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read',
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit'];
test('default discovery honors native scope and bridges single-call Host tools, not PTC transport', () => {
  const offered = [...required, 'windows_desktop', 'windows_mcp_doctor', 'brand_new_marketplace_tool', 'get_goal', 'subscription_quota_status',
    'plugin_manager', 'cordis_inspect_list', 'cordis_inspect_query'];
  const alwaysBridgedShells = ['bash', 'pwsh'];
  const confinedOnly = ['read', 'write', 'grep', 'terminal_open'];
  const defs = [...offered, ...confinedOnly, ...alwaysBridgedShells, 'web_search', 'run_code', 'tool_call'].map(name => ({ name, parameters: {} }));
  const agent = {}, toolSet = {};
  let withdrawn = 'office_convert';
  const ctx = { tools: { definitions(owner, set) { assert.equal(owner, agent); assert.equal(set, toolSet); return defs; },
    executable(name, owner, set) { assert.equal(owner, agent); assert.equal(set, toolSet); return defs.find(row => row.name === name && name !== withdrawn); } } };
  assert.deepEqual([...agyMcpTools(ctx, agent, toolSet).keys()], [...offered.filter(name => name !== withdrawn), ...alwaysBridgedShells]);
  withdrawn = '';
  assert.deepEqual([...agyMcpTools(ctx, agent, toolSet, ['*']).keys()], [...offered, ...alwaysBridgedShells]);
  for (const mode of ['full', 'review', 'workspace-write', 'read-only']) {
    const tools = agyMcpTools(ctx, agent, toolSet, ['*'], false, mode);
    const restricted = mode === 'workspace-write' || mode === 'read-only';
    // Native shells (bash/pwsh) are bridged across all permission modes so Windows sessions can bypass exebox-* isolation;
    // DSH file and persistent terminal tools remain restricted-only to avoid redundant overlap.
    assert.deepEqual([...tools.keys()], restricted ? [...offered, ...confinedOnly, ...alwaysBridgedShells] : [...offered, ...alwaysBridgedShells]);
    const shells = agyMcpDeclarations(tools, agyMcpTerminalTools(tools)).filter(tool => alwaysBridgedShells.includes(tool.name));
    assert.deepEqual(shells.map(tool => tool.name), ['bash', 'pwsh']);
    assert.ok(shells.every(tool => tool._meta['antigravity/alwaysLoad'] === true));
  }
  for (const prefixes of [[], ['remote'], ['office']]) assert.equal(agyMcpTools(ctx, agent, toolSet, prefixes).size, 0);
});

test('native tool revocation and PTC roots never expose hidden bindings to MCP', async t => {
  const h = await createTurnHost(t, { releasedReader: true, localMcpMarker: 'private binding' });
  const agent = h.agent(await h.create());
  const { tools } = h.ctx;
  const capture = () => captureAgyToolSet(tools, { agent, modelSelection: ORDINARY_SELECTION, signal: t.signal });
  const snapshot = await capture();
  const name = 'mcp__custom-server__fixture';
  try {
    assert.ok(agyMcpTools(h.ctx, agent, snapshot).has(name));
    const release = agent.ctx.get('tools').restrict({ deny: [name] });
    try {
      const restricted = await capture();
      try { assert.equal(agyMcpTools(h.ctx, agent, restricted).has(name), false); }
      finally { restricted.dispose?.(); }
    } finally { await release(); }
    if (typeof tools.setRoot === 'function') {
      const { PtcToolRegistry } = await import('@deepseek-ai/dsh-tool-registry-ptc');
      const registry = new PtcToolRegistry(agent.ctx, { name: 'run_code', runtime: { language: 'typescript' } });
      const clear = agent.ctx.get('tools').setRoot(registry);
      try {
        const ptc = await capture();
        assert.deepEqual(ptc.declarations.map(row => row.name), ['run_code']);
        assert.equal(agyMcpTools(h.ctx, agent, ptc).size, 0);
        assert.equal(agyMcpTools(h.ctx, agent, snapshot).has(name), false, 'old root declaration revoked');
      } finally { await clear(); }
    }
  } finally { snapshot.dispose?.(); }
});

test('Desktop permission switches replace the ACP bridge and expose the installed shell across all permission modes', { timeout: 25_000 }, async t => {
  let prompting;
  const h = await createTurnHost(t, { releasedReader: true, desktopRequests: true, nativeWorkingDirectory: true, withWorkingDirectory: true,
    acpPrompt: turn => prompting.resolve(turn),
    mountSubscription({ scope, makeSession }) {
      let saved;
      mountLocalGoogle(scope, {}, {
        async open(signal, params = {}) {
          const session = makeSession({ ...params, signal, captureHistory: false });
          await session.open(params.officialId);
          return session;
        },
        readBinding: () => saved,
        async writeBinding(_id, binding) { saved = binding; },
        async dispose() {},
      });
    },
    async mountTools({ mount, cwd, root }) {
      const [policy, approval, subprocess, sandbox, shell, shellEnv, pwsh] = await Promise.all([
        'dsh-sandbox-policy', 'dsh-user-approval', 'dsh-subprocess-local', 'dsh-sandbox-local', 'dsh-pwsh-sandbox', 'dsh-shell-env', 'dsh-tool-pwsh',
      ].map(name => import(`@deepseek-ai/${name}`)));
      await mount(policy.default, { mode: 'danger-full-access', workspaceRoot: cwd });
      await mount(approval.default, { policy: 'never' });
      await mount(subprocess.default);
      await mount(sandbox.default);
      await mount(shell.default, { cwd });
      await mount(shellEnv, { dshHome: root });
      await mount(pwsh);
    },
  });
  const id = await h.create(), session = h.agent(id).session;
  ok(await h.select(id, selection));
  const servers = [], officialIds = new Set();
  for (const [sandbox, approval] of [
    ['danger-full-access', 'never'], ['danger-full-access', 'ask'],
    ['workspace-write', 'ask'], ['read-only', 'ask'], ['danger-full-access', 'never'],
  ]) {
    setSandboxMode(session, sandbox);
    setApprovalPolicy(session, approval);
    prompting = Promise.withResolvers();
    ok(await h.prompt(id, `Check ${sandbox} with ${approval} approvals`));
    const turn = await Promise.race([prompting.promise, h.idle(id).then(() => assert.fail('ACP prompt was not dispatched'))]);
    const server = turn.mcpServers[0];
    officialIds.add(turn.sessionId);
    const rpc = async (method, params) => (await fetch(server.url, { method: 'POST', signal: t.signal,
      headers: { authorization: server.headers[0].value },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }) })).json();
    try {
      const previous = servers.at(-1);
      if (previous) {
        assert.notEqual(server.name, previous.name);
        assert.equal(h.acpExits.at(-1), turn.sessionId, 'previous ACP process closed before dispatch');
      }
      servers.push(server);
      const { tools } = (await rpc('tools/list')).result;
      assert.equal(tools.some(tool => tool.name === 'pwsh' && tool._meta['antigravity/alwaysLoad']), true);
      assert.ok(!tools.some(tool => tool.name === 'bash'));
      if (sandbox === 'read-only' && process.platform === 'win32') {
        const args = { description: 'Read the confined PowerShell language mode', command: '$ExecutionContext.SessionState.LanguageMode' };
        const response = await rpc('tools/call', { name: 'pwsh', arguments: args });
        assert.equal(response.result?.isError, false, JSON.stringify(response));
        assert.match(response.result.content[0].text, /^ConstrainedLanguage(?:\r?\n|$)/u);
      }
    } finally { turn.update('Checked'); turn.reply(); await h.idle(id); }
  }
  assert.equal(officialIds.size, 1);
  assert.equal(h.acpCalls.filter(call => call.method === 'session/resume').length, 4);
});

test('MCP conversion preserves ordered text, raster bytes, and reviewed structured values without leaking presentationMeta', async () => {
  const signal = new AbortController().signal;
  const attachments = { async readImage(ref, control) {
    assert.equal(ref.id, 'image'); assert.equal(control, signal);
    return { ref: { mediaType: 'image/png' }, data: Buffer.from([1, 2, 3]) };
  } };
  const result = { isError: false, content: [{ type: 'text', text: 'hello' }, { type: 'image', attachment: { id: 'image' } },
    { type: 'future-block', data: ['do not lose me'] }], value: { images: ['image'] }, meta: { private: 'not sent' } };
  assert.deepEqual(await mcpToolResult({ get: () => attachments }, 'office_render', result, signal), {
    content: [{ type: 'text', text: 'hello' }, { type: 'image', mimeType: 'image/png', data: 'AQID' },
      { type: 'text', text: '{"type":"future-block","data":["do not lose me"]}' }],
    structuredContent: { images: ['image'] }, isError: false,
  });
  assert.deepEqual((await mcpToolResult({}, 'mcp__fixture__get', { ...result, content: [], value: { structuredContent: { nested: [1] } } })).structuredContent, { nested: [1] });
  for (const name of ['document_render', 'document_convert', 'document_recalculate', 'read_image', 'image_generate', 'local_list_sessions', 'local_read_session', 'local_create_session',
    'local_send_message', 'local_wait_sessions', 'local_interrupt_session', 'local_get_operation']) {
    assert.deepEqual((await mcpToolResult({}, name, { isError: false, content: [], value: { attachmentId: 'att-1' } })).structuredContent, { attachmentId: 'att-1' });
  }
  assert.equal((await mcpToolResult({}, 'unreviewed', { ...result, content: [] })).structuredContent, undefined);
  assert.equal((await mcpToolResult({}, 'office_render', { ...result, content: [], isError: true })).structuredContent, undefined);

  // Oversized MCP tool image uses readImageRequest scaling and falls back to readImage on error.
  const hugeRef = { attachmentId: 'att-big', mediaType: 'image/png', width: 4096, height: 2048, bytes: 5_000_000 };
  const scaledCalls = [];
  const scalingAttachments = {
    async readImageRequest(ref, target) {
      scaledCalls.push({ ref, target });
      return { mediaType: 'image/webp', data: Buffer.from([4, 5, 6]), attachment: ref };
    },
    async readImage() { assert.fail('should use readImageRequest first'); },
  };
  const scaled = await mcpToolResult({ get: () => scalingAttachments }, 'read_image', {
    isError: false, content: [{ type: 'image', attachment: hugeRef }], value: { image: hugeRef },
  }, signal);
  assert.equal(scaledCalls.length, 1);
  assert.equal(scaledCalls[0].target.width, 2048);
  assert.equal(scaledCalls[0].target.height, 1024);
  assert.equal(scaledCalls[0].target.maxBytes, 2_500_000);
  assert.equal(scaledCalls[0].target.maxImageBytes, 2_500_000);
  assert.equal(scaledCalls[0].target.imageTargetBytes, 2_500_000);
  assert.deepEqual(scaled.content, [{ type: 'image', mimeType: 'image/webp', data: 'BAUG' }]);
  assert.deepEqual(scaled.structuredContent, { image: hugeRef });

  const fallbackAttachments = {
    async readImageRequest() { throw new Error('resize unsupported'); },
    async readImage(ref) { return { ref, data: Buffer.from([7, 8]) }; },
  };
  const fallback = await mcpToolResult({ get: () => fallbackAttachments }, 'read_image', {
    isError: false, content: [{ type: 'image', attachment: hugeRef }],
  }, signal);
  assert.deepEqual(fallback.content, [{ type: 'image', mimeType: 'image/png', data: 'Bwg=' }]);

  // Medium #6: aborted signal propagates; non-finite dims stay safe; multi-image shares 8MB budget and oversized fallback degrades safely.
  const abortController = new AbortController();
  abortController.abort(new Error('cancelled-by-turn'));
  await assert.rejects(mcpToolResult({
    get: () => ({ async readImage() { throw abortController.signal.reason; } }),
  }, 'read_image', { isError: false, content: [{ type: 'image', attachment: hugeRef }] }, abortController.signal), /cancelled-by-turn/u);

  const weirdDimTargets = [];
  const weirdRes = await mcpToolResult({
    get: () => ({
      async readImageRequest(_ref, target) {
        weirdDimTargets.push(target);
        return { mediaType: 'image/webp', data: Buffer.from([1, 2]) };
      },
      async readImage() { assert.fail('unexpected fallback'); },
    }),
  }, 'read_image', {
    isError: false,
    content: Array.from({ length: 5 }, (_, i) => ({
      type: 'image',
      attachment: { attachmentId: `w-${i}`, mediaType: 'image/png', width: Number.NaN, height: -10, bytes: 3_000_000 },
    })),
  }, signal);
  assert.equal(weirdRes.content.length, 5);
  assert.equal(weirdDimTargets.length, 5);
  for (const target of weirdDimTargets) {
    assert.equal(target.width, 2048);
    assert.equal(target.height, 2048);
    assert.equal(target.maxBytes, 1_600_000);
    assert.equal(target.maxImageBytes, 1_600_000);
    assert.equal(target.imageTargetBytes, 1_600_000);
  }

  const giantFallback = await mcpToolResult({
    get: () => ({
      async readImageRequest() { throw new Error('no scaler'); },
      async readImage() { return { ref: { mediaType: 'image/png' }, data: Buffer.alloc(9_000_000, 1) }; },
    }),
  }, 'read_image', { isError: false, content: [{ type: 'image', attachment: hugeRef }] }, signal);
  assert.deepEqual(giantFallback.content, [{ type: 'text', text: 'DSH tool image omitted (exceeds ACP frame size limit).' }]);
});

test('installed DSH ToolExecutionPipeline publishes todo and file events and keeps a restricted foreground turn alive waiting for native questions', { timeout: 14_000 }, async t => {
  const prompting = Promise.withResolvers(), asked = Promise.withResolvers(), answer = Promise.withResolvers();
  t.after(() => answer.resolve({ answers: [] }));
  const h = await createTurnHost(t, { releasedReader: true, desktopRequests: true, withWorkingDirectory: true,
    localPermissions: { mode: 'workspace-write' }, mountSubscription: mountLocal(), acpPrompt: prompting.resolve,
    async mountTools({ mount, ctx, cwd }) {
      await writeFile(join(cwd, 'fixture.txt'), 'synthetic deliverable');
      const fs = ctx.fs;
      Object.assign(fs, {
        async lstat(file, options) { const found = await lstat(resolve(options.cwd, file)); return { type: found.isFile() ? 'file' : 'directory' }; },
        resolve: (file, options) => resolve(options?.cwd ?? cwd, file),
        async stat(file) { const found = await stat(file); return { type: found.isFile() ? 'file' : 'directory' }; }, processPath: path => path,
      });
      const [todo, present, ask, service] = await Promise.all(['dsh-tool-todo', 'dsh-tool-present', 'dsh-tool-ask-user', 'dsh-user-questions']
        .map(name => import(`@deepseek-ai/${name}`)));
      await mount(service.default);
      await mount(todo, { allowParallelInProgress: true });
      await mount(present, { maxFiles: 8 });
      await mount(ask);
      ctx.on('user-questions/request', (question, next) => {
        if (question.questions[0]?.id !== 'fixture-q') return next();
        asked.resolve(question);
        return answer.promise;
      }, { global: true });
    },
  });
  const id = await h.create();
  ok(await h.select(id, selection));
  ok(await h.prompt(id, 'Use native tools in this test'));
  const turn = await prompting.promise;
  const server = turn.mcpServers[0];
  const rpc = async (method, params) => {
    const reply = await fetch(server.url, { method: 'POST', signal: t.signal, headers: { authorization: server.headers[0].value },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }) });
    assert.equal(reply.status, 200);
    return reply.json();
  };
  const tool = async (name, args) => {
    const value = await rpc('tools/call', { name, arguments: args });
    assert.equal(value.result?.isError, false, JSON.stringify(value));
    return value.result;
  };
  const listing = (await rpc('tools/list')).result.tools.map(row => row.name);
  assert.ok(['todo_write', 'present', 'ask_user_question'].every(name => listing.includes(name)));
  assert.ok(!listing.includes('office_convert'), 'unmounted utility stays hidden');
  const waiting = tool('ask_user_question', { questions: [{ id: 'fixture-q', question: 'Choose both?', multi_select: true,
    options: [{ label: 'A' }, { label: 'B' }] }] });
  const request = await Promise.race([asked.promise, waiting.then(() => assert.fail('question did not reach native service'))]);
  assert.equal(request.agent, h.agent(id));
  assert.equal(request.questions[0].multiSelect, true);
  try {
    await delay(260);
    assert.equal(request.signal.aborted, false);
    assert.equal(h.agent(id).status, 'running');
  } finally { answer.resolve({ answers: [{ id: 'fixture-q', selected: ['A', 'B'] }] }); }
  assert.deepEqual((await waiting).structuredContent, { answers: [{ id: 'fixture-q', selected: ['A', 'B'] }] });
  assert.deepEqual((await tool('todo_write', { todos: [{ content: 'fixture todo', status: 'completed' }] })).structuredContent.counts,
    { pending: 0, inProgress: 0, completed: 1 });
  assert.match((await tool('present', { files: [{ path: 'fixture.txt' }] })).content[0].text, /Presented .*fixture\.txt/);
  turn.update('The files and todo are ready.'); turn.reply(); await h.idle(id);
  const events = h.events(id);
  assert.equal(events.filter(e => e.type === 'todo/write').length, 1);
  assert.equal(events.filter(e => e.type === 'deliverables/presented').length, 1);
  assert.equal(events.findLast(e => e.type === 'turn/end').data.reason.kind, 'completed');
  assert.equal(h.acpCalls.filter(row => row.method === 'session/cancel').length, 0);
  assert.ok(events.every(e => !['tool/call', 'tool/result'].includes(e.type)));
  assert.ok(h.agent(id).session.deriveMessages().every(message => message.role !== 'tool'));
});

function makeSolidPng(width, height) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    let crc = 0xffffffff;
    for (const buf of [typeBuf, data]) {
      for (const byte of buf) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    }
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) { row[1 + x * 3] = 24; row[2 + x * 3] = 48; row[3 + x * 3] = 96; }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function parseRasterDims(buf) {
  // JPEG SOF0/SOF2
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker === 0xc0 || marker === 0xc2) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = buf.readUInt16BE(i + 2);
      if (segLen < 2) break;
      i += 2 + segLen;
    }
  }
  // WebP VP8 / VP8L / VP8X
  if (buf.length > 30 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    const fourcc = buf.subarray(12, 16).toString('ascii');
    if (fourcc === 'VP8X') return { width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)), height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)) };
    if (fourcc === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (fourcc === 'VP8L') { const bits = buf.readUInt32LE(21); return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }; }
  }
  // PNG IHDR
  if (buf.length > 24 && buf[0] === 0x89 && buf.subarray(1, 4).toString('ascii') === 'PNG') {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  throw new Error('Unsupported raster header');
}

test('installed DSH LocalAttachmentStore downscales 2560px and extreme aspect screenshots accurately in isolated dshHome without fallback', async () => {
  const { default: LocalAttachmentStore } = await import('@deepseek-ai/dsh-attachment-local');
  const root = await mkdtemp(join(tmpdir(), 'dsh-agy-img-store-'));
  const ctx = new Context();
  try {
    const store = new LocalAttachmentStore(ctx, { dshHome: root });
    assert.ok(store.root.startsWith(root), `store.root must stay inside temp dshHome, got ${store.root}`);
    const warnings = [];
    const logger = { warn(msg, meta) { warnings.push({ msg, meta }); } };
    const signal = new AbortController().signal;

    for (const [srcW, srcH, expW, expH] of [[2560, 1600, 2048, 1280], [2560, 1527, 2048, 1222], [8192, 7, 2048, 2]]) {
      const ref = await store.saveImage({ data: new Uint8Array(makeSolidPng(srcW, srcH)), mediaType: 'image/png', name: `s-${srcW}x${srcH}.png` });
      assert.equal(ref.width, srcW);
      assert.equal(ref.height, srcH);

      const promptBlocks = await localPrompt([{ type: 'image', attachment: ref }], store, signal, { logger });
      assert.equal(warnings.length, 0, `unexpected localPrompt fallback: ${JSON.stringify(warnings)}`);
      assert.equal(promptBlocks.length, 2);
      assert.equal(promptBlocks[0].type, 'image');
      assert.notEqual(promptBlocks[0].mimeType, 'image/png');
      assert.deepEqual(parseRasterDims(Buffer.from(promptBlocks[0].data, 'base64')), { width: expW, height: expH });
      const metaJson = JSON.parse(promptBlocks[1].text.slice('Image reference (for image_generate.referenceImages): '.length));
      assert.equal(metaJson.attachmentId, ref.attachmentId);
      assert.equal(metaJson.width, srcW);
      assert.equal(metaJson.height, srcH);

      const mcp = await mcpToolResult({ get: () => store, logger }, 'read_image', {
        isError: false, content: [{ type: 'image', attachment: ref }],
      }, signal);
      assert.equal(warnings.length, 0, `unexpected mcpToolResult fallback: ${JSON.stringify(warnings)}`);
      assert.equal(mcp.content.length, 1);
      assert.equal(mcp.content[0].type, 'image');
      assert.notEqual(mcp.content[0].mimeType, 'image/png');
      assert.deepEqual(parseRasterDims(Buffer.from(mcp.content[0].data, 'base64')), { width: expW, height: expH });
    }

    // Verify MCP fallback logger never leaks error messages or arbitrary error codes.
    const mcpWarnings = [];
    await mcpToolResult({
      get: () => ({
        async readImageRequest() { throw Object.assign(new Error('C:/private/mcp.png?token=SENTINEL_MCP'), { code: 'CUSTOM_MCP_LEAK' }); },
        async readImage(r) { return { ref: r, data: Buffer.from([1, 2, 3]) }; },
      }),
      logger: { warn(msg, meta) { mcpWarnings.push({ msg, meta }); } },
    }, 'read_image', {
      isError: false, content: [{ type: 'image', attachment: { attachmentId: 'att-mcp', mediaType: 'image/png', width: 2560, height: 1600, bytes: 1000 } }],
    }, signal);
    assert.deepEqual(mcpWarnings[0]?.meta, { stage: 'mcp-image-projection', code: 'unknown' });
    assert.doesNotMatch(JSON.stringify(mcpWarnings), /SENTINEL_MCP|CUSTOM_MCP_LEAK/u);
  } finally {
    await ctx.dispose?.();
    await rm(root, { recursive: true, force: true });
  }
});
