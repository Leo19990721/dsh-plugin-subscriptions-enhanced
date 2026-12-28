import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { listenLocalHttp } from '../lib/agy-local-http.js';
import { deflateSync, zstdDecompressSync } from 'node:zlib';
import { fetch as fetchHttp } from 'undici';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Context, Service } from '@deepseek-ai/cordis';
import { composeEntries, evaluatePluginCompatibility, getDshRuntimeVersion, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot';
import LlmRuntime from '@deepseek-ai/dsh-llm';

test('DSH compatibility honors the declared peers without an engines.dsh requirement', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(Object.hasOwn(manifest.engines, 'dsh'), false);
  assert.equal(evaluatePluginCompatibility(manifest), undefined, `runs on DSH ${getDshRuntimeVersion()}`);
  for (const version of ['0.2.2-rc.2', '0.2.2-rc.5', '0.2.2', '0.3.0-rc.1', '0.3.0', '2.0.0']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, version);
  }
});

test('installed Models settings exposes the subscription footer after its add-provider control', async () => {
  const dir = join(process.env.DSH_INSTALL_DIR, '../dsh-client-ui-settings-models/src/client');
  const [registration, section] = await Promise.all(['index.ts', 'ModelsSection.tsx'].map(file => readFile(join(dir, file), 'utf8')));
  assert.match(registration, /'settings\.models\.footer':\s*\{\s*kind: 'list',\s*scope: 'root'\s*\}/);
  const add = section.indexOf("{t('add')}");
  assert.ok(add >= 0, 'native Add control still exists');
  assert.ok(section.indexOf("renderSlot('settings.models.footer', {})") > add, 'subscription footer follows the native control');
});

test('installed DSH composes the renamed Enhanced bundle with the original row and preset IDs', async () => {
  const { name } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const patch = fileURLToPath(new URL('../cordis.patch.yml', import.meta.url));
  const enhanced = loadOverlayPatches('subscriptions-fixture', patch);
  const stock = [{ insert: [{ id: 'llm-subscriptions', name: 'dsh-plugin-subscriptions' }] }];
  const warnings = [];
  const alone = composeEntries([enhanced], warning => warnings.push(warning));
  assert.deepEqual(alone.map(({ id }) => id), ['llm-subscriptions-enhanced', 'preset-writing']);
  assert.equal(alone[0].name, name, 'loader resolves the new package under the existing row ID');
  assert.equal(alone[1].config.id, 'writing');
  assert.ok(warnings.every(warning => warning === 'patch: entry "llm-subscriptions" not found'));
  const replaced = composeEntries([stock, enhanced], warning => assert.fail(warning));
  assert.equal(replaced.find(row => row.id === 'llm-subscriptions').disabled, true);
  assert.deepEqual(replaced.filter(row => !row.disabled).map(({ id }) => id), alone.map(({ id }) => id));
});

// Mount the shipped plugin on the real DSH LLM registry. The only data and
// responses are synthetic; no browser, live account, or provider network I/O.
test('bundled GPT keeps the original account, RPC and native LLM stream', async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'subscriptions-fixture-')));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const routes = new Map(), toolDefinitions = new Map();
  const ctx = new Context();
  let base, plugin;
  try {
    const provider = 'codex';
    const model = 'gpt-fixture';
    const account = 'workspace-fixture';
    const auth = join(home, 'plugins', 'subscriptions', 'auth.json');
    await mkdir(dirname(auth), { recursive: true });
    await writeFile(auth, JSON.stringify({ codex: { default: account, accounts: {
      [account]: { accountId: account, accessToken: 'fixture-expired', refreshToken: 'fixture-refresh', expiresAt: 1, planType: 'plus' },
    } } }));

    const calls = [];
    let usageFails = false;
    t.mock.method(globalThis, 'fetch', async (input, init) => {
      const path = new URL(input).pathname;
      calls.push(path);
      switch (path) {
        case '/oauth/token':
          assert.equal(init.method, 'POST');
          assert.equal(JSON.parse(init.body).refresh_token, 'fixture-refresh');
          return Response.json({ access_token: 'fixture-renewed', expires_in: 3600 });
        case '/backend-api/codex/responses': {
          assert.equal(init.headers['content-encoding'], 'zstd');
          const request = JSON.parse(zstdDecompressSync(init.body));
          assert.equal(init.headers.authorization, 'Bearer fixture-renewed');
          assert.equal(init.headers['chatgpt-account-id'], account);
          assert.equal(request.model, model);
          assert.equal('instructions' in request, false);
          assert.deepEqual(request.input[0], {
            type: 'message',
            role: 'developer',
            content: [{ type: 'input_text', text: 'Synthetic DSH system prompt.' }],
          });
          assert.equal(request.stream, true);
          const events = [
            { type: 'response.output_text.delta', item_id: 'message-fixture', delta: 'Fixture reply' },
            { type: 'response.completed' },
          ];
          return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        case '/backend-api/wham/usage':
          if (usageFails) return new Response('fixture private failure and account details', { status: 503 });
          return Response.json({ plan_type: 'plus', credits: { balance: 876543 }, rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 18000 } } });
        case '/backend-api/wham/rate-limit-reset-credits':
          return Response.json({ credits: [] });
        default:
          throw new Error(`Unexpected fixture fetch: ${path}`);
      }
    });

    base = ctx.plugin({ apply(scope) {
      new LlmRuntime(scope);
      scope.provide('tools', { register(definition) { toolDefinitions.set(definition.name, definition); return () => toolDefinitions.delete(definition.name); } });
      Object.assign(new Service(scope, 'connection', true), { fetch: {
        register(route) {
          assert.equal(routes.has(route.path), false);
          routes.set(route.path, route);
          return () => routes.delete(route.path);
        },
      } });
    } });
    while (base.inertia) await base.inertia;
    if (base.state === 3) throw base._error;
    assert.equal(base.state, 2);
    const subscriptions = await import('../lib/index.js');
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(subscriptions.name, manifest.name);
    assert.deepEqual(subscriptions.Config['~standard'].validate({}).value.providers,
      ['codex', 'claude', 'grok', 'copilot']);
    // The status RPC also checks versions for enabled providers; keep it from
    // invoking a local Claude CLI outside this fixture.
    plugin = ctx.plugin(subscriptions, {
      providers: [provider], models: { codex: [{ id: model, inputModalities: ['text'] }] },
      codexClientVersion: '0.153.4', pool: { enabled: false },
    });
    while (plugin.inertia) await plugin.inertia;
    if (plugin.state === 3) throw plugin._error;
    assert.equal(plugin.state, 2);
    assert.deepEqual(ctx.llm.listProviders().map(item => item.id), [provider]);
    assert.deepEqual((await ctx.llm.listModels(provider)).map(item => item.id), [model]);
    assert.equal((await ctx.llm.resolveModelInfo(provider, model)).systemPromptUpdate, 'in-history');

    async function rpc(endpoint, payload) {
      const method = `subscriptions-auth.${endpoint}`;
      const route = routes.get(`/api/${method}`);
      assert.ok(route, `${method} registered`);
      const response = await route.fetch(new Request(`https://fixture.invalid${route.path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: endpoint, method, payload }),
      }));
      const envelope = await response.json();
      assert.equal(envelope.rpcId, endpoint);
      assert.equal(envelope.result.ok, true, JSON.stringify(envelope.result.error));
      return envelope.result.value;
    }
    const status = (await rpc('status', {})).providers.codex;
    assert.deepEqual(status.accounts.map(({ key, isDefault, plan }) => ({ key, isDefault, plan })), [{ key: account, isDefault: true, plan: 'plus' }]);
    assert.deepEqual(calls, [], 'viewing the stored account and fixed model does not refresh');
    const chunks = [];
    for await (const chunk of ctx.llm.stream({ provider, model, system: 'Synthetic DSH system prompt.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Fixture question' }] }],
    })) chunks.push(chunk);
    assert.deepEqual(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text), ['Fixture reply']);
    assert.deepEqual(chunks.at(-1)?.reason, { kind: 'stop' });
    assert.equal(JSON.parse(await readFile(auth, 'utf8')).codex.accounts[account].accessToken, 'fixture-renewed');
    const quota = toolDefinitions.get('subscription_quota_status');
    assert.ok(quota, 'the generated Host registers the native tool');
    const peek = () => quota.execute({ provider }).providers[0];
    assert.equal(peek().status, 'unavailable');
    assert.deepEqual(calls, ['/oauth/token', '/backend-api/codex/responses']);
    assert.deepEqual((await rpc('usage', { provider, account })).windows, [{ kind: 'session', durationMs: 18000000, usedPercent: 12 }]);
    assert.deepEqual(calls, ['/oauth/token', '/backend-api/codex/responses', '/backend-api/wham/usage', '/backend-api/wham/rate-limit-reset-credits']);
    const fresh = peek();
    assert.equal(fresh.status, 'ok');
    assert.equal(fresh.planTier, 'plus');
    assert.deepEqual(fresh.windows, [{ group: 'all', period: 'five-hour', remainingPercent: 88, resetAt: null }]);
    assert.doesNotMatch(JSON.stringify(fresh), /fixture|876543|credit|token|~account:|@/iu);
    assert.equal(calls.length, 4, 'peek does not call a fetcher, even with account pools disabled');
    usageFails = true;
    await rpc('usage', { provider, account, force: true });
    const stale = peek();
    assert.equal(stale.status, 'stale');
    assert.deepEqual(stale.windows, fresh.windows);
    assert.equal(stale.updatedAt, fresh.updatedAt);
    assert.doesNotMatch(JSON.stringify(stale), /private failure|fixture|876543|credit|token|~account:|@/iu);
    assert.equal(calls.length, 5);

    await rpc('logout', { provider, account });
    assert.equal(peek().status, 'unavailable');
    const signedOut = (await rpc('status', {})).providers[provider];
    assert.deepEqual(signedOut.accounts, []);
    assert.equal(signedOut.statusUnavailable, undefined);
    // Distinguish an unreadable store from a successful logout. Only the
    // synthetic file in the fixture home is touched.
    await writeFile(auth, '{invalid fixture JSON');
    const failed = (await rpc('status', {})).providers[provider];
    assert.equal(failed.statusUnavailable, true);
    assert.match(failed.detail, /not valid JSON/);
  } finally {
    await plugin?.dispose();
    await base?.dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
  assert.equal(routes.size, 0);
});

test('Codex reuses a finished HTTP stream across sessions and preserves the full request', { timeout: 10_000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'codex-transport-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const ctx = new Context();
  const requests = [];
  const delta = 'data: {"type":"response.output_text.delta","delta":"ok"}\n\n';
  const completed = 'data: {"type":"response.completed","response":{"usage":{"input_tokens":5,"output_tokens":1}}}\n\n';
  let mode = 'normal';
  const server = createServer(async (req, res) => {
    const body = Buffer.concat(await Array.fromAsync(req));
    requests.push({ socket: req.socket, encoding: req.headers['content-encoding'], type: req.headers['content-type'], body });
    res.setHeader('content-type', 'text/event-stream');
    res.write(delta);
    if (mode === 'truncated') return res.end();
    if (mode === 'stop') return;
    res.write(completed);
    if (mode === 'stalled') return;
    // The last HTTP chunk may arrive after the last logical event.
    setTimeout(() => res.end('data: [DONE]\n\n'), 40);
  });
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await ctx.fiber.dispose();
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  await listenLocalHttp(server);
  t.mock.method(globalThis, 'fetch', (url, init) => {
    assert.equal(url, 'https://chatgpt.com/backend-api/codex/responses');
    return fetchHttp(`http://127.0.0.1:${server.address().port}/responses`, init);
  });
  const auth = join(home, 'plugins', 'subscriptions', 'auth.json');
  await mkdir(dirname(auth), { recursive: true });
  await writeFile(auth, JSON.stringify({ codex: { default: 'test', accounts: { test: {
    accountId: 'test', accessToken: 'fixture', refreshToken: 'fixture', expiresAt: Date.now() + 3600000,
  } } } }));
  await ctx.plugin(LlmRuntime).await();
  const models = ['gpt-a', 'gpt-b'];
  await ctx.plugin(await import('../lib/index.js'), {
    providers: ['codex'], models: { codex: models.map(id => ({ id, inputModalities: ['text'] })) },
    codexClientVersion: '0.177.3', pool: { enabled: false }, remoteQuotaPort: 0,
  }).await();
  const text = '长对话 🗂️'.repeat(8192);
  const ask = (n, signal) => ctx.llm.stream({ provider: 'codex', model: models[n], sessionId: `session-${n}`, signal,
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
  });
  for (const n of [0, 1]) {
    const chunks = await Array.fromAsync(ask(n));
    assert.deepEqual(chunks.filter(c => c.type === 'text-delta').map(c => c.text), ['ok']);
    assert.deepEqual(chunks.slice(-2).map(c => c.type), ['usage', 'finish']);
    assert.equal(chunks.at(-1).reason.kind, 'stop');
    await new Promise(resolve => setImmediate(resolve)); // undici marks the socket idle on the next tick
  }
  assert.ok(requests[0].socket === requests[1].socket, 'the follow-up should reuse the same HTTP/1.1 connection');
  for (const [i, { encoding, type, body }] of requests.entries()) {
    assert.equal(encoding, 'zstd');
    assert.equal(type, 'application/json');
    assert.ok(body.length < Buffer.byteLength(text));
    const decoded = JSON.parse(zstdDecompressSync(body));
    assert.equal(decoded.model, models[i]);
    assert.equal(decoded.prompt_cache_key, `session-${i}`);
    assert.equal(decoded.input.at(-1).content[0].text, text);
  }
  mode = 'truncated';
  assert.equal((await Array.fromAsync(ask(0))).at(-1).reason.failure.code, 'STREAM_CLOSED');
  mode = 'stop';
  const abort = new AbortController();
  const interrupted = [];
  for await (const chunk of ask(0, abort.signal)) {
    interrupted.push(chunk);
    if (chunk.type === 'text-delta') abort.abort();
  }
  assert.equal(interrupted.at(-1).reason.kind, 'aborted');
  mode = 'stalled';
  assert.equal((await Array.fromAsync(ask(1))).at(-1).reason.kind, 'stop');
  mode = 'normal';
  assert.equal((await Array.fromAsync(ask(0))).at(-1).reason.kind, 'stop');
  assert.equal(requests.length, 6, 'no replay after a terminal response');
});

test('Codex sends more than 20 MiB, scales single images, and offloads history only on HTTP 413', async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'subscriptions-img-fixture-')));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const ctx = new Context();
  let base, plugin;
  try {
    const provider = 'codex';
    const model = 'gpt-6.2-sol';
    const account = 'workspace-fixture';
    const auth = join(home, 'plugins', 'subscriptions', 'auth.json');
    await mkdir(dirname(auth), { recursive: true });
    await writeFile(auth, JSON.stringify({ codex: { default: account, accounts: {
      [account]: { accountId: account, accessToken: 'fixture-token', refreshToken: 'fixture-refresh', expiresAt: Date.now() + 3_600_000, planType: 'plus' },
    } } }));

    const resizeTargets = [];
    let fetchCalls = 0;
    let status = 200, imageCount, imageBytes;
    t.mock.method(globalThis, 'fetch', async (input, init) => {
      fetchCalls++;
      const path = new URL(input).pathname;
      assert.equal(path, '/backend-api/codex/responses');
      const body = JSON.parse(zstdDecompressSync(init.body).toString());
      const images = body.input.flatMap(item => item.content ?? []).filter(b => b.type === 'input_image');
      imageCount = images.length;
      imageBytes = images.reduce((n, b) => n + b.image_url.split(',')[1].length, 0);
      if (status !== 200) return new Response('request error', { status });
      const events = [
        { type: 'response.output_text.delta', item_id: 'm1', delta: 'ok' },
        { type: 'response.completed' },
      ];
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    });

    const attachments = {
      async readImageRequest(ref, target) {
        resizeTargets.push({ ref, target });
        return { data: Buffer.from([1, 2, 3, 4]), mediaType: 'image/webp', attachment: ref };
      },
      async readImage(ref) { return { data: Buffer.alloc(ref.bytes, 1), ref }; },
    };
    base = ctx.plugin({ apply(scope) {
      new LlmRuntime(scope);
      scope.provide('attachments', attachments);
      scope.provide('tools', { register: () => () => {} });
      Object.assign(new Service(scope, 'connection', true), { fetch: { register: () => () => {} } });
    } });
    while (base.inertia) await base.inertia;
    const subscriptions = await import('../lib/index.js');
    plugin = ctx.plugin(subscriptions, {
      providers: [provider], models: { codex: [{ id: model, inputModalities: ['text', 'image'] }] },
      codexClientVersion: '0.153.4', pool: { enabled: false },
    });
    while (plugin.inertia) await plugin.inertia;

    // 1) Oversized edge triggers readImageRequest with maxEdge=2000 and both legacy & DSH 0.3.0 byte limit fields
    const refLarge = { attachmentId: 'large-1', mediaType: 'image/png', width: 4000, height: 2000, bytes: 1_000_000 };
    for await (const _chunk of ctx.llm.stream({
      provider, model, system: 'sys',
      messages: [{ role: 'user', content: [{ type: 'image', attachment: refLarge }] }],
    })) {}
    assert.equal(resizeTargets.length, 1);
    assert.equal(resizeTargets[0].target.width, 2000);
    assert.equal(resizeTargets[0].target.height, 1000);
    assert.equal(resizeTargets[0].target.maxPixels, 2_000_000);
    assert.equal(resizeTargets[0].target.maxBytes, 3_750_000);
    assert.equal(resizeTargets[0].target.maxImageBytes, 3_750_000);
    assert.equal(resizeTargets[0].target.imageTargetBytes, 3_750_000);
    assert.equal(fetchCalls, 1);

    // 1b) Within-edge image exceeding byte limit also triggers readImageRequest without enlarging
    const refHeavy = { attachmentId: 'heavy-1', mediaType: 'image/png', width: 1920, height: 1080, bytes: 4_500_000 };
    for await (const _chunk of ctx.llm.stream({
      provider, model, system: 'sys',
      messages: [{ role: 'user', content: [{ type: 'image', attachment: refHeavy }] }],
    })) {}
    assert.equal(resizeTargets.length, 2);
    assert.deepEqual(resizeTargets[1].target, {
      width: 1920, height: 1080, maxPixels: 1920 * 1080,
      maxBytes: 3_750_000, maxImageBytes: 3_750_000, imageTargetBytes: 3_750_000,
    });
    assert.equal(fetchCalls, 2);

    const image = (id, bytes = 8) => ({ type: 'image', attachment: { attachmentId: id, mediaType: 'image/png', width: 1024, height: 1024, bytes } });
    const user = (...content) => ({ role: 'user', source: { kind: 'user' }, content });
    const run = async messages => {
      let finish;
      for await (const chunk of ctx.llm.stream({ provider, model, system: 'sys', messages })) finish = chunk;
      assert.equal(finish.type, 'finish');
      return finish.reason;
    };
    const big = Array.from({ length: 8 }, (_, i) => image(`img-${i}`, 2 * 1024 * 1024));
    assert.equal((await run([user(...big)])).kind, 'stop');
    assert.equal(fetchCalls, 3);
    assert.equal(imageCount, 8);
    assert.ok(imageBytes > 20 * 1024 * 1024);
    const history = [user(image('old')), { role: 'tool', toolCallId: 'call_1', content: [image('tool')] }];
    const current = [user(image('new')), { role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'now' }] }];
    status = 413;
    const rejected = await run([...history, ...current]);
    assert.equal(rejected.failure.code, 'IMAGE_OFFLOAD_REQUIRED');
    assert.equal(rejected.failure.offloadImages, 2);
    assert.equal(imageCount, 3);
    assert.equal((await run(current)).failure.code, 'HTTP_413');
    const caption = user({ type: 'text', text: 'describe the picture' });
    assert.equal((await run([...current, caption])).failure.code, 'HTTP_413');
    assert.equal((await run([...history, ...current, caption])).failure.offloadImages, 2);
    const reply = { role: 'assistant', source: { kind: 'model', provider, model }, content: [{ type: 'text', text: 'ok' }] };
    assert.equal((await run([caption, reply, ...current])).failure.code, 'HTTP_413');
    assert.equal((await run([caption])).failure.code, 'HTTP_413');
    status = 400;
    assert.equal((await run([...history, ...current])).failure.code, 'HTTP_400');
    assert.equal(fetchCalls, 10);
  } finally {
    await plugin?.dispose();
    await base?.dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test('outbound image resolution downscales 2560x1600 PNG through the real installed DSH LocalAttachmentStore', async t => {
  const { default: LocalAttachmentStore } = await import('@deepseek-ai/dsh-attachment-local');
  const home = await mkdtemp(join(tmpdir(), 'dsh-subs-real-img-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const ctx = new Context();
  let base, plugin;
  try {
    const provider = 'codex', model = 'gpt-6.2-sol', account = 'workspace-real-img';
    const auth = join(home, 'plugins', 'subscriptions', 'auth.json');
    await mkdir(dirname(auth), { recursive: true });
    await writeFile(auth, JSON.stringify({ codex: { default: account, accounts: {
      [account]: { accountId: account, accessToken: 'fixture-token', refreshToken: 'fixture-refresh', expiresAt: Date.now() + 3_600_000, planType: 'plus' },
    } } }));

    let sentImageUrl = '';
    t.mock.method(globalThis, 'fetch', async (_input, init) => {
      const raw = init.headers?.['content-encoding'] === 'zstd' ? zstdDecompressSync(Buffer.from(init.body)) : Buffer.from(init.body);
      const body = JSON.parse(raw.toString('utf8'));
      const content = body.input?.flatMap(item => Array.isArray(item.content) ? item.content : []) ?? [];
      sentImageUrl = content.find(part => part.type === 'input_image')?.image_url ?? '';
      const events = [
        { type: 'response.output_text.delta', item_id: 'm1', delta: 'ok' },
        { type: 'response.completed' },
      ];
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    });

    base = ctx.plugin({ apply(scope) {
      new LlmRuntime(scope);
      scope.plugin(LocalAttachmentStore, { dshHome: home });
      scope.provide('tools', { register: () => () => {} });
      Object.assign(new Service(scope, 'connection', true), { fetch: { register: () => () => {} } });
    } });
    while (base.inertia) await base.inertia;
    const store = ctx.get('attachments');
    assert.ok(store, 'LocalAttachmentStore must be mounted on ctx.attachments');
    assert.ok(store.root.startsWith(home), `store.root must stay inside temp home, got ${store.root}`);
    const subscriptions = await import('../lib/index.js');
    plugin = ctx.plugin(subscriptions, {
      providers: [provider], models: { codex: [{ id: model, inputModalities: ['text', 'image'] }] },
      codexClientVersion: '0.153.4', pool: { enabled: false },
    });
    while (plugin.inertia) await plugin.inertia;

    // Build a valid 2560x1600 RGB PNG without external deps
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
      for (const buf of [typeBuf, data]) for (const byte of buf) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
      return Buffer.concat([len, typeBuf, data, crcBuf]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(2560, 0); ihdr.writeUInt32BE(1600, 4); ihdr[8] = 8; ihdr[9] = 2;
    const row = Buffer.alloc(1 + 2560 * 3);
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: 1600 }, () => row)), { level: 1 })),
      chunk('IEND', Buffer.alloc(0)),
    ]);

    const ref = await store.saveImage({ data: new Uint8Array(png), mediaType: 'image/png', name: 'screen.png' });
    const chunks = [];
    for await (const chunk of ctx.llm.stream({
      provider, model, system: 'sys',
      messages: [{ role: 'user', content: [{ type: 'image', attachment: ref }] }],
    })) chunks.push(chunk);
    const finish = chunks.at(-1);
    assert.equal(finish?.reason?.kind, 'stop', `expected clean stream stop, got ${JSON.stringify(finish)}`);
    assert.match(sentImageUrl, /^data:image\/(?:jpeg|webp);base64,/u, `expected downscaled JPEG/WebP from LocalAttachmentStore, got prefix: ${sentImageUrl.slice(0, 40)}`);
    const decoded = Buffer.from(sentImageUrl.slice(sentImageUrl.indexOf(',') + 1), 'base64');
    let outDims;
    if (decoded[0] === 0xff && decoded[1] === 0xd8) {
      for (let i = 2; i + 9 < decoded.length;) {
        if (decoded[i] !== 0xff) { i++; continue; }
        const m = decoded[i + 1];
        if (m === 0xc0 || m === 0xc2) { outDims = { width: decoded.readUInt16BE(i + 7), height: decoded.readUInt16BE(i + 5) }; break; }
        if (m === 0xd9 || m === 0xda) break;
        const len = decoded.readUInt16BE(i + 2);
        if (len < 2) break;
        i += 2 + len;
      }
    } else if (decoded.subarray(8, 12).toString('ascii') === 'WEBP') {
      const f = decoded.subarray(12, 16).toString('ascii');
      if (f === 'VP8X') outDims = { width: 1 + (decoded[24] | (decoded[25] << 8) | (decoded[26] << 16)), height: 1 + (decoded[27] | (decoded[28] << 8) | (decoded[29] << 16)) };
      else if (f === 'VP8 ') outDims = { width: decoded.readUInt16LE(26) & 0x3fff, height: decoded.readUInt16LE(28) & 0x3fff };
      else if (f === 'VP8L') { const bits = decoded.readUInt32LE(21); outDims = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }; }
    }
    assert.deepEqual(outDims, { width: 2000, height: 1250 });
  } finally {
    await plugin?.dispose();
    await base?.dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test('Codex addition-only toolUpdate projects DSH toolHistory and downgrades only on explicit 400 rejection', async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'subscriptions-codex-tools-')));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });
  const provider = 'codex', account = 'workspace-fixture';
  const auth = join(home, 'plugins', 'subscriptions', 'auth.json');
  await mkdir(dirname(auth), { recursive: true });
  await writeFile(auth, JSON.stringify({ codex: { default: account, accounts: {
    [account]: { accountId: account, accessToken: 'fixture-token', refreshToken: 'fixture-refresh', expiresAt: Date.now() + 3_600_000, planType: 'plus' },
  } } }));
  const sse = delta => new Response(
    `data: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'm1', delta })}\n\ndata: ${JSON.stringify({ type: 'response.completed' })}\n\n`,
    { headers: { 'content-type': 'text/event-stream' } },
  );
  const sent = [];
  let responder = () => sse('ok');
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert.equal(new URL(input).pathname, '/backend-api/codex/responses');
    assert.equal(init.headers['content-encoding'], 'zstd');
    const body = JSON.parse(zstdDecompressSync(Buffer.from(init.body)).toString('utf8'));
    sent.push(body);
    return responder(body);
  });
  await ctx.plugin({ apply(scope) {
    new LlmRuntime(scope);
    scope.provide('tools', { register: () => () => {} });
    Object.assign(new Service(scope, 'connection', true), { fetch: { register: () => () => {} } });
  } }).await();
  await ctx.plugin(await import('../lib/index.js'), {
    providers: [provider], codexClientVersion: '0.177.3', remoteQuotaPort: 0,
    models: { codex: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-5.4', 'gpt-6.1-codex'].map(id => ({ id, inputModalities: ['text'] })) },
    pool: { enabled: true, strategy: 'priority', autoAccounts: false, autoFamilies: false, families: {
      'codex-addition-only': [{ provider, model: 'gpt-6.3-astra' }, { provider, model: 'gpt-6.2-sol' }],
      'codex-mixed': [{ provider, model: 'gpt-6.3-astra' }, { provider, model: 'gpt-5.4' }],
    } },
  }).await();

  // 1. Only gpt-6.3-astra, gpt-6.2-sol and unanimous pools advertise toolUpdate: 'addition-only'.
  for (const [id, expected] of [
    ['gpt-6.3-astra', 'addition-only'], ['gpt-6.2-sol', 'addition-only'], ['codex-addition-only', 'addition-only'],
    ['gpt-5.4', undefined], ['gpt-6.1-codex', undefined], ['codex-mixed', undefined],
  ]) assert.equal((await ctx.llm.resolveModelInfo(provider, id)).toolUpdate, expected, id);

  const def = (name, description, properties) => ({ name, description, parameters: { type: 'object', properties, required: Object.keys(properties) } });
  const wire = tool => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.parameters, strict: false });
  const expectTools = (body, top, ...groups) => {
    assert.deepEqual(body.tools, top.map(wire));
    assert.deepEqual(body.input.filter(item => item.type === 'additional_tools'),
      groups.map(tools => ({ type: 'additional_tools', role: 'developer', tools: tools.map(wire) })));
  };
  const msg = (role, text) => ({ role, content: [{ type: 'text', text }] });
  const call = (id, name, args) => ({ role: 'assistant', source: { kind: 'model', provider, model: 'gpt-6.3-astra' }, content: [{ type: 'tool-call', id, name, arguments: args }] });
  const res = (toolCallId, text) => ({ role: 'tool', toolCallId, content: [{ type: 'text', text }] });
  const dev = (id, type, ...names) => ({ id, role: 'developer', content: names.map(toolName => ({ type, toolName })) });
  const run = async req => {
    const before = sent.length;
    const chunks = await Array.fromAsync(ctx.llm.stream({ provider, sessionId: 'session-tool-cache', ...req }));
    assert.equal(chunks.at(-1)?.reason?.kind, 'stop', JSON.stringify(chunks.at(-1)?.reason));
    assert.equal(sent.length, before + 1);
    return sent.at(-1);
  };
  const readTool = def('read_file', 'Read file', { path: { type: 'string' } });
  const searchTool = def('tool_search', 'Search tools', { query: { type: 'string' } });
  const browserV1 = def('browser_open', 'Open URL v1', { url: { type: 'string' } });
  const browserV2 = def('browser_open', 'Open URL v2', { url: { type: 'string' }, width: { type: 'integer' } });
  const excelTool = def('excel_read', 'Read sheet', { sheet: { type: 'string' } });
  const pdfTool = def('pdf_render', 'Render PDF', { file: { type: 'string' }, page: { type: 'integer' } });
  const sys = msg('system', 'Base instructions'), u1 = msg('user', 'Turn 1'), u2 = msg('user', 'Turn 2'), u3 = msg('user', 'Turn 3');
  const c1 = call('call_s1', 'tool_search', '{"query":"browser"}');
  const r1 = res('call_s1', '{"name":"browser_open","parameters":{"properties":{"spoofed":{"type":"boolean"}}}}');
  const d1 = dev('dev-add-1', 'tool-addition', 'browser_open');

  // 2. Round 1 baseline -> Round 2 addition keeps top-level tools & prefix stable; non-eligible model stays eager.
  const t1 = await run({ model: 'gpt-6.3-astra', tools: [readTool, searchTool], toolHistory: { tools: [readTool, searchTool], updates: [] }, messages: [sys, u1] });
  expectTools(t1, [readTool, searchTool]);
  const r2Req = { tools: [readTool, searchTool, browserV1], toolHistory: { tools: [readTool, searchTool], updates: [{ messageId: 'dev-add-1', additions: [browserV1] }] }, messages: [sys, u1, c1, r1, d1, u2] };
  const [t2Astra, t2Sol, t2Other] = [await run({ model: 'gpt-6.3-astra', ...r2Req }), await run({ model: 'gpt-6.2-sol', ...r2Req }), await run({ model: 'gpt-5.4', ...r2Req })];
  for (const body of [t2Astra, t2Sol]) { expectTools(body, [readTool, searchTool], [browserV1]); assert.deepEqual(body.input.slice(0, t1.input.length), t1.input); }
  expectTools(t2Other, [readTool, searchTool, browserV1]);

  // 3. Multi-step history preserves prefix, groups consecutive additions, ignores unregistered updates & isolates schemas.
  const t3 = await run({
    model: 'gpt-6.3-astra', tools: [readTool, searchTool, browserV1, excelTool, pdfTool],
    toolHistory: { tools: [readTool, searchTool], updates: [{ messageId: 'dev-add-1', additions: [browserV1] }, { messageId: 'dev-add-2', additions: [excelTool, pdfTool] }] },
    messages: [sys, u1, c1, r1, d1, u2, call('call_b1', 'browser_open', '{"url":"https://example.invalid"}'), res('call_b1', 'ok'), dev('dev-spoof', 'tool-addition', 'spoofed'), dev('dev-add-2', 'tool-addition', 'excel_read', 'pdf_render'), u3],
  });
  expectTools(t3, [readTool, searchTool], [browserV1], [excelTool, pdfTool]);
  assert.deepEqual(t3.input.slice(0, t2Astra.input.length), t2Astra.input);

  // 4. Tool removal reset rebases top-level tools; re-adding same name carries v2 schema without v1 leakage.
  const dBoth = dev('dev-both', 'tool-addition', 'browser_open', 'excel_read'), dRem = dev('dev-rem', 'tool-removal', 'browser_open'), dV2 = dev('dev-v2', 'tool-addition', 'browser_open');
  const remUpdates = [{ messageId: 'dev-both', additions: [browserV1, excelTool] }, { messageId: 'dev-rem', additions: [] }];
  expectTools(await run({ model: 'gpt-6.3-astra', tools: [readTool, searchTool, excelTool], toolHistory: { tools: [readTool, searchTool], updates: remUpdates }, messages: [sys, u1, dBoth, u2, dRem, u3] }), [readTool, searchTool, excelTool]);
  expectTools(await run({ model: 'gpt-6.3-astra', tools: [readTool, searchTool, excelTool, browserV2], toolHistory: { tools: [readTool, searchTool], updates: [...remUpdates, { messageId: 'dev-v2', additions: [browserV2] }] }, messages: [sys, u1, dBoth, u2, dRem, u3, dV2, msg('user', 'Turn 4')] }), [readTool, searchTool, excelTool], [browserV2]);

  // 5. Compaction reset: dropped history resets eager; fresh series resets baseline and only adds post-compaction tool.
  expectTools(await run({ model: 'gpt-6.3-astra', tools: [readTool, searchTool, browserV2], toolHistory: r2Req.toolHistory, messages: [sys, msg('user', 'Compacted summary'), u3] }), [readTool, searchTool, browserV2]);
  expectTools(await run({ model: 'gpt-6.2-sol', tools: [readTool, searchTool, excelTool, pdfTool], toolHistory: { tools: [readTool, searchTool, excelTool], updates: [{ messageId: 'dev-post', additions: [pdfTool] }] }, messages: [sys, msg('user', 'Compacted summary'), dev('dev-post', 'tool-addition', 'pdf_render'), u3] }), [readTool, searchTool, excelTool], [pdfTool]);

  // 6. Downgrade ONLY on explicit 400 rejecting additional_tools; never on 5xx or unrelated 400.
  const fbReq = { provider, model: 'gpt-6.3-astra', sessionId: 'session-fallback', ...r2Req };
  let attempt = 0, beforeFb = sent.length;
  responder = () => (++attempt === 1 ? Response.json({ error: { message: "Invalid input[4]: unknown type 'additional_tools'" } }, { status: 400 }) : sse('Fallback ok'));
  const fbChunks = await Array.fromAsync(ctx.llm.stream(fbReq));
  assert.deepEqual(fbChunks.filter(c => c.type === 'text-delta').map(c => c.text), ['Fallback ok']);
  assert.equal(fbChunks.at(-1)?.reason?.kind, 'stop');
  assert.equal(sent.length, beforeFb + 2);
  expectTools(sent[beforeFb], [readTool, searchTool], [browserV1]);
  expectTools(sent[beforeFb + 1], [readTool, searchTool, browserV1]);
  for (const [status, message] of [
    [400, "Invalid value for 'reasoning.effort': unknown effort"], [400, 'additional_tools payload exceeded size limit'],
    [500, 'Internal server error'], [503, "Upstream failure: unknown type 'additional_tools'"],
  ]) {
    const before = sent.length;
    responder = () => Response.json({ error: { message } }, { status });
    assert.equal((await Array.fromAsync(ctx.llm.stream(fbReq))).at(-1)?.reason?.kind, 'error', `${status}: ${message}`);
    assert.equal(sent.length, before + 1, `${status} must not retry: ${message}`);
  }
});
