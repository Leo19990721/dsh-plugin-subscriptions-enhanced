import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Context, Service } from '@deepseek-ai/cordis';
import LlmRuntime from '@deepseek-ai/dsh-llm';
import * as subscriptions from '../lib/index.js';
import { subscriptionPolicy } from '../lib/office-policy.js';

const primary = 'primary', other = 'other', model = 'gpt-fixture';
const marker = 'office-profile.json';
const account = id => ({ accountId: id, accessToken: 'synthetic-' + id, refreshToken: 'synthetic-refresh-' + id, expiresAt: Date.now() + 3_600_000 });
const chat = { provider: 'codex', model, sessionId: 'office-test', messages: [{ role: 'user', content: [{ type: 'text', text: 'synthetic test' }] }] };
const refs = [{ attachmentId: 'sha256:' + 'b'.repeat(64), bytes: 1, width: 1, height: 1, mediaType: 'image/png' }];
const hold = (object, key, value) => {
  const previous = object[key]; object[key] = value;
  return () => { if (previous === undefined) delete object[key]; else object[key] = previous; };
};

async function temporaryProfile(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-office-subscriptions-')));
  const restore = [hold(process.env, 'DSH_HOME', root), hold(process.env, 'DSH_PROFILE_DIR', join(root, 'env'))];
  await mkdir(process.env.DSH_PROFILE_DIR);
  t.after(async () => { for (const fn of restore) fn(); await rm(root, { recursive: true, force: true }); });
  return root;
}

test('the profile marker is checked at mount, including unreadable/non-file markers and explicit opt-ins', async t => {
  const dir = await temporaryProfile(t);
  const config = subscriptions.Config({});
  const policy = (settings = config, profile = dir) => subscriptionPolicy(profile, settings, 48619);
  assert.equal(policy().remoteQuotaPort, 48619);
  assert.equal(policy().pool.autoAccounts, true);
  assert.equal(policy().imageAccountPool, true);
  assert.equal(policy().allowCodexCredits, true);
  await writeFile(join(process.env.DSH_PROFILE_DIR, marker), '');
  assert.equal(subscriptionPolicy(undefined, config, 48619).office, true);
  assert.equal(policy().office, false, 'explicit current profile takes priority over process environment');
  const link = join(dir, marker);
  await symlink(join(dir, 'never-created'), link, 'junction');
  assert.equal(policy().office, true, 'do not follow even a broken junction');
  await rm(link, { force: true });
  for (const contents of ['{}', '{"office":false}', '{malformed', '{"office":true}']) {
    await writeFile(link, contents);
    const current = policy();
    assert.equal(current.remoteQuotaPort, 0);
    assert.equal(current.pool.enabled, false);
    assert.equal(current.imageAccountPool, false);
    assert.equal(current.allowCodexCredits, false);
  }
  const manual = policy(subscriptions.Config({ pool: { families: { manual: [{ provider: 'codex', model }] } } }));
  assert.equal(manual.pool.enabled, true); assert.equal(manual.pool.autoAccounts, false);
  const chosen = policy(subscriptions.Config({ remoteQuotaPort: 48619, pool: { enabled: true }, imageAccountPool: false }));
  assert.equal(chosen.remoteQuotaPort, 48619); assert.equal(chosen.pool.autoAccounts, true);
  assert.equal(chosen.imageAccountPool, false); assert.equal(chosen.allowCodexCredits, false);
  for (const key of ['allowCodexCredits', 'imageAccountPool']) assert.ok(subscriptions.Config['~standard'].validate({ [key]: 'true' }).issues?.length);
});

// Real bundle, Host schema, HTTP RPC routes, LLM stream/prepareCall and tool
// registrations. Only disk profiles and transports are synthetic.
async function mount(t, { codex = [primary, other], grok = [], office = true, config = {}, prefs = {}, expired = false, usage = {}, rejectImage = false } = {}) {
  const root = await temporaryProfile(t);
  const dir = join(root, 'plugins', 'subscriptions');
  await mkdir(dir, { recursive: true });
  const auth = join(dir, 'auth.json');
  const store = {};
  for (const [provider, ids] of Object.entries({ codex, grok })) if (ids.length) {
    store[provider] = { default: ids[0], accounts: Object.fromEntries(ids.map(id => [id, account(id)])) };
  }
  if (expired) store.codex.accounts.primary.expiresAt = 1;
  await writeFile(auth, JSON.stringify(store));
  const settings = join(dir, 'provider-settings.json');
  const initial = JSON.stringify({ providers: { codex: prefs }, toolHistory: [] });
  await writeFile(settings, initial);
  const scope = new Context(), routes = new Map(), tools = new Map();
  const calls = [], ports = [], images = [], sent = [], unknown = [];
  let search, reads = 0;
  t.mock.method(Server.prototype, 'listen', function (...args) { ports.push(args[0]); return this; });
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const { hostname, pathname } = new URL(input);
    const who = init.headers['chatgpt-account-id'] ?? init.headers.authorization;
    calls.push({ hostname, pathname, who });
    if (hostname === 'registry.npmjs.org') return Response.json({ version: '9.0.0' });
    if (pathname === '/oauth/token') return Response.json({ error: 'invalid_grant' }, { status: 400 });
    if (pathname.endsWith('/rate-limit-reset-credits')) return Response.json({ credits: [] });
    if (pathname === '/backend-api/wham/usage') {
      if (usage[who] === 'error') return new Response('unavailable', { status: 503 });
      const { used = 1, reset } = usage[who] ?? {};
      return Response.json({ credits: { balance: 42 }, rate_limit: { primary_window: { used_percent: used, reset_at: reset } } });
    }
    if (pathname === '/backend-api/codex/responses') {
      sent.push(who);
      return new Response('data: {"type":"response.output_text.delta","item_id":"m1","delta":"fixture"}\n\ndata: {"type":"response.completed"}\n\n', { headers: { 'content-type': 'text/event-stream' } });
    }
    if (pathname.endsWith('/images/edits')) {
      images.push({ who, hostname, body: JSON.parse(init.body) });
      return rejectImage && who === primary ? new Response('fixture', { status: 429 }) : Response.json({ data: [{ b64_json: 'AA==' }] });
    }
    unknown.push(pathname);
    throw new Error('unexpected synthetic endpoint');
  });
  await scope.plugin({ apply(ctx) {
    new LlmRuntime(ctx);
    ctx.provide('profileContext', { dir: root });
    ctx.provide('tools', { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } });
    ctx.provide('attachments', { imageLimits: { maxImagesPerMessage: 5, maxImageBytes: 10, maxMessageImageBytes: 50 },
      readImage(ref) { ++reads; return { data: Buffer.of(123), ref }; } });
    ctx.provide('web', { registerSearchProvider(value) { search = value; } });
    Object.assign(new Service(ctx, 'connection', true), { fetch: { register(route) {
      routes.set(route.path, route); return () => routes.delete(route.path);
    } } });
  } }).await();
  t.after(async () => { await scope.fiber.dispose(); assert.deepEqual(unknown, []); });
  if (office) await writeFile(join(root, marker), '{"office":true}');
  const plugin = scope.plugin(subscriptions, {
    providers: office ? ['codex', 'grok', 'claude'] : ['codex', 'grok'], google: { executable: join(root, 'not-installed.exe') },
    models: { codex: [{ id: model, inputModalities: ['text'] }], grok: [{ id: 'grok-fixture', inputModalities: ['text'] }], claude: [{ id: 'claude-fixture', inputModalities: ['text'] }] },
    ...config,
  });
  await plugin.await();
  assert.equal(plugin.state, 2);
  if (office && !config.remoteQuotaPort) assert.deepEqual(ports, [], 'no implicit quota port');
  const rpc = async (key, payload = {}) => {
    const method = 'subscriptions-auth.' + key;
    const route = routes.get('/api/' + method);
    const response = await route.fetch(new Request('https://fixture.invalid' + route.path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: method, method, payload }),
    }));
    const result = (await response.json()).result;
    assert.ok(result.ok, JSON.stringify(result.error)); return result.value;
  };
  const image = tools.get('image_generate');
  return { calls, images, sent, rpc, ports, image, scope, store, auth, reads: () => reads,
    chat: async (id = model) => (await Array.fromAsync(scope.llm.stream({ ...chat, model: id }))).at(-1)?.reason,
    search: () => search.search({ query: 'fixture' }, new AbortController().signal),
    edit: provider => image.execute({ ...(provider ? { provider } : {}), prompt: 'synthetic', referenceImages: refs }, { signal: new AbortController().signal }),
    unchanged: async () => assert.equal(await readFile(settings, 'utf8'), initial),
  };
}

test('office: status without accounts makes no npm requests, and a missing image vendor never reads or forwards references', async t => {
  const h = await mount(t, { codex: [], grok: ['synthetic-grok'] });
  const status = await h.rpc('status');
  assert.equal(status.providers.codex.creditsBlocked, true);
  assert.equal(status.providers.codex.clientVersion, undefined);
  assert.equal(status.providers.claude.clientVersion, undefined);
  assert.match(h.image.description, /only the requested provider/);
  for (const provider of ['gpt', undefined]) await assert.rejects(h.edit(provider), /GPT .*确认/);
  assert.deepEqual(h.calls, []); assert.equal(h.reads(), 0);
  await h.edit('grok');
  assert.equal(h.images[0].hostname, 'api.x.ai');
  assert.equal(h.images[0].body.image.url, 'data:image/png;base64,ew==');
});

test('office: no hidden fallback from a disabled default to another account, independent entry and explicit selection still work', async t => {
  const h = await mount(t, { prefs: { accounts: { primary: { poolEnabled: false }, other: { independentEntry: true } } } });
  const id = `~account:other:${model}`;
  assert.deepEqual((await h.scope.llm.listModels('codex')).map(row => row.id), [id]);
  await assert.rejects(h.scope.llm.resolveModelInfo('codex', model), /No eligible account/);
  assert.equal((await h.chat(id)).kind, 'stop');
  assert.equal((await h.rpc('providerSettings', { provider: 'codex' })).defaultOnly, true);
  await h.rpc('setDefault', { provider: 'codex', account: other });
  assert.equal((await h.chat()).kind, 'stop');
  assert.deepEqual(h.sent, [other, other]); await h.unchanged();
});

test('office: filtering a corrupt or missing default never promotes another account; users can still select one', async t => {
  const h = await mount(t, { config: { pool: { enabled: false }, codexClientVersion: '0.177.3' }, prefs: { accounts: { other: { independentEntry: true } } } });
  for (const key of [primary, 'absent', '', null, undefined]) {
    h.store.codex.default = key;
    h.store.codex.accounts.primary.refreshToken = key === primary ? '' : 'synthetic-refresh';
    await writeFile(h.auth, JSON.stringify(h.store));
    const { accounts } = (await h.rpc('status')).providers.codex;
    assert.ok(accounts.some(row => row.key === other));
    assert.ok(accounts.every(row => !row.isDefault));
    await assert.rejects(h.scope.llm.resolveModelInfo('codex', model), /默认账号/);
    await assert.rejects(h.edit('gpt'), /默认账号/);
    await assert.rejects(h.search(), /requires a logged-in/);
    assert.deepEqual(h.sent, []); assert.deepEqual(h.images, []);
    assert.equal(await readFile(h.auth, 'utf8'), JSON.stringify(h.store));
  }
  assert.equal((await h.chat(`~account:other:${model}`)).kind, 'stop');
  await h.rpc('setDefault', { provider: 'codex', account: other });
  assert.equal((await h.chat()).kind, 'stop'); await h.edit('gpt');
  assert.deepEqual(h.sent, [other, other]); assert.deepEqual(h.images.map(row => row.who), [other]);
  await h.unchanged();
});

test('office: legacy single-account format has an unambiguous owner', async t => {
  const h = await mount(t, { codex: [] });
  await writeFile(h.auth, JSON.stringify({ codex: account(primary) }));
  assert.equal((await h.chat()).kind, 'stop'); await h.edit('gpt');
  assert.deepEqual(h.sent, [primary]); assert.deepEqual(h.images.map(row => row.who), [primary]);
});

test('personal: retain the first usable account fallback when a stored account is no longer usable', async t => {
  const h = await mount(t, { office: false, config: { pool: { enabled: false }, remoteQuotaPort: 0 } });
  h.store.codex.default = null;
  await writeFile(h.auth, JSON.stringify(h.store));
  assert.deepEqual(await h.scope.llm.listModels('codex'), []);
  await assert.rejects(h.edit('gpt'));
  assert.deepEqual(h.images, []);
  h.store.codex.default = primary;
  h.store.codex.accounts.primary.refreshToken = '';
  await writeFile(h.auth, JSON.stringify(h.store));
  assert.equal((await h.chat()).kind, 'stop'); await h.edit('gpt');
  assert.deepEqual(h.sent, [other]); assert.deepEqual(h.images.map(row => row.who), [other]);
});

test('office: permanent refresh rejection is parked, never deleted or promoted; explicit logout and manual selection still work', async t => {
  const h = await mount(t, { expired: true });
  for (let i = 0; i < 2; i++) assert.equal((await h.chat()).kind, 'error');
  assert.equal(h.calls.filter(row => row.pathname === '/oauth/token').length, 1);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(JSON.parse(await readFile(h.auth, 'utf8')), h.store);
  await h.rpc('logout', { provider: 'codex', account: primary });
  assert.equal((await h.chat()).kind, 'stop'); assert.deepEqual(h.sent, [other]);
});

test('office: included quota guards ordinary, pinned, image and search calls; failed refresh retains known exhaustion', async t => {
  const usage = { primary: { used: 100 } };
  const h = await mount(t, { usage, prefs: { accounts: { primary: { independentEntry: true } } } });
  for (const id of [model, `~account:primary:${model}`]) assert.match((await h.chat(id)).failure.message, /未允许使用额外/);
  await assert.rejects(h.edit('grok'), /Grok .*确认/);
  await assert.rejects(h.edit('gpt'), /未允许使用额外/);
  await assert.rejects(h.search(), /未允许使用额外/);
  usage.primary = 'error'; await h.rpc('usage', { provider: 'codex', account: primary, force: true });
  assert.equal((await h.chat()).kind, 'error');
  assert.deepEqual(h.sent, []); assert.deepEqual(h.images, []);
  assert.ok(h.calls.every(row => row.who === primary && row.pathname.startsWith('/backend-api/wham/')));
});

test('office: enabling the LLM pool alone never enables credits or automatic image account switching', async t => {
  const h = await mount(t, { config: { pool: { enabled: true } }, usage: { primary: { used: 100 } } });
  assert.equal((await h.chat()).kind, 'stop'); assert.deepEqual(h.sent, [other]);
  await assert.rejects(h.edit('gpt'), /未允许使用额外/); assert.deepEqual(h.images, []);
});

test('office: an expired positive sample is rechecked before sending, not after', async t => {
  const usage = { primary: { used: 90 } };
  const h = await mount(t, { usage });
  assert.equal((await h.chat()).kind, 'stop');
  usage.primary.used = 100;
  const later = Date.now() + 301_000;
  t.mock.method(Date, 'now', () => later);
  assert.match((await h.chat()).failure.message, /未允许使用额外/);
  assert.deepEqual(h.sent, [primary]);
});

test('office: hand-selected pools still stop before any paid request', async t => {
  const h = await mount(t, { config: { pool: { families: { [model]: [{ provider: 'codex', model, account: other }] } } }, usage: { other: { used: 100 } } });
  assert.match((await h.chat()).failure.message, /未允许使用额外/); assert.deepEqual(h.sent, []);
});

test('office: a 429 from the selected image account stops; explicit image pooling allows same-provider retry', async t => {
  for (const imageAccountPool of [undefined, true]) await t.test(String(imageAccountPool), async s => {
    const h = await mount(s, { config: { imageAccountPool }, grok: ['grok'], rejectImage: true });
    if (imageAccountPool) await h.edit('gpt'); else await assert.rejects(h.edit('gpt'));
    assert.deepEqual(h.images.map(row => row.who), imageAccountPool ? [primary, other] : [primary]);
    assert.ok(h.images.every(row => row.hostname === 'chatgpt.com' && row.body.images[0].image_url === 'data:image/png;base64,ew=='));
  });
});

test('office: missing or reset quota does not lock out a working account; explicit credit opt-in is independent', async t => {
  for (const [name, state, config] of [['unknown', 'error', {}], ['reset', { used: 100, reset: 1 }, {}], ['authorized', { used: 100 }, { allowCodexCredits: true }]]) {
    await t.test(name, async s => {
      const h = await mount(s, { usage: { primary: state }, config });
      await h.rpc('usage', { provider: 'codex', account: primary, force: true }).catch(error => { if (state !== 'error') throw error; });
      assert.equal((await h.chat()).kind, 'stop'); assert.deepEqual(h.sent, [primary]);
    });
  }
});

test('personal: missing marker retains normal cross-vendor image fallback, quota port and version lookup', async t => {
  const h = await mount(t, { office: false, codex: [], grok: ['grok'], config: { pool: { enabled: false } } });
  await h.rpc('status'); await h.edit('gpt');
  assert.ok(h.calls.some(row => row.hostname === 'registry.npmjs.org'));
  assert.equal(h.images[0].hostname, 'api.x.ai');
  assert.ok(h.ports.some(value => (value.port ?? value) === 48619));
});
