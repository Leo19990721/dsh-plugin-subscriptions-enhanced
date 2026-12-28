import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { AgyAcpClient, AgyAcpError, AgyAcpErrorCode } from '../src/agy-acp-client.js';
import { agyStateKey } from '../src/agy-local-lifecycle.js';
import { createLocalAgy } from '../src/agy-local-runtime.js';
import { backgroundSummary, HANDOFF_TEXT_BYTES, LOCAL_FRAME_BYTES } from '../src/agy-local-context.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { agyLocalPermission, mountLocalGoogle } from '../src/agy-local-host.js';
import { agySkillMirrorAccess, inventoryAgyWorkspace, syncAgySkills } from '../src/agy-local-storage.js';
import { openAgyMcp } from '../src/agy-local-mcp.js';
import { Config } from '../lib/index.js';
import { apply as applyGoogle } from '../lib/agy-local-plugin.js';
import * as writing from '../lib/writing-host.js';
import * as codexTaste from '../lib/codex-taste-host.js';
import { createTurnHost, ORDINARY_SELECTION } from './fixtures/agy-turn-host.mjs';

const selection = { provider: 'antigravity', model: 'gemini-3-flash' };
const ok = result => {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.value;
};
const calls = h => h.acpCalls.filter(row => row.method === 'session/prompt');
const handoff = prompt => prompt.find(block => block.type === 'text' && block.text.startsWith('Recent conversation from this same DSH session.'))?.text;
const end = (h, id) => h.events(id).findLast(e => e.type === 'turn/end')?.data.reason;

async function fixture(t, options) {
  const { bindings = new Map(), opened = [], catalogProbe, beforeOpen, workspaceFingerprint, proxyFingerprint, recoveryFingerprint, archive, skillMirrorAccess, rawConfig, observeResult, ...settings } = options;
  let google;
  const h = await createTurnHost(t, { releasedReader: true, withCompaction: true, withRetry: true, desktopRequests: true,
    ...settings, async mountSubscription({ scope, makeSession, root }) {
      const sessions = new Set();
      const namespaces = createLocalAgy({ dataDir: join(root, 'agy') });
      const runtime = {
        workspaceFingerprint, proxyFingerprint, recoveryFingerprint, mcpNamespace: namespaces.mcpNamespace,
        historyArchivePath: archive ? () => join(root, 'dsh-history-archive.md') : undefined,
        async open(signal, { cwd, officialId, mode, persona, mcpServers, onPermission, checkFileAccess, ephemeral } = {}) {
          opened.push({ officialId, mode, persona, checkFileAccess, ephemeral });
          if (!mode && !ephemeral) await catalogProbe?.();
          else await beforeOpen?.(signal, { officialId, mode, persona, checkFileAccess, ephemeral });
          if (mode && !settings.localPermissions) assert.equal(mode, 'read-only');
          const session = makeSession({ signal, cwd, mcpServers, onPermission, captureHistory: false });
          try { await session.open(officialId); }
          catch (error) { await session.close(); throw error; }
          sessions.add(session);
          return { id: session.id, get options() { return session.options; }, get capabilities() { return session.capabilities; },
            skillMirrorAccess, prepare: session.prepare, runTurn: observeResult
              ? (...args) => session.runTurn(...args).then(observeResult) : session.runTurn,
            async close() { try { await session.close(); } finally { sessions.delete(session); } } };
        },
        readBinding: id => bindings.get(id),
        async writeBinding(id, row) { bindings.set(id, row); },
        async dispose() { await Promise.all([namespaces.dispose(), ...[...sessions].map(session => session.close())]); },
      };
      if (rawConfig !== undefined) applyGoogle(scope, { ...Config(rawConfig).google, dataDir: root }, () => runtime);
      else google = mountLocalGoogle(scope, {}, runtime);
    },
  });
  const fiber = h.ctx.plugin(writing, { localGoogle: true });
  await fiber.await();
  assert.equal(fiber.state, 2);
  t.after(() => fiber.dispose());
  return Object.assign(h, { google });
}

test('built Google schema preserves the non-MCP defaults', () => {
  const { executable, proxy, dataDir, agentsFile, defaultEfforts, mcp } = Config({}).google;
  assert.deepEqual({ executable, proxy, dataDir, agentsFile, defaultEfforts, mcp }, {
    executable: undefined, proxy: 'auto', dataDir: undefined, agentsFile: undefined,
    defaultEfforts: { 'gemini-4-neon': 'xhigh' }, mcp: ['*'],
  });
  assert.equal(Config({ google: { agentsFile: '', proxy: '' } }).google.agentsFile, '');
  assert.equal(Config({ google: { agentsFile: '', proxy: '' } }).google.proxy, '');
  assert.deepEqual(Config({ google: { defaultEfforts: {} } }).google.defaultEfforts, {});
  assert.deepEqual(Config({ google: { defaultEfforts: { 'gemini-4-neon': 'medium' } } }).google.defaultEfforts, { 'gemini-4-neon': 'medium' });
});

for (const [label, rawConfig, expected] of [
  ['omitted', {}, ['mcp__custom-server__fixture', 'mcp__knowledge__dsh_integration_marker', 'remote_list_hosts', 'remote_workspaces']],
  ['empty', { google: { mcp: [] } }, []],
  ['allowlist', { google: { mcp: ['remote', 'playwright'] } }, ['remote_list_hosts', 'remote_workspaces']],
]) {
  test(`built Config and Google plugin expose the correct MCP tools when ${label}`, { timeout: 10_000 }, async t => {
    const prompted = Promise.withResolvers();
    const h = await fixture(t, { rawConfig, localMcpMarker: 'synthetic MCP', acpPrompt: prompted.resolve });
    const id = await h.create();
    ok(await h.select(id, selection));
    ok(await h.prompt(id, 'check advertised tools'));
    const turn = await Promise.race([prompted.promise, h.idle(id).then(() => assert.fail(JSON.stringify(end(h, id))))]);
    try {
      const server = h.acpCalls.findLast(row => row.method === 'session/new').params.mcpServers[0];
      if (expected.length === 0) { assert.equal(server, undefined); return; }
      const response = await fetch(server.url, { method: 'POST', signal: t.signal,
        headers: { authorization: server.headers[0].value }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tool_catalog' } }) });
      assert.equal(response.status, 200);
      const names = JSON.parse((await response.json()).result.content[0].text).tools.map(tool => tool.name);
      assert.deepEqual(names, expected);
    } finally { turn.update('checked'); turn.reply(); }
    await h.idle(id);
  });
}

test('on-demand discovery tracks current exact tools, while cached direct declarations reopen the same ACP session', { timeout: 15_000 }, async t => {
  const turnIds = [], endpoints = [], callsByTool = [];
  const browser = 'mcp__playwright__browser_snapshot';
  let activeBrowser = true, activeCore = false, coreVersion = 1, check;
  const def = (name, description) => defineTool({
    name, description, parameters: { value: { type: 'string', required: true }, details: { type: 'json' } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) { assert.ok(exec.agent); callsByTool.push([exec.name, args.value, args.details]); return args.value; },
  });
  const fixtureTools = Array.from({ length: 90 }, (_, i) => def(`mcp__fixture__tool_${i}`, `Large tool ${i} — ${'参数'.repeat(800)}`));
  let registerCore, refresh = () => {};
  const h = await fixture(t, { localMcpMarker: 'keeps the bridge mounted', async mountTools({ ctx }) {
    for (const tool of fixtureTools) ctx.tools.register(tool);
    const { AgentToolRegistry } = await import('@deepseek-ai/dsh-tools/pipeline');
    const conditional = AgentToolRegistry ? new AgentToolRegistry() : ctx.tools;
    if (AgentToolRegistry) {
      ctx.tools.include(conditional);
      refresh = () => {
        for (const agent of ctx.agents.list()) conditional.set(agent, [
          ...(activeBrowser ? [browser] : []), ...(activeCore ? ['image_generate'] : []),
        ]);
      };
      ctx.on('agent/created', refresh, { global: true });
    }
    conditional.register(def(browser, 'Take a Playwright accessibility snapshot'), { when: () => activeBrowser });
    registerCore = () => conditional.register(def('image_generate', `Core version ${coreVersion}`), { when: () => activeCore });
  }, acpPrompt: turn => check.resolve(turn) });
  let offCore = registerCore();
  const id = await h.create();
  ok(await h.select(id, selection));
  async function inTurn(callback) {
    refresh();
    check = Promise.withResolvers();
    ok(await h.prompt(id, 'synthetic discovery test'));
    const turn = await Promise.race([check.promise, h.idle(id).then(() => assert.fail(JSON.stringify(end(h, id))))]);
    const server = turn.mcpServers[0];
    turnIds.push(turn.sessionId); endpoints.push(server.url);
    const rpc = async (method, params, auth = server.headers[0].value) => fetch(server.url, { method: 'POST', signal: t.signal,
      headers: { authorization: auth }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const listing = async () => (await (await rpc('tools/list')).json()).result.tools;
    const call = async (name, args) => (await (await rpc('tools/call', { name, arguments: args })).json());
    const catalog = async args => {
      const reply = await call('tool_catalog', args);
      return reply.result ? JSON.parse(reply.result.content[0].text) : reply.error;
    };
    const invoke = (name, arguments_json) => call('tool_call', { name, arguments_json });
    try { await callback({ listing, call, catalog, invoke, rpc }); }
    finally { turn.update('checked'); turn.reply(); await h.idle(id); }
    assert.equal(end(h, id).kind, 'completed');
    assert.equal((await call('tool_catalog')).error.code, -32602, 'idle ACP cannot discover scoped tools');
    return listing;
  }
  await inTurn(async ({ listing, call, catalog, invoke, rpc }) => {
    assert.deepEqual((await listing()).map(tool => tool.name), ['tool_catalog', 'tool_call']);
    const seen = [];
    for (let page = await catalog({ search: 'large tool' }); ; page = await catalog({ search: 'large tool', offset: page.nextOffset })) {
      seen.push(...page.tools.map(tool => tool.name));
      if (page.nextOffset === undefined) break;
    }
    assert.deepEqual(seen, fixtureTools.map(tool => tool.name).sort());
    const browserTool = await catalog({ name: browser });
    assert.deepEqual(browserTool.inputSchema.required, ['value']);
    assert.deepEqual((await catalog({ search: 'PLAYWRIGHT' })).tools.map(t => t.name), [browser]);
    assert.equal((await catalog({ name: fixtureTools[89].name })).description, fixtureTools[89].description);
    const value = '按需调用 — 🎨';
    const details = { '多语言': [{ text: '中文 "引号"', count: 2 }, null, true] };
    assert.deepEqual((await invoke(browser, JSON.stringify({ value, details }))).result.content, [{ type: 'text', text: value }]);
    assert.equal((await invoke(browser, '{"value":42}')).result.isError, true, 'DSH validates the original schema');
    for (const input of ['[1]', 'null', '{broken', '"value"']) assert.equal((await invoke(browser, input)).error.code, -32602);
    for (const name of ['tool_call', 'image_generate', 'interrupt_agent', 'mcp_dsh_' + browser]) assert.equal((await invoke(name, '{}')).error.code, -32602);
    assert.equal((await call(browser, { value: 'bypass' })).error.code, -32602);
    assert.equal((await rpc('tools/list', undefined, 'not-authorized')).status, 403);
  });
  activeBrowser = false;
  await inTurn(async ({ catalog, invoke }) => {
    assert.deepEqual((await catalog({ search: 'playwright' })).tools, []);
    assert.equal((await catalog({ name: browser })).code, -32602);
    assert.equal((await invoke(browser, '{"value":"must not run"}')).error.code, -32602);
  });
  assert.equal(endpoints[1], endpoints[0], 'on-demand-only changes keep the ACP connection');
  activeCore = true;
  const idleListing = await inTurn(async ({ listing, call, invoke, catalog }) => {
    const rows = await listing();
    assert.deepEqual(rows.map(tool => tool.name), ['tool_catalog', 'tool_call', 'image_generate']);
    assert.ok(rows.every(row => row._meta['antigravity/alwaysLoad'] === true));
    assert.equal((await call('image_generate', { value: 'direct' })).result.isError, false);
    const allowed = await invoke('image_generate', '{"value":"fallback"}');
    assert.equal(allowed.result.isError, false);
    offCore();
    assert.equal((await invoke('image_generate', '{"value":"revoked"}')).error.code, -32602);
    assert.equal((await listing()).at(-1).description, 'Core version 1', 'a withdrawn definition cannot poison the generation schema cache');
    offCore = registerCore(); // Same name and schema, different native definition.
    refresh();
    assert.equal((await call('image_generate', { value: 'replaced' })).error?.code, -32602, 'direct call must not run its replacement');
    assert.equal((await invoke('image_generate', '{"value":"replaced fallback"}')).error?.code, -32602);
    assert.equal((await catalog({ name: 'image_generate' })).code, -32602);
    activeBrowser = true;
    refresh();
    assert.equal((await invoke(browser, '{"value":"lazy reveal"}')).result.isError, false);
  });
  assert.equal((await idleListing()).at(-1).name, 'image_generate', 'declared schemas remain stable during idle refresh');
  await inTurn(async ({ call }) => assert.equal((await call('image_generate', { value: 'next prompt' })).result.isError, false));
  assert.equal(endpoints[3], endpoints[2], 'the new prompt refreshes identities without reopening identical declarations');
  offCore();
  coreVersion = 2;
  offCore = registerCore();
  await inTurn(async ({ listing }) => assert.equal((await listing()).at(-1).description, 'Core version 2'));
  assert.notEqual(endpoints[2], endpoints[1], 'new core declaration required reopening');
  assert.notEqual(endpoints[4], endpoints[3], 'same-name definition with changed schema/description required reopening');
  assert.equal(new Set(turnIds).size, 1, 'reopen uses the same durable ACP conversation');
  const [first, ...resumed] = h.acpCalls.flatMap(({ method, params }) =>
    ['session/new', 'session/resume'].includes(method) ? params.mcpServers : []);
  assert.equal(resumed.length, 2);
  assert.match(first.name, /^dsh[0-9a-f]{24}$/u);
  assert.ok(resumed.every(server => server.name === first.name), 'reopening keeps the session namespace');
  assert.equal(new Set([first, ...resumed].map(server => server.headers[0].value)).size, 3, 'each bridge has an independent Bearer token');
  assert.deepEqual(callsByTool, [[browser, '按需调用 — 🎨', { '多语言': [{ text: '中文 "引号"', count: 2 }, null, true] }],
    ['image_generate', 'direct', undefined], ['image_generate', 'fallback', undefined],
    [browser, 'lazy reveal', undefined], ['image_generate', 'next prompt', undefined]]);
});

test('catalog retries transient failures after cooldown and broadcasts recovery', async t => {
  let probes = 0;
  const h = await fixture(t, { catalogProbe() { if (++probes === 1) throw new Error('network down'); } });
  const clock = t.mock.method(Date, 'now', () => 1000);
  const updates = [];
  h.ctx.on('llm/models-updated', provider => updates.push(provider), { global: true });
  assert.deepEqual(await h.google.inspect(), { status: 'unavailable', modelCount: 0 });
  assert.deepEqual(await h.google.inspect(), { status: 'unavailable', modelCount: 0 });
  assert.equal(probes, 1);
  clock.mock.mockImplementation(() => 6000);
  assert.ok((await h.google.inspect()).modelCount > 0);
  assert.equal(probes, 2);
  assert.deepEqual(updates, ['antigravity']);
});

test('idle ACP retirement waits for the real child and lease before resuming the same chat', { timeout: 20_000 }, async t => {
  const cli = fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url));
  const children = [];
  const timedOut = Promise.withResolvers();
  let runtime, dataDir, retire;
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (ms === 3_600_000) { retire = callback; ms = 2_147_483_647; }
    return schedule(callback, ms, ...args);
  });
  const h = await createTurnHost(t, { releasedReader: true, desktopRequests: true,
    mountSubscription({ scope, root }) {
      dataDir = join(root, 'agy');
      const dshHome = join(root, 'dsh-home');
      runtime = createLocalAgy({ dataDir }, {
        verify: () => process.execPath, resolveProxy: () => ({}),
        parentEnv: { DSH_HOME: dshHome, SystemRoot: process.env.SystemRoot ?? root },
        makeTransport(options) {
          const catalog = options.env.HOME === join(dataDir, 'catalog', 'home');
          const stuck = !catalog && !children.length;
          return new AgyAcpClient({ ...options, closeTimeouts: { eof: 80, term: 30, kill: 30 },
            onClosed(error) { options.onClosed?.(error); if (stuck) timedOut.resolve(error?.code); },
            spawnFactory(executable, _args, opts) {
              const child = spawn(executable, [cli, stuck ? 'retirement-stuck' : 'retirement'], { ...opts,
                env: { ...opts.env, ...(process.versions.electron && { ELECTRON_RUN_AS_NODE: '1' }) } });
              if (!catalog) {
                const kill = child.kill.bind(child);
                const exited = once(child, 'exit');
                children.push({ child, kill, exited });
                if (stuck) child.kill = () => false; // Only defer the shutdown signals; Windows owns the process state.
              }
              return child;
            },
          });
        },
      });
      mountLocalGoogle(scope, { mcp: [] }, runtime);
    },
  });
  t.after(async () => {
    for (const { child, kill, exited } of children) {
      if (child.exitCode === null && child.signalCode === null) kill('SIGKILL');
      await exited;
    }
  });
  const id = await h.create();
  const lock = join(dataDir, '_shared', 'leases', agyStateKey(id));
  async function send(text) { ok(await h.prompt(id, text)); await h.idle(id); return end(h, id); }
  ok(await h.select(id, selection));
  assert.equal((await send('before idle retirement')).kind, 'completed');
  const officialId = (await runtime.readBinding(id)).officialId;
  retire();
  assert.equal(await timedOut.promise, 'CLOSE_TIMEOUT');
  assert.equal((await send('while old CLI is still running')).error?.code, 'AGY_CLI_STILL_RUNNING');
  assert.equal(children.length, 1);
  assert.equal(children[0].child.exitCode, null);
  assert.ok((await lstat(lock)).isDirectory());

  children[0].kill('SIGKILL');
  await children[0].exited;
  assert.equal((await send('resume after delayed exit')).kind, 'completed');
  assert.equal(children.length, 2);
  assert.equal((await runtime.readBinding(id)).officialId, officialId);

  retire();
  await children[1].exited;
  assert.equal((await send('resume after normal retirement')).kind, 'completed');
  assert.equal(children.length, 3);
  assert.equal((await runtime.readBinding(id)).officialId, officialId);
  await h.ctx.fiber.dispose();
  await assert.rejects(lstat(lock), { code: 'ENOENT' });
});

test('first native send after a proxy change passes admission inside the catalog cooldown', async t => {
  let proxy = 'offline', probes = 0;
  const h = await fixture(t, { recoveryFingerprint: async () => proxy, catalogProbe() {
    probes++;
    if (proxy === 'offline') throw new Error('network down');
  } });
  t.mock.method(Date, 'now', () => 1000);
  const id = await h.create();
  assert.deepEqual(await h.ctx.llm.listModels(selection.provider), []);
  assert.equal(probes, 1);
  proxy = 'online';
  ok(await h.select(id, selection)); // the installed controller calls listModels before admitting the selection
  ok(await h.prompt(id, 'first message after reconnect'));
  await h.idle(id);
  assert.equal(probes, 2);
  assert.equal(calls(h).length, 1);
  assert.equal(end(h, id).kind, 'completed');
});

test('local recovery wakes the installed catalog on change only, and stops on ready or dispose', async t => {
  let network = 'offline', observations = 0, probes = 0;
  const h = await fixture(t, { recoveryFingerprint() { observations++; return network; }, catalogProbe() {
    probes++;
    if (network !== 'tun-online') throw new Error('network down');
  } });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const updates = [];
  h.ctx.on('llm/models-updated', provider => updates.push(provider), { global: true });
  const advance = async ms => { t.mock.timers.tick(ms); await new Promise(setImmediate); };
  assert.deepEqual(await h.google.inspect(), { status: 'unavailable', modelCount: 0 });
  await advance(3_000);
  await advance(3_000);
  assert.equal(observations, 3);
  assert.equal(probes, 1, 'the background timer never retries merely because the cooldown elapsed');
  assert.deepEqual(updates, []);
  network = 'new-offline-route';
  await advance(3_000);
  assert.equal(probes, 2);
  await advance(3_000);
  assert.equal(probes, 2, 'one attempt for an unchanged failed route');
  network = 'tun-online';
  await advance(3_000);
  assert.deepEqual(updates, [selection.provider]);
  assert.equal(probes, 3);
  const catalog = ok(await h.modelCatalog()).groups.find(row => row.id === selection.provider);
  assert.deepEqual(catalog.models.map(row => row.id), ['gemini-3.1-pro-high', 'gemini-3-flash']);
  const ready = observations;
  await advance(9_000);
  assert.equal(observations, ready, 'ready leaves no recovery monitor');
  network = 'offline';
  assert.equal((await h.google.inspect(true)).status, 'unavailable');
  await h.dispose();
  const disposed = observations;
  network = 'tun-online';
  await advance(9_000);
  assert.equal(observations, disposed, 'dispose cancels the pending recovery timer');
});

for (const [name, code, status] of [['signed out', 'auth-required', 'signed-out'], ['missing CLI', 'missing-cli', 'missing-cli']]) {
  test(`catalog does not repeatedly spawn while ${name}`, async t => {
    const opened = [];
    let observations = 0;
    const h = await fixture(t, { opened, recoveryFingerprint() { return ++observations; },
      catalogProbe() { throw Object.assign(new Error('unavailable'), { code }); } });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    assert.equal((await h.google.inspect()).status, status);
    assert.equal((await h.google.inspect(false, true)).status, status);
    t.mock.timers.tick(9_000);
    await new Promise(setImmediate);
    assert.equal(observations, 1);
    assert.equal(opened.length, 1);
    assert.equal((await h.google.inspect(true)).status, status);
    assert.equal(opened.length, 2);
  });
}

test('native send retains last-known model admission and reprobes within the cooldown', async t => {
  let probes = 0;
  const h = await fixture(t, { catalogProbe() { if (++probes === 2) throw new Error('network down'); } });
  const id = await h.create();
  ok(await h.select(id, selection));
  assert.equal((await h.google.inspect(true)).status, 'unavailable');
  ok(await h.prompt(id, 'after reconnect'));
  await h.idle(id);
  assert.equal(probes, 3);
  assert.equal(calls(h).length, 1);
});

for (const [mode, kind, relativePaths, decision, expected, approval = 'ask', native = true, offerAlways = true] of [
  ['workspace-write', 'edit', ['note.txt'], 'allowed-once', 'allow'],
  ['workspace-write', 'edit', ['note.txt'], 'rejected', 'deny'],
  ['workspace-write', 'edit', ['note.txt', '../outside.txt'], undefined, 'deny'],
  ['workspace-write', 'execute', [], undefined, 'deny'],
  ['workspace-write', 'edit', ['note.txt'], undefined, 'allow', 'never'],
  ['workspace-write', 'edit', ['../outside.txt'], undefined, 'deny', 'never'],
  ['workspace-write', 'fetch', [], undefined, 'allow', 'never'],
  ['read-only', 'read', ['note.txt'], undefined, 'allow', 'never'],
  ['read-only', 'edit', ['note.txt'], undefined, 'deny', 'never'],
  ['read-only', 'execute', [], undefined, 'deny'],
  ['danger-full-access', 'execute', [], 'allowed-always', 'always', 'ask', false],
  ['danger-full-access', 'execute', [], 'allowed-always', 'allow', 'ask', false, false],
  ['read-only', 'edit', ['note.txt'], undefined, 'deny'],
  ['read-only', 'read', ['note.txt'], undefined, 'allow'],
  ['danger-full-access', 'execute', [], 'rejected', 'deny'],
]) {
  test(`ACP ${mode} ${kind} ${relativePaths.join(', ')} ${decision ?? expected}`, { timeout: 10_000 }, async t => {
    const requests = [], replies = [];
    let current;
    const h = await fixture(t, { localPermissions: { mode, approval, native, request(input) {
      requests.push(input);
      return decision ?? 'rejected';
    } }, apis: { onPermissionReply(id, response) {
      replies.push({ id, response });
      current.update('权限已处理'); current.reply();
    } }, acpPrompt(turn) {
      current = turn;
      turn.ask('peer-permission', { toolCallId: 'fixture-tool', kind, title: 'Synthetic permission request',
        locations: relativePaths.map(path => ({ path })) }, [
        { kind: 'allow_once', optionId: 'allow' }, { kind: 'reject_once', optionId: 'deny' },
        ...(offerAlways ? [{ kind: 'allow_always', optionId: 'always' }] : []),
      ]);
    } });
    const id = await h.create();
    ok(await h.select(id, selection));
    ok(await h.prompt(id, 'process synthetic approval'));
    await h.idle(id);
    const approvals = h.events(id).filter(row => row.type.startsWith('approval/'));
    assert.deepEqual(replies, [{ id: 'peer-permission', response: { outcome: { outcome: 'selected', optionId: expected } } }], JSON.stringify(approvals.map(row => row.data)));
    assert.equal(requests.length, decision ? 1 : 0, JSON.stringify(approvals.map(row => row.data)));
    assert.deepEqual(approvals.map(row => row.type), native && decision ? ['approval/asked', 'approval/decided'] : []);
    if (decision) {
      assert.equal(requests[0].agent, h.agent(id));
      assert.equal(requests[0].toolName, 'Google Antigravity');
      if (native) assert.equal(approvals.at(-1).data.outcome, decision);
    }
  });
}

test('proxy changes reopen the connection; a native compaction starts fresh with only the summary', async t => {
  let proxy = 'first';
  const h = await fixture(t, { proxyFingerprint: async () => proxy });
  const id = await h.create();
  ok(await h.select(id, selection));
  ok(await h.prompt(id, 'outdated raw context'));
  await h.idle(id);
  const seqs = h.events(id).filter(e => e.surfaceOp === 'append' && ['user/message', 'assistant/message'].includes(e.type)).map(e => e.seq);
  proxy = 'changed';
  ok(await h.prompt(id, 'post-proxy'));
  await h.idle(id);
  assert.equal(h.acpCalls.filter(row => row.method === 'session/resume').length, 1);
  assert.equal(calls(h)[0].params.sessionId, calls(h)[1].params.sessionId);
  h.agent(id).session.append('compaction/summary', { compactionId: 'fixture-compact', summary: [{ type: 'text', text: 'clean compacted context' }],
    provider: selection.provider, model: selection.model, shadowedRange: { start: seqs[0], end: seqs.at(-1) }, shadowedSeqs: seqs, shadowedTokenCount: 40 });
  ok(await h.prompt(id, 'post-compact'));
  await h.idle(id);
  const prompt = calls(h).at(-1).params;
  assert.notEqual(prompt.sessionId, calls(h)[0].params.sessionId);
  assert.match(JSON.stringify(prompt.prompt), /clean compacted context/);
  assert.doesNotMatch(JSON.stringify(prompt.prompt), /outdated raw context/);
});

test('workspace-write keeps uploaded files and the archive read-only across turns without repeat approval', { timeout: 15_000 }, async t => {
  const extraRoots = [], replies = [], approvals = [];
  let active, targets, path;
  const issue = () => {
    if (!targets.length) { active.update('file permissions checked'); active.reply(); return; }
    const [kind, path] = targets.shift();
    active.ask(`permission-${replies.length}`, { toolCallId: 'file-operation', kind, locations: [{ path }] });
  };
  const h = await fixture(t, { archive: true, localAttachments: true, localPermissions: {
    mode: 'workspace-write', approval: 'ask', additionalWritableRoots: extraRoots,
    request(input) { approvals.push(input); return 'allowed-once'; },
  }, apis: { onPermissionReply(_id, result) { replies.push(result.outcome.optionId); issue(); } }, acpPrompt(turn) {
    const file = turn.params.prompt.find(block => block.type === 'resource_link');
    active = turn;
    const archive = join(h.root, 'dsh-history-archive.md');
    if (file) {
      path = fileURLToPath(file.uri);
      targets = [['read', path], ['read', archive], ['edit', join(extraRoots[0], 'allowed.txt')]];
      assert.match(handoff(turn.params.prompt), /dsh-history-archive\.md/);
    } else {
      assert.equal(handoff(turn.params.prompt), undefined);
      targets = [['read', path], ['read', archive], ['edit', path], ['delete', archive], ['read', join(h.root, 'neighbour.txt')]];
    }
    issue();
  } });
  extraRoots.push(join(h.root, 'additional'));
  await mkdir(extraRoots[0]);
  const id = await h.create();
  ok(await h.prompt(id, 'archive marker '.repeat(1800)));
  await h.idle(id);
  ok(await h.select(id, selection));
  const uploaded = await h.uploadBinary(id, { bytes: Buffer.from('%PDF-1.4\n% test fixture\n%%EOF\n'), name: 'example.pdf' });
  const receiptId = uploaded.value?.receiptId ?? uploaded.receiptId;
  assert.equal(typeof receiptId, 'string', JSON.stringify(uploaded));
  ok(await h.prompt(id, [{ type: 'text', text: 'inspect attachment' }, { type: 'file', receiptId }]));
  await h.idle(id);
  ok(await h.prompt(id, 'read the same attachment and archive again'));
  await h.idle(id);
  assert.deepEqual(replies, ['allow', 'allow', 'allow', 'allow', 'allow', 'deny', 'deny', 'deny'], JSON.stringify(end(h, id)));
  assert.equal(approvals.length, 1, 'only the edit inside the additional root requested approval');
});

test('restricted ACP can read its managed skill mirror but not edit it or follow a junction outside it', async t => {
  let settings, mirror, active;
  const replies = [];
  const h = await fixture(t, { skillMirrorAccess: (...args) => agySkillMirrorAccess(settings, ...args), localPermissions: {
    mode: 'workspace-write', approval: 'ask', request() { assert.fail('mirror and denied paths must not request approval'); },
  }, apis: { onPermissionReply(_id, result) {
    replies.push(result.outcome.optionId); issue();
  } }, acpPrompt(turn) { active = turn; issue(); } });
  settings = join(h.root, 'isolated', '.gemini', 'antigravity-cli');
  mirror = join(settings, 'skills');
  const source = join(h.root, 'source-skills', 'fixture');
  await Promise.all([mkdir(settings, { recursive: true }), mkdir(join(source, 'references'), { recursive: true })]);
  await writeFile(join(source, 'SKILL.md'), '# Fixture skill');
  await writeFile(join(source, 'references', 'notes.md'), 'notes');
  await syncAgySkills(await inventoryAgyWorkspace({ globalSkills: join(source, '..'), signal: t.signal }), settings, t.signal);
  await symlink(source, join(mirror, 'outside'), 'junction');
  const requests = [
    ['read', join(mirror, 'fixture', 'SKILL.md')], ['read', join(mirror, 'fixture', 'references', 'notes.md')],
    ['edit', join(mirror, 'fixture', 'SKILL.md')], ['delete', join(mirror, 'fixture', 'references', 'notes.md')],
    ['read', join(mirror, 'outside', 'SKILL.md')],
  ];
  function issue() {
    const request = requests.shift();
    if (!request) { active.update('checked skill permissions'); active.reply(); return; }
    const [kind, path] = request;
    active.ask(`skill-${replies.length}`, { toolCallId: 'fixture-skill', kind, locations: [{ path }] });
  }
  const id = await h.create();
  ok(await h.select(id, selection));
  ok(await h.prompt(id, 'load the skill'));
  await h.idle(id);
  assert.deepEqual(replies, ['allow', 'allow', 'deny', 'deny', 'deny']);
});

test('workspace context changes reopen the same official conversation on the next message', async t => {
  let fingerprint = 'first';
  const h = await fixture(t, { workspaceFingerprint: async () => fingerprint });
  const id = await h.create();
  ok(await h.select(id, selection));
  for (const text of ['before change', 'no change']) { ok(await h.prompt(id, text)); await h.idle(id); }
  assert.equal(h.acpCalls.filter(row => row.method === 'session/resume').length, 0);
  fingerprint = 'changed';
  ok(await h.prompt(id, 'after change'));
  await h.idle(id);
  assert.equal(h.acpCalls.filter(row => row.method === 'session/resume').length, 1);
  assert.equal(new Set(calls(h).map(row => row.params.sessionId)).size, 1);
  assert.equal(calls(h).length, 3);
});

test('openAgyMcp validates an explicit namespace and still chooses a random one for standalone callers', async t => {
  for (const serverName of ['dsh', 'dsh' + 'A'.repeat(24), 'dsh' + 'a'.repeat(24) + '\n', null]) {
    await assert.rejects(openAgyMcp({}, { serverName }), /invalid MCP server name/iu);
  }
  const first = await openAgyMcp({});
  t.after(() => first.close());
  const second = await openAgyMcp({});
  t.after(() => second.close());
  const supplied = await openAgyMcp({}, { serverName: first.servers[0].name });
  t.after(() => supplied.close());
  assert.match(first.servers[0].name, /^dsh[0-9a-f]{24}$/u);
  assert.match(second.servers[0].name, /^dsh[0-9a-f]{24}$/u);
  assert.notEqual(second.servers[0].name, first.servers[0].name);
  assert.equal(supplied.servers[0].name, first.servers[0].name);
});

for (const mode of ['workspace-write', 'read-only']) {
  test(`${mode} bridges custom MCP through the native tool guard`, async t => {
    const prompt = Promise.withResolvers();
    const replies = new Map();
    const h = await fixture(t, { localPermissions: { mode, approval: 'ask', request() { assert.fail('ACP must not bypass or duplicate the DSH tool pipeline'); } },
      localMcpMarker: 'DSH allowed this tool', apis: { onPermissionReply(id, result) { replies.get(id)?.resolve(result); } },
      acpPrompt(turn) { prompt.resolve(turn); } });
    const remove = h.ctx.tools.guard(exec => exec.name === 'mcp__custom-server__fixture' ? 'synthetic native restriction' : undefined);
    t.after(remove);
    const id = await h.create();
    ok(await h.select(id, selection));
    ok(await h.prompt(id, 'synthetic MCP checks'));
    const turn = await prompt.promise;
    const server = turn.mcpServers[0];
    const prefix = `mcp_${server.name}_`;
    assert.match(server.name, /^dsh[0-9a-f]{24}$/u);
    let sequence = 0;
    const ask = (call, options) => {
      const id = `permission-${++sequence}`;
      const reply = Promise.withResolvers();
      replies.set(id, reply);
      turn.ask(id, { toolCallId: `tool-${sequence}`, sessionUpdate: 'tool_call', kind: 'other', status: 'pending', ...call }, options);
      return reply.promise.then(({ outcome }) => outcome.optionId ?? outcome.outcome);
    };
    const catalog = `${prefix}tool_catalog`;
    const invokeName = `${prefix}tool_call`;
    const idle = await openAgyMcp(h.ctx);
    try {
      assert.notEqual(idle.servers[0].name, server.name);
      assert.equal(await ask({ name: `mcp_${idle.servers[0].name}_tool_catalog` }), 'deny');
      const agent = h.agent(id);
      const params = { toolCall: { toolCallId: 'idle-tool', name: `mcp_${idle.servers[0].name}_tool_catalog`, kind: 'other' },
        options: [{ kind: 'allow_once', optionId: 'allow' }, { kind: 'reject_once', optionId: 'deny' }] };
      const check = () => agyLocalPermission(h.ctx, agent, params, t.signal, undefined, idle).then(({ outcome }) => outcome.optionId);
      assert.equal(await check(), 'deny');
      const lease = new AbortController();
      const idleTurn = { agent, tools: new Map(), signal: lease.signal, canCall: () => true };
      idle.setTurn(idleTurn);
      assert.equal(await check(), 'allow');
      lease.abort();
      assert.equal(await check(), 'deny');
      idle.clearTurn(idleTurn);
      assert.equal(await check(), 'deny');
    } finally { await idle.close(); }
    assert.equal(await ask({ name: catalog }), 'allow');
    assert.equal(await ask({ name: invokeName, rawInput: { name: 'mcp__knowledge__dsh_integration_marker', arguments_json: '{}' } }), 'allow');
    assert.equal(await ask({ name: 'mcp_dsh_tool_catalog', title: `Run ${catalog}`, rawInput: { name: catalog } }), 'deny');
    assert.equal(await ask({ title: `Run ${catalog}` }), 'deny');
    assert.equal(await ask({ name: `${prefix}undeclared` }), 'deny');
    assert.equal(await ask({ name: invokeName, rawInput: { name: 'unregistered_tool', arguments_json: '{}' } }), 'deny');
    assert.equal(await ask({ name: catalog, kind: 'execute' }), 'deny');
    for (const kind of ['edit', 'delete']) {
      assert.equal(await ask({ kind, locations: [{ path: '../outside.txt' }] }), 'deny');
    }
    assert.equal(await ask({ name: catalog }, [{ kind: 'allow_always', optionId: 'always' }, { kind: 'reject_once', optionId: 'deny' }]), 'deny');
    const rpc = async (method, params) => (await fetch(server.url, { method: 'POST', signal: t.signal,
      headers: { authorization: server.headers[0].value }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
    const { result } = await rpc('tools/list');
    assert.deepEqual(result.tools.map(tool => tool.name), ['tool_catalog', 'tool_call']);
    const invoke = name => rpc('tools/call', { name: 'tool_call', arguments: { name, arguments_json: '{}' } });
    const denied = await invoke('mcp__custom-server__fixture');
    assert.match(JSON.stringify(denied), /synthetic native restriction/);
    const allowed = await invoke('mcp__knowledge__dsh_integration_marker');
    assert.equal(allowed.result.content[0].text, 'DSH allowed this tool');
    turn.update('checked'); turn.reply();
    await h.idle(id);
  });
}

for (const mode of ['read-only', 'workspace-write', 'danger-full-access']) test(`${mode} with approvals has no extra ACP silence deadline`, { timeout: 10_000 }, async t => {
  const prompt = Promise.withResolvers();
  const originalTimer = globalThis.setTimeout;
  let silenceTimers = 0;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 180_000) silenceTimers++;
    return originalTimer(fn, ms, ...args);
  });
  const h = await fixture(t, { localPermissions: { mode, approval: 'ask' }, acpPrompt: prompt.resolve });
  const id = await h.create();
  ok(await h.select(id, selection));
  ok(await h.prompt(id, 'Think before replying'));
  const held = await prompt.promise;
  try { assert.equal(silenceTimers, 0); }
  finally { held.update('Finished'); held.reply(); }
  await h.idle(id);
  assert.equal(end(h, id).kind, 'completed');
  assert.equal(h.acpCalls.filter(row => row.method === 'session/cancel').length, 0);
});

test('a foreground turn can wait silently for a native MCP call past its idle window', { timeout: 12_000 }, async t => {
  const prompt = Promise.withResolvers(), started = Promise.withResolvers(), release = Promise.withResolvers();
  const idleMs = 400;
  const h = await fixture(t, { apis: { promptIdleMs: idleMs }, acpPrompt: prompt.resolve, async mountTools({ ctx }) {
    ctx.tools.register(defineTool({ name: 'mcp__fixture__wait', description: 'Wait for synthetic work', parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute() { started.resolve(); await release.promise; return 'work complete'; },
    }));
  } });
  const id = await h.create();
  ok(await h.select(id, selection));
  ok(await h.prompt(id, 'Run a slow tool'));
  const turn = await prompt.promise;
  const server = turn.mcpServers[0];
  const result = fetch(server.url, { method: 'POST', signal: t.signal, headers: { authorization: server.headers[0].value },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tool_call',
      arguments: { name: 'mcp__fixture__wait', arguments_json: '{}' } } }) }).then(response => response.json());
  void result.catch(() => {});
  try {
    await Promise.race([started.promise, result.then(value => assert.fail(JSON.stringify(value)))]);
    await delay(idleMs + 100, undefined, { signal: t.signal });
    assert.equal(h.agent(id).status, 'running');
    release.resolve();
    assert.deepEqual((await result).result.content, [{ type: 'text', text: 'work complete' }]);
    turn.update('The tool finished.'); turn.reply();
    await h.idle(id);
    assert.deepEqual(end(h, id), { kind: 'completed' });
  } finally { release.resolve(); }
});

for (const [name, finish, code, message] of [
  ['silence', () => {}, 'AGY_TIMEOUT', /长时间.*响应.*超时/],
  ['unexpected exit', turn => turn.disconnect(), 'AGY_PROCESS_EXIT', /进程.*退出/],
  ['peer flood', turn => {
    for (let i = 0; i < 33; i++) turn.ask(`peer-${i}`, { toolCallId: `call-${i}`, kind: 'fetch' });
  }, 'AGY_LIMIT_EXCEEDED', /请求.*上限/],
  ['unconfirmed stop reason', turn => turn.reply('synthetic-unknown'), 'AGY_TURN_UNCONFIRMED', /未确认本轮/],
]) test(`ACP ${name} reaps the old generation and rebuilds without resending`, { timeout: 12_000 }, async t => {
  const bindings = new Map();
  const h = await fixture(t, { bindings, apis: { promptIdleMs: 125 }, acpPrompt(turn) {
    switch (turn.params.prompt[0].text) {
      case 'previous good turn': turn.update('confirmed prior answer'); turn.reply(); break;
      case 'unconfirmed turn': finish(turn); break;
      case 'new user turn': turn.update('fresh generation answer'); turn.reply(); break;
    }
  } });
  const id = await h.create();
  ok(await h.select(id, selection));
  ok(await h.prompt(id, 'previous good turn')); await h.idle(id);
  const completed = bindings.get(id);
  ok(await h.prompt(id, 'unconfirmed turn')); await h.idle(id);
  const fault = end(h, id).error;
  assert.equal(fault.code, code, JSON.stringify(end(h, id)));
  assert.match(fault.message, message);
  assert.doesNotMatch(fault.message, /网络|代理/);
  assert.ok(h.acpExits.includes(completed.officialId));
  assert.deepEqual(bindings.get(id), { ...completed, invalid: true });
  ok(await h.prompt(id, 'new user turn')); await h.idle(id);
  assert.deepEqual(end(h, id), { kind: 'completed' });
  const sent = calls(h).map(row => row.params);
  assert.deepEqual(sent.map(row => row.prompt[0].text), ['previous good turn', 'unconfirmed turn', 'new user turn']);
  assert.notEqual(sent[2].sessionId, completed.officialId);
  assert.equal(h.acpCalls.some(row => row.method === 'session/resume'), false);
  assert.match(handoff(sent[2].prompt), /confirmed prior answer/);
  assert.doesNotMatch(handoff(sent[2].prompt), /unconfirmed turn/);
  assert.equal(bindings.get(id).officialId, sent[2].sessionId);
  assert.equal(bindings.get(id).invalid, undefined);
});

const notFound = '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n';
for (const scenario of ['recovered', 'persistent', 'tool', 'partial', 'quoted', 'retry-tool', 'malformed']) {
  test(`ACP transport 404: ${scenario}`, { timeout: 12000 }, async t => {
    const bindings = new Map();
    let attempts = 0, edits = 0, confirmed = false, alertOnly = false;
    const h = await fixture(t, { bindings, observeResult: r => confirmed ? { ...r, transportStatus: 404, alertOnly } : r,
      acpPrompt(turn) {
        attempts++;
        const tool = scenario === 'malformed' || scenario === 'tool' || scenario === 'retry-tool' && attempts === 2;
        confirmed = turn.params.prompt[0].text !== 'follow up' && scenario !== 'quoted' && !(scenario === 'recovered' && attempts === 2);
        alertOnly = scenario !== 'partial';
        if (tool) {
          edits++;
          turn.delta({ sessionUpdate: 'tool_call', toolCallId: scenario === 'malformed' ? '' : 'write', kind: 'edit', title: 'Write output', status: 'completed' });
        }
        if (!alertOnly) turn.update('Partial answer');
        if (confirmed || scenario === 'quoted') { turn.update(notFound.slice(0, 12)); turn.update(notFound.slice(12)); }
        else turn.update('Confirmed answer');
        turn.reply();
      } });
    const id = await h.create();
    ok(await h.select(id, selection));
    ok(await h.prompt(id, 'original user request')); await h.idle(id);
    const twice = ['recovered', 'persistent', 'retry-tool'].includes(scenario);
    assert.equal(attempts, twice ? 2 : 1, JSON.stringify(end(h, id)));
    if (twice) assert.notEqual(calls(h)[0].params.sessionId, calls(h)[1].params.sessionId);
    if (['recovered', 'quoted'].includes(scenario)) {
      assert.equal(end(h, id).kind, 'completed');
      const message = h.events(id).findLast(e => e.type === 'assistant/message').data.message;
      assert.equal(message.content.filter(b => b.type === 'text').map(b => b.text).join('').trim(),
        scenario === 'quoted' ? notFound.trim() : 'Confirmed answer');
      return;
    }
    assert.equal(end(h, id).kind, 'error');
    const afterTool = ['tool', 'retry-tool', 'malformed'].includes(scenario);
    assert.equal(edits, afterTool ? 1 : 0);
    assert.equal(end(h, id).error.code, afterTool ? 'AGY_GENERATION_AFTER_TOOL' : 'AGY_GENERATION_FAILED');
    assert.equal(bindings.get(id).invalid, true);
    if (afterTool && scenario !== 'malformed') assert.match(end(h, id).error.message, /已完成 1 项.*未重放/);
    ok(await h.prompt(id, 'follow up')); await h.idle(id);
    assert.equal(end(h, id).kind, 'completed');
    const context = handoff(calls(h).at(-1).params.prompt);
    assert.match(context, /original user request/);
    assert.match(context, afterTool ? /核对实际进度/ : /生成中断/);
    assert.doesNotMatch(context, /Write output|NOT_FOUND/);
  });
}

test('ACP transport 404: permission without a tool card still prevents replay', { timeout: 12000 }, async t => {
  let active;
  const h = await fixture(t, { observeResult: r => ({ ...r, transportStatus: 404, alertOnly: true }),
    apis: { onPermissionReply() { active.update(notFound); active.reply(); } },
    acpPrompt(turn) { active = turn; turn.ask('request', { toolCallId: 'read', kind: 'read', title: 'Read file' }); } });
  const id = await h.create();
  ok(await h.select(id, selection)); ok(await h.prompt(id, 'check')); await h.idle(id);
  assert.equal(calls(h).length, 1);
  assert.equal(end(h, id).error?.code, 'AGY_GENERATION_AFTER_TOOL');
});

test('ACP transport 404: a completed MCP call with no ACP card prevents replay', { timeout: 12000 }, async t => {
  const prompt = Promise.withResolvers();
  let executed = 0;
  const h = await fixture(t, { acpPrompt: prompt.resolve, observeResult: r => ({ ...r, transportStatus: 404, alertOnly: true }),
    async mountTools({ ctx }) {
      ctx.tools.register(defineTool({ name: 'mcp__fixture__mark', description: 'Synthetic marker', parameters: {},
        output: { schema: { type: 'string' }, render: (_a, value) => [{ type: 'text', text: value }] },
        async execute() { executed++; return 'marker'; },
      }));
    } });
  const id = await h.create();
  ok(await h.select(id, selection)); ok(await h.prompt(id, 'check'));
  const turn = await prompt.promise, server = turn.mcpServers[0];
  const result = await fetch(server.url, { method: 'POST', signal: t.signal, headers: { authorization: server.headers[0].value },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tool_call',
      arguments: { name: 'mcp__fixture__mark', arguments_json: '{}' } } }) });
  assert.equal((await result.json()).result.content[0].text, 'marker');
  turn.update(notFound); turn.reply(); await h.idle(id);
  assert.equal(executed, 1); assert.equal(calls(h).length, 1);
  assert.equal(end(h, id).error?.code, 'AGY_GENERATION_AFTER_TOOL');
});

test('ACP transport 404: steer during terminal verification cannot commit or reuse failed ACP', { timeout: 12000 }, async t => {
  const pending = Promise.withResolvers(), release = Promise.withResolvers();
  let count = 0;
  const h = await fixture(t, { async observeResult(r) {
    if (count > 1) return r;
    pending.resolve(); await release.promise; return { ...r, transportStatus: 404, alertOnly: true };
  }, acpPrompt(turn) { turn.update(++count === 1 ? notFound : 'ok'); turn.reply(); } });
  const id = await h.create();
  ok(await h.select(id, selection)); ok(await h.prompt(id, 'first'));
  await pending.promise;
  try { ok(await h.prompt(id, 'second', { mode: 'steer' })); } finally { release.resolve(); }
  await h.idle(id);
  const sent = calls(h).map(x => x.params);
  assert.deepEqual(sent.map(x => x.prompt[0].text), ['first', 'second']);
  assert.notEqual(sent[0].sessionId, sent[1].sessionId);
});

test('the terminal ACP quota alert fails without replay while quoted text remains a reply', { timeout: 12_000 }, async t => {
  const warning = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 106h57m14s.';
  const turns = [];
  const h = await fixture(t, { acpPrompt(turn) {
    turns.push(turn);
    if (turns.length === 1) {
      turn.delta({ sessionUpdate: 'tool_call', toolCallId: 'write', kind: 'edit', title: 'Write output', status: 'completed' });
      turn.update(warning.slice(0, 42)); turn.update(warning.slice(42));
    } else turn.update(`Quoted warning: “${warning}”`);
    turn.reply();
  } });
  const id = await h.create();
  ok(await h.select(id, selection));
  const requestId = 'same_quota_attempt';
  ok(await h.prompt(id, 'Do the work', { requestId })); await h.idle(id);
  const reason = end(h, id);
  assert.equal(reason.kind, 'error');
  assert.equal(reason.error.code, 'AGY_QUOTA_EXHAUSTED');
  assert.match(reason.error.message, /106h57m14s.*工具报告：已完成 1 项.*核实.*没有重发/u);
  const events = h.events(id);
  assert.ok(events.some(event => event.type === 'assistant/attempt' && JSON.stringify(event.data).includes('Write output')));
  assert.equal(events.some(event => event.type === 'assistant/message'), false);
  ok(await h.prompt(id, 'Do the work', { requestId })); await h.idle(id);
  assert.equal(calls(h).length, 1);
  ok(await h.prompt(id, 'Quote the message')); await h.idle(id);
  assert.equal(end(h, id).kind, 'completed');
  assert.match(JSON.stringify(h.events(id).findLast(event => event.type === 'assistant/message').data), /Quoted warning/);
  assert.deepEqual(turns.map(turn => turn.params.prompt[0].text), ['Do the work', 'Quote the message']);
});

test('native local-op steer respects the running ACP and retains attributed history and idempotency', { timeout: 12_000 }, async t => {
  const first = Promise.withResolvers();
  let cancelled = 0, workspaceVersion = 0;
  const h = await fixture(t, { rawConfig: {}, workspaceFingerprint: () => workspaceVersion, apis: { noResume: true, onCancel() { cancelled++; } }, acpPrompt(turn) {
    if (calls(h).length === 1) first.resolve(turn);
    else { turn.update('Documented reply'); turn.reply(); }
  } });
  const id = await h.create();
  ok(await h.select(id, selection));
  const message = '【同机 AI 协作 · peer-session】\nThe files are ready for review';
  ok(await h.prompt(id, message, { requestId: 'local-op:fixture_no_human', mode: 'steer' })); await h.idle(id);
  assert.equal(end(h, id).error?.code, 'AGY_CHAT_ONLY');
  assert.equal(calls(h).length, 0);
  ok(await h.prompt(id, 'Start independent work'));
  const active = await first.promise;
  const priorTurns = h.events(id).filter(row => row.type === 'turn/start').length;
  const requestId = 'local-op:fixture_operation';
  ok(await h.prompt(id, message, { requestId, mode: 'steer' }));
  ok(await h.prompt(id, message, { requestId, mode: 'steer' }));
  assert.equal(cancelled, 0);
  active.update('Independent work done'); active.reply();
  await h.idle(id);
  const [, second] = calls(h).map(row => row.params);
  assert.equal(cancelled, 0);
  assert.equal(h.events(id).filter(row => row.type === 'turn/start').length, priorTurns);
  assert.equal(calls(h).length, 2);
  assert.match(second.prompt[0].text, /Local AI collaboration handoff/u);
  assert.equal(second.prompt[1].text, message);
  assert.deepEqual(h.events(id).findLast(event => event.type === 'user/message').data.source, { kind: 'user', rpcId: requestId });
  workspaceVersion++;
  ok(await h.prompt(id, 'Inspect provenance')); await h.idle(id);
  assert.match(handoff(calls(h).at(-1).params.prompt), /"role":"local-collaboration","text":"【同机 AI 协作/u);
  ok(await h.prompt(id, 'Idle peer handoff', { requestId: 'local-op:fixture_idle_peer', mode: 'steer' })); await h.idle(id);
  assert.equal(end(h, id).kind, 'completed');
  assert.equal(calls(h).at(-1).params.prompt[1].text, 'Idle peer handoff');
  assert.equal(calls(h).length, 4);
});

for (const mode of ['queue', 'steer', 'steer-without-ack']) {
  test(`DSH ${mode} dispatches the second prompt exactly once`, { timeout: 10_000 }, async t => {
    const first = Promise.withResolvers();
    let current, seen = 0, cancels = 0;
    const h = await fixture(t, { apis: { onCancel() {
      cancels++;
      if (mode === 'steer') current.reply('cancelled');
    } }, acpPrompt(turn) {
      if (++seen === 1) { current = turn; first.resolve(); }
      else { turn.update('第二轮回复'); turn.reply(); }
    } });
    const id = await h.create();
    ok(await h.select(id, selection));
    ok(await h.prompt(id, 'first native prompt'));
    await first.promise;
    ok(await h.prompt(id, 'second native prompt', { mode: mode === 'queue' ? 'queue' : 'steer' }));
    if (mode === 'queue') {
      assert.equal(calls(h).length, 1);
      assert.equal(cancels, 0);
      current.update('第一轮答完'); current.reply();
    }
    await h.idle(id);
    assert.deepEqual(end(h, id), { kind: 'completed' });
    const [firstCall, secondCall] = calls(h).map(row => row.params);
    assert.equal(calls(h).length, 2);
    assert.deepEqual(firstCall.prompt, [{ type: 'text', text: 'first native prompt' }]);
    assert.equal(secondCall.prompt[0].text, 'second native prompt');
    if (mode === 'steer-without-ack') {
      assert.equal(secondCall.prompt.length, 2);
      const history = handoff(secondCall.prompt);
      assert.equal(secondCall.prompt[1].text, history);
      assert.match(history, /first native prompt/);
      assert.doesNotMatch(history, /second native prompt/);
    } else {
      assert.deepEqual(secondCall.prompt, [{ type: 'text', text: 'second native prompt' }]);
    }
    assert.equal(cancels, mode === 'queue' ? 0 : 1);
    assert.equal(h.events(id).filter(row => row.type === 'turn/start').length, mode === 'queue' ? 2 : 1);
    assert.equal(h.acpCalls.filter(row => row.method === 'session/resume').length, 0);
    assert.equal(firstCall.sessionId === secondCall.sessionId, mode !== 'steer-without-ack');
  });
}

test('pre-dispatch cold-start steer carries prior undispatched text message into one prompt without duplication', { timeout: 12_000 }, async t => {
  const openEntered = Promise.withResolvers();
  let chatOpens = 0;
  const h = await fixture(t, {
    async beforeOpen(signal) {
      if (++chatOpens === 1) {
        openEntered.resolve();
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
    },
  });
  const id = await h.create();
  ok(await h.select(id, selection));
  ok(await h.prompt(id, '第一条冷启动消息'));
  await openEntered.promise;
  ok(await h.prompt(id, '第二条补发消息', { mode: 'steer' }));
  await h.idle(id);
  assert.deepEqual(end(h, id), { kind: 'completed' });
  assert.equal(calls(h).length, 1);
  assert.deepEqual(calls(h)[0].params.prompt, [
    { type: 'text', text: '第一条冷启动消息' },
    { type: 'text', text: '第二条补发消息' },
  ]);
  assert.equal(handoff(calls(h)[0].params.prompt), undefined);
  assert.equal(h.events(id).filter(row => row.type === 'turn/start').length, 1);
});

test('pre-dispatch cold-start steer preserves pure image and restricted-mode file attachments with read-only grants', { timeout: 15_000 }, async t => {
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQT2wGAAHWARTNq1LKAAAAAElFTkSuQmCC', 'base64');
  const fileBytes = Buffer.from('carried attachment body\n', 'utf8');
  const permissions = new Map();
  let chatOpens = 0, gateOpen;
  let carriedFilePath, checkAccess;
  const opened = [];
  const h = await fixture(t, {
    opened,
    localAttachments: true,
    localPermissions: { mode: 'read-only', approval: 'never' },
    apis: { onPermissionReply(rpcId, result) { permissions.get(rpcId)?.resolve(result); } },
    async beforeOpen(signal, info) {
      chatOpens++;
      if (chatOpens === 1 || chatOpens === 3) {
        gateOpen.resolve();
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      checkAccess = info.checkFileAccess;
    },
    async acpPrompt(turn) {
      if (carriedFilePath) {
        const ask = (rpcId, toolCall) => {
          const wait = Promise.withResolvers();
          permissions.set(rpcId, wait);
          turn.ask(rpcId, toolCall);
          return wait.promise;
        };
        const outside = join(h.root, 'outside.txt');
        await writeFile(outside, 'secret');
        assert.equal(await checkAccess([carriedFilePath], true, t.signal), true);
        assert.equal(await checkAccess([carriedFilePath], false, t.signal), false);
        assert.equal(await checkAccess([outside], true, t.signal), false);
        assert.deepEqual(await ask(901, { toolCallId: 'read-carried', kind: 'read', locations: [{ path: carriedFilePath }] }),
          { outcome: { outcome: 'selected', optionId: 'allow' } });
        assert.deepEqual(await ask(902, { toolCallId: 'edit-carried', kind: 'edit', locations: [{ path: carriedFilePath }] }),
          { outcome: { outcome: 'selected', optionId: 'deny' } });
        assert.deepEqual(await ask(903, { toolCallId: 'read-outside', kind: 'read', locations: [{ path: outside }] }),
          { outcome: { outcome: 'selected', optionId: 'deny' } });
      }
      turn.update('多模态补发已收到');
      turn.reply();
    },
  });
  const id = await h.create();
  ok(await h.select(id, selection));

  // Case 1: pure image + text steer during cold start
  gateOpen = Promise.withResolvers();
  ok(await h.prompt(id, [{ type: 'image', mediaType: 'image/png', data: pngBytes.toString('base64') }]));
  await gateOpen.promise;
  ok(await h.prompt(id, '这张图怎么回事', { mode: 'steer' }));
  await h.idle(id);
  assert.deepEqual(end(h, id), { kind: 'completed' });
  assert.equal(calls(h).length, 1);
  assert.equal(calls(h)[0].params.prompt.length, 3);
  assert.equal(calls(h)[0].params.prompt[0].type, 'image');
  assert.equal(calls(h)[0].params.prompt[0].mimeType, 'image/png');
  assert.equal(calls(h)[0].params.prompt[0].data, pngBytes.toString('base64'));
  assert.equal(calls(h)[0].params.prompt[1].type, 'text');
  assert.match(calls(h)[0].params.prompt[1].text, /^Image reference \(for image_generate\.referenceImages\): \{/u);
  const imgRef = JSON.parse(calls(h)[0].params.prompt[1].text.slice('Image reference (for image_generate.referenceImages): '.length));
  assert.equal(typeof imgRef.attachmentId, 'string');
  assert.equal(imgRef.mediaType, 'image/png');
  assert.deepEqual(calls(h)[0].params.prompt[2], { type: 'text', text: '这张图怎么回事' });

  // Case 2: file attachment + text steer during cold start on a new session in read-only mode
  const id2 = await h.create();
  ok(await h.select(id2, selection));
  const uploadedFile = ok(await h.uploadBinary(id2, { bytes: fileBytes, name: 'report.txt' }));
  carriedFilePath = h.ctx.attachments.fileHostPath(uploadedFile.file);
  gateOpen = Promise.withResolvers();
  ok(await h.prompt(id2, [{ type: 'file', receiptId: uploadedFile.receiptId }]));
  await gateOpen.promise;
  ok(await h.prompt(id2, '请看这份附件', { mode: 'steer' }));
  await h.idle(id2);
  assert.deepEqual(end(h, id2), { kind: 'completed' });
  assert.equal(calls(h).length, 2);
  const filePrompt = calls(h)[1].params.prompt;
  assert.equal(filePrompt[0].type, 'resource_link');
  assert.equal(filePrompt[0].name, 'report.txt');
  assert.match(filePrompt[1].text, /report\.txt/);
  assert.deepEqual(filePrompt[2], { type: 'text', text: '请看这份附件' });
  assert.equal(handoff(filePrompt), undefined);
});

test('chained three-step cold-start steer dispatches all three messages in order without duplication', { timeout: 12_000 }, async t => {
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  let chatOpens = 0;
  const h = await fixture(t, {
    async beforeOpen(signal) {
      const n = ++chatOpens;
      if (n <= 2) {
        gates[n - 1].resolve();
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
    },
  });
  const id = await h.create();
  ok(await h.select(id, selection));
  ok(await h.prompt(id, '连发一'));
  await gates[0].promise;
  ok(await h.prompt(id, '连发二', { mode: 'steer' }));
  await gates[1].promise;
  ok(await h.prompt(id, '连发三', { mode: 'steer' }));
  await h.idle(id);
  assert.deepEqual(end(h, id), { kind: 'completed' });
  assert.equal(calls(h).length, 1);
  assert.deepEqual(calls(h)[0].params.prompt, [
    { type: 'text', text: '连发一' },
    { type: 'text', text: '连发二' },
    { type: 'text', text: '连发三' },
  ]);
  assert.equal(handoff(calls(h)[0].params.prompt), undefined);
});

test('Stop cancellation clears undispatched steer state so it never leaks into the next turn', { timeout: 12_000 }, async t => {
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  let chatOpens = 0;
  const h = await fixture(t, {
    async beforeOpen(signal) {
      const n = ++chatOpens;
      if (n <= 2) {
        gates[n - 1].resolve();
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
    },
  });
  const id = await h.create();
  ok(await h.select(id, selection));
  ok(await h.prompt(id, '已取消轮次的消息一'));
  await gates[0].promise;
  ok(await h.prompt(id, '已取消轮次的消息二', { mode: 'steer' }));
  await gates[1].promise;
  ok(await h.cancel(id));
  await h.idle(id);
  assert.equal(end(h, id).kind, 'aborted');
  assert.equal(calls(h).length, 0);

  ok(await h.prompt(id, '全新下一轮消息'));
  await h.idle(id);
  assert.deepEqual(end(h, id), { kind: 'completed' });
  assert.equal(calls(h).length, 1);
  assert.deepEqual(calls(h)[0].params.prompt, [{ type: 'text', text: '全新下一轮消息' }]);
});

test('stock DSH chat switches to Gemini and streams two turns in the same ACP conversation', { timeout: 25_000 }, async t => {
  let first;
  const h = await fixture(t, { acpPrompt(turn) {
    if (!first) {
      first = turn;
      turn.delta({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '正在检查工作区' } });
      turn.delta({ sessionUpdate: 'tool_call', toolCallId: 'fixture-read', title: 'Read fixture.txt', kind: 'read', status: 'in_progress' });
      turn.update('第一段');
    } else {
      assert.equal(turn.sessionId, first.sessionId);
      turn.update('接着聊。');
      turn.reply();
    }
  } });
  const id = await h.create();
  const session = h.agent(id).session;
  const catalog = ok(await h.modelCatalog());
  const group = catalog.groups.find(row => row.id === selection.provider);
  assert.equal(group.name, 'Google Antigravity');
  assert.ok(group.models.some(row => row.id === selection.model));
  assert.ok(!catalog.groups.some(row => row.id === 'turn:antigravity'));

  ok(await h.prompt(id, '之前在普通模型聊的话'));
  await h.idle(id);
  assert.deepEqual(end(h, id), { kind: 'completed' });
  assert.equal(h.ordinaryCalls.length, 1);
  assert.deepEqual(ok(await h.select(id, selection)), { selected: selection });
  const feed = await h.follow(id);
  try {
    assert.equal((await feed.next()).value.header.id, id);
    const firstText = '本轮发送给 Gemini';
    assert.deepEqual(ok(await h.prompt(id, firstText)), { accepted: true });
    const live = [];
    for (;;) {
      const { value, done } = await feed.next();
      assert.equal(done, false);
      if (value.type === 'event' && value.event.type === 'turn/end') assert.fail(JSON.stringify(value.event.data.reason));
      if (value.type !== 'assistant-stream') continue;
      if (value.frame.chunk?.type === 'reasoning-delta') live.push(value.frame.chunk.text);
      if (value.frame.chunk?.type === 'text-delta') {
        assert.equal(value.frame.chunk.text, '第一段');
        break;
      }
    }
    assert.deepEqual(live, ['正在检查工作区', '工具执行中：Read fixture.txt\n\n']);
    assert.equal(h.agent(id).status, 'running', 'the first fragment arrives before ACP finishes');
    first.update('，第二段。');
    first.delta({ sessionUpdate: 'tool_call_update', toolCallId: 'fixture-read', status: 'completed' });
    first.reply();
    await h.idle(id);
    assert.deepEqual(end(h, id), { kind: 'completed' });
    const secondText = '同一聊天的下一轮';
    ok(await h.prompt(id, secondText));
    await h.idle(id);
    assert.deepEqual(end(h, id), { kind: 'completed' });
    const [firstCall, secondCall] = calls(h).map(row => row.params);
    assert.equal(firstCall.sessionId, first.sessionId);
    assert.match(handoff(firstCall.prompt), /之前在普通模型聊的话.*合成 DSH 回复 1/);
    assert.deepEqual(firstCall.prompt.slice(0, -1), [{ type: 'text', text: firstText }]);
    assert.deepEqual(secondCall, { sessionId: first.sessionId, prompt: [{ type: 'text', text: secondText }] });
    assert.equal(h.acpCalls.filter(row => row.method === 'session/new').length, 2, 'one catalog check and one reusable chat');
    assert.equal(h.agent(id).session, session);
    const replies = h.events(id).filter(e => e.type === 'assistant/message').slice(-2).map(e => e.data.message);
    assert.deepEqual(replies.map(row => row.content.filter(block => block.type === 'text').map(block => block.text).join('')), ['第一段，第二段。', '接着聊。']);
    assert.ok(replies[0].content.some(block => block.type === 'reasoning' && block.text.startsWith('工具已完成')));
    assert.equal(h.events(id).filter(event => event.type === 'tool/call').length, 0, 'ACP tools are never run again by DSH');
    assert.deepEqual(replies.map(row => row.source.provider), ['antigravity', 'antigravity']);
  } finally { await feed.return(); }

  ok(await h.select(id, ORDINARY_SELECTION));
  ok(await h.prompt(id, '切回原来的普通模型'));
  await h.idle(id);
  assert.deepEqual(end(h, id), { kind: 'completed' });
  assert.equal(h.ordinaryCalls.length, 2);
  assert.equal(calls(h).length, 2);
  ok(await h.select(id, selection));
  ok(await h.prompt(id, '第二次切入 Gemini'));
  await h.idle(id);
  assert.deepEqual(end(h, id), { kind: 'completed' });
  assert.match(handoff(calls(h)[2].params.prompt), /切回原来的普通模型.*合成 DSH 回复 2/);
  assert.doesNotMatch(handoff(calls(h)[2].params.prompt), /之前在普通模型聊的话|同一聊天的下一轮/);
});

test('native model catalog advertises exact ACP efforts; a stored xhigh downgrades before the prompt', async t => {
  const neon = { provider: 'antigravity', model: 'gemini-4-neon' };
  const flash = { provider: 'antigravity', model: 'gemini-3.8-flash' };
  const effortRows = (...values) => values.map(value => ({ value, name: value }));
  const h = await fixture(t, { acpConfig: [
    { type: 'select', id: 'model', category: 'model', name: 'Model', currentValue: neon.model,
      options: [{ value: neon.model, name: 'Neon' }, { value: flash.model, name: 'Flash' }] },
    { type: 'select', id: 'effort', category: 'thought_level', name: 'Thinking', currentValue: 'low',
      options: effortRows('low', 'medium', 'high', 'xhigh') },
  ], apis: { onConfig(config, changed) {
    if (changed.category !== 'model') return;
    config[1].currentValue = 'medium';
    config[1].options = changed.currentValue === flash.model ? effortRows('low', 'medium', 'high') : effortRows('low', 'medium', 'high', 'xhigh');
  } } });
  const id = await h.create();
  const catalog = ok(await h.modelCatalog()).groups.find(row => row.id === 'antigravity').models;
  assert.deepEqual(catalog.find(row => row.id === neon.model).reasoning,
    { efforts: ['low', 'medium', 'high', 'xhigh'].map(id => ({ id, name: id })), defaultEffort: 'low' });
  assert.deepEqual(catalog.find(row => row.id === flash.model).reasoning,
    { efforts: ['low', 'medium', 'high'].map(id => ({ id, name: id })), defaultEffort: 'medium' });
  assert.equal(calls(h).length, 0, 'catalog only sends configuration requests');
  ok(await h.select(id, { ...neon, reasoningEffort: 'xhigh' }));
  ok(await h.prompt(id, 'use the explicit effort'));
  await h.idle(id);
  assert.deepEqual(end(h, id), { kind: 'completed' });
  h.agent(id).model.select({ ...flash, reasoningEffort: 'xhigh' }); // a stale saved selection
  ok(await h.prompt(id, 'continue on the three-level model'));
  await h.idle(id);
  assert.deepEqual(end(h, id), { kind: 'completed' });
  const wire = h.acpCalls.filter(row => row.params?.sessionId === calls(h)[0].params.sessionId);
  assert.deepEqual(wire.filter(row => row.method === 'session/set_config_option').map(row => row.params.value), ['xhigh', flash.model, 'high']);
  assert.equal(calls(h).length, 2);
});

test('configured Google defaultEfforts makes gemini-4-neon default to xhigh without overriding explicit choices or unsupported levels', async t => {
  const neon = { provider: 'antigravity', model: 'gemini-4-neon' };
  const flash = { provider: 'antigravity', model: 'gemini-3.8-flash' };
  const effortRows = (...values) => values.map(value => ({ value, name: value }));
  const h = await fixture(t, {
    rawConfig: { google: { mcp: [], defaultEfforts: { 'gemini-4-neon': 'xhigh', 'gemini-3.8-flash': 'xhigh' } } },
    acpConfig: [
      { type: 'select', id: 'model', category: 'model', name: 'Model', currentValue: neon.model,
        options: [{ value: neon.model, name: 'Neon' }, { value: flash.model, name: 'Flash' }] },
      { type: 'select', id: 'effort', category: 'thought_level', name: 'Thinking', currentValue: 'high',
        options: effortRows('low', 'medium', 'high', 'xhigh') },
    ],
    apis: { onConfig(config, changed) {
      if (changed.category !== 'model') return;
      config[1].currentValue = 'medium';
      config[1].options = changed.currentValue === flash.model ? effortRows('low', 'medium', 'high') : effortRows('low', 'medium', 'high', 'xhigh');
    } },
  });
  const id = await h.create();
  const catalog = ok(await h.modelCatalog()).groups.find(row => row.id === 'antigravity').models;
  assert.equal(catalog.find(row => row.id === neon.model).reasoning.defaultEffort, 'xhigh');
  assert.equal(catalog.find(row => row.id === flash.model).reasoning.defaultEffort, 'medium');
  ok(await h.select(id, neon));
  ok(await h.prompt(id, 'omitted reasoning effort uses configured default'));
  await h.idle(id);
  assert.deepEqual(end(h, id), { kind: 'completed' });
  ok(await h.select(id, { ...neon, reasoningEffort: 'low' }));
  ok(await h.prompt(id, 'explicit reasoning effort wins'));
  await h.idle(id);
  assert.deepEqual(end(h, id), { kind: 'completed' });
  ok(await h.select(id, flash));
  ok(await h.prompt(id, 'unsupported configured effort on flash is ignored'));
  await h.idle(id);
  assert.deepEqual(end(h, id), { kind: 'completed' });
  ok(await h.select(id, neon));
  ok(await h.prompt(id, 'switching back to neon restores xhigh default'));
  await h.idle(id);
  assert.deepEqual(end(h, id), { kind: 'completed' });
  const wire = h.acpCalls.filter(row => row.params?.sessionId === calls(h)[0].params.sessionId);
  assert.deepEqual(wire.filter(row => row.method === 'session/set_config_option').map(row => row.params.value), ['xhigh', 'low', flash.model, neon.model, 'xhigh']);
  assert.equal(calls(h).length, 4);
});

const opus = { provider: 'antigravity', model: 'claude-opus-5-5' };
const sonnet = { provider: 'antigravity', model: 'claude-sonnet-5-5' };
const claudeModels = [{ value: opus.model, name: 'Claude Opus 5.5' }, { value: sonnet.model, name: 'Claude Sonnet 5.5' }];
const excludedModels = ['gemini-pro-orchestrator', 'gemini-pro-orchestrator-preview', 'gpt-oss-120b-medium', 'claude-haiku-5', 'claude-opus-', 'gemini--unrecognized', 'another-model'];
const levels = (...ids) => ids.map(value => ({ value, name: value[0].toUpperCase() + value.slice(1) }));
const mixedCatalog = () => ({ rawConfig: { google: { mcp: [] } }, acpConfig: [
  { type: 'select', id: 'model', category: 'model', name: 'Model', currentValue: selection.model,
    options: [{ value: selection.model, name: 'Gemini 3 Flash' }, ...claudeModels, ...excludedModels.map(value => ({ value, name: value }))] },
  { type: 'select', id: 'thought_level', category: 'thought_level', name: 'Thinking', currentValue: 'low', options: levels('low', 'high') },
], apis: { onConfig(config, changed) {
  if (changed.category === 'model' && claudeModels.some(row => row.value === changed.currentValue)) {
    config[1].currentValue = 'high';
    config[1].options = levels('low', 'medium', 'high');
  }
} } });
const turnWire = (h, sessionId) => h.acpCalls.filter(row => row.params?.sessionId === sessionId)
  .filter(row => ['session/set_config_option', 'session/prompt'].includes(row.method));

test('installed Antigravity catalog, standard Claude selection and thought-level streaming', async t => {
  const h = await fixture(t, mixedCatalog());
  const taste = h.ctx.plugin(codexTaste, Config({}).codexTaste);
  t.after(() => taste.dispose());
  await taste.await();
  assert.equal(taste.state, 2);
  const id = await h.create();
  const google = ok(await h.modelCatalog()).groups.find(row => row.id === 'antigravity');
  assert.deepEqual(google.models.map(({ id, name }) => [id, name]).sort(),
    [[opus.model, 'Claude Opus 5.5'], [sonnet.model, 'Claude Sonnet 5.5'], [selection.model, 'Gemini 3 Flash']]);
  for (const { value } of claudeModels) {
    assert.deepEqual(google.models.find(row => row.id === value).reasoning, {
      efforts: levels('low', 'medium', 'high').map(({ value, name }) => ({ id: value, name })), defaultEffort: 'high',
    });
  }
  assert.deepEqual(h.acpCalls.filter(row => row.method === 'session/set_config_option').map(row => row.params.value), [opus.model, sonnet.model]);
  assert.equal(calls(h).length, 0, 'catalog capability probes do not send a prompt');
  const writingId = await h.create({ agentPreset: 'writing' });
  assert.equal(h.agent(writingId).model.current().model, selection.model);
  const prior = h.agent(writingId).model.current();
  const defaults = [...h.selects];
  const rejected = await h.select(writingId, opus);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'session/model-unavailable');
  if (h.ctx.get('modelController')) assert.equal(rejected.error.message, 'one or more listeners of event "internal/dispatch" failed');
  else assert.match(rejected.error.message, /写作模式只能选择 Gemini/u);
  assert.deepEqual(h.agent(writingId).model.current(), prior);
  assert.deepEqual(h.selects, defaults);

  const chosen = { ...opus, reasoningEffort: 'medium' };
  assert.deepEqual(ok(await h.select(id, chosen)), { selected: chosen });
  ok(await h.prompt(id, 'Synthetic Claude prompt'));
  await h.idle(id);
  assert.deepEqual(end(h, id), { kind: 'completed' });
  const [turn] = calls(h);
  assert.equal(calls(h).length, 1);
  assert.deepEqual(turnWire(h, turn.params.sessionId).map(row => [row.method, row.params.configId, row.params.value]), [
    ['session/set_config_option', 'model', opus.model], ['session/set_config_option', 'thought_level', 'medium'], ['session/prompt', undefined, undefined],
  ]);
  assert.deepEqual(turn.params.prompt, [{ type: 'text', text: 'Synthetic Claude prompt' }]);
  const reply = h.events(id).findLast(event => event.type === 'assistant/message').data.message;
  assert.equal(reply.source.provider, 'antigravity');
  assert.equal(reply.source.model, opus.model);
  assert.deepEqual(reply.content, [{ type: 'text', text: '合成 Antigravity 回复' }]);

  const gemini = await h.create();
  ok(await h.select(gemini, selection));
  ok(await h.prompt(gemini, 'Synthetic Gemini prompt'));
  await h.idle(gemini);
  assert.deepEqual(end(h, gemini), { kind: 'completed' });
  assert.deepEqual(calls(h)[1].params.prompt, [{ type: 'text', text: 'Synthetic Gemini prompt' }]);
  for (const sessionId of [id, gemini]) {
    const events = h.events(sessionId);
    assert.ok(!events.some(event => event.type === 'user/message' && event.data.source.kind === `plugin:${codexTaste.name}`));
    assert.ok(!events.some(event => event.type === 'system/message' && event.data.message.content.some(block => block.text?.includes('# GPT with Taste'))));
  }
});

test('installed Claude auxiliary stream selects the model before reading its thought levels', async t => {
  const h = await fixture(t, mixedCatalog());
  const sessionId = await h.create();
  const chunks = await Array.fromAsync(h.ctx.llm.stream({ ...sonnet, sessionId, purpose: 'session-title', reasoningEffort: 'medium',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Synthetic title input' }] }],
  }));
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  const [turn] = calls(h);
  assert.equal(calls(h).length, 1);
  assert.deepEqual(turnWire(h, turn.params.sessionId).filter(row => row.method === 'session/set_config_option')
    .map(row => [row.params.configId, row.params.value]), [['model', sonnet.model], ['thought_level', 'medium']]);
});

test('writing mode passes a Chinese writing persona only to its local Gemini session', async t => {
  const opened = [];
  const h = await fixture(t, { opened });
  const writingId = await h.create({ agentPreset: 'writing' });
  assert.equal(h.agent(writingId).model.current()?.provider, 'antigravity');
  ok(await h.prompt(writingId, '起草一段文字'));
  await h.idle(writingId);
  assert.deepEqual(end(h, writingId), { kind: 'completed' });
  const ordinaryId = await h.create();
  ok(await h.select(ordinaryId, selection));
  ok(await h.prompt(ordinaryId, '用普通模式继续'));
  await h.idle(ordinaryId);
  assert.deepEqual(end(h, ordinaryId), { kind: 'completed' });
  assert.deepEqual(opened.filter(row => row.mode).map(row => row.persona), ['你是一名中文写作助手，帮助用户起草、修改和整理文字材料。', undefined]);
});

test('a fresh AGY session gets the complete current request before bounded history from 145 Chinese turns', { timeout: 25_000 }, async t => {
  const h = await fixture(t, { archive: true });
  const id = await h.create();
  const session = h.agent(id).session;
  for (let turn = 1; turn <= 145; turn++) {
    session.append('turn/start', { turn });
    session.append('user/message', { id: `history-${turn}`, role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: `历史提问-${turn}：${'汉字🙂\\"\n'.repeat(100)}` }] }, { surfaceOp: 'append' });
    session.append('assistant/message', { turn, step: 1, stream: [], message: { id: `answer-${turn}`, role: 'assistant',
      source: ORDINARY_SELECTION, content: [{ type: 'text', text: `历史回复-${turn}：${'回答'.repeat(100)}` }] } }, { surfaceOp: 'append' });
    session.append('turn/end', { turn, reason: { kind: 'completed' } });
  }
  ok(await h.select(id, selection));
  const current = `请处理这个真实请求：${'这段正文不能被历史挤掉。'.repeat(1000)}🙂当前请求尾部`;
  ok(await h.prompt(id, current));
  await h.idle(id);
  assert.deepEqual(end(h, id), { kind: 'completed' });
  const { prompt } = calls(h).at(-1).params;
  assert.deepEqual(prompt[0], { type: 'text', text: current });
  assert.ok(Buffer.byteLength(prompt.map(block => block.text).join('\n\n'), 'utf8') < HANDOFF_TEXT_BYTES);
  const history = handoff(prompt);
  const rows = JSON.parse(history.slice(history.indexOf('\n') + 1));
  assert.equal(rows.at(-1).text.startsWith('历史回复-145：'), true);
  assert.equal(rows.some(row => row.text.startsWith('历史提问-1：')), false);
  assert.equal(rows.some(row => row.text.includes('当前请求尾部')), false);
  const archived = await readFile(join(h.root, 'dsh-history-archive.md'), 'utf8');
  assert.match(archived, /历史提问-1：/);
  assert.match(archived, /历史回复-145：/);
});

test('resume avoids late ACP load replay on the first live prompt and keeps the official session', async t => {
  const bindings = new Map();
  let fingerprint = 'initial';
  const h = await fixture(t, { bindings, workspaceFingerprint: async () => fingerprint,
    apis: { loadReplay: ['旧的第一轮回复', '旧的第二轮回复'] },
    acpPrompt(turn) { turn.update('本轮'); turn.update('本轮'); turn.reply(); },
  });
  const id = await h.create();
  ok(await h.select(id, selection));
  ok(await h.prompt(id, '第一次'));
  await h.idle(id);
  const officialId = bindings.get(id).officialId;
  fingerprint = 'changed';
  ok(await h.prompt(id, '重新连接后继续'));
  await h.idle(id);
  assert.equal(bindings.get(id).officialId, officialId);
  assert.deepEqual(h.acpCalls.filter(row => ['session/load', 'session/resume'].includes(row.method)).map(row => row.method), ['session/resume']);
  const reply = h.events(id).findLast(row => row.type === 'assistant/message').data.message;
  assert.deepEqual(reply.content, [{ type: 'text', text: '本轮本轮' }], 'identical genuine deltas are preserved');
});

for (const [reason, resumeApis, tries] of [
  ['an invalid saved official ID', { failLoad: true }, 1],
  ['a CLI without no-replay resume capability', { noResume: true }, 0],
]) test(`${reason} falls back to a fresh conversation with recent DSH text`, { timeout: 25_000 }, async t => {
  const bindings = new Map();
  const h = await fixture(t, { bindings });
  const id = await h.create();
  ok(await h.select(id, selection));
  ok(await h.prompt(id, '内容应从 DSH 回退'));
  await h.idle(id);
  assert.deepEqual(end(h, id), { kind: 'completed' });
  const old = bindings.get(id).officialId;
  const [first] = h.acpCalls.findLast(row => row.method === 'session/new').params.mcpServers;
  await h.dispose();
  const reopened = await fixture(t, { root: h.root, bindings, apis: resumeApis });
  ok(await reopened.prompt(id, '重开之后继续'));
  await reopened.idle(id);
  assert.deepEqual(end(reopened, id), { kind: 'completed' });
  const resume = reopened.acpCalls.filter(row => row.method === 'session/resume');
  assert.deepEqual(resume.map(row => row.params.sessionId), tries ? [old] : []);
  assert.equal(reopened.acpCalls.some(row => row.method === 'session/load'), false);
  const [fresh] = reopened.acpCalls.findLast(row => row.method === 'session/new').params.mcpServers;
  assert.equal(fresh.name, first.name, 'fresh official conversation keeps the same DSH session namespace');
  assert.notEqual(fresh.headers[0].value, first.headers[0].value);
  if (tries) assert.deepEqual(resume[0].params.mcpServers, [fresh]);
  assert.notEqual(bindings.get(id).officialId, old);
  assert.equal(calls(reopened).length, 1);
  assert.match(handoff(calls(reopened)[0].params.prompt), /内容应从 DSH 回退.*合成 Antigravity 回复/);
  assert.deepEqual(calls(reopened)[0].params.prompt[0], { type: 'text', text: '重开之后继续' });
});

test('review mode auto-permits verified loopback MCP bridge calls without double approval while still reviewing foreign tools', async () => {
  const approvals = [];
  const options = [
    { kind: 'allow_once', optionId: 'allow' },
    { kind: 'allow_always', optionId: 'always' },
    { kind: 'reject_once', optionId: 'deny' },
  ];
  const session = { header: { cwd: process.cwd() } };
  const agent = {
    session,
    ctx: {
      get(key) {
        if (key === 'sandboxPolicy') return { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: process.cwd(), additionalWritableRoots: [] }) };
        if (key === 'approval') return {
          overrideOf: () => undefined,
          config: { policy: 'ask' },
          async request(input) { approvals.push(input); return 'rejected'; },
        };
        if (key === 'workingDirectory') return { get: () => process.cwd() };
      },
    },
  };
  const ctx = { get: () => undefined };
  const signal = new AbortController().signal;
  const bridge = {
    async permitsAcpTool(toolCall) { return toolCall.name === 'mcp_dsh0123456789abcdef01234567_pwsh'; },
  };

  // Verified loopback bridge tool: granted once on ACP side without invoking DSH approval modal.
  const bridgeDecision = await agyLocalPermission(ctx, agent, {
    toolCall: { toolCallId: 'c1', kind: 'other', name: 'mcp_dsh0123456789abcdef01234567_pwsh', title: 'Run pwsh' },
    options,
  }, signal, undefined, bridge);
  assert.deepEqual(bridgeDecision, { outcome: { outcome: 'selected', optionId: 'allow' } });
  assert.equal(approvals.length, 0);

  // Unverified foreign 'other' tool in review mode still goes through DSH user approval!
  const foreignDecision = await agyLocalPermission(ctx, agent, {
    toolCall: { toolCallId: 'c2', kind: 'other', name: 'mcp_external_something', title: 'External tool' },
    options,
  }, signal, undefined, bridge);
  assert.deepEqual(foreignDecision, { outcome: { outcome: 'selected', optionId: 'deny' } });
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].reason, 'External tool');
});

test('auxiliary compaction keeps complete text beyond 120k chars, excludes background notices, and preserves session-title', async t => {
  const opened = [];
  const h = await fixture(t, { opened, acpPrompt(turn) {
    turn.update('Compacted checkpoint summary');
    turn.reply();
  } });
  const sessionId = await h.create();
  const middleMarker = 'CRITICAL_MIDDLE_HISTORY_MARKER_NEVER_DROP';
  const padding = 'A'.repeat(75_000);
  const chunks = await Array.fromAsync(h.ctx.llm.stream({
    ...selection,
    sessionId,
    purpose: 'compaction',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'Preserve every detail.' }] },
      { role: 'user', content: [{ type: 'text', text: `START_MARKER ${padding}` }] },
      { role: 'user', source: { kind: 'tool-jobs', form: 'notice', summary: backgroundSummary },
        content: [{ type: 'text', text: 'BACKGROUND_NOTICE_MUST_BE_EXCLUDED' }] },
      { role: 'user', content: [{ type: 'text', text: middleMarker }] },
      { role: 'user', content: [{ type: 'text', text: `${padding} END_MARKER` }] },
    ],
  }));
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  const [compactionTurn] = calls(h);
  const sent = compactionTurn.params.prompt[0].text;
  assert.ok(sent.length > 150_000);
  assert.match(sent, /Preserve every detail\./);
  assert.match(sent, /START_MARKER/);
  assert.match(sent, new RegExp(middleMarker));
  assert.match(sent, /END_MARKER/);
  assert.doesNotMatch(sent, /\[\.\.\. truncated \.\.\.\]/);
  assert.doesNotMatch(sent, /BACKGROUND_NOTICE_MUST_BE_EXCLUDED/);
  assert.equal(opened.at(-1).ephemeral, true);

  const titleMiddle = 'TITLE_MIDDLE_DROP_OVER_120K';
  const titleChunks = await Array.fromAsync(h.ctx.llm.stream({
    ...selection,
    sessionId,
    purpose: 'session-title',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'Return a short title.' }] },
      { role: 'user', source: { kind: 'tool-jobs', form: 'notice', summary: backgroundSummary },
        content: [{ type: 'text', text: 'SKIP_BG_TITLE' }] },
      { role: 'user', content: [{ type: 'text', text: `TITLE_START ${padding}` }] },
      { role: 'user', content: [{ type: 'text', text: titleMiddle }] },
      { role: 'user', content: [{ type: 'text', text: `${padding} Fix compaction handoff` }] },
    ],
  }));
  assert.deepEqual(titleChunks.at(-1), { type: 'finish', reason: { kind: 'stop' } });
  const titleSent = calls(h).at(-1).params.prompt[0].text;
  assert.ok(titleSent.length <= 120_000, 'session-title must retain the 120k-char bound');
  assert.match(titleSent, /Return a short title\./);
  assert.match(titleSent, /TITLE_START/);
  assert.match(titleSent, /\[\.\.\. truncated \.\.\.\]/);
  assert.match(titleSent, /Fix compaction handoff/);
  assert.doesNotMatch(titleSent, new RegExp(titleMiddle));
  assert.doesNotMatch(titleSent, /SKIP_BG_TITLE/);
});

test('auxiliary compaction explicitly rejects payloads exceeding ACP frame budget before opening ACP', async t => {
  const opened = [];
  const h = await fixture(t, { opened });
  const sessionId = await h.create();
  const opensBefore = opened.length;
  const oversized = 'x'.repeat(LOCAL_FRAME_BYTES - 512 * 1024 + 1024);
  const chunks = await Array.fromAsync(h.ctx.llm.stream({
    ...selection,
    sessionId,
    purpose: 'compaction',
    messages: [{ role: 'user', content: [{ type: 'text', text: oversized }] }],
  }));
  const terminal = chunks.at(-1);
  assert.equal(terminal?.type, 'finish');
  assert.equal(terminal?.reason?.kind, 'error');
  assert.equal(terminal?.reason?.failure?.code, 'AGY_PROMPT_TOO_LARGE');
  assert.equal(opened.filter(o => o.ephemeral).length, 0, 'must reject oversized compaction before spawning ephemeral ACP');
  assert.equal(calls(h).length, 0);
});

test('auxiliary compaction maps ACP open rejections through asLocalError and preserves abort cancellation', async t => {
  const opened = [];
  let failOpen = true;
  const h = await fixture(t, {
    opened,
    beforeOpen(_signal, opts) {
      if (opts.ephemeral && failOpen) throw new AgyAcpError(AgyAcpErrorCode.RPC_ERROR);
    },
    acpPrompt() { /* hold open until cancelled */ },
  });
  const sessionId = await h.create();
  const failedChunks = await Array.fromAsync(h.ctx.llm.stream({
    ...selection,
    sessionId,
    purpose: 'compaction',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Compact this' }] }],
  }));
  const failedTerminal = failedChunks.at(-1);
  assert.equal(failedTerminal?.type, 'finish');
  assert.equal(failedTerminal?.reason?.kind, 'error');
  assert.equal(failedTerminal?.reason?.failure?.code, 'AGY_CONNECTION_FAILED');

  failOpen = false;
  const ac = new AbortController();
  const pending = Array.fromAsync(h.ctx.llm.stream({
    ...selection,
    sessionId,
    purpose: 'compaction',
    signal: ac.signal,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Cancel in flight' }] }],
  }));
  await delay(80);
  ac.abort(new Error('user-cancelled-compaction'));
  const abortedChunks = await pending;
  const abortedTerminal = abortedChunks.at(-1);
  assert.equal(abortedTerminal?.type, 'finish');
  assert.equal(abortedTerminal?.reason?.kind, 'aborted');
});
