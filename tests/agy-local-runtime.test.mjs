import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { agyProxyEnv, windowsProxy } from '../src/agy-local-proxy.js';
import { auxiliaryPrompt, backgroundSummary, carriedLocalSubmissions, HANDOFF_TEXT_BYTES, LOCAL_FRAME_BYTES, LOCAL_PROMPT_BYTES, localHistory, localPrompt, prepareLocalHistory } from '../src/agy-local-context.js';
import { agentsSkillsPath, agyBrainMediaAccess, agySkillMirrorAccess, AGY_RULE_CHUNK_BYTES, inventoryAgyWorkspace, isAgyReadOnlyRefPath, matchesAgyReadOnlyRef,
  removeAgySessionCaches, splitAgyRules, syncAgyRules, syncAgySkills, withinAgyWritableRoots } from '../src/agy-local-storage.js';
import { agyProgress } from '../src/agy-local-progress.js';
import { createLocalAgy, parseAgyQuota } from '../src/agy-local-runtime.js';
import { createSubscriptionQuota, normalizeGoogleQuota, peekGoogleQuota } from '../src/subscription-quota.js';
import { agySubagentHookConfig, decideAgySubagentHook } from '../src/agy-local-subagent-hook.js';
import { installAgyLineage } from '../src/agy-local-lineage.js';
import { verifiedAgyExecutable } from '../src/agy-launch.js';

const signal = new AbortController().signal;
const text = text => ({ type: 'text', text });

test('ACP transport 404 requires a matching fresh executor log and a terminal warning', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-transport-')));
  const line = 'E1228 18:39:24.943491    1201 errorreport.go:287] agent executor error: generating and executing: transport error (NotFound, HTTP 404): Requested entity was not found.\n';
  const start = 'I1228 18:39:07.924346    1240 server.go:239] ACP Request received: session/prompt\n';
  const warning = '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n';
  let sample;
  const rt = createLocalAgy({ dataDir: root }, {
    parentEnv: { DSH_HOME: root, SystemRoot: process.env.SystemRoot ?? root },
    verify: () => process.execPath, resolveProxy: () => ({}), makeTransport(options) {
      const dir = join(dirname(options.cwd), 'home', '.gemini', 'antigravity-cli', 'log');
      const path = join(dir, 'acp-server-20261228_183812-12345.log');
      const sessionId = randomUUID();
      return {
        async start() {
          await mkdir(dir, { recursive: true }); await writeFile(path, start + line);
          options.onSpawn(12345); return {};
        },
        async close() { options.onExit(); },
        async request(method, params, control) {
          if (method !== 'session/prompt') return { sessionId, configOptions: [{ id: 'model', type: 'select', name: 'Model',
            category: 'model', currentValue: 'fixture', options: [{ value: 'fixture', name: 'Fixture' }] }] };
          control.beforeWrite(); control.onWriteStarted();
          await writeFile(path, sample.log, { flag: 'a' });
          for (const value of [sample.text.slice(0, 12), sample.text.slice(12)]) options.onUpdate({ sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: text(value) } });
          control.onResponse(); return { stopReason: sample.stop ?? 'end_turn' };
        },
      };
    },
  });
  t.after(async () => { await rt.dispose(); await rm(root, { recursive: true, force: true }); });
  const session = await rt.open(t.signal, { ephemeral: true });
  for (sample of [
    { log: start, text: warning }, { log: start + line, text: 'ordinary answer' },
    { log: start + line, text: warning, status: 404, only: true },
    { log: start + 'noise\n'.repeat(12000) + line, text: warning, status: 404, only: true },
    { log: start + line, text: 'checking' + warning, status: 404, only: false },
    { log: start + line + start, text: warning }, { log: start + line, text: warning + 'quoted' },
    { log: start + line, text: warning, stop: 'max_tokens' },
  ]) {
    await session.prepare({ model: 'fixture' }, t.signal);
    const result = await session.runTurn('diagnostic', { signal: t.signal, onDelta() {} });
    assert.equal(result.transportStatus, sample.status);
    assert.equal(result.alertOnly, sample.only);
  }
});

test('ACP transport 404 preserves a check-first marker, not an automated instruction', () => {
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'tool-jobs', form: 'notice', summary: 'private notice' }, content: [] } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { code: 'AGY_GENERATION_AFTER_TOOL' } } } },
  ].map((event, seq) => ({ ...event, seq }));
  const history = localHistory({ snapshotEvents: () => events }, events.length, 0);
  assert.match(history, /核对实际进度/);
  assert.doesNotMatch(history, /private notice/);
});

test('catalog probing and Google auth share one checkout across runtime replacement', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-catalog-')));
  const calls = [];
  const create = () => createLocalAgy({ dataDir: root }, {
    parentEnv: { DSH_HOME: root, SystemRoot: process.env.SystemRoot ?? root },
    verify: () => process.execPath, resolveProxy: () => ({}), makeTransport(options) {
      calls.push(options.allowAuthentication ? 'auth' : options.cwd === join(root, 'catalog', 'workspace') ? 'catalog' : 'chat');
      return {
        async start() { return {}; }, async close() {}, async logout() {},
        async request() { return { sessionId: randomUUID(), configOptions: [{ id: 'model', type: 'select', name: 'Model',
          category: 'model', currentValue: 'fixture', options: [{ value: 'fixture', name: 'Fixture' }] }] }; },
      };
    },
  });
  const first = create(), second = create();
  t.after(async () => { await Promise.all([first.dispose(), second.dispose()]); await rm(root, { recursive: true, force: true }); });
  const catalog = await first.open(signal);
  const logout = second.logout(t.signal);
  try {
    const chat = await second.open(t.signal, { id: 'different-chat', cwd: root });
    await chat.close();
    assert.deepEqual(calls, ['catalog', 'chat']);
  } finally { await catalog.close(); }
  await logout;
  assert.deepEqual(calls, ['catalog', 'chat', 'auth']);
});

test('MCP session names persist across cold concurrent runtimes and isolate session identities', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-mcp-key-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'agy'), shared = join(dataDir, '_shared'), keyFile = join(shared, 'mcp-namespace-key');
  const first = createLocalAgy({ dataDir }), second = createLocalAgy({ dataDir });
  await assert.rejects(first.mcpNamespace('chat\0outside', 0), { code: 'invalid-session' });
  for (const createdAt of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '0']) {
    await assert.rejects(first.mcpNamespace('chat-a', createdAt), { code: 'invalid-session' });
  }
  await assert.rejects(createLocalAgy({ dataDir: 'relative' }).mcpNamespace('chat-a', 0), { code: 'invalid-data-dir' });
  await assert.rejects(lstat(keyFile), { code: 'ENOENT' }, 'only a valid namespace request may create the key');

  const [name, same, other, recreated, coldPeer] = await Promise.all([
    first.mcpNamespace('chat-a', 0), first.mcpNamespace('chat-a', 0), first.mcpNamespace('chat-b', 0),
    first.mcpNamespace('chat-a', 1), second.mcpNamespace('chat-a', 0),
  ]);
  assert.match(name, /^dsh[0-9a-f]{24}$/u);
  assert.equal(same, name);
  assert.equal(coldPeer, name);
  assert.equal(new Set([name, other, recreated]).size, 3);
  assert.deepEqual(await readdir(shared), ['mcp-namespace-key']);
  const hex = await readFile(keyFile, 'utf8');
  assert.ok(/^[0-9a-f]{64}$/u.test(hex), 'the key has exactly 64 lowercase hex characters');
  if (process.platform !== 'win32') assert.equal((await lstat(keyFile)).mode & 0o777, 0o600);
  const tag = createHmac('sha256', Buffer.from(hex, 'hex')).update(['chat-a', '0'].join('\0')).digest('hex').slice(0, 24);
  assert.equal(name, `dsh${tag}`);

  await Promise.all([first.dispose(), second.dispose()]);
  await assert.rejects(first.mcpNamespace('chat-a', 0), { code: 'closed' });
  const restarted = createLocalAgy({ dataDir });
  assert.equal(await restarted.mcpNamespace('chat-a', 0), name);
  await restarted.dispose();
});

test('MCP namespace key rejects malformed storage and can retry after repair', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-mcp-invalid-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = createLocalAgy({ dataDir: root });
  t.after(() => runtime.dispose());
  const shared = join(root, '_shared'), file = join(shared, 'mcp-namespace-key');
  const valid = '1234567890abcdef'.repeat(4);
  const derive = () => runtime.mcpNamespace('chat', 42);
  await mkdir(shared);
  await mkdir(file);
  await assert.rejects(derive(), { code: 'invalid-mcp-namespace-key' });
  await rm(file, { recursive: true });
  for (const damaged of [valid.slice(1), valid.toUpperCase(), valid + '\n']) {
    await writeFile(file, damaged, { mode: 0o600 });
    await assert.rejects(derive(), { code: 'invalid-mcp-namespace-key' });
    assert.ok((await readFile(file, 'utf8')) === damaged, 'invalid material is left intact');
  }
  await rm(file);
  const outside = join(root, 'outside-key');
  await writeFile(outside, valid, { mode: 0o600 });
  await t.test('rejects a symlink even when its target contains a valid key', async t => {
    try { await symlink(outside, file, 'file'); }
    catch (error) {
      if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
      t.skip('Windows file symlink privileges are unavailable');
      return;
    }
    await assert.rejects(derive(), { code: 'invalid-mcp-namespace-key' });
    await rm(file);
  });
  const linkedRoot = join(root, 'linked-root');
  await mkdir(linkedRoot);
  await symlink(shared, join(linkedRoot, '_shared'), 'junction');
  await assert.rejects(createLocalAgy({ dataDir: linkedRoot }).mcpNamespace('chat', 42), { code: 'mcp-namespace-key-unavailable' });
  await writeFile(file, valid, { mode: 0o600 });
  assert.match(await derive(), /^dsh[0-9a-f]{24}$/u);
});

test('validates an ordinary local agy.exe without pinning its contents', {
  skip: (process.platform !== 'win32' || process.arch !== 'x64') && 'Windows x64 executable validation',
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-path-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const exe = join(root, 'agy.exe');
  await assert.rejects(verifiedAgyExecutable(exe), { code: 'missing-cli' });
  await assert.rejects(verifiedAgyExecutable('agy.exe'), { code: 'unsupported-cli' });
  const wrong = join(root, 'other.exe');
  await writeFile(wrong, 'fixture');
  await assert.rejects(verifiedAgyExecutable(wrong), { code: 'unsupported-cli' });
  // No process is spawned; Windows performs the executable format check at launch.
  for (const bytes of ['original bytes', 'different and longer upgraded bytes']) {
    await writeFile(exe, bytes);
    assert.equal(await verifiedAgyExecutable(exe), exe);
  }
  const directory = join(root, 'directory', 'agy.exe');
  await mkdir(directory, { recursive: true });
  await assert.rejects(verifiedAgyExecutable(directory), { code: 'unsupported-cli' });
  const linked = join(root, 'linked');
  await symlink(root, linked, 'junction');
  await assert.rejects(verifiedAgyExecutable(join(linked, 'agy.exe')), { code: 'unsupported-cli' });
});

test('proxy auto-detects using environment then OS; direct and explicit trump both', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-proxy-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  let reads = 0;
  const discover = () => { reads++; return '127.0.0.1:43217'; };
  const parent = { DSH_HOME: root, Https_Proxy: 'unused-in-posix', HTTPS_PROXY: 'http://fixture:3000', HTTP_PROXY: 'http://fixture:3001', NO_PROXY: '.fixture.com' };
  assert.deepEqual(await agyProxyEnv('auto', parent, discover), {
    HTTPS_PROXY: 'http://fixture:3000', HTTP_PROXY: 'http://fixture:3001', NO_PROXY: 'localhost,127.0.0.1,::1,.fixture.com',
  });
  assert.deepEqual(await agyProxyEnv('direct', parent, discover), {});
  assert.deepEqual(await agyProxyEnv('', parent, discover), {});
  assert.equal((await agyProxyEnv('http://fixture:34567', parent, discover)).HTTPS_PROXY, 'http://fixture:34567');
  assert.equal(reads, 0);
  assert.equal((await agyProxyEnv(undefined, { DSH_HOME: root }, discover)).HTTPS_PROXY, 'http://127.0.0.1:43217');
  assert.equal(reads, 1);
  await assert.rejects(agyProxyEnv('file:///not-a-proxy', { DSH_HOME: root }, discover), { code: 'invalid-proxy' });
});

test('automatic Google proxy reads the upstream subscriptions JSON contract and rechecks it on every launch', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-saved-proxy-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'plugins', 'subscriptions');
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'proxy.json');
  const parent = { DSH_HOME: root, HTTPS_PROXY: 'http://env.invalid:8000', NO_PROXY: '.env.invalid' };
  const os = () => '127.0.0.1:8123';
  const upstream = { enabled: true, url: 'https://fixture.invalid:8443', username: ' spaced user ', password: 'p@ss:word',
    bypass: [' .proxy-bypass.invalid ', '*.child.invalid', 'https://EXACT.invalid:5555/test', '*', '.proxy-bypass.invalid'] };
  await writeFile(file, '\uFEFF' + JSON.stringify(upstream));
  const saved = 'https://spaced%20user:p%40ss%3Aword@fixture.invalid:8443';
  for (const mode of ['auto', undefined]) assert.deepEqual(await agyProxyEnv(mode, parent, os), {
    HTTPS_PROXY: saved, HTTP_PROXY: saved, NO_PROXY: 'localhost,127.0.0.1,::1,.proxy-bypass.invalid,*.child.invalid,exact.invalid',
  });
  assert.deepEqual(await agyProxyEnv('direct', parent, os), {});
  assert.equal((await agyProxyEnv('explicit.invalid:9000', parent, os)).HTTPS_PROXY, 'http://explicit.invalid:9000');
  for (const scheme of ['socks5', 'socks5h']) {
    await writeFile(file, JSON.stringify({ ...upstream, url: `${scheme}://fixture.invalid:1080` }));
    const proxy = `${scheme}://spaced%20user:p%40ss%3Aword@fixture.invalid:1080`;
    assert.deepEqual(await agyProxyEnv('auto', parent, os), { HTTPS_PROXY: proxy, HTTP_PROXY: proxy,
      NO_PROXY: 'localhost,127.0.0.1,::1,.proxy-bypass.invalid,*.child.invalid,exact.invalid' });
  }
  for (const text of ['not JSON', 'null', JSON.stringify({ ...upstream, enabled: false }),
    JSON.stringify({ ...upstream, url: 'ftp://unsupported.invalid:1234' })]) {
    await writeFile(file, text);
    assert.equal((await agyProxyEnv('auto', parent, os)).HTTPS_PROXY, 'http://env.invalid:8000');
    assert.equal((await agyProxyEnv('auto', { DSH_HOME: root }, os)).HTTPS_PROXY, 'http://127.0.0.1:8123');
  }
  await writeFile(file, JSON.stringify({ enabled: true, url: 'http://updated.invalid:8888', bypass: [] }));
  assert.equal((await agyProxyEnv('auto', parent, os)).HTTPS_PROXY, 'http://updated.invalid:8888');
});

test('Windows resolves static HTTPS proxies locally and invokes the original resolver only when needed', {
  skip: process.platform !== 'win32' && 'Windows proxy registry',
}, async () => {
  const parent = { SystemRoot: process.env.SystemRoot };
  const sample = ({ server = '127.0.0.1:8878', enabled = 1, bypass = '', pac = '', flags = '03' } = {}) => ({
    settings: `\r\nHKEY_CURRENT_USER\\Internet Settings\r\n    ProxyEnable    REG_DWORD    0x${enabled}\r\n    ProxyServer    REG_SZ    ${server}\r\n    ProxyOverride    REG_SZ    ${bypass}\r\n    AutoConfigURL    REG_SZ    ${pac}\r\n`,
    connections: `\r\n    DefaultConnectionSettings    REG_BINARY    4600000000000000${flags}000000\r\n`,
  });
  for (const [settings, expected, dynamic] of [
    [{}, 'http://127.0.0.1:8878', false],
    [{ enabled: 0 }, undefined, false],
    [{ server: 'http=127.0.0.1:8878;https=127.0.0.1:8879' }, 'http://127.0.0.1:8879', false],
    [{ server: 'http=127.0.0.1:8878' }, undefined, false],
    [{ bypass: 'https://*.googleapis.com:443;<local>' }, undefined, false],
    [{ pac: 'file:///fixture.pac', enabled: 0 }, 'http://127.0.0.1:8890/', true],
    [{ flags: '09', enabled: 0 }, 'http://127.0.0.1:8890/', true],
  ]) {
    const { settings: local, connections } = sample(settings);
    const commands = [];
    const result = await windowsProxy(parent, async (command, args, options) => {
      assert.equal(options.windowsHide, true);
      commands.push(basename(command));
      if (basename(command) === 'reg.exe') return { stdout: args.includes('DefaultConnectionSettings') ? connections : local };
      assert.match(args.at(-1), /GetSystemWebProxy.*GetProxy/u);
      return { stdout: 'http://127.0.0.1:8890/\r\n' };
    });
    assert.equal(result, expected);
    assert.deepEqual(commands, ['reg.exe', 'reg.exe', ...(dynamic ? ['powershell.exe'] : [])]);
  }
});

test('each ACP launch fingerprints the current exact child proxy environment', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-proxy-launch-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dshHome = join(root, 'home'), proxyDir = join(dshHome, 'plugins', 'subscriptions');
  await mkdir(proxyDir, { recursive: true });
  const saved = join(proxyDir, 'proxy.json');
  const update = (password, bypass = []) => writeFile(saved, JSON.stringify({ enabled: true, url: 'http://proxy.invalid:3128',
    username: 'synthetic', password, bypass }));
  const spawns = [];
  let resolutions = 0;
  const runtime = createLocalAgy({ proxy: 'auto', dataDir: join(root, 'data') }, {
    parentEnv: { DSH_HOME: dshHome, SystemRoot: root, HTTPS_PROXY: 'https://fallback.invalid:8080' },
    verify: () => join(root, 'agy.exe'),
    async resolveProxy(config, env) { resolutions++; return agyProxyEnv(config, env); },
    makeTransport({ env }) {
      spawns.push(env);
      return { start: async () => ({}), close: async () => {}, async request() {
        return { sessionId: randomUUID(), configOptions: [{ type: 'select', name: 'Model', id: 'model', category: 'model',
          currentValue: 'fixture', options: [{ value: 'fixture', name: 'Fixture' }] }] };
      } };
    },
  });
  t.after(() => runtime.dispose());
  const card = (base = false) => ({ ...(base && { Ethernet: [{ family: 'IPv4', address: '192.0.2.5', internal: false }] }),
    Mihomo: [{ family: 'IPv4', address: '198.18.0.1', internal: false }] });
  const network = t.mock.method(os, 'networkInterfaces', () => ({}));
  const offline = await runtime.recoveryFingerprint(signal);
  network.mock.mockImplementation(() => card());
  const tun = await runtime.recoveryFingerprint(signal);
  assert.notEqual(tun, offline, 'TUN appears without proxy configuration');
  network.mock.mockImplementation(() => card(true));
  assert.notEqual(await runtime.recoveryFingerprint(signal), tun);
  assert.equal(resolutions, 0, 'recovery never resolves a PAC or builds a child environment');
  await update('fixture1');
  const savedRoute = await runtime.recoveryFingerprint(signal);
  const original = await runtime.proxyFingerprint(signal);
  assert.match(original, /^[a-f0-9]{64}$/u);
  assert.equal(spawns.length, 0);
  await update('fixture2');
  assert.notEqual(await runtime.recoveryFingerprint(signal), savedRoute, 'saved proxy changes wake recovery without reading its contents');
  const session = await runtime.open(signal, { id: 'fixture', cwd: root });
  assert.equal(resolutions, 2, 'the launch does not reuse a prior observation or resolve a second time');
  assert.equal(spawns.at(-1).HTTPS_PROXY, 'http://synthetic:fixture2@proxy.invalid:3128');
  assert.notEqual(session.proxyFingerprint, original);
  assert.equal(session.proxyFingerprint, await runtime.proxyFingerprint(signal));
  await session.close();
  await update('fixture2', ['.bypass.invalid']);
  assert.notEqual(await runtime.proxyFingerprint(signal), session.proxyFingerprint, 'bypass-only change invalidates launches');
  await writeFile(saved, '{"enabled":false}');
  const catalog = await runtime.open(signal);
  assert.equal(spawns.at(-1).HTTPS_PROXY, 'https://fallback.invalid:8080');
  assert.equal(catalog.proxyFingerprint, await runtime.proxyFingerprint(signal));
  assert.notEqual(catalog.proxyFingerprint, session.proxyFingerprint);
  await catalog.close();
  await assert.rejects(runtime.proxyFingerprint(AbortSignal.abort()), { name: 'AbortError' });
});

test('official usage retains complete rows and Claude windows without reset timestamps', () => {
  const fetchedAt = '2026-12-12T16:00:00.000Z', resetAt = '2026-12-12T18:53:30Z';
  const usage = [
    `Gemini Models\tFive Hour Limit Remaining\t95%\t${resetAt}`,
    'Claude and GPT models\tWeekly Limit Remaining\t100%',
    'Claude and GPT models\tFive Hour Limit Remaining\t100%\t',
    'Invalid Percent\tWeekly Limit Remaining\t101%',
    'Invalid Time\tWeekly Limit Remaining\t50%\tfixture-not-a-date',
    'Extra Column\tWeekly Limit Remaining\t75%\t\tunexpected',
    'Claude and GPT models\tWeekly Limit Remaining\t0%',
  ].join('\r\n');
  const parsed = parseAgyQuota(usage, 'Remaining credits\t0', fetchedAt);
  assert.deepEqual(parsed.windows, [
    { group: 'Gemini Models', label: 'Five Hour Limit Remaining', remainingPercent: 95, resetAt },
    { group: 'Claude and GPT models', label: 'Weekly Limit Remaining', remainingPercent: 100, resetAt: null },
    { group: 'Claude and GPT models', label: 'Five Hour Limit Remaining', remainingPercent: 100, resetAt: null },
  ]);
  const publicQuota = createSubscriptionQuota({ googleHealth: () => ({ status: 'ready' }),
    googleRoutes: () => ['gemini-4-neon', 'claude-opus-5-5'],
    googlePeek: now => peekGoogleQuota({ sample: normalizeGoogleQuota(parsed), failed: false }, now) });
  const [view] = publicQuota.peek('antigravity', Date.parse(fetchedAt) + 60_000).providers;
  assert.equal(view.status, 'ok');
  assert.equal(view.health, 'healthy');
  assert.equal(view.exhaustedGroups, undefined);
  assert.deepEqual(view.windows, [
    { group: 'gemini', period: 'five-hour', remainingPercent: 95, resetAt: '2026-12-12T18:53:30.000Z' },
    { group: 'claude-gpt', period: 'weekly', remainingPercent: 100, resetAt: null },
    { group: 'claude-gpt', period: 'five-hour', remainingPercent: 100, resetAt: null },
  ]);
  assert.throws(() => parseAgyQuota('Too Short\tWeekly Limit Remaining', 'Remaining credits\t0', fetchedAt), { code: 'quota-output-invalid' });
});

test('quota reads both fixed commands concurrently via the verified CLI', async () => {
  const binary = String.raw`C:\Official Apps & Tools\agy.exe`;
  const parentEnv = { SystemRoot: String.raw`C:\Windows`, USERPROFILE: String.raw`C:\Users\fixture`,
    GOOGLE_OAUTH_TOKEN: 'not-forwarded', https_proxy: 'http://old-proxy.invalid' };
  const calls = [];
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const runtime = createLocalAgy({ executable: binary, proxy: 'auto' }, {
    parentEnv,
    async verify(file) { assert.equal(file, binary); return file; },
    async resolveProxy(config, parent) {
      assert.equal(config, 'auto'); assert.equal(parent, parentEnv);
      return { HTTPS_PROXY: 'http://fixture-proxy.invalid:43217' };
    },
    makeTransport() { assert.fail('quota never opens ACP'); },
    async printQuota(file, args, options) {
      calls.push(args);
      assert.equal(file, binary);
      assert.deepEqual({ ...options, signal: undefined }, { cwd: parentEnv.USERPROFILE, shell: false, windowsHide: true,
        timeout: 20_000, maxBuffer: 128 * 1024, encoding: 'utf8', signal: undefined,
        env: { SYSTEMROOT: parentEnv.SystemRoot, USERPROFILE: parentEnv.USERPROFILE,
          HTTPS_PROXY: 'http://fixture-proxy.invalid:43217', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } });
      if (calls.length === 2) started.resolve();
      await finish.promise;
      return { stdout: args[1] === '/usage' ? 'noise\r\nGemini Models\tWeekly Limit Remaining\t63%\t2026-11-28T15:02:14Z\r\nInvalid\tWeekly\t500%\t2026-11-28T15:02:14Z' : 'Remaining credits\t0\nUpgrade\thttps://antigravity.google/g1-upgrade' };
    },
  });
  const pending = runtime.fetchQuota(signal);
  await Promise.race([pending, started.promise]);
  assert.deepEqual(calls, [['--print', '/usage', '--print-timeout', '15s'], ['--print', '/credits', '--print-timeout', '15s']]);
  finish.resolve();
  const quota = await pending;
  assert.deepEqual(quota.windows, [{ group: 'Gemini Models', label: 'Weekly Limit Remaining', remainingPercent: 63, resetAt: '2026-11-28T15:02:14Z' }]);
  assert.deepEqual(quota.credits, { remaining: 0, upgradeUrl: 'https://antigravity.google/g1-upgrade' });
  assert.ok(Number.isFinite(Date.parse(quota.fetchedAt)));
  await assert.rejects(runtime.fetchQuota(AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(calls.length, 2);
  await runtime.dispose();
});

test('login alone uses host LOCALAPPDATA and retires only both known legacy catalog caches after success', {
  skip: process.platform !== 'win32' && 'Windows browser cache migration',
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-auth-paths-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dshHome = join(root, 'dsh-home'), localAppData = join(root, 'user-local');
  const defaultData = home => join(home, 'plugin-data', 'subscriptions-enhanced', 'agy');
  const desktopState = defaultData(join(dshHome, 'profiles', 'desktop'));
  const catalogLocal = state => join(state, 'catalog', 'local');
  const homes = [catalogLocal(defaultData(dshHome)), catalogLocal(desktopState)];
  const customState = join(root, 'custom-state');
  const cacheParts = ['Microsoft', 'Windows', 'Caches'];
  for (const state of [...homes, localAppData, catalogLocal(customState)]) {
    await mkdir(join(state, ...cacheParts), { recursive: true });
    await writeFile(join(state, ...cacheParts, 'fixture.dat'), state);
    await mkdir(join(state, 'agy', 'keyring'), { recursive: true });
    await writeFile(join(state, 'agy', 'keyring', 'keep'), 'synthetic');
  }
  const edgeCacheParts = ['Edge', 'User Data', 'component_crx_cache'];
  await mkdir(join(homes[1], 'Microsoft', ...edgeCacheParts), { recursive: true });
  await writeFile(join(homes[1], 'Microsoft', ...edgeCacheParts, 'fixture.dat'), 'edge cache');
  const parentEnv = { DSH_HOME: dshHome, SystemRoot: 'C:\\Windows', LocalAppData: localAppData,
    USERPROFILE: join(root, 'os-home'), APPDATA: join(root, 'os-roaming'), GOOGLE_OAUTH_TOKEN: 'not-forwarded' };
  const calls = [];
  let loginError = true, closeError = false;
  const deps = { parentEnv, verify: file => {
    assert.equal(file, join(localAppData, 'agy', 'bin', 'agy.exe'));
    return file;
  }, resolveProxy: (_, env) => {
    assert.equal(env, parentEnv);
    return { HTTPS_PROXY: 'http://fixture.invalid:9000' };
  }, makeTransport(options) {
    calls.push(options);
    assert.equal(options.env.GOOGLE_OAUTH_TOKEN, undefined);
    assert.equal(options.env.DSH_HOME, undefined);
    assert.equal(options.env.HTTPS_PROXY, 'http://fixture.invalid:9000');
    assert.equal(options.env.HOME, options.env.USERPROFILE);
    assert.equal(options.env.HOME, join(options.cwd, '..', 'home'));
    assert.equal(options.env.APPDATA, join(options.cwd, '..', 'roaming'));
    assert.equal(options.env.TEMP, join(options.cwd, '..', 'scratch'));
    return {
      start: async () => ({}), async close() { if (closeError) throw new Error('fixture-reap-failed'); }, async logout() {},
      async authenticate(id) { assert.equal(id, 'oauth-personal'); if (loginError) throw new Error('fixture-auth-failed'); },
      async request() { return { sessionId: randomUUID(), configOptions: [{ type: 'select', name: 'Model', id: 'model',
        category: 'model', currentValue: 'gemini-fixture', options: [{ value: 'gemini-fixture', name: 'Fixture' }] }] }; },
    };
  } };
  const runtime = createLocalAgy({ dataDir: desktopState }, deps);
  t.after(() => runtime.dispose());
  await runtime.logout(signal);
  assert.equal(calls.at(-1).env.LOCALAPPDATA, homes[1]);
  await assert.rejects(runtime.authenticate(signal), /fixture-auth-failed/u);
  for (const state of homes) assert.equal(await readFile(join(state, ...cacheParts, 'fixture.dat'), 'utf8'), state);
  loginError = false;
  closeError = true;
  await runtime.authenticate(signal);
  for (const state of homes) assert.equal(await readFile(join(state, ...cacheParts, 'fixture.dat'), 'utf8'), state);
  closeError = false;
  const namespace = await runtime.mcpNamespace('login-namespace', 1);
  const custom = createLocalAgy({ dataDir: customState }, deps);
  await custom.authenticate(signal);
  await custom.dispose();
  for (const state of homes) assert.equal(await readFile(join(state, ...cacheParts, 'fixture.dat'), 'utf8'), state);
  // Give one legacy candidate a junction instead of a genuine backup target.
  await rename(join(homes[0], 'Microsoft'), join(homes[0], 'Microsoft.fixture'));
  await symlink(join(localAppData, 'Microsoft'), join(homes[0], 'Microsoft'), 'junction');
  const busy = spawn(process.execPath, ['-e', "console.log('busy'); process.stdin.resume()"], {
    cwd: join(homes[1], 'Microsoft'), windowsHide: true,
  });
  const closed = once(busy, 'close');
  try {
    await once(busy.stdout, 'data');
    await runtime.authenticate(signal);
    assert.equal(await readFile(join(homes[1], 'Microsoft', ...edgeCacheParts, 'fixture.dat'), 'utf8'), 'edge cache');
  } finally {
    busy.stdin.end();
    await closed;
  }
  const unfamiliar = join(homes[1], 'Microsoft', 'unfamiliar.fixture');
  await writeFile(unfamiliar, 'preserve the whole directory');
  await runtime.authenticate(signal);
  assert.equal(await readFile(unfamiliar, 'utf8'), 'preserve the whole directory');
  assert.equal(await readFile(join(homes[1], 'Microsoft', ...edgeCacheParts, 'fixture.dat'), 'utf8'), 'edge cache');
  await rm(unfamiliar);
  await runtime.authenticate(signal);
  assert.equal(calls.at(-1).env.LOCALAPPDATA, localAppData);
  assert.equal(calls.at(-1).allowAuthentication, true);
  assert.equal(calls.at(-1).permissionMode, 'sandbox');
  assert.equal((await lstat(join(homes[0], 'Microsoft'))).isSymbolicLink(), true);
  assert.equal((await readdir(homes[0])).some(name => name.startsWith('Microsoft.dsh-retired-')), false);
  await assert.rejects(lstat(join(homes[1], 'Microsoft')), { code: 'ENOENT' });
  const [backup] = (await readdir(homes[1])).filter(name => name.startsWith('Microsoft.dsh-retired-'));
  assert.equal(await readFile(join(homes[1], backup, 'Windows', 'Caches', 'fixture.dat'), 'utf8'), homes[1]);
  assert.equal(await readFile(join(homes[1], backup, ...edgeCacheParts, 'fixture.dat'), 'utf8'), 'edge cache');
  await rm(join(homes[0], 'Microsoft'));
  await rename(join(homes[0], 'Microsoft.fixture'), join(homes[0], 'Microsoft'));
  await runtime.authenticate(signal);
  const [historicalBackup] = (await readdir(homes[0])).filter(name => name.startsWith('Microsoft.dsh-retired-'));
  assert.equal(await readFile(join(homes[0], historicalBackup, 'Windows', 'Caches', 'fixture.dat'), 'utf8'), homes[0]);
  for (const state of [...homes, localAppData, catalogLocal(customState)]) {
    assert.equal(await readFile(join(state, 'agy', 'keyring', 'keep'), 'utf8'), 'synthetic');
  }
  for (const state of [localAppData, catalogLocal(customState)]) {
    assert.equal(await readFile(join(state, ...cacheParts, 'fixture.dat'), 'utf8'), state);
  }
  await (await runtime.open(signal)).close();
  assert.equal(calls.at(-1).env.LOCALAPPDATA, homes[1]);
  assert.equal((await readdir(homes[1])).filter(name => name.startsWith('Microsoft.dsh-retired-')).length, 1);
  const restarted = createLocalAgy({ dataDir: desktopState }, deps);
  try { assert.equal(await restarted.mcpNamespace('login-namespace', 1), namespace); }
  finally { await restarted.dispose(); }
});

test('real cwd, stable home and official ID survive CLI upgrade and policy changes', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'runtime'), agentsFile = join(root, 'AGENTS.md');
  await writeFile(agentsFile, '# Synthetic local rules');
  const parentEnv = { DSH_HOME: join(root, 'dsh-home'), SystemRoot: process.env.SystemRoot ?? root };
  const spawns = [], calls = [];
  const officialId = randomUUID();
  const configOptions = [{ type: 'select', name: 'Model', id: 'model', category: 'model', currentValue: 'gemini-fixture',
    options: [{ value: 'gemini-fixture', name: 'Fixture' }] }];
  const dependencies = {
    parentEnv, verify: () => join(root, 'agy.exe'), resolveProxy: () => ({}),
    makeTransport(options) {
      spawns.push(options);
      return {
        start: async () => ({ agentInfo: { version: spawns.length === 1 ? '1.5.12' : '1.5.13' },
          agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, promptCapabilities: { image: true } } }),
        async request(method, params) {
          calls.push({ method, params });
          return { sessionId: params.sessionId ?? officialId, configOptions };
        }, close: async () => {},
      };
    },
  };
  let runtime = createLocalAgy({ dataDir, agentsFile }, dependencies);
  const id = 'test-session';
  const first = await runtime.open(signal, { id, cwd: root, mode: 'full', persona: '合成写作人设' });
  assert.equal(first.id, officialId);
  assert.equal(first.capabilities.promptCapabilities.image, true);
  const binding = { createdAt: 1, cwd: root, officialId, throughTurn: 2 };
  await runtime.writeBinding(id, binding);
  const home = spawns[0].env.HOME;
  const settings = () => readFile(join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8').then(JSON.parse);
  assert.equal(spawns[0].cwd, root);
  assert.equal(spawns[0].permissionMode, 'full');
  assert.equal(spawns[0].timeoutMs, 60_000);
  assert.deepEqual(await settings(), { useG1Credits: false, agentMode: '', toolPermission: 'always-proceed',
    allowNonWorkspaceAccess: true, enableTerminalSandbox: false });
  const rules = () => readFile(join(home, '.gemini', 'GEMINI.md'), 'utf8');
  const ruleSlice = (name = 'dsh-rule-01.md') => readFile(join(home, '.gemini', 'config', 'rules', name), 'utf8');
  await runtime.dispose();
  assert.match(await rules(), /^## DeepSeek Harness turn boundaries\n.*\n\n合成写作人设$/u);
  assert.equal(await ruleSlice(), '---\ntrigger: always_on\n---\n\n## Global instructions (AGENTS.md)\n\n# Synthetic local rules');

  runtime = createLocalAgy({ dataDir, agentsFile }, { ...dependencies, timeoutMs: 17 });
  assert.deepEqual(await runtime.readBinding(id), binding);
  const reopened = await runtime.open(signal, { id, cwd: root, mode: 'read-only', officialId });
  assert.equal(reopened.id, officialId);
  assert.equal(spawns[1].env.HOME, home);
  assert.equal(spawns[1].permissionMode, 'sandbox');
  assert.equal(spawns[1].timeoutMs, 17);
  const readOnlyRules = await rules();
  assert.match(readOnlyRules, /^## DeepSeek Harness turn boundaries\n.*\n\n## DSH restricted mode\n\n.*`read-only`.*`run_command`.*No DSH terminal tools are available.*reply/su);
  assert.doesNotMatch(readOnlyRules, /合成写作人设|# Synthetic local rules/u);
  assert.doesNotMatch(readOnlyRules, /mcp_/u);
  assert.equal(await ruleSlice(), '---\ntrigger: always_on\n---\n\n## Global instructions (AGENTS.md)\n\n# Synthetic local rules');
  const deny = ['command(*)', 'unsandboxed(*)', 'execute_url(*)'];
  assert.deepEqual(await settings(), { useG1Credits: false, agentMode: '', toolPermission: 'request-review',
    allowNonWorkspaceAccess: false, enableTerminalSandbox: true, permissions: { deny: [...deny, 'write_file(*)'] } });
  assert.deepEqual(calls, [{ method: 'session/new', params: { cwd: root, mcpServers: [] } },
    { method: 'session/resume', params: { cwd: root, mcpServers: [], sessionId: officialId } }]);
  await reopened.close();
  await runtime.open(signal, { id, cwd: root, mode: 'workspace-write', officialId });
  assert.equal(spawns[2].permissionMode, 'sandbox');
  assert.deepEqual(await settings(), { useG1Credits: false, agentMode: '', toolPermission: 'request-review',
    allowNonWorkspaceAccess: false, enableTerminalSandbox: true, permissions: { deny, ask: ['write_file(*)'] } });
  await runtime.dispose();
  runtime = createLocalAgy({ dataDir, agentsFile }, dependencies);
  for (const mode of ['read-only', 'workspace-write']) {
    const chat = await runtime.open(signal, { id, cwd: root, mode, officialId, onPermission() {} });
    assert.equal(spawns.at(-1).permissionMode, 'sandbox');
    assert.deepEqual(await settings(), { useG1Credits: false, agentMode: '', toolPermission: 'request-review',
      allowNonWorkspaceAccess: false, enableTerminalSandbox: true, permissions: { deny: mode === 'read-only' ? [...deny, 'write_file(*)'] : deny,
        ask: mode === 'read-only' ? ['read_file(*)'] : ['read_file(*)', 'write_file(*)'] } });
    await chat.close();
  }
  await runtime.dispose();
});

test('private CLI homes copy user DSH skills with resources; refresh updates and removals without following links', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-skills-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dshHome = join(root, 'dsh-home'), skills = join(dshHome, 'skills'), source = join(skills, 'bundle');
  const outside = join(root, 'external');
  await mkdir(join(source, 'references'), { recursive: true });
  await mkdir(join(skills, '.system', 'bundled'), { recursive: true });
  await mkdir(join(skills, 'not-a-skill'), { recursive: true });
  await mkdir(outside);
  await symlink(outside, join(skills, 'linked-skill'), 'junction');
  await symlink(outside, join(source, 'linked-assets'), 'junction');
  await writeFile(join(source, 'SKILL.md'), 'original');
  await writeFile(join(source, 'references', 'remove-me.md'), 'reference');
  await writeFile(join(outside, 'SKILL.md'), 'not ours');
  await writeFile(join(skills, 'flat.md'), 'flat skill');
  await writeFile(join(skills, '.system', 'bundled', 'SKILL.md'), 'bundled');
  const spawns = [];
  const mkdirDep = { parentEnv: { DSH_HOME: dshHome, SystemRoot: process.env.SystemRoot ?? root },
    verify: () => join(root, 'agy.exe'), resolveProxy: () => ({}), makeTransport({ env }) {
      spawns.push(env);
      return { start: async () => ({}), close: async () => {},
        async request() { return { sessionId: randomUUID(), configOptions: [{ type: 'select', name: 'Model', id: 'model',
          category: 'model', currentValue: 'gemini-fixture', options: [{ value: 'gemini-fixture', name: 'Fixture' }] }] }; } };
    } };
  const runtime = createLocalAgy({ dataDir: join(root, 'data') }, mkdirDep);
  t.after(() => runtime.dispose());
  const talk = id => runtime.open(signal, { id, cwd: root });
  const dest = ({ HOME }) => join(HOME, '.gemini', 'antigravity-cli', 'skills');
  await (await runtime.open(signal)).close();
  await assert.rejects(lstat(dest(spawns[0])), { code: 'ENOENT' });
  const original = await talk('first');
  const first = dest(spawns[1]);
  assert.equal(await readFile(join(first, 'bundle', 'SKILL.md'), 'utf8'), 'original');
  assert.equal(await readFile(join(first, 'bundle', 'references', 'remove-me.md'), 'utf8'), 'reference');
  assert.equal(await readFile(join(first, 'flat', 'SKILL.md'), 'utf8'), 'flat skill');
  for (const unused of ['.system', 'not-a-skill', 'linked-skill', join('bundle', 'linked-assets')]) {
    await assert.rejects(lstat(join(first, unused)), { code: 'ENOENT' });
  }
  assert.equal((await lstat(join(first, 'bundle'))).isSymbolicLink(), false);
  await writeFile(join(first, 'bundle', 'SKILL.md'), 'changed private copy');
  assert.equal(await readFile(join(source, 'SKILL.md'), 'utf8'), 'original');
  await original.close();
  await writeFile(join(source, 'SKILL.md'), 'updated');
  await rm(join(source, 'references', 'remove-me.md'));
  await rm(join(skills, 'flat.md'));
  const refreshed = await talk('first');
  assert.equal(await readFile(join(first, 'bundle', 'SKILL.md'), 'utf8'), 'updated');
  await assert.rejects(lstat(join(first, 'bundle', 'references', 'remove-me.md')), { code: 'ENOENT' });
  await assert.rejects(lstat(join(first, 'flat')), { code: 'ENOENT' });
  const other = await talk('second');
  const second = dest(spawns.at(-1));
  assert.notEqual(second, first);
  assert.equal(await readFile(join(second, 'bundle', 'SKILL.md'), 'utf8'), 'updated');
  await refreshed.close();
  await rename(skills, join(dshHome, 'skills-removed'));
  const empty = await talk('first');
  await assert.rejects(lstat(join(first, 'bundle')), { code: 'ENOENT' });
  await Promise.all([other.close(), empty.close()]);
});

test('cwd context merges ordinary local rules and skills, and fingerprints only effective inputs', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-workspace-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'project'), elsewhere = join(root, 'other-project'), outside = join(root, 'outside');
  const dshHome = join(root, 'dsh-home'), global = join(dshHome, 'skills'), dataDir = join(root, 'runtime');
  const localDsh = join(cwd, '.dsh'), local = join(localDsh, 'skills'), localBundle = join(local, 'bundle');
  const globalRules = join(dshHome, 'AGENTS.md'), localRules = join(cwd, 'AGENTS.md');
  for (const dir of [join(localBundle, 'references'), join(localBundle, '.git'), join(global, 'SHARED'), join(outside, 'skills'), elsewhere]) {
    await mkdir(dir, { recursive: true });
  }
  const write = (dir, name, value) => writeFile(join(dir, name), value);
  await writeFile(globalRules, 'global rules');
  await writeFile(localRules, 'local rules');
  await write(root, 'AGENTS.md', 'not a direct cwd file');
  await write(outside, 'SKILL.md', 'outside skill');
  await write(join(outside, 'skills'), 'outside-flat.md', 'outside flat skill');
  await write(outside, 'AGENTS.md', 'outside rules');
  await write(global, 'only-global.md', 'global flat');
  await write(join(global, 'SHARED'), 'SKILL.md', 'shadowed global directory');
  await write(join(global, 'SHARED'), 'asset.txt', 'never merge shadowed resources');
  await write(local, 'shared.md', 'workspace flat shadows a global directory');
  await write(local, 'bundle.md', 'workspace flat loses to workspace directory');
  await write(localBundle, 'SKILL.md', 'workspace directory');
  await write(join(localBundle, '.git'), 'config', 'excluded');
  const resource = join(localBundle, 'references', 'notes.md');
  await writeFile(resource, 'original resource');
  await symlink(outside, join(local, 'linked-skill'), 'junction');
  await symlink(outside, join(localBundle, 'linked-assets'), 'junction');
  await symlink(outside, join(elsewhere, '.dsh'), 'junction');
  const alias = join(root, 'alias');
  await symlink(cwd, alias, 'junction');
  let linkedRules = true;
  try { await symlink(join(outside, 'AGENTS.md'), join(elsewhere, 'AGENTS.md'), 'file'); }
  catch (error) {
    if (error.code !== 'EPERM') throw error;
    linkedRules = false;
    await mkdir(join(elsewhere, 'AGENTS.md'));
  }
  const spawns = [];
  const runtime = createLocalAgy({ dataDir, agentsFile: globalRules }, {
    parentEnv: { DSH_HOME: dshHome, SystemRoot: process.env.SystemRoot ?? root },
    verify: () => join(root, 'agy.exe'), resolveProxy: () => ({}), makeTransport(options) {
      spawns.push(options);
      return { start: async () => ({}), close: async () => {},
        async request() { return { sessionId: randomUUID(), configOptions: [{ type: 'select', name: 'Model', id: 'model',
          category: 'model', currentValue: 'fixture', options: [{ value: 'fixture', name: 'Fixture' }] }] }; } };
    },
  });
  t.after(() => runtime.dispose());
  const open = (dir, id) => runtime.open(signal, { id, cwd: dir, mode: 'full', persona: 'preset persona' });
  const output = (...parts) => join(spawns.at(-1).env.HOME, '.gemini', ...parts);
  const rules = () => readFile(output('GEMINI.md'), 'utf8');
  const ruleSlice = (name = 'dsh-rule-01.md') => readFile(output('config', 'rules', name), 'utf8');
  const skills = (...parts) => output('antigravity-cli', 'skills', ...parts);
  const missing = path => assert.rejects(lstat(path), { code: 'ENOENT' });
  const fingerprint = await runtime.workspaceFingerprint(cwd, signal);
  assert.match(fingerprint, /^[a-f0-9]{64}$/u);
  assert.equal(spawns.length, 0);
  await missing(dataDir);
  await write(root, 'AGENTS.md', 'edited outside of direct cwd');
  await write(join(global, 'SHARED'), 'SKILL.md', 'edited shadowed skill');
  await write(join(localBundle, '.git'), 'ignored', 'unpublished metadata');
  await write(outside, 'SKILL.md', 'different linked target');
  assert.equal(await runtime.workspaceFingerprint(cwd), fingerprint);
  await assert.rejects(runtime.workspaceFingerprint(cwd, AbortSignal.abort()), { name: 'AbortError' });
  const catalog = await runtime.open(signal);
  assert.equal(catalog.workspaceFingerprint, undefined);
  assert.equal(await rules(), '');
  await missing(skills());
  await catalog.close();

  const session = await open(cwd, 'workspace');
  assert.equal(session.workspaceFingerprint, fingerprint);
  const globalSection = '## Global instructions (AGENTS.md)';
  const workspaceSection = '## Workspace instructions (AGENTS.md)';
  const frontmatter = '---\ntrigger: always_on\n---\n\n';
  assert.match(await rules(), /^## DeepSeek Harness turn boundaries\n.*\n\npreset persona$/u);
  assert.equal(await ruleSlice(), `${frontmatter}${globalSection}\n\nglobal rules\n\n${workspaceSection}\n\nlocal rules`);
  assert.equal(await readFile(skills('shared', 'SKILL.md'), 'utf8'), 'workspace flat shadows a global directory');
  assert.equal(await readFile(skills('only-global', 'SKILL.md'), 'utf8'), 'global flat');
  assert.equal(await readFile(skills('bundle', 'SKILL.md'), 'utf8'), 'workspace directory');
  assert.equal(await readFile(skills('bundle', 'references', 'notes.md'), 'utf8'), 'original resource');
  for (const path of [skills('shared', 'asset.txt'), skills('linked-skill'), skills('bundle', 'linked-assets'), skills('bundle', '.git')]) {
    await missing(path);
  }
  await session.close();

  await writeFile(resource, 'different resource length');
  const resourceChanged = await runtime.workspaceFingerprint(cwd);
  assert.notEqual(resourceChanged, fingerprint);
  await writeFile(localRules, 'updated local rules');
  const rulesChanged = await runtime.workspaceFingerprint(cwd);
  assert.notEqual(rulesChanged, resourceChanged);
  await writeFile(globalRules, 'updated global rules');
  assert.notEqual(await runtime.workspaceFingerprint(cwd), rulesChanged);
  await rm(join(local, 'shared.md'));
  const revealed = await runtime.workspaceFingerprint(cwd);
  const refreshed = await open(cwd, 'workspace');
  assert.equal(refreshed.workspaceFingerprint, revealed);
  assert.match(await rules(), /^## DeepSeek Harness turn boundaries\n.*\n\npreset persona$/u);
  assert.equal(await ruleSlice(), `${frontmatter}${globalSection}\n\nupdated global rules\n\n${workspaceSection}\n\nupdated local rules`);
  assert.equal(await readFile(skills('SHARED', 'SKILL.md'), 'utf8'), 'edited shadowed skill');
  assert.equal(await readFile(skills('bundle', 'references', 'notes.md'), 'utf8'), 'different resource length');
  await refreshed.close();

  for (const dir of [elsewhere, alias]) {
    const unmerged = await open(dir, 'workspace');
    assert.equal(unmerged.workspaceFingerprint, await runtime.workspaceFingerprint(dir));
    assert.match(await rules(), /^## DeepSeek Harness turn boundaries\n.*\n\npreset persona$/u);
    assert.equal(await ruleSlice(), `${frontmatter}${globalSection}\n\nupdated global rules`);
    await missing(skills('bundle'));
    await missing(skills('outside-flat'));
    await unmerged.close();
  }
  assert.equal(spawns.at(-1).cwd, cwd, 'the CLI still launches in the canonical cwd');
  await rename(globalRules, join(dshHome, 'AGENTS.fixture'));
  const workspaceOnly = await open(cwd, 'workspace');
  assert.match(await rules(), /^## DeepSeek Harness turn boundaries\n.*\n\npreset persona$/u);
  assert.equal(await ruleSlice(), `${frontmatter}${workspaceSection}\n\nupdated local rules`);
  assert.equal(workspaceOnly.workspaceFingerprint, await runtime.workspaceFingerprint(cwd));
  await workspaceOnly.close();
  if (!linkedRules) t.diagnostic('File symlink creation requires Windows privileges; tested a non-ordinary AGENTS directory instead.');
});

test('ACP input keeps long text, verified file links, and image bytes in order', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-attachments-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const long = '中文长文'.repeat(20_000);
  const image = { mediaType: 'image/png', height: 1, width: 1, bytes: 3 };
  const file = { name: '合成.txt', bytes: 3 };
  const filename = join(root, file.name), neighbor = join(root, 'neighbor.txt');
  await writeFile(filename, 'abc');
  await writeFile(neighbor, 'xyz');
  const refs = [];
  let verified = false;
  const attachments = {
    fileHostPath(ref) { assert.equal(ref, file); return filename; },
    async *readFileStream(ref, control) {
      assert.equal(ref, file);
      assert.equal(control, signal);
      yield Buffer.from('abc');
      verified = true;
    },
    async readImage(ref) { assert.equal(ref, image); return { ref, data: Buffer.from('abc') }; },
  };
  const options = { onReadOnlyRef: ref => { assert.ok(verified); refs.push(ref); } };
  const blocks = await localPrompt([text(long), { type: 'file', attachment: file, path: neighbor }, { type: 'image', attachment: image }],
    attachments, signal, options);
  assert.deepEqual(blocks[0], text(long));
  assert.equal(blocks[1].type, 'resource_link');
  assert.match(blocks[1].uri, /^file:\/\//);
  assert.ok(blocks[2].text.includes(JSON.stringify(filename)));
  assert.deepEqual(blocks[3], { type: 'image', mimeType: 'image/png', data: 'YWJj' });
  assert.equal(refs.length, 1);
  assert.equal(refs[0].path, filename);
  assert.equal(await matchesAgyReadOnlyRef(filename, root, refs[0]), true);
  assert.equal(await matchesAgyReadOnlyRef(file.name, root, refs[0]), true);
  assert.equal(await matchesAgyReadOnlyRef(root, root, refs[0]), false);
  assert.equal(await matchesAgyReadOnlyRef(neighbor, root, refs[0]), false);
  const alias = join(root, 'alias');
  await symlink(root, alias, 'junction');
  assert.equal(await matchesAgyReadOnlyRef(join(alias, file.name), root, refs[0]), false);
  await assert.rejects(localPrompt([{ type: 'file', attachment: file }], { ...attachments,
    fileHostPath: () => join(alias, file.name) }, signal, options), { code: 'attachment-unavailable' });
  await assert.rejects(localPrompt([{ type: 'file', attachment: file }], { ...attachments,
    async *readFileStream() { yield Buffer.from('abc'); throw new Error('fixture integrity failure at EOF'); } }, signal, options),
  { code: 'attachment-unavailable' });
  assert.equal(refs.length, 1, 'never grants a corrupt object or an alias');
  await writeFile(filename, 'changed bytes');
  assert.equal(await matchesAgyReadOnlyRef(filename, root, refs[0]), false);
  assert.equal(isAgyReadOnlyRefPath(filename, root, refs[0]), true, 'replacement still must not be writable via this grant');
  assert.equal(isAgyReadOnlyRefPath(neighbor, root, refs[0]), false);
});

test('history keeps recent user/assistant body only, bounded independently from the current text', () => {
  const events = [];
  const append = (type, data) => events.push({ seq: events.length, surfaceOp: 'append', type, data });
  const turn = (number, user, assistant, result = 'completed') => {
    append('turn/start', { turn: number });
    append('user/message', { source: user ? { kind: 'user' } : { kind: 'schedule' }, content: [text(user ?? 'AUTOMATION')] });
    append('tool/result', { content: [text('INTERNAL TOOL')] });
    append('assistant/message', { turn: number, message: { content: [text(assistant), { type: 'reasoning', text: 'INTERNAL REASONING' }] } });
    append('turn/end', { turn: number, reason: { kind: result } });
  };
  turn(1, 'old user', 'old assistant');
  turn(2, undefined, 'AUTOMATED ANSWER');
  turn(3, 'interrupted user', 'interrupted assistant', 'aborted');
  turn(4, 'middle message', 'new answer');
  turn(5, 'current prompt', 'not in history');
  const result = localHistory({ snapshotEvents: () => events }, 20, 1);
  assert.match(result, /middle message.*new answer/);
  assert.doesNotMatch(result, /old user|AUTOMA|interrupted user|INTERNAL|current prompt/);
});

const restartAbort = () => ({ kind: 'aborted', reason: { kind: 'hook', reason: `harness-restart:${randomUUID()}` } });

function restartLog() {
  const events = [];
  const add = (type, data, surfaceOp) => events.push({ seq: events.length, type, data, surfaceOp }) - 1;
  const session = { snapshotEvents: (from = 0) => events.slice(from) };
  const begin = turn => add('turn/start', { turn });
  const step = (turn, step) => add('step/start', { turn, step });
  const input = (body, source = { kind: 'user' }) => add('user/message', { id: randomUUID(), source, content: [text(body)] }, 'append');
  const reply = (turn, body, interrupted = false) => add('assistant/message', { turn, interrupted,
    message: { source: { provider: 'antigravity' }, content: [{ type: 'reasoning', text: 'private' }, text(body)] } }, 'append');
  const end = (turn, reason = restartAbort()) => add('turn/end', { turn, reason });
  const rows = (afterTurn = 0, options) => JSON.parse(localHistory(session, events.length, afterTurn, options)?.split('\n').at(-1) ?? '[]');
  return { events, session, add, begin, step, input, reply, end, rows };
}

test('harness-restart retains admitted owner and native inputs before any reply, never pending inbox or unanswered automation', async t => {
  const { events, session, add, begin, step, input, end, rows } = restartLog();
  begin(1); step(1, 1); input('owner only'); end(1);
  begin(2); step(2, 1); input('worker only', { kind: 'subagent-settled' }); end(2);
  begin(3); step(3, 1);
  input('peer', { kind: 'user', rpcId: 'local-op:peer' });
  input('relay', { kind: 'agent-message' });
  input('guest', { kind: 'agent-message', principal: { kind: 'guest' } });
  input('instructions', { kind: 'user', form: 'instructions' });
  input('unanswered', { kind: 'plugin:harness-restart' });
  input('goal', { kind: 'goal', goalId: 'g', revision: 1, round: 1 });
  add('assistant/attempt', { turn: 3, step: 1, stream: [] }); end(3);
  begin(4); add('agent/inbox/spliced', { inserted: [{ id: 'queued', source: { kind: 'user' }, content: [text('pending')] }] }); end(4);
  begin(5); step(5, 1); input('pending'); end(5, { kind: 'completed' });
  assert.deepEqual(rows(), [
    { role: 'user', text: 'owner only' }, { role: 'subagent-settled', text: 'worker only' },
    { role: 'local-collaboration', text: 'peer' }, { role: 'agent-message', text: 'relay' }, { role: 'user', text: 'pending' },
  ]);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-restart-input-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archivePath = join(root, 'dsh-history-archive.md');
  await prepareLocalHistory(session, events.length, 0, { archivePath, prompt: [text('A'.repeat(HANDOFF_TEXT_BYTES))] });
  const archive = await readFile(archivePath, 'utf8');
  assert.match(archive, /### User\n\nowner only.*### Subagent result\n\nworker only.*### Local AI collaboration\n\npeer.*### Agent message\n\nrelay/s);
  assert.doesNotMatch(archive, /guest|instructions|unanswered|goal|## Turn 4/);
});

test('harness-restart labels only the unfinished step, respects checkpoints, carry exclusions and shadowed IDs', async t => {
  const { events, session, add, begin, step, input, reply, end, rows } = restartLog();
  begin(1); const first = step(1, 1); input('original'); reply(1, 'complete'); add('step/end', { turn: 1, step: 1 });
  const second = step(1, 2); const user = input('steer'); input('unanswered plugin', { kind: 'plugin:test' });
  const fragment = '半截开头' + '字'.repeat(9000) + '末尾';
  reply(1, fragment, true); add('step/end', { turn: 1, step: 2 });
  assert.deepEqual(rows(0, { excludeSteps: new Set([first, second]) }), [{ role: 'assistant', text: 'complete' }]);
  end(1);
  const history = rows();
  assert.deepEqual(history.slice(0, -1), [{ role: 'user', text: 'original' }, { role: 'assistant', text: 'complete' }, { role: 'user', text: 'steer' }]);
  assert.equal(history.at(-1).role, 'assistant');
  assert.match(history.at(-1).text, /^\[已中断，回复未完整\]\n半截开头.*shortened.*末尾$/s);
  assert.deepEqual(rows(1, { throughStep: first }), history.slice(2));
  assert.deepEqual(rows(1, { throughStep: second }), []);
  assert.deepEqual(rows(1), []);
  add('compaction/summary', { summary: [text('summary')], shadowedSeqs: [user] });
  begin(2); const carried = step(2, 1); input('already carried'); add('step/end', { turn: 2, step: 1 });
  const archivePath = join(await realpath(await mkdtemp(join(tmpdir(), 'dsh-restart-history-'))), 'dsh-history-archive.md');
  t.after(() => rm(dirname(archivePath), { recursive: true, force: true }));
  const inline = await prepareLocalHistory(session, events.length, 0, { archivePath, excludeSteps: new Set([carried]) });
  assert.deepEqual(JSON.parse(inline.split('\n').at(-1)), [{ role: 'summary', text: 'summary' }, ...history.slice(0, 2), history.at(-1)]);
  const archive = await readFile(archivePath, 'utf8');
  assert.ok(archive.includes(`### Assistant\n\n[已中断，回复未完整]\n${fragment}`));
  assert.match(archive, /### Assistant\n\ncomplete.*### User\n\nsteer/s);
  assert.doesNotMatch(archive, /private|unanswered plugin|already carried/);
  end(2, { kind: 'completed' });
  assert.deepEqual(rows(2, { throughStep: carried }), []);
});

test('only a restart hook admits interrupted text; completed and max-tokens keep their original semantics', () => {
  const { begin, step, input, reply, end, rows } = restartLog();
  const hook = restartAbort().reason;
  const reasons = [{ kind: 'aborted' }, ...['user', 'parent', 'disposed'].map(kind => ({ kind: 'aborted', reason: { kind } })),
    ...['other', 'harness-restart:', 'harness-restart:not-a-uuid', `harness-upgrade:${randomUUID()}`, `${hook.reason}:suffix`]
      .map(reason => ({ kind: 'aborted', reason: { kind: 'hook', reason } })),
    { kind: 'aborted', reason: hook.reason }, { kind: 'aborted', reason: { ...hook, kind: 'user' } }, { kind: 'error', reason: hook },
    { kind: 'completed' }, { kind: 'max-tokens' }];
  reasons.forEach((reason, i) => {
    const turn = i + 1;
    begin(turn); step(turn, 1); input(reason.kind); reply(turn, 'partial', true); end(turn, reason);
  });
  assert.deepEqual(rows(), [{ role: 'user', text: 'completed' }, { role: 'user', text: 'max-tokens' }]);
});

test('without a tool continuation only the same-step restart wrapper permits a non-AGY automation fragment', () => {
  const { begin, step, input, add, end, rows } = restartLog();
  const wrapper = { kind: 'plugin:harness-restart' };
  function turn(turn, source, { laterStep, reason } = {}) {
    begin(turn); step(turn, 1); input('notice', source);
    if (laterStep) step(turn, 2);
    add('assistant/message', { turn, interrupted: true, message: { source: { provider: 'codex' }, content: [text(`fragment${turn}`)] } }, 'append');
    end(turn, reason);
  }
  turn(1, wrapper);
  turn(2, { kind: 'plugin:dsh-event-reminder' });
  turn(3, { kind: 'plugin:harness-restart-other' });
  turn(4, { ...wrapper, principal: { kind: 'guest' } });
  turn(5, { ...wrapper, form: 'instructions' });
  turn(6, wrapper, { laterStep: true });
  turn(7, wrapper, { reason: { kind: 'aborted', reason: { kind: 'user' } } });
  turn(8, { kind: 'goal', goalId: 'g', revision: 1, round: 1 });
  assert.deepEqual(rows(), [{ role: 'assistant', text: '[已中断，回复未完整]\nfragment1' }]);
});

test('restart tool chains keep only linked Codex steps across checkpoints and stop at new input', () => {
  const { begin, step, input, add, end, rows } = restartLog();
  function chain(turn, source, reason) {
    begin(turn);
    const assistant = (step, content, interrupted = false) => add('assistant/message', { turn, step, interrupted,
      message: { source: { provider: 'codex' }, content } }, 'append');
    const first = step(turn, 1); input('wrapper', { kind: 'plugin:harness-restart' });
    for (const n of [1, 2]) {
      if (n === 2) { step(turn, n); input('context', source); }
      const call = { type: 'tool-call', id: `call-${n}`, name: 'fixture_counter', arguments: '{}' };
      assistant(n, [text(`reply-${turn}-${n}`), call]);
      add('tool/call', { turn, step: n, callId: call.id });
      add('tool/result', { turn, step: n, message: { callId: call.id, content: [text('private')] } }, 'append');
      add('step/end', { turn, step: n });
    }
    step(turn, 3); assistant(3, [text(`tail-${turn}`)], true); end(turn, reason);
    return first;
  }
  const first = chain(1, { kind: 'runtime-context' });
  const linked = ['reply-1-1', 'reply-1-2', '[已中断，回复未完整]\ntail-1'];
  assert.deepEqual(rows().map(row => row.text), linked);
  assert.deepEqual(rows(1, { throughStep: first }).map(row => row.text), linked.slice(1));
  assert.deepEqual(rows(1), []);
  chain(2, { kind: 'plugin:ordinary' });
  chain(3, { kind: 'webhook' });
  chain(4, { kind: 'runtime-context' }, { kind: 'completed' });
  chain(5, { kind: 'runtime-context' }, { kind: 'aborted', reason: { kind: 'user' } });
  assert.deepEqual(rows(1).map(row => row.text), ['reply-2-1', 'reply-3-1']);
});

test('restart automation needs a complete same-step AGY answer; fragments never supply replay evidence', () => {
  const { begin, step, input, reply, add, end, rows } = restartLog();
  const source = { kind: 'plugin:harness-restart' };
  begin(1); step(1, 1); input('answered', source); reply(1, 'one'); end(1);
  begin(2); step(2, 1); input('owner'); reply(2, 'two'); end(2, { kind: 'completed' });
  begin(3); step(3, 1); input('unanswered', source); reply(3, 'three', true); end(3);
  begin(4); step(4, 1); input('empty', source); reply(4, '  ', true); end(4);
  begin(5); step(5, 1); input('repeat');
  const blocks = ['one', 'two', 'three', 'new'];
  add('assistant/message', { turn: 5, message: { source: { provider: 'antigravity' },
    content: [{ type: 'reasoning', text: 'private' }, ...blocks.map(text)] },
    stream: blocks.map((value, time0) => ({ type: 'text-chunks', time0, texts: [value] })) }, 'append');
  end(5, { kind: 'completed' });
  assert.deepEqual(rows(), [
    { role: 'plugin-reminder', text: 'answered' }, { role: 'assistant', text: 'one' },
    { role: 'user', text: 'owner' }, { role: 'assistant', text: 'two' },
    { role: 'assistant', text: '[已中断，回复未完整]\nthree' }, { role: 'user', text: 'repeat' }, { role: 'assistant', text: blocks.join('\n') },
  ]);
});

test('history respects shadowed compaction node IDs and registers only a truncated archive file', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-history-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const events = [];
  const append = (type, data, surfaceOp) => {
    const seq = events.length + 1;
    events.push({ seq, type, data, surfaceOp });
    return seq;
  };
  const turn = (number, message, reply) => {
    append('turn/start', { turn: number });
    const user = append('user/message', { source: { kind: 'user' }, content: [text(message)] }, 'append');
    const assistant = append('assistant/message', { turn: number, message: { content: [text(reply), { type: 'reasoning', text: 'PRIVATE THOUGHT' }] } }, 'append');
    append('turn/end', { turn: number, reason: { kind: 'completed' } });
    return [user, assistant];
  };
  const old = turn(1, 'old question', 'old reply');
  const first = append('compaction/summary', { summary: [text('first summary')], shadowedSeqs: old });
  const surviving = turn(2, 'hidden question', 'remaining reply');
  append('compaction/summary', { summary: [text('latest summary')], shadowedRange: { start: first, end: surviving[0] },
    shadowedSeqs: [surviving[0]] });
  const session = { snapshotEvents: () => events };
  const before = () => events.length + 1;
  const archivePath = join(root, 'dsh-history-archive.md'), grants = [];
  const opts = { archivePath, signal, onReadOnlyRef: ref => grants.push(ref) };
  const inline = await prepareLocalHistory(session, before(), 0, opts);
  assert.match(inline, /latest summary.*remaining reply/);
  assert.doesNotMatch(inline, /first summary|old question|old reply|hidden question|PRIVATE THOUGHT|archived at/);
  assert.equal(grants.length, 0);
  await assert.rejects(lstat(archivePath), { code: 'ENOENT' });
  // A single shortened message, even when its turn fits, is still a length truncation.
  const long = 'start of huge reply ' + 'A'.repeat(22_000) + ' middle omitted marker ' + 'B'.repeat(22_000);
  turn(3, 'unabridged question', long);
  const handoff = await prepareLocalHistory(session, before(), 0, opts);
  assert.ok(handoff.includes(JSON.stringify(archivePath)));
  assert.match(handoff, /shortened/);
  assert.doesNotMatch(handoff, /middle omitted marker|old question|PRIVATE THOUGHT/);
  assert.equal(grants.length, 1);
  assert.equal(await matchesAgyReadOnlyRef(archivePath, root, grants[0]), true);
  assert.equal(await matchesAgyReadOnlyRef(root, root, grants[0]), false);
  const archive = await readFile(archivePath, 'utf8');
  assert.match(archive, /latest summary/);
  assert.match(archive, /old question/);
  assert.match(archive, /middle omitted marker/);
  assert.doesNotMatch(archive, /PRIVATE THOUGHT/);
  await assert.rejects(prepareLocalHistory(session, before(), 0, { ...opts, signal: AbortSignal.abort() }), { name: 'AbortError' });
  const linkedDir = join(root, 'link');
  await symlink(root, linkedDir, 'junction');
  const fallback = await prepareLocalHistory(session, before(), 0, { ...opts, archivePath: join(linkedDir, 'unsafe.md') });
  assert.doesNotMatch(fallback, /archived at/);
  await assert.rejects(lstat(join(root, 'unsafe.md')), { code: 'ENOENT' });
  assert.equal(grants.length, 1);
});

test('UTF-8 handoff counts the serialized JSON, path and current text at the exact byte edge', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-byte-edge-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archivePath = join(root, '中文🙂', 'dsh-history-archive.md');
  await mkdir(join(root, '中文🙂'));
  const events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [text('中文🙂\\"\n')] } },
    { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const session = { snapshotEvents: () => events };
  const plain = localHistory(session, 4, 0);
  const remaining = HANDOFF_TEXT_BYTES - Buffer.byteLength(plain, 'utf8') - 258;
  const current = '汉'.repeat(Math.floor(remaining / 3)) + 'A'.repeat(remaining % 3);
  assert.equal(await prepareLocalHistory(session, 4, 0, { prompt: [text(current)], archivePath }), plain);
  assert.equal(await prepareLocalHistory(session, 4, 0, { prompt: [text(current + 'A')] }), undefined);
  const grants = [];
  const huge = '汉🙂'.repeat(11_000);
  assert.equal(await prepareLocalHistory(session, 4, 0, { prompt: [text(huge)], archivePath, onReadOnlyRef: ref => grants.push(ref) }), undefined);
  assert.equal(grants.length, 0);
  assert.match(await readFile(archivePath, 'utf8'), /中文🙂/);
});

test('already committed AGY replay bursts are removed from handoff and archive, not normal repeated dialogue', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-replayed-history-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const events = [];
  const append = (type, data, surfaceOp) => events.push({ seq: events.length + 1, type, data, surfaceOp });
  function addTurn(turn, replies, { replay = false } = {}) {
    append('turn/start', { turn });
    append('user/message', { source: { kind: 'user' }, content: [text(`问题-${turn}`)] }, 'append');
    const content = replay ? replies.flatMap(value => [{ type: 'reasoning', text: '隐藏思考' }, text(value)]) : replies.map(text);
    const stream = replay ? replies.map((value, i) => ({ type: 'text-chunks', time0: (i + 1) * 5,
      texts: i + 1 < replies.length ? [value] : [value.slice(0, 2), value.slice(2)] })) : [];
    append('assistant/message', { turn, stream, message: { source: { provider: 'antigravity' }, content } }, 'append');
    append('turn/end', { turn, reason: { kind: 'completed' } });
  }
  const old = ['第一轮历史原文', '第二轮历史原文', '第三轮历史原文'];
  old.forEach((value, i) => addTurn(i + 1, [value]));
  addTurn(4, [...old, '本轮真正的新回复'], { replay: true });
  addTurn(5, [old[0], old[0]]); // An intentional repeat is not a replay burst.
  const session = { snapshotEvents: () => events };
  const inline = localHistory(session, events.length + 1, 0);
  const rows = JSON.parse(inline.slice(inline.indexOf('\n') + 1));
  assert.deepEqual(rows.filter(row => row.role === 'assistant').map(row => row.text), [...old, '本轮真正的新回复', `${old[0]}\n${old[0]}`]);
  const archivePath = join(root, 'dsh-history-archive.md');
  const latest = '近'.repeat(21_600);
  const archiveOnly = await prepareLocalHistory(session, events.length + 1, 0, { prompt: [text(latest)], archivePath });
  assert.ok(Buffer.byteLength(latest + archiveOnly, 'utf8') < HANDOFF_TEXT_BYTES);
  assert.ok(archiveOnly.includes(JSON.stringify(archivePath)));
  const archive = await readFile(archivePath, 'utf8');
  assert.equal(archive.split('## Turn 4')[1].split('## Turn 5')[0].includes(old[0]), false);
  assert.match(archive, /本轮真正的新回复/);
  assert.doesNotMatch(archive, /隐藏思考/);
});

test('explicit writable roots cover only real directories and contained output paths', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-writable-roots-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace'), extra = join(root, 'extra'), outside = join(root, 'external');
  for (const dir of [workspace, extra, outside]) await mkdir(dir);
  const junction = join(extra, 'escape'), extraAlias = join(root, 'extra-alias'), incoming = join(outside, 'workspace-alias');
  await symlink(outside, junction, 'junction');
  await symlink(extra, extraAlias, 'junction');
  await symlink(workspace, incoming, 'junction');
  assert.equal(await withinAgyWritableRoots('new.txt', workspace, workspace), true);
  const output = join(extra, 'nested', 'new.txt');
  assert.equal(await withinAgyWritableRoots(output, workspace, workspace), false);
  assert.equal(await withinAgyWritableRoots(output, workspace, workspace, [extra]), true);
  assert.equal(await withinAgyWritableRoots(join(extra, 'escape', 'new.txt'), workspace, workspace, [extra]), false);
  assert.equal(await withinAgyWritableRoots(join(outside, 'workspace-alias', 'new.txt'), workspace, workspace, [extra]), false);
  assert.equal(await withinAgyWritableRoots(`escape/../new.txt`, extra, workspace, [extra]), false);
  assert.equal(await withinAgyWritableRoots(join(extraAlias, 'new.txt'), workspace, workspace, [extraAlias]), false);
  assert.equal(await withinAgyWritableRoots(output, workspace, workspace, [join(root, 'missing')]), false);
  assert.equal(await withinAgyWritableRoots(output, workspace, workspace, [join(root, 'missing'), extra]), true);
  assert.equal(await withinAgyWritableRoots('new.txt', workspace, workspace, [join(root, 'missing')]), true);
});

test('reasoning and tool progress are display-only with final status and a tool-only receipt', () => {
  const view = agyProgress();
  assert.equal(view.push({ kind: 'thought', value: 'Reasoning' })[1].type, 'reasoning-delta');
  const update = (id, status) => view.push({ kind: 'tool', value: { toolCallId: id, title: 'Read x.txt', status } });
  assert.match(update('1', 'in_progress').at(-1).text, /工具执行中/);
  assert.match(update('1', 'completed').at(-1).text, /工具已完成/);
  update('2', 'failed');
  assert.match(view.close()[0].block.text, /^工具失败/);
  assert.match(view.receipt(), /已完成 1 项，失败 1 项/);
  assert.equal(view.hasAnswer, false);
});

test('non-catalog sessions generate scoped PreToolUse denials and DSH tool guidance', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-hooks-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data'), cwd = join(root, 'work');
  await mkdir(cwd);
  await writeFile(join(cwd, 'AGENTS.md'), '# Workspace fixture\n' + '规则'.repeat(5500));
  const spawns = [];
  const runtime = createLocalAgy({ dataDir, agentsFile: join(root, 'missing-agents.md') }, {
    parentEnv: { DSH_HOME: root, SystemRoot: process.env.SystemRoot ?? root },
    verify: () => join(root, 'agy.exe'),
    resolveProxy: () => ({}),
    makeTransport(options) {
      spawns.push(options);
      return {
        start: async () => ({}),
        close: async () => {},
        async request() {
          return {
            sessionId: randomUUID(),
            configOptions: [{
              type: 'select', name: 'Model', id: 'model', category: 'model',
              currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
            }],
          };
        },
      };
    },
  });
  t.after(() => runtime.dispose());

  // Catalog session does not write hooks.json or inject subagent hook env
  const catalog = await runtime.open(signal);
  await assert.rejects(lstat(join(spawns[0].env.HOME, '.gemini', 'config', 'hooks.json')), { code: 'ENOENT' });
  assert.equal(spawns[0].env.DSH_AGY_SUBAGENT_HOOK_SCRIPT, undefined);
  await catalog.close();

  const mcpServers = [{ type: 'http', name: 'dsh0123456789abcdef01234567', url: 'http://127.0.0.1:12345/mcp', headers: [] }];
  // Chat session with nativeSubagents + pwsh + read_image + todo_write
  const s1 = await runtime.open(signal, { id: 'chat-sub', cwd, mode: 'full', mcpServers, nativeSubagents: true,
    nativeTodo: true, nativeReadImage: true, terminalTools: { shell: ['pwsh'] } });
  const cfg1 = join(spawns[1].env.HOME, '.gemini', 'config');
  const hooks = JSON.parse(await readFile(join(cfg1, 'hooks.json'), 'utf8'));
  const deny1 = JSON.parse(await readFile(join(cfg1, 'dsh-deny-subagent.json'), 'utf8'));
  const geminiMd1 = await readFile(join(spawns[1].env.HOME, '.gemini', 'GEMINI.md'), 'utf8');
  assert.equal(hooks['dsh-native-subagents-only'].PreToolUse.length, 2);
  const matcher = new RegExp(hooks['dsh-native-subagents-only'].PreToolUse[0].matcher);
  const filterMatcher = new RegExp(hooks['dsh-native-subagents-only'].PreToolUse[1].matcher);
  for (const blocked of ['define_subagent', 'manage_subagents', 'swarm', 'run_workflow']) {
    assert.equal(matcher.test(blocked), true, `should statically block ${blocked}`);
    assert.equal(filterMatcher.test(blocked), false, `${blocked} uses static deny hook`);
  }
  for (const filtered of ['invoke_subagent', 'send_message']) {
    assert.equal(matcher.test(filtered), false, `${filtered} uses dynamic subagent hook`);
    assert.equal(filterMatcher.test(filtered), true, `should dynamically filter ${filtered}`);
  }
  assert.equal(matcher.test('schedule'), false, 'schedule uses its dedicated hook');
  assert.equal(filterMatcher.test('schedule'), false);
  for (const allowed of ['mcp_dsh0123456789abcdef01234567_subagent', 'mcp_dsh0123456789abcdef01234567_send_message', 'mcp_dsh0123456789abcdef01234567_list_agents', 'mcp_dsh0123456789abcdef01234567_wait_agent', 'read_file', 'run_command']) {
    assert.equal(matcher.test(allowed), false, `should allow ${allowed}`);
    assert.equal(filterMatcher.test(allowed), false, `should allow ${allowed}`);
  }
  const expectedSubagentHook = agySubagentHookConfig(deny1.reason);
  assert.equal(expectedSubagentHook.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.deepEqual(hooks['dsh-native-subagents-only'].PreToolUse[1].hooks, [{
    type: 'command', command: expectedSubagentHook.command, timeout: expectedSubagentHook.timeout,
  }]);
  assert.equal(spawns[1].env.DSH_AGY_SUBAGENT_HOOK_NODE, expectedSubagentHook.env.DSH_AGY_SUBAGENT_HOOK_NODE);
  assert.equal(spawns[1].env.DSH_AGY_SUBAGENT_HOOK_SCRIPT, expectedSubagentHook.env.DSH_AGY_SUBAGENT_HOOK_SCRIPT);
  assert.equal(spawns[1].env.DSH_AGY_SUBAGENT_DENY_REASON, deny1.reason);
  assert.equal(spawns[1].env.ELECTRON_RUN_AS_NODE, undefined, 'never leak ELECTRON_RUN_AS_NODE to agy child env');
  const scheduleHook = new RegExp(hooks['dsh-native-schedule-only'].PreToolUse[0].matcher);
  assert.equal(scheduleHook.test('schedule'), true);
  assert.equal(scheduleHook.test('schedule_create'), false);
  const todoHook = new RegExp(hooks['dsh-native-todo-only'].PreToolUse[0].matcher);
  assert.equal(todoHook.test('update_steps'), true);
  assert.equal(todoHook.test('todo_write'), false);
  const askHook = new RegExp(hooks['dsh-native-questions-only'].PreToolUse[0].matcher);
  assert.equal(askHook.test('ask_question'), true);
  assert.equal(deny1.decision, 'deny');
  assert.match(deny1.reason, /image-generator/);
  assert.match(deny1.reason, /mcp_dsh0123456789abcdef01234567_subagent/);
  assert.match(geminiMd1, /image-generator/);
  assert.match(geminiMd1, /mcp_dsh0123456789abcdef01234567_subagent/);
  assert.match(geminiMd1, /mcp_dsh0123456789abcdef01234567_pwsh/);
  assert.match(geminiMd1, /mcp_dsh0123456789abcdef01234567_read_image/);
  assert.match(geminiMd1, /mcp_dsh0123456789abcdef01234567_todo_write/);
  await s1.close();

  // Chat session with nativeSubagents: false
  const s2 = await runtime.open(signal, { id: 'chat-nosub', cwd, mode: 'full', nativeSubagents: false });
  const cfg2 = join(spawns[2].env.HOME, '.gemini', 'config');
  const deny2 = JSON.parse(await readFile(join(cfg2, 'dsh-deny-subagent.json'), 'utf8'));
  const geminiMd2 = await readFile(join(spawns[2].env.HOME, '.gemini', 'GEMINI.md'), 'utf8');
  assert.equal(deny2.decision, 'deny');
  assert.match(deny2.reason, /image-generator/);
  assert.doesNotMatch(deny2.reason, /mcp_dsh0123456789abcdef01234567_subagent/);
  assert.equal(spawns[2].env.DSH_AGY_SUBAGENT_DENY_REASON, deny2.reason);
  assert.doesNotMatch(geminiMd2, /mcp_dsh0123456789abcdef01234567_subagent/);
  await s2.close();

  // Ephemeral auxiliary session stays statically full-blocked, avoids Windows reserved path names, and never injects DSH_AGY_SUBAGENT_* env
  const windowsReserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
  const aux1 = await runtime.open(signal, { ephemeral: true });
  const aux2 = await runtime.open(signal, { ephemeral: true });
  const homeAux1 = spawns[3].env.HOME;
  const homeAux2 = spawns[4].env.HOME;
  assert.notEqual(homeAux1, homeAux2);
  assert.notEqual(homeAux1, spawns[0].env.HOME);
  for (const launch of [spawns[3], spawns[4]]) {
    for (const candidate of [launch.cwd, launch.env.HOME, launch.env.USERPROFILE, launch.env.LOCALAPPDATA, launch.env.APPDATA, launch.env.TEMP, launch.env.TMP]) {
      assert.ok(candidate, 'ephemeral launch path must be defined');
      for (const segment of candidate.split(/[\\/]/u).filter(Boolean)) {
        assert.equal(windowsReserved.test(segment), false, `ephemeral path must not contain Windows reserved segment: ${candidate}`);
      }
    }
  }
  const auxHooks = JSON.parse(await readFile(join(homeAux1, '.gemini', 'config', 'hooks.json'), 'utf8'));
  assert.equal(auxHooks['dsh-native-subagents-only'].PreToolUse.length, 1);
  const auxMatcher = new RegExp(auxHooks['dsh-native-subagents-only'].PreToolUse[0].matcher);
  for (const blocked of ['invoke_subagent', 'define_subagent', 'manage_subagents', 'send_message', 'swarm', 'run_workflow']) {
    assert.equal(auxMatcher.test(blocked), true, `ephemeral must statically block ${blocked}`);
  }
  assert.deepEqual(auxHooks['dsh-native-subagents-only'].PreToolUse[0].hooks, [{
    type: 'command', command: `${process.platform === 'win32' ? 'type' : 'cat'} dsh-deny-subagent.json`, timeout: 5,
  }]);
  assert.equal(spawns[3].env.DSH_AGY_SUBAGENT_HOOK_NODE, undefined);
  assert.equal(spawns[3].env.DSH_AGY_SUBAGENT_HOOK_SCRIPT, undefined);
  assert.equal(spawns[3].env.DSH_AGY_SUBAGENT_DENY_REASON, undefined);
  assert.equal(spawns[3].env.ELECTRON_RUN_AS_NODE, undefined);
  await aux1.close();
  await aux2.close();
  await assert.rejects(lstat(join(homeAux1, '..')), { code: 'ENOENT' });
  await assert.rejects(lstat(join(homeAux2, '..')), { code: 'ENOENT' });

  const bridged = await runtime.open(signal, { id: 'chat-sub', cwd, mode: 'full', mcpServers, nativeQuestions: true, nativeTodo: true, nativeSchedules: true });
  const bridgedHooks = JSON.parse(await readFile(join(cfg1, 'hooks.json'), 'utf8'));
  const questionHook = bridgedHooks['dsh-native-questions-only'].PreToolUse[0];
  const intercept = new RegExp(questionHook.matcher);
  assert.ok(intercept.test('ask_question'));
  for (const name of ['ask_user_question', 'mcp_dsh0123456789abcdef01234567_ask_user_question', 'ask_question_again']) assert.ok(!intercept.test(name));
  const denyQuestion = JSON.parse(await readFile(join(cfg1, 'dsh-deny-ask-question.json'), 'utf8'));
  assert.equal(denyQuestion.decision, 'deny');
  assert.match(denyQuestion.reason, /mcp_dsh0123456789abcdef01234567_ask_user_question/);
  const denyTodo = JSON.parse(await readFile(join(cfg1, 'dsh-deny-update-steps.json'), 'utf8'));
  assert.equal(denyTodo.decision, 'deny');
  assert.match(denyTodo.reason, /mcp_dsh0123456789abcdef01234567_todo_write/);
  const denySched = JSON.parse(await readFile(join(cfg1, 'dsh-deny-schedule.json'), 'utf8'));
  assert.equal(denySched.decision, 'deny');
  assert.match(denySched.reason, /schedule_create.*mcp_dsh0123456789abcdef01234567_tool_catalog.*mcp_dsh0123456789abcdef01234567_tool_call/u);
  const instructions = await readFile(join(spawns.at(-1).env.HOME, '.gemini', 'GEMINI.md'), 'utf8');
  assert.match(instructions, /mcp_dsh0123456789abcdef01234567_ask_user_question.*multi_select/);
  assert.match(instructions, /explicit request/);
  assert.match(instructions, /prior explicit user authorization for the running scheduled task remains valid/);
  await bridged.close();
  const sharedHome = spawns.at(-1).env.HOME;
  for (const origin of [{ scheduled: true }, { goal: true }]) {
    const automatic = await runtime.open(signal, { id: 'chat-sub', cwd, mode: 'full', mcpServers, nativeQuestions: true, nativeTodo: true, nativeSchedules: true, ...origin });
    assert.equal(spawns.at(-1).env.HOME, sharedHome);
    assert.equal(spawns.at(-1).permissionMode, 'full');
    assert.equal(await readFile(join(sharedHome, '.gemini', 'GEMINI.md'), 'utf8'), instructions);
    await automatic.close();
  }
  const unbridged = await runtime.open(signal, { id: 'chat-sub', cwd, mode: 'full', nativeQuestions: true });
  const unbridgedHooks = JSON.parse(await readFile(join(cfg1, 'hooks.json'), 'utf8'));
  assert.ok(unbridgedHooks['dsh-native-questions-only'], 'ask_question hook is always enabled');
  assert.ok(unbridgedHooks['dsh-native-todo-only'], 'update_steps hook is always enabled');
  assert.ok(unbridgedHooks['dsh-native-schedule-only'], 'schedule hook is always enabled');
  const unbridgedDenyQ = JSON.parse(await readFile(join(cfg1, 'dsh-deny-ask-question.json'), 'utf8'));
  assert.match(unbridgedDenyQ.reason, /reply text/u);
  assert.doesNotMatch(unbridgedDenyQ.reason, /mcp_dsh/u);
  const unbridgedDenyTodo = JSON.parse(await readFile(join(cfg1, 'dsh-deny-update-steps.json'), 'utf8'));
  assert.match(unbridgedDenyTodo.reason, /Complete the task directly/u);
  assert.doesNotMatch(unbridgedDenyTodo.reason, /mcp_dsh/u);
  assert.doesNotMatch(await readFile(join(spawns.at(-1).env.HOME, '.gemini', 'GEMINI.md'), 'utf8'), /mcp_dsh0123456789abcdef01234567_ask_user_question/);
  await unbridged.close();

  const prefix = `mcp_${mcpServers[0].name}_`;
  const denyFile = 'dsh-deny-restricted-tools.json';
  for (const [mode, terminalTools, expected] of [
    ['workspace-write', { shell: ['pwsh'] }, ['run_command', 'manage_task']],
    ['read-only', { persistent: true }, ['run_command', 'manage_task', 'write_file', 'edit_file']],
  ]) {
    const session = await runtime.open(signal, { id: 'chat-sub', cwd, mode, mcpServers, terminalTools,
      nativeSubagents: true, nativeQuestions: true, nativeTodo: true, nativeSchedules: true, nativeQuota: true, persona: 'A distinct persona fixture' });
    assert.equal(spawns.at(-1).env.HOME, sharedHome);
    const hooks = JSON.parse(await readFile(join(cfg1, 'hooks.json'), 'utf8'));
    assert.equal(hooks['dsh-native-subagents-only'].PreToolUse.length, 2);
    assert.ok(spawns.at(-1).env.DSH_AGY_SUBAGENT_HOOK_SCRIPT);
    assert.equal(spawns.at(-1).env.ELECTRON_RUN_AS_NODE, undefined);
    const hook = hooks['dsh-restricted-tools'].PreToolUse[0];
    assert.deepEqual(hook.hooks, [{ type: 'command', command: `${process.platform === 'win32' ? 'type' : 'cat'} ${denyFile}`, timeout: 5 }]);
    const fileHook = hooks['dsh-restricted-files'].PreToolUse[0];
    const aliases = ['read_file', 'write_file', 'edit_file', 'run_command', `${prefix}read`];
    assert.deepEqual(aliases.filter(name => new RegExp(fileHook.matcher).test(name)),
      mode === 'workspace-write' ? aliases.slice(0, 3) : ['read_file']);
    const matches = new RegExp(hook.matcher);
    assert.deepEqual(['run_command', 'manage_task', 'write_file', 'edit_file', 'read_file', `${prefix}pwsh`, 'run_command_extra'].filter(name => matches.test(name)), expected);
    const geminiMd = await readFile(join(sharedHome, '.gemini', 'GEMINI.md'), 'utf8');
    assert.ok(Buffer.byteLength(geminiMd, 'utf8') < 4000, 'GEMINI.md stays small and never embeds bulky AGENTS.md rules');
    assert.equal(geminiMd.includes('## Workspace instructions'), false);
    const ruleFiles = (await readdir(join(cfg1, 'rules'))).sort();
    assert.deepEqual(ruleFiles, ['dsh-rule-01.md', 'dsh-rule-02.md']);
    let combinedRules = '';
    for (const file of ruleFiles) {
      const content = await readFile(join(cfg1, 'rules', file), 'utf8');
      assert.ok(Buffer.byteLength(content, 'utf8') <= AGY_RULE_CHUNK_BYTES, `${file} exceeds 20,000 B`);
      assert.ok(content.startsWith('---\ntrigger: always_on\n---\n\n'));
      combinedRules += content.slice('---\ntrigger: always_on\n---\n\n'.length);
    }
    assert.ok(Buffer.byteLength(combinedRules, 'utf8') > 30_000);
    assert.ok(combinedRules.includes('## Workspace instructions (AGENTS.md)'));
    const restrictedSection = geminiMd.slice(geminiMd.indexOf('## DSH restricted mode'));
    for (const required of ['tool_catalog', 'tool_call', 'arguments_json', 'subagent', 'ask_user_question', 'schedule_create', `\`${mode}\``]) {
      assert.ok(geminiMd.includes(required), `${required} must survive agy's global rule limit`);
    }
    assert.ok(geminiMd.includes('A distinct persona fixture'));
    assert.match(geminiMd, /continue independent work.*DSH delivers callbacks when finished/u);
    assert.match(geminiMd, /Finish available work in this turn/u);
    assert.match(geminiMd, /verify side effects before retrying/u);
    assert.ok(geminiMd.includes(`${prefix}subscription_quota_status`));
    const payload = JSON.parse(await readFile(join(cfg1, denyFile), 'utf8'));
    assert.equal(payload.decision, 'deny');
    assert.match(payload.reason, /DSH .*policy blocked.*user did not deny/su);
    for (const text of [restrictedSection, payload.reason]) {
      assert.ok(text.includes(`\`${mode}\``));
      assert.match(text, /Continue.*reply/su);
      assert.ok(text.includes(`${prefix}tool_catalog`) && text.includes(`${prefix}tool_call`));
      assert.ok(!text.includes(`${prefix}bash`));
      if (mode === 'workspace-write') assert.ok(text.includes(`${prefix}pwsh`));
      else {
        assert.match(text, /`terminal_open` and `terminal_send`/u);
        assert.ok(!text.includes(`${prefix}pwsh`));
      }
    }
    assert.equal(restrictedSection.includes('Do not create, edit, or delete files'), mode === 'read-only');
    await session.close();
  }
  const review = await runtime.open(signal, { id: 'chat-sub', cwd, mode: 'review', mcpServers, terminalTools: { shell: ['pwsh'] } });
  const reviewHooks = JSON.parse(await readFile(join(cfg1, 'hooks.json'), 'utf8'));
  assert.equal(reviewHooks['dsh-restricted-tools'], undefined);
  assert.equal(reviewHooks['dsh-native-subagents-only'].PreToolUse.length, 2);
  assert.ok(spawns.at(-1).env.DSH_AGY_SUBAGENT_HOOK_SCRIPT);
  await assert.rejects(lstat(join(cfg1, denyFile)), { code: 'ENOENT' });
  const reviewGemini = await readFile(join(sharedHome, '.gemini', 'GEMINI.md'), 'utf8');
  assert.doesNotMatch(reviewGemini, /## DSH restricted mode/u);
  assert.match(reviewGemini, new RegExp(`${prefix}pwsh`, 'u'));
  assert.doesNotMatch(reviewGemini, new RegExp(`${prefix}(read_image|todo_write|subscription_quota_status)`, 'u'), 'unexposed tools are omitted from guidance');
  await review.close();

  // Medium #8: restricted mcp subset without pwsh/read_image/todo_write trims guidance; oversized persona offloads to config/rules/.
  const hugePersona = '# Persona\n' + '人设细节说明。'.repeat(1300);
  const subset = await runtime.open(signal, { id: 'chat-sub', cwd, mode: 'full', mcpServers, persona: hugePersona });
  const subsetGemini = await readFile(join(sharedHome, '.gemini', 'GEMINI.md'), 'utf8');
  assert.ok(Buffer.byteLength(subsetGemini, 'utf8') <= AGY_RULE_CHUNK_BYTES);
  assert.doesNotMatch(subsetGemini, new RegExp(`${prefix}pwsh|${prefix}read_image|${prefix}todo_write`, 'u'));
  assert.equal(subsetGemini.includes('人设细节说明'), false, 'oversized persona moves out of GEMINI.md');
  const subsetRuleFiles = (await readdir(join(cfg1, 'rules'))).sort();
  const subsetRulesCombined = (await Promise.all(subsetRuleFiles.map(f => readFile(join(cfg1, 'rules', f), 'utf8')))).join('\n');
  assert.ok(subsetRulesCombined.includes('## Assistant persona'));
  assert.ok(subsetRulesCombined.includes('人设细节说明'));
  for (const f of subsetRuleFiles) {
    assert.ok(Buffer.byteLength(await readFile(join(cfg1, 'rules', f), 'utf8'), 'utf8') <= AGY_RULE_CHUNK_BYTES);
  }
  await subset.close();
});

test('the bundled file hook applies the same root check to agy stdin and retires with its session', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-file-hook-中文 ')));
  const cwd = join(root, 'work'), external = join(root, 'outside');
  await Promise.all([mkdir(cwd), mkdir(external)]);
  await symlink(external, join(cwd, 'link'), 'junction');
  let hookEnv;
  const runtime = createLocalAgy({ dataDir: join(root, 'runtime') }, {
    parentEnv: { DSH_HOME: root, SystemRoot: process.env.SystemRoot ?? root },
    verify: () => join(root, 'agy.exe'), resolveProxy: () => ({}),
    makeTransport({ env }) {
      hookEnv = env;
      return { start: async () => ({}), close: async () => {}, request: async () => ({ sessionId: randomUUID(),
        configOptions: [{ type: 'select', name: 'Model', id: 'model', category: 'model', currentValue: 'fixture',
          options: [{ value: 'fixture', name: 'Fixture' }] }] }) };
    },
  });
  t.after(async () => { await runtime.dispose(); await rm(root, { recursive: true, force: true }); });
  const session = await runtime.open(signal, { id: 'file-hook', cwd, mode: 'workspace-write' });
  assert.equal(hookEnv.ELECTRON_RUN_AS_NODE, undefined, 'file hook must not leak ELECTRON_RUN_AS_NODE into agy env');
  const hook = async (name, Path) => {
    const child = spawn(hookEnv.DSH_AGY_HOOK_NODE, [hookEnv.DSH_AGY_HOOK_SCRIPT], {
      env: { ...process.env, ...hookEnv }, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
    });
    const exited = once(child, 'close');
    let result = '';
    child.stdout.setEncoding('utf8').on('data', text => { result += text; });
    child.stdin.end(JSON.stringify({ cwd: external, toolCall: { name, args: { Path } } }));
    assert.deepEqual(await exited, [0, null]);
    return JSON.parse(result);
  };
  assert.deepEqual(await hook('write_file', '正常 文件.txt'), { decision: 'allow' });
  if (process.platform === 'win32') {
    const folded = join(cwd, '正常 文件.txt').replace(/^\w:/u, drive => drive.toLowerCase());
    assert.deepEqual(await hook('write_file', folded), { decision: 'allow' });
    const fileHooksJson = JSON.parse(await readFile(join(hookEnv.HOME, '.gemini', 'config', 'hooks.json'), 'utf8'));
    const fileCmd = fileHooksJson['dsh-restricted-files'].PreToolUse[0].hooks[0].command;
    const cleanEnv = { ...hookEnv };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
    const shellChild = spawn(cleanEnv.COMSPEC, ['/d', '/s', '/c', `"${fileCmd}"`], {
      env: cleanEnv, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, windowsVerbatimArguments: true,
    });
    const shellExited = once(shellChild, 'close');
    let shellOut = '';
    shellChild.stdout.setEncoding('utf8').on('data', text => { shellOut += text; });
    shellChild.stdin.end(JSON.stringify({ cwd: external, toolCall: { name: 'write_file', args: { Path: '正常 文件.txt' } } }));
    assert.deepEqual(await shellExited, [0, null]);
    assert.deepEqual(JSON.parse(shellOut), { decision: 'allow' });
  }
  for (const [name, path] of [['read_file', '../outside/secret'], ['write_file', 'link/another.txt'], ['edit_file', join(external, 'another.txt')]]) {
    const result = await hook(name, path);
    assert.equal(result.decision, 'deny');
    assert.match(result.reason, /workspace-write.*policy blocks/u);
  }
  await session.close();
  assert.equal((await hook('read_file', '合法路径.txt')).decision, 'deny');
});

test('installAgyLineage rejects callbacks without a sealed inbox decision after restart', async () => {
  const listeners = new Map();
  const agentMap = new Map();
  const rootAgent = {
    id: 'root-1', status: 'running',
    session: { header: { origin: undefined } },
    ctx: { get: () => undefined },
  };
  const resumedChild = {
    id: 'child-old', status: 'running',
    session: { header: { origin: 'subagent', parentSession: 'root-1', delegationDepth: 1 } },
    ctx: { get: () => undefined },
  };
  const foreignChild = {
    id: 'child-other-tree', status: 'running',
    session: { header: { origin: 'subagent', parentSession: 'other-root', delegationDepth: 1 } },
    ctx: { get: () => undefined },
  };
  agentMap.set('root-1', rootAgent);
  agentMap.set('child-old', resumedChild);
  agentMap.set('child-other-tree', foreignChild);
  const subagents = {
    rootOf(agent) {
      if (agent === resumedChild) return rootAgent;
      if (agent === foreignChild) return undefined;
      return agent;
    },
  };
  const ctx = {
    effect: create => create(),
    get(key) {
      if (key === 'agents') return { get: id => agentMap.get(id) };
      if (key === 'subagents') return subagents;
      return undefined;
    },
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {};
    },
  };
  const authorize = installAgyLineage(ctx);
  authorize.transfer();

  // Simulate owner prompt authorizing root after restart (no subagent/start was emitted for child-old!)
  const ownerMsg = { id: 'm1', source: { kind: 'user', rpcId: 'rpc-1', principal: { kind: 'owner' } } };
  for (const fn of listeners.get('agent/inbox/inserted') ?? []) fn({ agent: rootAgent, message: ownerMsg });
  for (const fn of listeners.get('agent/pre-step') ?? []) {
    await fn({ agent: rootAgent, messages: [ownerMsg], signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [ownerMsg] }));
  }

  // A live ancestry match alone is no longer sufficient to consume a callback.
  const relayToChild = { id: 'm2', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'root-1' } };
  assert.equal(authorize(resumedChild, [relayToChild], { step: 1 }), false);

  // Root receives unsealed callback-shaped messages from a pre-existing child.
  const settledFromOldChild = { id: 'm3', source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'child-old' } };
  const relayFromOldChild = { id: 'm4', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'child-old' } };
  assert.equal(authorize(rootAgent, [settledFromOldChild], { step: 2 }), false);
  assert.equal(authorize(rootAgent, [relayFromOldChild], { step: 3 }), false);

  // Foreign child from another tree is still strictly rejected!
  const spoofed = { id: 'm5', source: { kind: 'subagent-settled', form: 'notice', senderSessionId: 'child-other-tree' } };
  assert.equal(authorize(rootAgent, [spoofed], { step: 4 }), false);
});

test('managed skills reuse the effective inventory, checking the actual mirror and ignoring rules-only changes', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-skill-fingerprint-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const globalSkills = join(root, 'source'), agentsFile = join(root, 'AGENTS.md');
  const settings = join(root, 'home', '.gemini', 'antigravity-cli');
  const source = join(globalSkills, 'test', 'references'), mirror = join(settings, 'skills', 'test', 'references', 'note.md');
  await Promise.all([source, settings].map(path => mkdir(path, { recursive: true })));
  await writeFile(join(source, '..', 'SKILL.md'), 'definition');
  await writeFile(join(source, 'note.md'), 'resource');
  await writeFile(agentsFile, 'rule one');
  const inventory = () => inventoryAgyWorkspace({ globalSkills, agentsFile, signal });
  const first = await inventory();
  await syncAgySkills(first, settings, signal);
  const original = await lstat(mirror, { bigint: true });
  await writeFile(agentsFile, 'new rules only');
  const rulesChanged = await inventory();
  assert.notEqual(rulesChanged.fingerprint, first.fingerprint);
  await syncAgySkills(rulesChanged, settings, signal);
  const unchanged = await lstat(mirror, { bigint: true });
  assert.deepEqual([unchanged.ino, unchanged.mtimeNs], [original.ino, original.mtimeNs]);
  await writeFile(mirror, 'modified');
  await syncAgySkills(rulesChanged, settings, signal);
  assert.equal(await readFile(mirror, 'utf8'), 'resource');
});

test('syncAgySkills follows official agy migration junction to sibling .gemini/config/skills while rejecting outside links', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-skill-migrate-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const globalSkills = join(root, 'dsh-skills'), skillDir = join(globalSkills, 'demo');
  const geminiDir = join(root, 'home', '.gemini');
  const settingsDir = join(geminiDir, 'antigravity-cli');
  const configDir = join(geminiDir, 'config');
  const migratedSkills = join(configDir, 'skills');
  const outside = join(root, 'outside');
  await Promise.all([skillDir, settingsDir, migratedSkills, outside].map(dir => mkdir(dir, { recursive: true })));
  await writeFile(join(skillDir, 'SKILL.md'), '# Demo Skill v1\n');
  await writeFile(join(migratedSkills, '.dsh-skill-mirror'), '');
  // Simulate newer agy.exe leaving a junction at antigravity-cli/skills -> config/skills
  await symlink(migratedSkills, join(settingsDir, 'skills'), 'junction');

  const inv1 = await inventoryAgyWorkspace({ globalSkills, signal });
  await syncAgySkills(inv1, settingsDir, signal);
  assert.equal(await readFile(join(migratedSkills, 'demo', 'SKILL.md'), 'utf8'), '# Demo Skill v1\n');
  assert.equal(await readFile(join(settingsDir, 'skills', 'demo', 'SKILL.md'), 'utf8'), '# Demo Skill v1\n');

  // Update skill and sync again cleanly
  await writeFile(join(skillDir, 'SKILL.md'), '# Demo Skill v2\n');
  const inv2 = await inventoryAgyWorkspace({ globalSkills, signal });
  await syncAgySkills(inv2, settingsDir, signal);
  assert.equal(await readFile(join(migratedSkills, 'demo', 'SKILL.md'), 'utf8'), '# Demo Skill v2\n');

  // A junction pointing outside .gemini/config/skills must still be rejected!
  await rm(join(settingsDir, 'skills'), { recursive: true, force: true });
  await symlink(outside, join(settingsDir, 'skills'), 'junction');
  await assert.rejects(syncAgySkills(inv2, settingsDir, signal), /Unsafe Antigravity skills directory/);
});

test('retiring a migrated skill mirror without an alias keeps the rebuild in config/skills', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-skill-reopen-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'dsh-skills', 'demo');
  const gemini = join(root, 'home', '.gemini');
  const settings = join(gemini, 'antigravity-cli'), config = join(gemini, 'config');
  const legacy = join(settings, 'skills'), migrated = join(config, 'skills');
  await Promise.all([source, settings, config].map(path => mkdir(path, { recursive: true })));
  await writeFile(join(source, 'SKILL.md'), '# Retained skill\n');
  const inventory = await inventoryAgyWorkspace({ globalSkills: join(source, '..'), signal });
  await syncAgySkills(inventory, settings, signal);
  await rename(legacy, migrated);
  await writeFile(join(config, '.migrated'), ''); // The CLI migrated the directory but could not create the return link.
  await removeAgySessionCaches(root);
  for (const path of [legacy, migrated]) await assert.rejects(lstat(path), { code: 'ENOENT' });
  assert.ok((await lstat(join(config, '.migrated'))).isFile());
  await syncAgySkills(inventory, settings, signal);
  const skill = join(migrated, 'demo', 'SKILL.md');
  assert.equal(await readFile(skill, 'utf8'), '# Retained skill\n');
  assert.equal(await agySkillMirrorAccess(settings, skill, root, true), true);
  await assert.rejects(lstat(legacy), { code: 'ENOENT' });
});

test('inventoryAgyWorkspace discovers all DSH skill roots in exact precedence order and handles user/ grouping safely', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-skill-roots-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const userHome = join(root, 'user-home');
  const dshHome = join(root, 'dsh-home');
  const cwd = join(root, 'project');
  const userAgents = join(userHome, '.agents', 'skills');
  const userDsh = join(dshHome, 'skills');
  const userDshGrouped = join(userDsh, 'user');
  const projectAgents = join(cwd, '.agents', 'skills');
  const projectDsh = join(cwd, '.dsh', 'skills');

  const put = async (base, name, body) => {
    const dir = join(base, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), body);
  };
  await put(userAgents, 'only-user-agents', 'from ~/.agents/skills');
  await put(userAgents, 'shared', 'tier-1-user-agents');
  await put(userDshGrouped, 'only-grouped', 'from ~/.dsh/skills/user');
  await put(userDshGrouped, 'shared', 'tier-2-user-grouped');
  await put(userDshGrouped, 'grouped-vs-direct', 'tier-2-grouped');
  await put(userDsh, 'grouped-vs-direct', 'tier-3-direct-dsh');
  await put(projectAgents, 'only-project-agents', 'from <cwd>/.agents/skills');
  await put(projectAgents, 'shared', 'tier-4-project-agents');
  await put(projectAgents, 'project-override', 'tier-4-project-agents');
  await put(projectDsh, 'project-override', 'tier-5-project-dsh');

  // Verify agentsSkillsPath isolation and env precedence
  assert.equal(agentsSkillsPath({ DSH_HOME: dshHome }), undefined);
  assert.equal(agentsSkillsPath({ USERPROFILE: userHome }), userAgents);
  assert.equal(agentsSkillsPath({ DSH_AGENTS_HOME: join(root, 'custom-agents'), USERPROFILE: userHome }), join(root, 'custom-agents', 'skills'));

  const spawns = [];
  const runtime = createLocalAgy({ dataDir: join(root, 'data') }, {
    parentEnv: { DSH_HOME: dshHome, USERPROFILE: userHome, SystemRoot: process.env.SystemRoot ?? root },
    verify: () => join(root, 'agy.exe'),
    resolveProxy: () => ({}),
    makeTransport(options) {
      spawns.push(options);
      return {
        start: async () => ({}),
        close: async () => {},
        async request() {
          return {
            sessionId: randomUUID(),
            configOptions: [{
              type: 'select', name: 'Model', id: 'model', category: 'model',
              currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
            }],
          };
        },
      };
    },
  });
  t.after(() => runtime.dispose());

  const session = await runtime.open(signal, { id: 'all-roots', cwd, mode: 'full' });
  const mirrored = (...parts) => join(spawns[0].env.HOME, '.gemini', 'antigravity-cli', 'skills', ...parts);
  assert.equal(await readFile(mirrored('only-user-agents', 'SKILL.md'), 'utf8'), 'from ~/.agents/skills');
  assert.equal(await readFile(mirrored('only-grouped', 'SKILL.md'), 'utf8'), 'from ~/.dsh/skills/user');
  assert.equal(await readFile(mirrored('grouped-vs-direct', 'SKILL.md'), 'utf8'), 'tier-3-direct-dsh');
  assert.equal(await readFile(mirrored('only-project-agents', 'SKILL.md'), 'utf8'), 'from <cwd>/.agents/skills');
  assert.equal(await readFile(mirrored('shared', 'SKILL.md'), 'utf8'), 'tier-4-project-agents');
  assert.equal(await readFile(mirrored('project-override', 'SKILL.md'), 'utf8'), 'tier-5-project-dsh');
  await session.close();

  // Edge case: a genuine skill literally named "user" (having ~/.dsh/skills/user/SKILL.md)
  // must be discovered as "user" and NOT produce a bogus flat skill named "SKILL".
  const literalSkills = join(root, 'literal-skills');
  await put(literalSkills, 'user', 'skill literally named user');
  const invLiteral = await inventoryAgyWorkspace({ globalSkills: literalSkills, signal });
  assert.deepEqual(invLiteral.skills.map(s => s.name), ['user']);
});

test('skill-sync-failed preserves underlying cause and logs diagnostic warning via logger', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-skill-diag-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data'), cwd = join(root, 'work'), outside = join(root, 'outside');
  await Promise.all([cwd, outside].map(dir => mkdir(dir, { recursive: true })));
  const warnings = [];
  const runtime = createLocalAgy({ dataDir }, {
    parentEnv: { DSH_HOME: join(root, 'dsh-home'), SystemRoot: process.env.SystemRoot ?? root },
    verify: () => join(root, 'agy.exe'),
    resolveProxy: () => ({}),
    logger: { warn: message => warnings.push(message) },
    makeTransport() { assert.fail('should fail before launching ACP'); },
  });
  t.after(() => runtime.dispose());

  // Pre-seed an external junction at .gemini/antigravity-cli/skills for session id 'broken-sync'
  const { createHash } = await import('node:crypto');
  const key = createHash('sha256').update('broken-sync').digest('hex');
  const settingsDir = join(dataDir, key, 'home', '.gemini', 'antigravity-cli');
  await mkdir(settingsDir, { recursive: true });
  await symlink(outside, join(settingsDir, 'skills'), 'junction');

  await assert.rejects(
    runtime.open(signal, { id: 'broken-sync', cwd, mode: 'full' }),
    error => {
      assert.equal(error.code, 'skill-sync-failed');
      assert.match(error.cause?.message ?? '', /Unsafe Antigravity skills directory/);
      return true;
    },
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Unsafe Antigravity skills directory/);
});

test('carriedLocalSubmissions filters strictly to ended open-turn owner and native-delivery steps', () => {
  const events = [];
  const add = (type, data, surfaceOp) => {
    const seq = events.length;
    events.push({ seq, type, data, surfaceOp });
    return seq;
  };
  const session = { snapshotEvents: (from = 0) => events.slice(from) };
  // Turn 1 (closed)
  add('turn/start', { turn: 1 });
  const oldStep = add('step/start', { turn: 1, step: 1 });
  add('user/message', { id: 'old-u', source: { kind: 'user', rpcId: 'r0' }, content: [text('old turn msg')] }, 'append');
  add('step/end', { turn: 1, step: 1 });
  add('turn/end', { turn: 1, reason: { kind: 'completed' } });

  // Turn 2 (open)
  const start = add('turn/start', { turn: 2 });
  const step1 = add('step/start', { turn: 2, step: 1 });
  const msg1 = { id: 'u1', source: { kind: 'user', rpcId: 'r1' }, content: [{ type: 'image', attachment: { name: 'shot.png' } }] };
  add('user/message', msg1, 'append');
  add('user/message', { id: 'ctx', source: { kind: 'runtime-context' }, content: [text('runtime')] }, 'append');
  add('user/message', { id: 'time', source: { kind: 'time-context' }, content: [text('time')] }, 'append');
  add('user/message', { id: 'inst', source: { kind: 'agent-instructions' }, content: [text('instructions')] }, 'append');
  add('user/message', { id: 'guest', source: { kind: 'user', principal: { kind: 'guest' } }, content: [text('guest')] }, 'append');
  add('step/end', { turn: 2, step: 1 });

  const step2 = add('step/start', { turn: 2, step: 2 });
  const delivery = { id: 'd1', source: { kind: 'subagent-settled', form: 'notice' }, content: [text('worker done')] };
  add('user/message', delivery, 'append');
  add('user/message', { id: 'sched', source: { kind: 'schedule' }, content: [text('scheduled')] }, 'append');
  add('user/message', { id: 'goal', source: { kind: 'goal', goalId: 'g', revision: 1, round: 1 }, content: [text('goal')] }, 'append');
  add('user/message', { id: 'rem', source: { kind: 'plugin:test-reminder', form: 'reminder' }, content: [text('reminder')] }, 'append');
  add('user/message', { id: 'bg', source: { kind: 'tool-jobs', form: 'notice', summary: backgroundSummary }, content: [] }, 'append');
  add('step/end', { turn: 2, step: 2 });

  const step3Unended = add('step/start', { turn: 2, step: 3 });
  add('user/message', { id: 'u3', source: { kind: 'user', rpcId: 'r3' }, content: [text('not ended')] }, 'append');

  const currentStep = add('step/start', { turn: 2, step: 4 });
  add('user/message', { id: 'u4', source: { kind: 'user', rpcId: 'r4' }, content: [text('current')] }, 'append');

  const carried = carriedLocalSubmissions(session, {
    start, step: currentStep, turn: 2,
    steps: new Set([oldStep, step1, step2, step3Unended, currentStep]),
    throughTurn: 0, excludeIds: new Set(['u4']),
  });
  assert.deepEqual(carried.inputs, [msg1, delivery]);
  assert.deepEqual([...carried.steps], [step1, step2]);

  // Consumed through step1 in the same resumed turn -> only step2 remains.
  const resumed = carriedLocalSubmissions(session, {
    start, step: currentStep, turn: 2,
    steps: new Set([step1, step2]),
    throughTurn: 2, throughStep: step1,
  });
  assert.deepEqual(resumed.inputs, [delivery]);
  assert.deepEqual([...resumed.steps], [step2]);
});

test('carriedLocalSubmissions skips prior steps once a later step has a non-empty assistant reply while keeping same-step preempt output', () => {
  const events = [];
  const add = (type, data, surfaceOp) => {
    const seq = events.length;
    events.push({ seq, type, data, surfaceOp });
    return seq;
  };
  const session = { snapshotEvents: (from = 0) => events.slice(from) };
  const start = add('turn/start', { turn: 1 });

  const step1 = add('step/start', { turn: 1, step: 1 });
  const u1 = { id: 'u1', source: { kind: 'user', rpcId: 'r1' }, content: [text('first message')] };
  add('user/message', u1, 'append');
  add('assistant/message', { turn: 1, message: { source: { provider: 'antigravity' }, content: [text('preempted bg output')] } }, 'append');
  add('step/end', { turn: 1, step: 1 });

  const step2 = add('step/start', { turn: 1, step: 2 });
  const u2 = { id: 'u2', source: { kind: 'user', rpcId: 'r2' }, content: [text('second message')] };
  add('user/message', u2, 'append');

  // Same-step assistant output (e.g. preempt(chat.bg)) does not discard step1's own undispatched input.
  const beforeOtherReply = carriedLocalSubmissions(session, { start, step: step2, turn: 1, steps: new Set([step1]) });
  assert.deepEqual(beforeOtherReply.inputs, [u1]);
  assert.deepEqual([...beforeOtherReply.steps], [step1]);

  // Empty assistant output in step2 does not discard step1 either.
  add('assistant/message', { turn: 1, message: { source: { provider: 'antigravity' }, content: [] } }, 'append');
  add('step/end', { turn: 1, step: 2 });
  const step3 = add('step/start', { turn: 1, step: 3 });
  const u3 = { id: 'u3', source: { kind: 'user', rpcId: 'r3' }, content: [text('third message')] };
  add('user/message', u3, 'append');
  const afterEmptyReply = carriedLocalSubmissions(session, { start, step: step3, turn: 1, steps: new Set([step1, step2]) });
  assert.deepEqual(afterEmptyReply.inputs, [u1, u2]);
  assert.deepEqual([...afterEmptyReply.steps], [step1, step2]);

  // Non-empty assistant reply in step3 (e.g. another model answered) drops earlier steps step1 and step2.
  add('assistant/message', { turn: 1, message: { source: { provider: 'codex' }, content: [text('answered by another model')] } }, 'append');
  add('step/end', { turn: 1, step: 3 });

  const step4 = add('step/start', { turn: 1, step: 4 });
  const u4 = { id: 'u4', source: { kind: 'user', rpcId: 'r4' }, content: [text('fourth message')] };
  add('user/message', u4, 'append');
  add('step/end', { turn: 1, step: 4 });

  const step5 = add('step/start', { turn: 1, step: 5 });
  add('user/message', { id: 'u5', source: { kind: 'user', rpcId: 'r5' }, content: [text('fifth message')] }, 'append');

  const afterOtherReply = carriedLocalSubmissions(session, { start, step: step5, turn: 1, steps: new Set([step1, step2, step4]) });
  assert.deepEqual(afterOtherReply.inputs, [u4]);
  assert.deepEqual([...afterOtherReply.steps], [step4]);
});

test('open-turn history keeps ended unanswered user/delivery rows with media placeholders, excludes automation and excluded steps', () => {
  const events = [];
  const add = (type, data, surfaceOp) => {
    const seq = events.length;
    events.push({ seq, type, data, surfaceOp });
    return seq;
  };
  const session = { snapshotEvents: (from = 0) => events.slice(from) };
  add('turn/start', { turn: 1 });
  const step1 = add('step/start', { turn: 1, step: 1 });
  add('user/message', { id: 'img1', source: { kind: 'user' }, content: [{ type: 'image', attachment: { name: 'error.png' } }] }, 'append');
  add('user/message', { id: 'file1', source: { kind: 'user' }, content: [{ type: 'file', attachment: { name: 'spec.pdf' } }] }, 'append');
  add('user/message', { id: 'anon-img', source: { kind: 'user' }, content: [{ type: 'image', attachment: { mediaType: 'image/png' } }] }, 'append');
  add('assistant/message', { turn: 1, message: { source: { provider: 'antigravity' }, content: [] } }, 'append');
  add('step/end', { turn: 1, step: 1 });

  const step2 = add('step/start', { turn: 1, step: 2 });
  const schedBody = ['[SCHEDULE REMINDER]', 'This is a scheduled message from the user',
    'schedule_id_json: "schedule-00000000-0000-0000-0000-000000000001"',
    'occurrence_at: 2026-12-09T00:00:00.000Z', 'reminder_prompt_json: "UNANSWERED_SCHEDULE"'].join('\n');
  add('user/message', { id: 's1', source: { kind: 'schedule' }, content: [text(schedBody)] }, 'append');
  add('user/message', { id: 'p1', source: { kind: 'plugin:test-rem', form: 'reminder' }, content: [text('UNANSWERED_PLUGIN')] }, 'append');
  add('user/message', { id: 'd1', source: { kind: 'agent-message' }, content: [text('relay note')] }, 'append');
  add('assistant/message', { turn: 1, message: { source: { provider: 'antigravity' }, content: [] } }, 'append');
  add('step/end', { turn: 1, step: 2 });

  const step3 = add('step/start', { turn: 1, step: 3 });
  add('user/message', { id: 'u3', source: { kind: 'user' }, content: [text('current text')] }, 'append');

  const openHistory = localHistory(session, step3, 0);
  const rows = JSON.parse(openHistory.split('\n').at(-1));
  assert.deepEqual(rows, [
    { role: 'user', text: '[Image: error.png]' },
    { role: 'user', text: '[File: spec.pdf]' },
    { role: 'user', text: '[Image]' },
    { role: 'agent-message', text: 'relay note' },
  ]);

  // Excluding step1 drops step1 rows so carried inputs aren't duplicated in history.
  const withoutStep1 = localHistory(session, step3, 0, { excludeSteps: new Set([step1]) });
  assert.deepEqual(JSON.parse(withoutStep1.split('\n').at(-1)), [
    { role: 'agent-message', text: 'relay note' },
  ]);

  // Even after step3 gets a non-empty AGY answer and Turn 1 completes, unanswered step2 automation is NOT promoted.
  add('assistant/message', { turn: 1, message: { source: { provider: 'antigravity' }, content: [text('step3 reply')] } }, 'append');
  add('step/end', { turn: 1, step: 3 });
  add('turn/end', { turn: 1, reason: { kind: 'completed' } });
  const closedHistory = localHistory(session, events.length, 0);
  assert.doesNotMatch(closedHistory, /UNANSWERED_SCHEDULE|UNANSWERED_PLUGIN/);
  assert.match(closedHistory, /\[Image: error\.png\].*relay note.*current text.*step3 reply/);
});

test('open-turn excludeSteps filters only carryable input roles and preserves same-step assistant output and owner checks', () => {
  const events = [];
  const add = (type, data, surfaceOp) => {
    const seq = events.length;
    events.push({ seq, type, data, surfaceOp });
    return seq;
  };
  const session = { snapshotEvents: (from = 0) => events.slice(from) };
  add('turn/start', { turn: 1 });
  const step1 = add('step/start', { turn: 1, step: 1 });
  add('user/message', { id: 'u1', source: { kind: 'user' }, content: [text('carried question')] }, 'append');
  add('user/message', { id: 'd1', source: { kind: 'agent-message' }, content: [text('carried relay')] }, 'append');
  add('user/message', { id: 'guest-d', source: { kind: 'agent-message', principal: { kind: 'guest' } }, content: [text('non-owner relay')] }, 'append');
  add('assistant/message', { turn: 1, message: { source: { provider: 'antigravity' }, content: [text('preempted bg answer')] } }, 'append');
  add('step/end', { turn: 1, step: 1 });

  const step2 = add('step/start', { turn: 1, step: 2 });
  add('user/message', { id: 'u2', source: { kind: 'user' }, content: [text('follow-up')] }, 'append');

  const history = localHistory(session, step2, 0, { excludeSteps: new Set([step1]) });
  assert.deepEqual(JSON.parse(history.split('\n').at(-1)), [
    { role: 'assistant', text: 'preempted bg answer' },
  ]);
  assert.doesNotMatch(history, /non-owner relay/);
});

test('splitAgyRules and syncAgyRules chunk >25KB Markdown and single multi-byte lines cleanly and prune stale slices', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-rule-split-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rulesDir = join(root, 'rules');
  const hugeLine = '中文🔥'.repeat(4500); // >31KB single line with 3-byte CJK + 4-byte surrogate pairs
  const sections = [
    '## Global instructions (AGENTS.md)\n\n# Section A\n' + '规则说明A\n'.repeat(900) + '# Section B\n' + '规则说明B\n'.repeat(900),
    '## Workspace instructions (CLAUDE.md)\n\n' + hugeLine,
  ];
  const chunks = splitAgyRules(sections);
  assert.ok(chunks.length >= 3, `expected >= 3 chunks, got ${chunks.length}`);
  for (const chunk of chunks) {
    assert.ok(Buffer.byteLength(chunk, 'utf8') <= AGY_RULE_CHUNK_BYTES);
    assert.ok(chunk.startsWith('---\ntrigger: always_on\n---\n\n'));
    assert.equal(chunk.includes('\uFFFD'), false, 'must never corrupt UTF-8 or surrogate pairs');
  }
  const restored = chunks.map(c => c.slice('---\ntrigger: always_on\n---\n\n'.length)).join('');
  assert.ok(restored.includes('# Section A'));
  assert.ok(restored.includes('# Section B'));
  assert.ok(restored.includes(hugeLine));

  await mkdir(rulesDir, { recursive: true });
  await writeFile(join(rulesDir, 'user-custom.md'), 'keep untouched');
  const written1 = await syncAgyRules(sections, rulesDir, signal);
  assert.equal(written1.length, chunks.length);
  assert.equal(written1[0], 'dsh-rule-01.md');
  assert.ok((await readdir(rulesDir)).includes('user-custom.md'));

  // Shrink rules to 1 chunk: stale dsh-rule-02..NN must be removed while user-custom.md stays.
  const written2 = await syncAgyRules(['## Global instructions (AGENTS.md)\n\nshort rule'], rulesDir, signal);
  assert.deepEqual(written2, ['dsh-rule-01.md']);
  assert.deepEqual((await readdir(rulesDir)).sort(), ['dsh-rule-01.md', 'user-custom.md']);

  // Empty rules: remove all dsh-rule-*.md slices.
  const written3 = await syncAgyRules([], rulesDir, signal);
  assert.deepEqual(written3, []);
  assert.deepEqual(await readdir(rulesDir), ['user-custom.md']);

  // High #3: case-insensitive cleanup removes uppercase DSH-RULE-*.MD; directory/junction collision fails closed.
  await writeFile(join(rulesDir, 'DSH-RULE-99.MD'), 'stale uppercase');
  assert.deepEqual(await syncAgyRules(['## Global instructions (AGENTS.md)\n\nfresh'], rulesDir, signal), ['dsh-rule-01.md']);
  assert.deepEqual((await readdir(rulesDir)).sort(), ['dsh-rule-01.md', 'user-custom.md']);
  const outside = join(root, 'outside-target');
  await mkdir(outside);
  await writeFile(join(outside, 'keep.txt'), 'intact');
  await symlink(outside, join(rulesDir, 'dsh-rule-02.md'), 'junction');
  await assert.rejects(syncAgyRules(['## Global instructions (AGENTS.md)\n\nx'], rulesDir, signal), /Unsafe Antigravity rule entry/u);
  assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'intact');
  await rm(join(rulesDir, 'dsh-rule-02.md'), { recursive: true, force: true });
  await mkdir(join(rulesDir, 'DSH-RULE-03.MD'));
  await assert.rejects(syncAgyRules(['## Global instructions (AGENTS.md)\n\nx'], rulesDir, signal), /Unsafe Antigravity rule entry/u);

  // Medium #5: inline ```foo``` span and 4-space indented fence do not lock heading splitting.
  const fenceText = [
    '# Heading 1',
    '```inline``` followed by text',
    '    ```not-a-fence',
    'body '.repeat(120),
    '# Heading 2',
    'second '.repeat(120),
  ].join('\n');
  const fenceChunks = splitAgyRules([fenceText], 1000);
  assert.ok(fenceChunks.length >= 2);
  assert.ok(fenceChunks[1].startsWith('---\ntrigger: always_on\n---\n\n# Heading 2'), 'Heading 2 must split cleanly at heading boundary');
});

test('inventoryAgyWorkspace discovers ~/.agents/AGENTS.md and git-root-to-cwd AGENTS/CLAUDE/local rules while skipping >1MB and links', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-rule-disc-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const userHome = join(root, 'user');
  const agentsHome = join(userHome, '.agents');
  const dshHome = join(root, 'dsh');
  const repo = join(root, 'repo');
  const subdir = join(repo, 'packages', 'app');
  await Promise.all([agentsHome, dshHome, join(repo, '.git'), subdir].map(dir => mkdir(dir, { recursive: true })));
  await writeFile(join(agentsHome, 'AGENTS.md'), 'from ~/.agents');
  await writeFile(join(dshHome, 'AGENTS.md'), 'from ~/.dsh');
  await writeFile(join(repo, 'AGENTS.md'), 'repo root AGENTS');
  await writeFile(join(repo, 'CLAUDE.md'), 'repo root CLAUDE');
  await writeFile(join(repo, 'AGENTS.local.md'), 'repo root AGENTS.local');
  await writeFile(join(subdir, 'CLAUDE.local.md'), 'app CLAUDE.local');
  // >1MB file must be skipped
  await writeFile(join(subdir, 'AGENTS.md'), 'X'.repeat(1_048_577));

  const inv = await inventoryAgyWorkspace({
    cwd: subdir, agentsFile: join(dshHome, 'AGENTS.md'), agentsHome, globalSkills: join(dshHome, 'skills'), signal,
  });
  assert.deepEqual(inv.rules.map(r => [r.scope, r.label]), [
    ['Global', 'AGENTS.md'],
    ['Global', 'AGENTS.md'],
    ['Workspace', '../../AGENTS.md'],
    ['Workspace', '../../CLAUDE.md'],
    ['Workspace', '../../AGENTS.local.md'],
    ['Workspace', 'CLAUDE.local.md'],
  ]);
  const fp1 = inv.fingerprint;
  await writeFile(join(repo, 'CLAUDE.md'), 'repo root CLAUDE updated');
  const inv2 = await inventoryAgyWorkspace({
    cwd: subdir, agentsFile: join(dshHome, 'AGENTS.md'), agentsHome, globalSkills: join(dshHome, 'skills'), signal,
  });
  assert.notEqual(inv2.fingerprint, fp1);

  // Explicit agentsFile: '' disables global instructions including ~/.agents/AGENTS.md.
  const noGlobal = await inventoryAgyWorkspace({
    cwd: subdir, agentsFile: '', agentsHome, globalSkills: join(dshHome, 'skills'), signal,
  });
  assert.equal(noGlobal.rules.some(r => r.scope === 'Global'), false);
});

test('agyBrainMediaAccess grants read-only access only to ordinary offloaded media and brain images', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-brain-media-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const settingsDir = join(root, 'home', '.gemini', 'antigravity-cli');
  const convDir = join(settingsDir, 'brain', 'conv-123');
  const stepDir = join(convDir, '.system_generated', 'steps', '7');
  const logsDir = join(convDir, '.system_generated', 'logs');
  const uploadedDir = join(convDir, '.user_uploaded');
  const nestedDir = join(convDir, 'nested');
  const uploadedNestedDir = join(uploadedDir, 'nested');
  const dirAsPng = join(convDir, 'dir.png');
  const outside = join(root, 'outside');
  await Promise.all([stepDir, logsDir, uploadedDir, nestedDir, uploadedNestedDir, dirAsPng, outside].map(dir => mkdir(dir, { recursive: true })));
  const media = join(stepDir, 'media_0.png');
  const log = join(stepDir, 'output.txt');
  const transcript = join(logsDir, 'transcript.jsonl');
  const genJpg = join(convDir, 'cat_1712345678901.jpg');
  const genPng = join(convDir, 'Banner-01.PNG');
  const genJpeg = join(convDir, 'photo.jpeg');
  const genWebp = join(convDir, 'pic.webp');
  const genGif = join(convDir, 'anim.gif');
  const dotPng = join(convDir, '.hidden.png');
  const brainJson = join(convDir, 'state.json');
  const brainJsonl = join(convDir, 'events.jsonl');
  const brainMd = join(convDir, 'notes.md');
  const longName = join(convDir, `${'a'.repeat(202)}.png`);
  const uploadedJpg = join(uploadedDir, 'ref_01.jpg');
  const uploadedPng = join(uploadedDir, 'input.PNG');
  const uploadedDot = join(uploadedDir, '.secret.png');
  const uploadedJson = join(uploadedDir, 'meta.json');
  const uploadedNested = join(uploadedNestedDir, 'deep.png');
  const nestedPng = join(nestedDir, 'sub.png');
  const secret = join(outside, 'media_0.png');
  const outsideImg = join(outside, 'leak.jpg');
  await Promise.all([
    writeFile(media, 'png'), writeFile(log, 'log'), writeFile(transcript, '{}'),
    writeFile(genJpg, 'jpg'), writeFile(genPng, 'png'), writeFile(genJpeg, 'jpeg'), writeFile(genWebp, 'webp'), writeFile(genGif, 'gif'),
    writeFile(dotPng, 'png'), writeFile(brainJson, '{}'), writeFile(brainJsonl, '{}'), writeFile(brainMd, '# md'), writeFile(longName, 'png'),
    writeFile(uploadedJpg, 'jpg'), writeFile(uploadedPng, 'png'), writeFile(uploadedDot, 'png'), writeFile(uploadedJson, '{}'),
    writeFile(uploadedNested, 'png'), writeFile(nestedPng, 'png'), writeFile(secret, 'secret'), writeFile(outsideImg, 'jpg'),
  ]);
  const linkedStep = join(convDir, '.system_generated', 'steps', '8');
  const linkedConv = join(settingsDir, 'brain', 'conv-linked');
  const linkedUploaded = join(settingsDir, 'brain', 'conv-up-linked', '.user_uploaded');
  await mkdir(join(settingsDir, 'brain', 'conv-up-linked'), { recursive: true });
  await Promise.all([
    symlink(outside, linkedStep, 'junction'),
    symlink(outside, linkedConv, 'junction'),
    symlink(outside, linkedUploaded, 'junction'),
  ]);

  assert.equal(await agyBrainMediaAccess(settingsDir, media, root, true), true);
  assert.equal(await agyBrainMediaAccess(settingsDir, media, root, false), false, 'never writable');
  for (const nonBooleanRead of [1, 'true', {}, undefined, null]) {
    assert.equal(await agyBrainMediaAccess(settingsDir, genJpg, root, nonBooleanRead), false, `must require strict read === true (got ${String(nonBooleanRead)})`);
  }
  for (const allowedImg of [genJpg, genPng, genJpeg, genWebp, genGif, uploadedJpg, uploadedPng]) {
    assert.equal(await agyBrainMediaAccess(settingsDir, allowedImg, root, true), true, `should allow read of ${basename(allowedImg)}`);
    assert.equal(await agyBrainMediaAccess(settingsDir, allowedImg, root, false), false, `must deny write of ${basename(allowedImg)}`);
  }
  for (const denied of [log, transcript, dotPng, brainJson, brainJsonl, brainMd, longName, uploadedDot, uploadedJson, uploadedNested, nestedPng, dirAsPng,
    join(linkedStep, 'media_0.png'), join(linkedConv, 'leak.jpg'), join(linkedUploaded, 'leak.jpg')]) {
    assert.equal(await agyBrainMediaAccess(settingsDir, denied, root, true), false, `must deny ${denied}`);
  }
  assert.equal(await agyBrainMediaAccess(settingsDir, `${stepDir}\\..\\..\\..\\..\\..\\outside\\media_0.png`, root, true), undefined, 'raw traversal rejected');
  assert.equal(await agyBrainMediaAccess(settingsDir, `${convDir}\\..\\..\\outside\\leak.jpg`, root, true), undefined, 'brain image traversal rejected');
  assert.equal(await agyBrainMediaAccess(settingsDir, secret, root, true), undefined, 'outside brain returns undefined');
});

test('decideAgySubagentHook and bundled CLI enforce fail-closed image-generator boundaries', async t => {
  const denyReason = 'Custom DSH subagent deny reason.';
  const rootId = 'conv-root-1';
  const childId = 'conv-child-1';

  // Pure function: allowed branches
  assert.deepEqual(decideAgySubagentHook({
    conversationId: rootId, rootConversationId: rootId,
    toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', Role: 'Artist', Prompt: 'draw a cat' } },
  }, denyReason), { decision: 'allow' });
  assert.deepEqual(decideAgySubagentHook({
    conversationId: rootId, rootConversationId: rootId,
    toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', Workspace: 'inherit', Prompt: 'draw' } },
  }, denyReason), { decision: 'allow' });
  assert.deepEqual(decideAgySubagentHook({
    conversationId: childId, rootConversationId: rootId,
    toolCall: { name: 'send_message', args: { Recipient: rootId, Message: 'Saved at /tmp/a.jpg' } },
  }, denyReason), { decision: 'allow' });

  // Pure function: fail-closed deny branches (including case-insensitive Go JSON key collision & whitespace IDs)
  const deniedPayloads = [
    null, undefined, 'string', [],
    { conversationId: '', rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator' } } },
    { conversationId: '   ', rootConversationId: '   ', toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator' } } },
    { conversationId: rootId, rootConversationId: '', toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator' } } },
    { conversationId: childId, rootConversationId: '\t\n', toolCall: { name: 'send_message', args: { Recipient: '\t\n' } } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: null },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: null } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: [] } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'research' } } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'self' } } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'custom' } } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', typeName: 'research' } } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', typeName: 'image-generator' } } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', TYPENAME: 'self' } } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', type_name: 'self' } } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', TYPE_NAME: 'image-generator' } } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', Workspace: 'branch' } } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', Workspace: 'share' } } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', Workspace: '' } } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', workspace: 'inherit' } } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', workspace: 'branch' } } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', WORKSPACE: 'branch' } } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', WorkSpace: 'share' } } },
    { conversationId: childId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator' } } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'send_message', args: { Recipient: rootId, Message: 'hi' } } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'send_message', args: { Recipient: childId, Message: 'hi' } } },
    { conversationId: childId, rootConversationId: rootId, toolCall: { name: 'send_message', args: { Recipient: 'other-conv', Message: 'hi' } } },
    { conversationId: childId, rootConversationId: rootId, toolCall: { name: 'send_message', args: { Recipient: childId, Message: 'hi' } } },
    { conversationId: childId, rootConversationId: rootId, toolCall: { name: 'send_message', args: { Recipient: rootId, recipient: 'other-conv', Message: 'hi' } } },
    { conversationId: childId, rootConversationId: rootId, toolCall: { name: 'send_message', args: { Recipient: rootId, recipient: rootId, Message: 'hi' } } },
    { conversationId: childId, rootConversationId: rootId, toolCall: { name: 'send_message', args: { Recipient: rootId, RECIPIENT: 'third-conv', Message: 'hi' } } },
    { conversationId: childId, rootConversationId: rootId, toolCall: { name: 'send_message', args: { Recipient: rootId, ReCiPiEnT: rootId, Message: 'hi' } } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'define_subagent', args: { Name: 'foo' } } },
    { conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'swarm', args: { action: 'status' } } },
  ];
  for (const payload of deniedPayloads) {
    assert.deepEqual(decideAgySubagentHook(payload, denyReason), { decision: 'deny', reason: denyReason });
  }
  for (const blankReason of ['', '   ', undefined]) {
    const fallback = decideAgySubagentHook(null, blankReason);
    assert.equal(fallback.decision, 'deny');
    assert.ok(fallback.reason.trim().length > 0);
  }

  // Real subprocess stdin/stdout verification (including Windows drive-case folding, Junction, 4 MiB cap, shell command prefix, and file-hook brain image access)
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-agy-subagent-hook-')));
  const cwd = join(root, 'work');
  await mkdir(cwd);
  let hookEnv;
  const runtime = createLocalAgy({ dataDir: join(root, 'runtime') }, {
    parentEnv: { DSH_HOME: root, SystemRoot: process.env.SystemRoot ?? root },
    verify: () => join(root, 'agy.exe'), resolveProxy: () => ({}),
    makeTransport({ env }) {
      hookEnv = env;
      return { start: async () => ({}), close: async () => {}, request: async () => ({ sessionId: randomUUID(),
        configOptions: [{ type: 'select', name: 'Model', id: 'model', category: 'model', currentValue: 'fixture',
          options: [{ value: 'fixture', name: 'Fixture' }] }] }) };
    },
  });
  t.after(async () => { await runtime.dispose(); await rm(root, { recursive: true, force: true }); });
  const session = await runtime.open(signal, { id: 'sub-hook', cwd, mode: 'workspace-write' });
  assert.equal(hookEnv.ELECTRON_RUN_AS_NODE, undefined, 'transport env must not contain ELECTRON_RUN_AS_NODE');

  const runSubagentHook = async (rawStdin, scriptPath = hookEnv.DSH_AGY_SUBAGENT_HOOK_SCRIPT) => {
    const child = spawn(hookEnv.DSH_AGY_SUBAGENT_HOOK_NODE, [scriptPath], {
      env: { ...process.env, ...hookEnv }, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
    });
    const exited = once(child, 'close');
    let out = '';
    child.stdout.setEncoding('utf8').on('data', text => { out += text; });
    child.stdin.on('error', () => {});
    child.stdin.end(rawStdin);
    assert.deepEqual(await exited, [0, null]);
    return JSON.parse(out);
  };

  assert.deepEqual(await runSubagentHook(JSON.stringify({
    conversationId: rootId, rootConversationId: rootId,
    toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', Prompt: 'test' } },
  })), { decision: 'allow' });
  assert.deepEqual(await runSubagentHook(JSON.stringify({
    conversationId: childId, rootConversationId: rootId,
    toolCall: { name: 'send_message', args: { Recipient: rootId, Message: 'done' } },
  })), { decision: 'allow' });
  if (process.platform === 'win32') {
    const foldedScript = hookEnv.DSH_AGY_SUBAGENT_HOOK_SCRIPT.replace(/^[A-Z]:/u, d => d.toLowerCase());
    assert.deepEqual(await runSubagentHook(JSON.stringify({
      conversationId: rootId, rootConversationId: rootId,
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', Workspace: 'inherit' } },
    }), foldedScript), { decision: 'allow' });

    // NTFS Junction pointing to src/ must still trigger CLI entry and fail closed on TypeName: "self"
    const srcJunction = join(root, 'src-junction');
    await symlink(dirname(hookEnv.DSH_AGY_SUBAGENT_HOOK_SCRIPT), srcJunction, 'junction');
    const junctionRes = await runSubagentHook(JSON.stringify({
      conversationId: rootId, rootConversationId: rootId,
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Prompt: 'blocked' } },
    }), join(srcJunction, basename(hookEnv.DSH_AGY_SUBAGENT_HOOK_SCRIPT)));
    assert.deepEqual(junctionRes, { decision: 'deny', reason: hookEnv.DSH_AGY_SUBAGENT_DENY_REASON });

    // Exact hooks.json command runs via cmd.exe without outer ELECTRON_RUN_AS_NODE
    const writtenHooks = JSON.parse(await readFile(join(hookEnv.HOME, '.gemini', 'config', 'hooks.json'), 'utf8'));
    const cmdLine = writtenHooks['dsh-native-subagents-only'].PreToolUse[1].hooks[0].command;
    const cleanEnv = { ...hookEnv };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
    const shellChild = spawn(cleanEnv.COMSPEC, ['/d', '/s', '/c', `"${cmdLine}"`], {
      env: cleanEnv, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, windowsVerbatimArguments: true,
    });
    const shellExited = once(shellChild, 'close');
    let shellOut = '';
    shellChild.stdout.setEncoding('utf8').on('data', text => { shellOut += text; });
    shellChild.stdin.end(JSON.stringify({
      conversationId: rootId, rootConversationId: rootId,
      toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', Prompt: 'via cmd' } },
    }));
    assert.deepEqual(await shellExited, [0, null]);
    assert.deepEqual(JSON.parse(shellOut), { decision: 'allow' });
  }
  for (const raw of [
    JSON.stringify({ conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'research' } } }),
    JSON.stringify({ conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', Workspace: 'branch' } } }),
    JSON.stringify({ conversationId: childId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator' } } }),
    JSON.stringify({ conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'send_message', args: { Recipient: childId, Message: 'nope' } } }),
    JSON.stringify({ conversationId: rootId, rootConversationId: rootId, toolCall: { name: 'invoke_subagent', args: { TypeName: 'image-generator', Prompt: 'x'.repeat(4 * 1024 * 1024 + 1024) } } }),
    '{malformed-json',
    '',
  ]) {
    const res = await runSubagentHook(raw);
    assert.equal(res.decision, 'deny');
    assert.equal(res.reason, hookEnv.DSH_AGY_SUBAGENT_DENY_REASON);
  }

  // Default file-hook fallback also permits read-only access to brain images while blocking writes and logs
  const brainConv = join(hookEnv.HOME, '.gemini', 'antigravity-cli', 'brain', rootId);
  const uploadedDir = join(brainConv, '.user_uploaded');
  await mkdir(uploadedDir, { recursive: true });
  const genImg = join(brainConv, 'poster_1712345678.jpg');
  const upImg = join(uploadedDir, 'input.png');
  const logFile = join(brainConv, 'transcript.jsonl');
  await Promise.all([writeFile(genImg, 'jpg'), writeFile(upImg, 'png'), writeFile(logFile, '{}')]);
  const runFileHook = async (name, Path) => {
    const child = spawn(hookEnv.DSH_AGY_HOOK_NODE, [hookEnv.DSH_AGY_HOOK_SCRIPT], {
      env: { ...process.env, ...hookEnv }, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
    });
    const exited = once(child, 'close');
    let out = '';
    child.stdout.setEncoding('utf8').on('data', text => { out += text; });
    child.stdin.end(JSON.stringify({ cwd, toolCall: { name, args: { Path } } }));
    assert.deepEqual(await exited, [0, null]);
    return JSON.parse(out);
  };
  assert.deepEqual(await runFileHook('read_file', genImg), { decision: 'allow' });
  assert.deepEqual(await runFileHook('read_file', upImg), { decision: 'allow' });
  assert.equal((await runFileHook('write_file', genImg)).decision, 'deny');
  assert.equal((await runFileHook('read_file', logFile)).decision, 'deny');
  await session.close();
});

test('localPrompt appends standard Image reference JSON for attachments carrying attachmentId', async () => {
  const ref = { attachmentId: 'att-img-1', mediaType: 'image/png', width: 4000, height: 3000, bytes: 3_000_000, name: 'diagram.png' };
  const attachments = {
    async readImageRequest(r, target) {
      assert.equal(r, ref);
      assert.equal(target.width, 2048);
      assert.equal(target.height, 1536);
      assert.equal(target.maxPixels, 2048 * 1536);
      assert.equal(target.maxBytes, 2_500_000);
      assert.equal(target.maxImageBytes, 2_500_000);
      assert.equal(target.imageTargetBytes, 2_500_000);
      return { data: Buffer.from('scaled'), mediaType: 'image/webp', attachment: ref };
    },
  };
  const blocks = await localPrompt([{ type: 'image', attachment: ref }], attachments, signal);
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks[0], { type: 'image', data: Buffer.from('scaled').toString('base64'), mimeType: 'image/webp' });
  assert.equal(blocks[1].type, 'text');
  assert.ok(blocks[1].text.startsWith('Image reference (for image_generate.referenceImages): '));
  assert.deepEqual(JSON.parse(blocks[1].text.slice('Image reference (for image_generate.referenceImages): '.length)), {
    attachmentId: 'att-img-1', mediaType: 'image/png', bytes: 3_000_000, width: 4000, height: 3000, name: 'diagram.png',
  });
});

test('localPrompt sends DSH 0.3.0 image request fields, falls back safely on projection failures, sanitizes logs, enforces ACP byte budget, and propagates aborts', async () => {
  // 1) 2560x1600, 2560x1527, extreme wide/tall, and 1e308 overflow-safe dims match DSH longEdgeDimensions rounding.
  const targets = [];
  const screen1 = { attachmentId: 'att-2560a', mediaType: 'image/png', width: 2560, height: 1600, bytes: 685_908, name: 'screen1.png' };
  const screen2 = { attachmentId: 'att-2560b', mediaType: 'image/png', width: 2560, height: 1527, bytes: 548_125, name: 'screen2.png' };
  const wide = { attachmentId: 'att-wide', mediaType: 'image/png', width: 8192, height: 7, bytes: 50_000 };
  const tall = { attachmentId: 'att-tall', mediaType: 'image/png', width: 7, height: 8192, bytes: 50_000 };
  const hugeFloat = { attachmentId: 'att-huge-float', mediaType: 'image/png', width: 1e308, height: 5e307, bytes: 50_000 };
  const blocks = await localPrompt(
    [screen1, screen2, wide, tall, hugeFloat].map(attachment => ({ type: 'image', attachment })),
    {
      async readImageRequest(_ref, target) {
        targets.push(target);
        return { data: Buffer.from('resized'), mediaType: 'image/webp', attachment: _ref };
      },
      async readImage() { assert.fail('should not fall back when readImageRequest succeeds'); },
    },
    signal,
  );
  assert.equal(targets.length, 5);
  assert.deepEqual(targets[0], {
    width: 2048, height: 1280, maxPixels: 2048 * 1280,
    maxBytes: 1_600_000, maxImageBytes: 1_600_000, imageTargetBytes: 1_600_000,
  });
  assert.deepEqual(targets[1], {
    width: 2048, height: 1222, maxPixels: 2048 * 1222,
    maxBytes: 1_600_000, maxImageBytes: 1_600_000, imageTargetBytes: 1_600_000,
  });
  assert.deepEqual(targets[2], {
    width: 2048, height: 2, maxPixels: 2048 * 2,
    maxBytes: 1_600_000, maxImageBytes: 1_600_000, imageTargetBytes: 1_600_000,
  });
  assert.deepEqual(targets[3], {
    width: 2, height: 2048, maxPixels: 2 * 2048,
    maxBytes: 1_600_000, maxImageBytes: 1_600_000, imageTargetBytes: 1_600_000,
  });
  assert.deepEqual(targets[4], {
    width: 2048, height: 1024, maxPixels: 2048 * 1024,
    maxBytes: 1_600_000, maxImageBytes: 1_600_000, imageTargetBytes: 1_600_000,
  });
  assert.equal(blocks.filter(b => b.type === 'image').length, 5);

  // 2) Projection error falls back to readImage and logs allowlisted code only, never leaking paths/secrets/arbitrary codes.
  const warnings = [];
  const logger = { warn(msg, meta) { warnings.push({ msg, meta }); } };
  const fallbackBlocks = await localPrompt(
    [{ type: 'image', attachment: screen1 }],
    {
      async readImageRequest() {
        throw Object.assign(new Error('ENOENT: open C:/private/screen.png?token=SENTINEL_SECRET'), { code: 'INVALID_ATTACHMENT_REF' });
      },
      async readImage(r) { return { data: Buffer.from('raw-png'), ref: r }; },
    },
    signal,
    { logger },
  );
  assert.equal(fallbackBlocks[0].mimeType, 'image/png');
  assert.equal(fallbackBlocks[0].data, Buffer.from('raw-png').toString('base64'));
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0].meta, { stage: 'image-projection', code: 'INVALID_ATTACHMENT_REF' });
  assert.doesNotMatch(JSON.stringify(warnings), /SENTINEL_SECRET|private\/screen\.png/u);

  // Arbitrary unknown error code is collapsed to 'unknown' and message is never logged.
  warnings.length = 0;
  await localPrompt(
    [{ type: 'image', attachment: screen1 }],
    {
      async readImageRequest() {
        throw Object.assign(new Error('secret=SENTINEL_LEAK_2'), { code: 'CUSTOM_PATH_LEAK' });
      },
      async readImage(r) { return { data: Buffer.from('raw-png'), ref: r }; },
    },
    signal,
    { logger },
  );
  assert.deepEqual(warnings[0].meta, { stage: 'image-projection', code: 'unknown' });
  assert.doesNotMatch(JSON.stringify(warnings), /SENTINEL_LEAK_2|CUSTOM_PATH_LEAK/u);

  // 3) Empty or oversized projection result falls back to readImage; missing readImageRequest goes straight to readImage.
  const emptyFallback = await localPrompt(
    [{ type: 'image', attachment: screen1 }],
    {
      async readImageRequest() { return { data: Buffer.alloc(0), mediaType: 'image/webp', attachment: screen1 }; },
      async readImage(r) { return { data: Buffer.from('raw-empty-fallback'), ref: r }; },
    },
    signal,
  );
  assert.equal(emptyFallback[0].data, Buffer.from('raw-empty-fallback').toString('base64'));

  const noScalerBlocks = await localPrompt(
    [{ type: 'image', attachment: screen1 }],
    { async readImage(r) { return { data: Buffer.from('raw-no-scaler'), ref: r }; } },
    signal,
  );
  assert.equal(noScalerBlocks[0].data, Buffer.from('raw-no-scaler').toString('base64'));

  // 4) Non-finite dimensions clamp safely when bytes exceed target.
  const badDimTargets = [];
  const badDimRef = { attachmentId: 'att-bad-dim', mediaType: 'image/png', width: Number.NaN, height: -5, bytes: 3_000_000 };
  await localPrompt(
    [{ type: 'image', attachment: badDimRef }],
    {
      async readImageRequest(_r, target) {
        badDimTargets.push(target);
        return { data: Buffer.from('clamped'), mediaType: 'image/webp', attachment: badDimRef };
      },
      async readImage() { assert.fail('unexpected fallback'); },
    },
    signal,
  );
  assert.deepEqual(badDimTargets[0], {
    width: 2048, height: 2048, maxPixels: 2048 * 2048,
    maxBytes: 2_500_000, maxImageBytes: 2_500_000, imageTargetBytes: 2_500_000,
  });

  // 5) Oversized single or cumulative fallback image throws prompt-too-large rather than attachment-unavailable.
  await assert.rejects(
    localPrompt(
      [{ type: 'image', attachment: screen1 }],
      {
        async readImageRequest() { throw new Error('resize failed'); },
        async readImage(r) { return { data: Buffer.alloc(9_000_000, 1), ref: r }; },
      },
      signal,
    ),
    { code: 'prompt-too-large' },
  );
  await assert.rejects(
    localPrompt(
      [{ type: 'image', attachment: screen1 }, { type: 'image', attachment: screen2 }],
      {
        async readImageRequest() { throw new Error('resize failed'); },
        async readImage(r) { return { data: Buffer.alloc(r === screen1 ? 7_000_000 : 1_500_000, 1), ref: r }; },
      },
      signal,
    ),
    { code: 'prompt-too-large' },
  );

  // 6) Abort triggered inside readImageRequest propagates without falling back to readImage.
  const ac = new AbortController();
  await assert.rejects(
    localPrompt(
      [{ type: 'image', attachment: screen1 }],
      {
        async readImageRequest() {
          ac.abort(new Error('turn-cancelled-in-flight'));
          throw ac.signal.reason;
        },
        async readImage() { assert.fail('must not fall back when aborted in flight'); },
      },
      ac.signal,
    ),
    /turn-cancelled-in-flight/u,
  );

  // 7) Genuine readImage failure logs sanitized metadata only and maps to attachment-unavailable.
  warnings.length = 0;
  await assert.rejects(
    localPrompt(
      [{ type: 'image', attachment: screen1 }],
      {
        async readImageRequest() { throw new Error('projection failed'); },
        async readImage() { throw Object.assign(new Error('ENOENT: C:/secret/file.png?token=SENTINEL_READ'), { code: 'ENOENT' }); },
      },
      signal,
      { logger },
    ),
    { code: 'attachment-unavailable' },
  );
  assert.ok(warnings.some(w => w.meta?.stage === 'attachment-read' && w.meta?.kind === 'image' && w.meta?.code === 'ENOENT'));
  assert.doesNotMatch(JSON.stringify(warnings), /SENTINEL_READ|secret\/file\.png/u);
});

test('auxiliaryPrompt preserves full compaction input within ACP prompt budget, bounds session-title at 120k chars, and rejects oversize or empty input', () => {
  assert.equal(LOCAL_PROMPT_BYTES, LOCAL_FRAME_BYTES - 512 * 1024);
  const middle = 'MIDDLE_UNSUMMARIZED_FACT_42';
  const longMessages = [
    { role: 'user', content: [{ type: 'text', text: `HEAD ${'a'.repeat(80_000)}` }] },
    { role: 'user', source: { kind: 'tool-jobs', form: 'notice', summary: backgroundSummary },
      content: [{ type: 'text', text: 'MUST_EXCLUDE_BACKGROUND_NOTICE' }] },
    { role: 'assistant', content: middle },
    { role: 'user', source: { kind: 'user', rpcId: 'local-op:peer' }, content: [{ type: 'text', text: 'peer handoff' }] },
    { role: 'user', content: [{ type: 'text', text: `${'b'.repeat(80_000)} TAIL` }] },
  ];
  const blocks = auxiliaryPrompt({
    purpose: 'compaction',
    system: [{ text: 'Summarize accurately.' }],
    messages: longMessages,
  });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, 'text');
  assert.ok(blocks[0].text.length > 160_000);
  assert.match(blocks[0].text, /System instructions:\nSummarize accurately\./);
  assert.match(blocks[0].text, /HEAD/);
  assert.match(blocks[0].text, new RegExp(middle));
  assert.match(blocks[0].text, /\[local-collaboration\]\npeer handoff/u);
  assert.match(blocks[0].text, /TAIL/);
  assert.doesNotMatch(blocks[0].text, /\[\.\.\. truncated \.\.\.\]/);
  assert.doesNotMatch(blocks[0].text, /MUST_EXCLUDE_BACKGROUND_NOTICE/);

  // session-title retains the 120,000-char bound while keeping head, tail, and background filtering
  const titleBlocks = auxiliaryPrompt({
    purpose: 'session-title',
    system: [{ text: 'Return a short title.' }],
    messages: longMessages,
  });
  assert.equal(titleBlocks.length, 1);
  assert.ok(titleBlocks[0].text.length <= 120_000);
  assert.match(titleBlocks[0].text, /System instructions:\nReturn a short title\./);
  assert.match(titleBlocks[0].text, /HEAD/);
  assert.match(titleBlocks[0].text, /\[\.\.\. truncated \.\.\.\]/);
  assert.match(titleBlocks[0].text, /TAIL/);
  assert.doesNotMatch(titleBlocks[0].text, new RegExp(middle));
  assert.doesNotMatch(titleBlocks[0].text, /MUST_EXCLUDE_BACKGROUND_NOTICE/);

  // Raw UTF-8 under LOCAL_PROMPT_BYTES but JSON escaping pushes wire payload over budget
  const escapeHeavy = '"'.repeat(Math.floor(LOCAL_PROMPT_BYTES / 2) + 100);
  assert.ok(Buffer.byteLength(escapeHeavy, 'utf8') < LOCAL_PROMPT_BYTES);
  assert.throws(() => auxiliaryPrompt({ purpose: 'compaction', messages: [{ role: 'user', content: [{ type: 'text', text: escapeHeavy }] }] }),
    { code: 'prompt-too-large' });

  // Empty or background-only input rejects cleanly
  assert.throws(() => auxiliaryPrompt({ purpose: 'compaction', messages: [
    { role: 'user', source: { kind: 'tool-jobs', form: 'notice', summary: backgroundSummary }, content: [{ type: 'text', text: 'skip' }] },
  ] }), { code: 'empty-prompt' });
});
