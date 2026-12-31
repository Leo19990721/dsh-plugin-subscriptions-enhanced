import assert from 'node:assert/strict';
import { mkdtemp, readFile, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Script } from 'node:vm';

const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
const endpoint = 'subscriptions-enhanced-gemini';
const accountsSlot = 'subscriptions-enhanced-accounts';
const footer = 'settings.models.footer';
const nextTick = () => new Promise(resolve => setImmediate(resolve));

function activate(lang, now = Date.now(), { stockStatus, isLoopback = true, generation, intervals = false, bundle = source, directoryFor } = {}) {
  let module, nextTimer = 0, badgeMode, quotaMode, mountRemote;
  let command;
  const unload = [], loads = [], connections = new Set();
  const stockCalls = [];
  const timers = new Map();
  const docEvents = new Map(), visibility = new Set();
  const document = {
    body: {}, visibilityState: 'visible',
    addEventListener(name, listener) {
      if (name === 'visibilitychange') visibility.add(listener);
      else docEvents.set(name, listener);
    },
    removeEventListener(name, listener) {
      if (name === 'visibilitychange') visibility.delete(listener);
      else if (docEvents.get(name) === listener) docEvents.delete(name);
    },
  };
  new Script(bundle).runInNewContext({
    document, queueMicrotask,
    AbortController,
    AbortSignal,
    DOMException,
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    },
    setTimeout(fn, ms) {
      const id = ++nextTimer;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, ms) {
      if (!intervals) return;
      const id = ++nextTimer;
      timers.set(id, { fn, at: now + ms, repeat: ms });
      return id;
    },
    clearInterval(id) { timers.delete(id); },
    window: {
      localStorage: { getItem: key => key === 'dsh.subscriptions.usageBadgeMode' ? badgeMode : key === 'dsh.subscriptions.quotaDisplayMode' ? quotaMode : null, setItem() {} },
      addEventListener() {},
      removeEventListener() {},
      __ModuleLoader__: { load(value) { module = value; } },
    },
  }, { timeout: 1000 });
  const slots = [], locales = new Map(), events = new Map(), calls = [], models = new Map();
  const pageHooks = { state: [], refs: [] };
  const dockHooks = { state: [], refs: [] };
  const dockRouteHooks = { state: [], refs: [] };
  let hooks = pageHooks;
  const effects = [];
  let stateIndex = 0;
  let refIndex = 0;
  let effectIndex = 0;
  let callbackIndex = 0;
  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  let renderStarted = false;
  const React = {
    Fragment: Symbol.for('react.fragment'),
    forwardRef: render => render,
    createElement(type, props, ...children) {
      assert.ok(renderStarted, 'module registration must not render');
      return { type, props, children };
    },
    useId: () => 'sec-1',
    useState(initial) {
      const { state } = hooks;
      const at = stateIndex++;
      if (!Object.hasOwn(state, at)) state[at] = typeof initial === 'function' ? initial() : initial;
      return [state[at], change => { state[at] = typeof change === 'function' ? change(state[at]) : change; }];
    },
    useReducer(reducer, initial) {
      const [val, setVal] = React.useState(initial);
      return [val, action => setVal(prev => reducer(prev, action))];
    },
    useRef(initial) {
      const { refs } = hooks;
      const at = refIndex++;
      if (!Object.hasOwn(refs, at)) refs[at] = { current: initial };
      return refs[at];
    },
    useCallback(fn, deps) {
      const at = callbackIndex++;
      const callbacks = hooks.callbacks ??= [];
      if (!sameDeps(callbacks[at]?.deps, deps)) callbacks[at] = { fn, deps };
      return callbacks[at].fn;
    },
    useSyncExternalStore(_sub, getSnapshot) { return getSnapshot(); },
    useEffect(create, deps) {
      const at = effectIndex++;
      effects[at] = { create, deps };
    },
    useLayoutEffect() {},
  };
  const exports = module.factory(id => id === 'react' ? React : id === 'react/jsx-runtime' ? {
    jsx: (type, props) => React.createElement(type, props, ...(Array.isArray(props?.children) ? props.children : props?.children !== undefined ? [props.children] : [])),
    jsxs: (type, props) => React.createElement(type, props, ...(Array.isArray(props?.children) ? props.children : props?.children !== undefined ? [props.children] : [])),
    Fragment: Symbol.for('react.fragment'),
  } : id === 'react-dom' ? { createPortal: (element, target) => {
    assert.equal(target, document.body);
    return element;
  } } : {});
  const connection = { ...(stockStatus ? { isLoopback } : {}), rpc: { call(...args) {
    if (args[0] === '/ds-harness-remote') { stockCalls.push(args); return Promise.resolve().then(() => stockStatus(...args)); }
    assert.ok(renderStarted, 'registration must not issue requests');
    const reply = Promise.withResolvers();
    calls.push({ args, ...reply });
    return reply.promise;
  } } };
  if (generation) connection.generation = { getSnapshot: () => generation,
    subscribe(fn) { connections.add(fn); return () => connections.delete(fn); } };
  const modelUpdates = new Set(), adapterUpdates = new Set();
  const remote = { $on(event, fn) {
    if (event === 'llm/adapters-updated') { adapterUpdates.add(fn); return () => adapterUpdates.delete(fn); }
    assert.equal(event, 'llm/models-updated');
    modelUpdates.add(fn);
    return () => modelUpdates.delete(fn);
  } };
  exports.apply({
    get(name) {
      if (name === 'remote') return remote;
      if (name === 'modelDirectories') return { directoryFor: directoryFor ?? (id => ({ store: { getSnapshot: () => models.get(id) },
        async load() { loads.push(id); return models.get(id); } })) };
      assert.equal(name, 'connection'); return connection;
    },
    effect(factory) { const off = factory(); if (typeof off === 'function') unload.push(off); },
    on(name, fn) { events.set(name, [...(events.get(name) ?? []), fn]); },
    inject([name], fn) {
      if (name === 'remoteSubscriptionQuota') mountRemote = fn;
      if (name === 'commandUi') fn({ get: () => ({ register(spec) { command = spec; } }), effect: create => create() });
    },
    locale: { register(name, dictionary) { locales.set(name, dictionary); }, bind: ns => key => `${ns}:${key}` },
    slots: { inject(_slot, create) { return create(); }, register(definition, view) { slots.push({ ...definition, view }); return () => {}; } },
  });
  const entry = slots.find(item => item.id === accountsSlot);
  const injected = entry.inject();
  function cleanupEffects(target) {
    for (const item of target.committed ?? []) item?.cleanup?.();
    target.committed = [];
  }
  function commitEffects(target) {
    const previous = target.committed ?? [];
    target.committed = effects.map((item, index) => {
      const old = previous[index];
      if (old && sameDeps(item.deps, old.deps)) return old;
      old?.cleanup?.();
      return { deps: item.deps, cleanup: item.create() };
    });
    for (const old of previous.slice(effects.length)) old?.cleanup?.();
  }
  const copy = (ns, key, args) => (locales.get(ns)?.[lang]?.[key] ?? key)
    .replace(/\{(\w+)\}/g, (_, name) => String(args?.[name] ?? ''));
  function renderComponent(el) {
    if (!el || typeof el !== 'object') return el;
    if (Array.isArray(el)) return el.map(renderComponent);
    if (typeof el.type === 'function') {
      return renderComponent(el.type({ ...(el.props ?? {}), children: el.children }));
    }
    return { ...el, children: (el.children ?? []).flatMap(child => {
      const out = renderComponent(child);
      return Array.isArray(out) ? out : [out];
    }) };
  }
  return {
    slots, locales, calls, models, timers, events, docEvents, stockCalls, command, loads, visibility, adapterUpdates, connections,
    unload() { for (const off of unload.reverse()) off(); },
    connect(next) { generation = next; for (const fn of connections) fn(); },
    modelsUpdated(provider) { for (const fn of modelUpdates) fn(provider); },
    now: () => now,
    setBadgeMode(mode) { badgeMode = mode; },
    setQuotaMode(mode) { quotaMode = mode; },
    attachRemote(service) {
      let unmount;
      mountRemote({ get: () => service, effect(factory) { unmount = factory(); } });
      return unmount;
    },
    setVisibility(state) {
      document.visibilityState = state;
      for (const fn of [...visibility]) fn();
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        const [id, { at, fn, repeat }] = next;
        now = at;
        timers.delete(id);
        if (repeat) timers.set(id, { at: now + repeat, fn, repeat });
        fn();
      }
      now = end;
    },
    speed(id) {
      const slot = slots.find(item => item.id === 'codex-speed');
      const props = slot.inject(id);
      renderStarted = true;
      if (!props.hooks) return React.createElement(slot.view, props);
      return slot.view({ ...props, useSpeedModel: select => select(props.hooks.speedModel.getSnapshot()) });
    },
    dock(id) {
      const dock = slots.find(item => item.id === 'subscription-usage');
      const props = dock.inject(id);
      renderStarted = true;
      hooks = dockRouteHooks;
      stateIndex = 0;
      return dock.view({ ...props, useAgyDockModel: select => select(props.hooks.agyDockModel.getSnapshot()) });
    },
    renderBadge(dock) {
      return this.render(({ t, agyT }) => dock && ({ ...dock, props: { ...dock.props, t, agyT } }), true);
    },
    render(view, useDictionaries = false) {
      hooks = view ? dockHooks : pageHooks;
      stateIndex = refIndex = effectIndex = callbackIndex = 0;
      effects.length = 0;
      renderStarted = true;
      const agyT = (key, args) => copy(endpoint, key, args);
      const t = useDictionaries ? (key, args) => copy('settings.subscriptions', key, args) : key => key;
      const tree = renderComponent(view ? view({ t, agyT }) : entry.view({ ...injected, t, agyT }));
      if (hooks.mounted) commitEffects(hooks);
      return tree;
    },
    mount() {
      const target = hooks;
      target.mounted = true;
      commitEffects(target);
      return () => {
        target.mounted = false;
        cleanupEffects(target);
      };
    },
  };
}

const nodes = tree => tree && typeof tree === 'object' && tree.type
  ? [tree, ...(tree.children ?? []).flatMap(nodes)]
  : [];
const available = status => ({ ok: true, value: { status, modelCount: status === 'ready' ? 2 : 0 } });
const agyCalls = f => f.calls.filter(c => c.args[1] === endpoint);

const quotaCalls = f => agyCalls(f).filter(c => c.args[2].action === 'quota');
const statusCalls = f => agyCalls(f).filter(c => c.args[2].action === 'status');
async function resolveDockStatus(f, status = 'ready') {
  statusCalls(f).at(-1).resolve(available(status));
  await nextTick();
}
const dockPill = tree => nodes(tree).find(n => n.props?.className === 'dsh-subscription-usage-pill');
const dockDialog = tree => nodes(tree).find(n => n.props?.role === 'dialog');
const dockRefresh = tree => nodes(tree).find(n => n.props?.className === 'dsh-agy-dock-refresh');
const selected = (provider = 'antigravity', routable = true) => ({ current: { provider }, routable });
const localTime = (day, hour, minute, second = 0) => new Date(2026, 10, day, hour, minute, second).toISOString();
const minute = 60_000;
const codexSelection = (model = 'sol') => ({ current: { provider: 'codex', model }, routable: true, groups: [], status: 'ready' });
const speedResponse = (tier = 'fast') => ({ ok: true, value: { fastModels: ['sol', 'other'], ultrafastModels: ['sol'], tier } });
const emptyAccounts = { ok: true, value: { providers: {} } };
const speedLabel = tree => nodes(tree).find(n => n.props?.['aria-haspopup'] === 'menu')?.props.title;
const authCalls = (f, endpoint) => f.calls.filter(call => call.args[1] === `subscriptions-auth.${endpoint}`);

// Distinct React roots, fake wall clock. A load() is a local directory sync, not an RPC.
async function measureComposer(bundle, provider, hidden) {
  let loads = 0, speed = 0, status = 0;
  for (const slot of ['speed', 'dock']) {
    const f = activate('en', 0, { intervals: true, bundle });
    f.models.set('one', provider === 'codex' ? codexSelection() : selected(provider));
    if (hidden) f.setVisibility('hidden');
    f.renderBadge(f[slot]('one'));
    const stop = f.mount();
    let replies = 0;
    for (let i = 0; i <= 200; ++i) {
      if (i) f.advance(3000);
      await nextTick();
      while (replies < f.calls.length) {
        const call = f.calls[replies++];
        assert.ok(['subscriptions-auth.speed', 'subscriptions-auth.status'].includes(call.args[1]));
        call.resolve(call.args[1] === 'subscriptions-auth.speed' ? speedResponse() : emptyAccounts);
      }
      await nextTick();
    }
    loads += f.loads.length;
    speed += authCalls(f, 'speed').length;
    status += authCalls(f, 'status').length;
    stop(); f.unload();
    assert.equal(f.timers.size, 0);
    assert.equal(f.visibility.size, 0);
  }
  return { loads, speed, status };
}

test('composer ten-minute budget: no directory loads; speed only once per visible Codex minute', async t => {
  const baseline = process.env.COMPARE_COMPOSER_BASELINE === '1'
    ? (await import('node:child_process')).execFileSync('git', ['show', 'cdf70aa:lib/client.js'], { encoding: 'utf8' }) : undefined;
  for (const [provider, hidden, expected] of [['codex', false, 11], ['claude', false, 0], ['codex', true, 0]]) {
    const before = baseline && await measureComposer(baseline, provider, hidden);
    const after = await measureComposer(source, provider, hidden);
    t.diagnostic(JSON.stringify({ provider, hidden, before, after }));
    if (baseline) assert.deepEqual(before, { loads: 603, speed: 201, status: 1 });
    assert.deepEqual(after, { loads: 0, speed: expected, status: Number(!hidden) });
  }
});

test('both composer slots share a single lazy directory subscription and back off on errors and missing scopes', async () => {
  let directory, state, calls = 0;
  const subscribers = new Set();
  const f = activate('en', 0, { directoryFor() {
    if (!directory) throw new Error('scope pending');
    return directory;
  } });
  const select = (id, hook) => f.slots.find(slot => slot.id === id).inject('one').hooks[hook];
  const speed = select('codex-speed', 'speedModel'), dock = select('subscription-usage', 'agyDockModel');
  const seen = [[], []];
  const stopSpeed = speed.subscribe(() => seen[0].push(speed.getSnapshot()?.status));
  const stopDock = dock.subscribe(() => seen[1].push(dock.getSnapshot()?.status));
  assert.equal(f.timers.size, 1);
  assert.equal(f.dock('one'), null);
  function publish(model) { state = model; for (const fn of subscribers) fn(); }
  const err = { ...codexSelection(), status: 'error' };
  const response = Promise.withResolvers();
  directory = { store: { getSnapshot: () => state, subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); } },
    async load() {
      calls++;
      publish({ ...err, status: 'loading' });
      if (calls === 1) { publish(err); throw new Error('offline'); }
      await response.promise;
      publish(codexSelection());
    } };
  publish({ current: null, status: 'idle' });
  f.advance(minute); await nextTick();
  assert.equal(subscribers.size, 1);
  assert.equal(calls, 1); assert.equal(f.speed('one'), null);
  for (let i = 0; i < 40; i++) publish(err);
  assert.equal(f.timers.size, 1, 'no retry loop on loading/error emissions');
  f.setVisibility('hidden'); f.advance(4 * minute);
  assert.equal(calls, 1); assert.equal(f.timers.size, 0);
  f.setVisibility('visible'); f.advance(3 * minute);
  assert.equal(calls, 2, 'in-flight load is shared');
  response.resolve(); await nextTick();
  assert.equal(f.speed('one').type.name, 'SpeedSelect');
  assert.equal(f.timers.size, 0);
  assert.deepEqual(seen[0], seen[1]);
  stopSpeed(); assert.equal(subscribers.size, 1);
  publish(err);
  stopDock(); assert.equal(subscribers.size, 0);
  assert.equal(f.timers.size, 0);
  f.unload();
});

test('federated or unresolved owner cannot recover through a local directory or submit local speed', async () => {
  const f = activate('en', 0);
  let owner, changed;
  const off = f.attachRemote({ ownerOf: () => owner, subscribe(fn) { changed = fn; return () => {}; } });
  const props = f.slots.find(slot => slot.id === 'codex-speed').inject('one');
  f.models.set('one', { status: 'error', current: null });
  const stop = props.hooks.speedModel.subscribe(() => {});
  f.advance(2 * minute);
  assert.equal(f.speed('one'), null);
  owner = { isRemote: true, hostId: 'remote' }; changed(); f.advance(2 * minute);
  assert.equal(f.loads.length, 0);
  f.models.set('one', codexSelection());
  assert.equal(f.speed('one'), null);
  assert.equal(await props.composer.setter('one')('fast', 'sol'), false);
  assert.equal(f.calls.length, 0);
  owner = { isRemote: false, hostId: 'local' }; changed();
  assert.equal(f.speed('one').type.name, 'SpeedSelect');
  stop(); off(); f.unload();
});

test('hiding during an account read cancels fan-out; stale responses cannot block a fresh foreground query', async () => {
  const f = activate('en', 0, { intervals: true });
  const accounts = { ok: true, value: { providers: { codex: { accounts: [{ key: 'mock' }] } } } };
  f.models.set('one', codexSelection());
  const render = () => f.renderBadge(f.dock('one'));
  render(); const stop = f.mount();
  const first = f.calls[0];
  f.setVisibility('hidden'); render();
  assert.equal(first.args[3].aborted, true);
  f.setVisibility('visible'); render();
  assert.equal(f.calls.length, 2);
  first.resolve(accounts); await nextTick();
  assert.equal(f.calls.length, 2);
  f.calls[1].resolve(accounts); await nextTick();
  const usage = f.calls[2];
  assert.equal(usage.args[1], 'subscriptions-auth.usage');
  f.setVisibility('hidden'); render();
  assert.equal(usage.args[3].aborted, true);
  usage.resolve({ ok: true, value: { windows: [] } }); await nextTick();
  f.advance(20 * minute);
  assert.equal(f.calls.length, 3);
  f.setVisibility('visible'); render(); assert.equal(f.calls.length, 4);
  stop(); f.unload(); assert.equal(f.timers.size, 0);
});

test('speed follows committed selection, rejects stale reads, rechecks catalog, retries failure and cleans up', async () => {
  const f = activate('en', 0, { generation: { id: 1 } });
  const initial = codexSelection();
  f.models.set('one', initial);
  const render = () => f.renderBadge(f.speed('one'));
  assert.equal(render(), null);
  const stop = f.mount();
  const first = f.calls[0];
  assert.deepEqual({ ...first.args[2] }, { sessionId: 'one', model: 'sol' });
  f.models.set('one', { ...initial, current: { ...initial.current, reasoningEffort: 'high' } });
  render(); render();
  assert.equal(f.calls.length, 1, 'no RPC for repeated projections or reasoning-only changes');
  f.models.set('one', { ...initial, pending: { provider: 'codex', model: 'other' } });
  assert.equal(render(), null);
  assert.equal(first.args[3].aborted, true);
  f.models.set('one', codexSelection('other'));
  render();
  assert.equal(f.calls[1].args[2].model, 'other');
  f.calls[1].resolve(speedResponse('standard')); await nextTick();
  first.resolve(speedResponse('ultrafast')); await nextTick();
  assert.match(speedLabel(render()), /Standard/);
  f.models.set('one', codexSelection('other')); render();
  assert.equal(f.calls.length, 3, 'replaced catalog, same model');
  f.calls[2].reject(new Error('offline')); await nextTick();
  assert.match(speedLabel(render()), /Standard/);
  f.advance(10_000);
  const timedOut = f.calls[3];
  f.advance(25_000);
  assert.equal(timedOut.args[3].aborted, true);
  f.calls[4].resolve(speedResponse()); await nextTick();
  timedOut.resolve(speedResponse('standard')); await nextTick();
  assert.match(speedLabel(render()), /Fast/);
  f.setVisibility('hidden'); assert.equal(render(), null); f.advance(5 * minute);
  assert.equal(f.calls.length, 5);
  f.setVisibility('visible'); render();
  assert.equal(f.calls.length, 6);
  const oldKey = f.speed('one').props.key;
  f.connect(undefined); assert.equal(render(), null);
  assert.equal(f.calls[5].args[3].aborted, true);
  f.connect({ id: 2 }); render();
  assert.notEqual(f.speed('one').props.key, oldKey);
  assert.equal(f.calls.length, 7);
  f.unload(); stop();
  assert.equal(f.calls[6].args[3].aborted, true);
  f.calls[6].resolve(speedResponse()); await nextTick();
  for (const collection of [f.timers, f.visibility, f.connections, f.adapterUpdates]) assert.equal(collection.size, 0);
});

const missingStockRoute = 'transport failure for /ds-harness-remote/status: HTTP 405';

test('installed WebServer: a missing Remote POST through frontend-static keeps the local composer usable', {
  skip: !process.versions.electron || !process.env.DSH_INSTALL_DIR || !process.env.DSH_PROFILE_DIR,
  timeout: 10_000,
}, async t => {
  const [{ Context }, { WebServer }, frontend, { installConnection }] = await Promise.all([
    import('@deepseek-ai/cordis'), import('@deepseek-ai/dsh-host-webserver'),
    import('@deepseek-ai/dsh-host-frontend-static'), import('@deepseek-ai/dsh-client-connection/client'),
  ]);
  const root = await mkdtemp(join(tmpdir(), 'subscriptions-static-'));
  const host = new Context(), client = new Context();
  t.after(async () => {
    await Promise.all([host.fiber.dispose(), client.fiber.dispose()]);
    await rmdir(root);
  });
  await host.plugin(WebServer, { host: '127.0.0.1', port: 0, compression: 'none' });
  const origin = `http://127.0.0.1:${host.webServer.port}`;
  const responses = [];
  // Supply only the HTTP carrier: installConnection builds the actual createWebConnectionRpc caller.
  installConnection(client, { location: new URL(origin), transport: { async fetch(path, init) {
    assert.equal(path, 'ds-harness-remote/status'); assert.equal(init.method, 'POST');
    const response = await fetch(`${origin}/${path}`, { ...init, redirect: 'error', headers: { ...init.headers, Origin: origin } });
    responses.push([response.status, response.headers.get('allow')]);
    return response;
  } } });
  assert.equal(client.connection.isLoopback, true);
  for (const status of [404, 405]) {
    if (status === 405) frontend.apply(host, { distIndex: join(root, 'index.html') });
    const done = Promise.withResolvers();
    const f = activate('en', 0, { isLoopback: client.connection.isLoopback,
      stockStatus: (...args) => client.connection.rpc.call(...args).finally(done.resolve) });
    try {
      f.models.set('one', codexSelection());
      await done.promise; await nextTick();
      assert.deepEqual(responses.shift(), [status, status === 405 ? 'GET, HEAD' : null]);
      assert.equal(f.dock('one')?.type.name, 'SubscriptionUsageBadge');
      assert.equal(f.speed('one')?.type.name, 'SpeedSelect');
      assert.equal(f.stockCalls.length, 1); assert.equal(f.calls.length, 0);
    } finally { f.unload(); }
  }
});

test('stock owner probe: local static fallback restores the subscription pill, speed and /fast without Remote', async () => {
  const stockStatus = () => { throw new Error(missingStockRoute); };
  for (const feature of ['dock', 'speed']) {
    const f = activate('en', 0, { stockStatus });
    f.models.set('one', codexSelection());
    f.models.set(peer('one'), codexSelection());
    assert.equal(f[feature]('one'), null);
    await nextTick();
    assert.equal(f[feature](peer('one')), null);
    assert.equal(f[feature]('unregistered'), null);
    await assert.rejects(f.command.ui.options({ sessionId: peer('one') }));
    assert.equal(f.calls.length, 0);
    assert.ok(f[feature]('one'), `local ${feature} should mount after frontend-static 405`);
    const render = () => f.renderBadge(f[feature]('one'));
    render(); const stop = f.mount();
    if (feature === 'dock') {
      authCalls(f, 'status')[0].resolve({ ok: true, value: { providers: { codex: { accounts: [{ key: 'fixture', isDefault: true }] } } } });
      await nextTick();
      authCalls(f, 'usage')[0].resolve({ ok: true, value: { windows: [{ kind: 'session', usedPercent: 12 }] } });
      await nextTick();
      assert.match(dockPill(render()).props['aria-label'], /Codex.*12%/);
      f.setBadgeMode('hidden'); assert.equal(dockPill(render()), undefined);
      f.setBadgeMode('recent'); assert.ok(dockPill(render()));
    } else {
      authCalls(f, 'speed')[0].resolve(speedResponse()); await nextTick();
      assert.match(speedLabel(render()), /Fast/);
      const list = f.command.ui.options({ sessionId: 'one' });
      authCalls(f, 'speed')[1].resolve(speedResponse());
      assert.deepEqual(Array.from(await list, option => option.id), ['standard', 'fast', 'ultrafast']);
    }
    assert.equal(f.stockCalls.length, 1);
    stop(); f.unload();
  }
});

test('a remaining account without a default keeps a clickable star, not a synthetic default', async () => {
  const f = activate();
  f.render(); const stop = f.mount();
  try {
    await nextTick();
    const codex = { accounts: [{ key: 'other', isDefault: false }], busy: false };
    authCalls(f, 'status')[0].resolve({ ok: true, value: { providers: { codex } } });
    await nextTick();
    const row = () => nodes(f.render()).find(n => n.props?.['data-subscription-provider'] === 'codex');
    nodes(row()).find(n => n.props?.id?.endsWith('-manage')).props.onClick();
    // React flattens arrays nested in the account manager's children.
    const nested = item => Array.isArray(item) ? item.flatMap(nested) : item?.type ? [item, ...nested(item.children ?? [])] : [];
    const star = nested(row()).find(n => n.type === 'button' && n.props?.title === 'setDefault');
    assert.ok(star?.children.includes('☆'));
    assert.equal(authCalls(f, 'setDefault').length, 0);
    star.props.onClick(); await nextTick();
    assert.deepEqual(JSON.parse(JSON.stringify(authCalls(f, 'setDefault')[0].args[2])), { provider: 'codex', account: 'other' });
  } finally { stop(); f.unload(); }
});

test('the local badge distinguishes included-only policy from an authorized credits fallback', async () => {
  for (const creditsBlocked of [true, false]) {
    const f = activate('zh', 0, { stockStatus() { throw new Error(missingStockRoute); } });
    f.models.set('one', codexSelection());
    f.dock('one'); await nextTick();
    const render = () => f.renderBadge(f.dock('one'));
    render(); const stop = f.mount();
    try {
      const codex = { creditsBlocked, accounts: [{ key: 'fixture', isDefault: true }] };
      authCalls(f, 'status')[0].resolve({ ok: true, value: { providers: { codex } } }); await nextTick();
      authCalls(f, 'usage')[0].resolve({ ok: true, value: { windows: [{ kind: 'session', usedPercent: 100 }], credits: { balance: '12' } } });
      await nextTick();
      dockPill(render()).props.onClick();
      const text = nodes(render()).flatMap(n => n.children.filter(c => typeof c === 'string')).join(' ');
      assert.match(text, creditsBlocked ? /未允许使用额外 credits/ : /将消耗这些 credits/);
      if (creditsBlocked) assert.doesNotMatch(text, /将消耗这些 credits/);
    } finally { stop(); f.unload(); }
  }
});

test('stock owner probe: unrelated failures and non-loopback 405 never expose local controls', async () => {
  for (const [message, isLoopback] of [[missingStockRoute, false], ['HTTP 405', true], ['network failure', true],
    ...[401, 403, 500].map(status => [missingStockRoute.replace('405', status), true])]) {
    const f = activate('en', 0, { isLoopback, stockStatus() { throw new Error(message); } });
    f.models.set('one', codexSelection()); await nextTick();
    assert.equal(f.dock('one'), null); assert.equal(f.speed('one'), null);
    await assert.rejects(f.command.ui.options({ sessionId: 'one' }));
    assert.equal(f.calls.length, 0); f.unload();
  }
});

test('stock owner probe: a 405 cannot reclassify a known remote session as local', async () => {
  let connected = true;
  const f = activate('en', 0, { stockStatus() {
    if (connected) return { ok: true, value: { mode: 'remote', connectedTargetDeviceId: 'B' } };
    throw new Error(missingStockRoute);
  } });
  f.models.set('one', codexSelection()); await nextTick();
  connected = false;
  for (const reset of f.events.get('connection/reset')) reset();
  await nextTick();
  assert.equal(f.dock('one').type.name, 'RemoteQuotaDock'); assert.equal(f.speed('one'), null);
  await assert.rejects(f.command.ui.options({ sessionId: 'one' }));
  assert.equal(f.calls.length, 0); f.unload();
});

test('stock owner probe: service takeover, unknown owner and unload cannot fall back through a stale 405', async () => {
  const pending = Promise.withResolvers();
  const f = activate('en', 0, { stockStatus: () => pending.promise });
  f.models.set('one', codexSelection());
  const detach = f.attachRemote({ ownerOf: id => id === 'one' ? { isRemote: true, hostId: 'B' } : undefined, subscribe: () => () => {} });
  pending.reject(new Error(missingStockRoute)); await nextTick();
  assert.equal(f.dock('one').type.name, 'RemoteQuotaDock');
  f.models.set('unknown', codexSelection());
  assert.equal(f.dock('unknown'), null); assert.equal(f.speed('unknown'), null);
  detach(); await nextTick();
  assert.equal(f.stockCalls.length, 2);
  assert.equal(f.dock('one'), null); assert.equal(f.speed('one'), null);
  await assert.rejects(f.command.ui.options({ sessionId: 'one' }));
  assert.equal(f.calls.length, 0); f.unload();
});

test('stock owner probe: no speed until confirmed, HTTP 404 enables local, remote switch blocks stale /fast', async () => {
  let remote = false;
  const f = activate('en', 0, { stockStatus() {
    if (!remote) throw new Error('HTTP 404');
    return { ok: true, value: { mode: 'remote', target: { deviceId: 'B' } } };
  } });
  const session = { sessionId: 'one' };
  for (const id of ['one', 'two', 'dsh-peer:test']) f.models.set(id, codexSelection());
  assert.equal(f.speed('one'), null);
  await nextTick();
  assert.equal(f.speed('dsh-peer:test'), null);
  assert.notEqual(f.speed('one').props.key, f.speed('two').props.key);
  const render = () => f.renderBadge(f.speed('one'));
  render(); const stop = f.mount();
  f.calls[0].resolve(speedResponse()); await nextTick();
  const choose = f.command.ui;
  const list = choose.options(session);
  f.calls.at(-1).resolve(speedResponse());
  const options = await list;
  assert.deepEqual(Array.from(options, option => option.id), ['standard', 'fast', 'ultrafast']);
  const save = choose.onSelect(options[2], session);
  assert.deepEqual({ ...f.calls.at(-1).args[2] }, { sessionId: 'one', model: 'sol', tier: 'ultrafast' });
  f.calls.at(-1).resolve({ ok: true }); await save;
  assert.equal(f.calls.length, 4);
  f.calls.at(-1).resolve(speedResponse('ultrafast')); await nextTick();
  assert.match(speedLabel(render()), /Ultrafast/);
  const executed = id => { for (const fn of f.events.get('command/executed')) fn(id, 'speed', { kind: 'success' }); };
  executed('two'); assert.equal(f.calls.length, 4);
  executed('one'); assert.equal(f.calls.length, 5);
  f.models.set('one', codexSelection('other'));
  await assert.rejects(choose.onSelect(options[0], session));
  f.models.set('one', codexSelection());
  const reset = () => { for (const fn of f.events.get('connection/reset')) fn(); };
  remote = true; reset(); assert.equal(render(), null); await nextTick();
  assert.equal(f.speed('one'), null);
  await assert.rejects(choose.options(session));
  await assert.rejects(choose.onSelect(options[0], session));
  assert.equal(f.calls.length, 5);
  remote = false; reset(); await nextTick(); render();
  assert.equal(f.calls.length, 6, 'local speed resumes after leaving Remote');
  await assert.rejects(choose.onSelect(options[0], session), 'a previous Host generation cannot write');
  assert.equal(authCalls(f, 'setSpeed').length, 1);
  stop(); f.unload();
});

test('legacy selection is session-local; account replacement invalidates previous status and hidden usage polls', async () => {
  const f = activate('en', 0, { intervals: true });
  f.models.set('one', codexSelection()); f.models.set('two', selected('deepseek'));
  const render = () => f.renderBadge(f.dock('one'));
  const key = f.dock('one').props.key;
  render(); const stop = f.mount();
  const status = f.calls[0];
  assert.equal(f.dock('two').props.legacySelection[0], undefined);
  f.models.set('one', selected('deepseek')); render();
  assert.equal(f.dock('one').props.legacySelection[0].provider, 'codex');
  assert.equal(f.calls.length, 1, 'model changes do not reread accounts');
  for (const fn of f.adapterUpdates) { fn(); fn(); }
  await nextTick();
  assert.notEqual(f.dock('one').props.key, key);
  assert.equal(f.dock('one').props.legacySelection[0], undefined);
  stop();
  status.resolve({ ok: true, value: { providers: { codex: { accounts: [{ key: 'old' }] } } } }); await nextTick();
  assert.equal(authCalls(f, 'usage').length, 0);
  f.setVisibility('hidden'); render(); const unmount = f.mount(); f.advance(31 * minute);
  assert.equal(f.calls.length, 1);
  f.setVisibility('visible'); render(); assert.equal(f.calls.length, 2);
  f.calls[1].resolve(emptyAccounts); await nextTick();
  unmount(); f.unload(); assert.equal(f.timers.size, 0);
});
const quotaFixture = (weekly = 63, fetchedAt = localTime(22, 13, 40, 9), resetAt = localTime(22, 17, 20)) => ({ ok: true, value: {
  windows: [
    { group: 'Claude and GPT models', label: 'Weekly Limit', remainingPercent: 12, resetAt: localTime(28, 15, 50) },
    { group: 'Gemini Models', label: 'Weekly Limit Remaining', remainingPercent: weekly, resetAt: localTime(28, 15, 50) },
    { group: 'Gemini Models', label: 'Five Hour Limit Remaining', remainingPercent: 55, resetAt },
  ],
  credits: { remaining: 0 }, fetchedAt,
} });

test('the single dock entry swaps out the original badge only for Antigravity; unavailable saved route is hidden', () => {
  const f = activate('zh');
  assert.equal(f.slots.filter(entry => entry.name === 'conversation.composer.dock').length, 1);
  f.models.set('s', { current: null, status: 'loading' });
  assert.equal(f.dock('s'), null);
  for (const provider of ['codex', 'claude', 'grok', 'copilot', 'deepseek']) {
    f.models.set('s', selected(provider));
    const entry = f.dock('s');
    assert.equal(entry.type.name, 'SubscriptionUsageBadge');
    assert.equal(entry.props.selection.provider, provider);
  }
  f.models.set('s', { ...selected('codex'), pending: { provider: 'antigravity' } });
  assert.equal(f.dock('s').type.name, 'SubscriptionUsageBadge');
  f.models.set('s', selected('antigravity', false));
  assert.equal(f.dock('s'), null);
  f.models.set('s', selected('codex'));
  const remembered = selected('codex').current;
  f.dock('s').props.legacySelection[1](remembered);
  f.models.set('s', selected());
  assert.equal(f.dock('s').type.name, 'AgyUsageBadge');
  assert.equal(f.dock('s').props.key, 's');
  f.models.set('s', selected('deepseek'));
  assert.equal(f.dock('s').props.legacySelection[0], remembered);
  assert.equal(f.calls.length, 0);
});

test('Antigravity loads on mount, reuses fresh cache, and refreshes when opened after expiry', async t => {
  const f = activate('zh', Date.parse(localTime(22, 13, 40, 9)));
  f.models.set('one', selected());
  f.models.set('two', selected());
  const render = id => f.renderBadge(f.dock(id ?? 'one'));
  let tree = render();
  assert.equal(dockDialog(tree), undefined);
  assert.equal(quotaCalls(f).length, 0, 'render itself has no side effects');
  const unmount = f.mount();
  t.after(unmount);
  await nextTick();
  await resolveDockStatus(f);
  assert.equal(quotaCalls(f).length, 1, 'visible and ready mount automatically loads quota');
  tree = render();
  assert.match(dockPill(tree).props['aria-label'], /正在查询额度/);
  const open = dockPill(tree).props.onClick;
  open(); open();
  assert.equal(quotaCalls(f).length, 1, 'opening the badge coalesces the quota request');
  tree = render();
  assert.equal(dockRefresh(tree).props['aria-disabled'], true);
  assert.ok(nodes(tree).some(n => n.props?.role === 'status' && n.children.includes('正在查询额度…')));
  quotaCalls(f)[0].resolve(quotaFixture());
  await nextTick();
  tree = render();
  assert.match(dockPill(tree).props['aria-label'], /5h 剩 55% · 每周剩 63% · 剩余 credits: 0/);
  assert.deepEqual(nodes(tree).filter(n => n.props?.role === 'group').map(n => n.props['aria-label']), ['Gemini 模型', 'Claude / GPT 模型']);
  assert.ok(nodes(dockDialog(tree)).some(n => n.children.includes('获取时间：2026/11/22 13:40:09')));
  assert.ok(nodes(dockDialog(tree)).some(n => n.children.includes('今天 17:20 重置')));
  assert.equal(dockRefresh(tree).props['aria-disabled'], false);
  f.docEvents.get('keydown')({ key: 'Escape' });
  assert.equal(dockDialog(render()), undefined);
  assert.equal(f.docEvents.size, 0);
  assert.equal(f.visibility.size, 2, 'composer and Antigravity each have a foreground watcher');
  unmount();
  assert.equal(f.docEvents.size, 0);
  assert.equal(f.visibility.size, 1, 'only the shared composer watcher remains');
  assert.equal(f.timers.size, 0);
  f.advance(5 * minute - 1);
  render('two');
  t.after(f.mount());
  dockPill(render('two')).props.onClick();
  tree = render('two');
  assert.equal(quotaCalls(f).length, 1, 'reopening via another session reads cache');
  assert.match(dockPill(tree).props['aria-label'], /每周剩 63%/);
  f.docEvents.get('pointerdown')({ target: {} });
  assert.equal(dockDialog(render('two')), undefined);
  f.advance(2);
  dockPill(render('two')).props.onClick();
  assert.equal(quotaCalls(f).length, 2, 'opening after five minutes silently refreshes');
  assert.match(dockPill(render('two')).props['aria-label'], /每周剩 63%/, 'keeps the previous result during refresh');
  quotaCalls(f)[1].resolve(quotaFixture(72, new Date(f.now()).toISOString()));
  await nextTick();
  assert.match(dockPill(render('two')).props['aria-label'], /每周剩 72%/);
});

test('failed automatic checks cool down, manual refresh can retry, and remote sessions hide local quota', async t => {
  const f = activate('zh', Date.parse(localTime(22, 13, 40, 9)));
  f.models.set('one', selected());
  const render = () => f.renderBadge(f.dock('one'));
  render();
  t.after(f.mount());
  await resolveDockStatus(f);
  dockPill(render()).props.onClick();
  quotaCalls(f)[0].resolve({ ok: false });
  await nextTick();
  assert.ok(nodes(render()).some(n => n.children.includes('暂时查不到 Google 额度，请检查官方 CLI 登录和网络代理后重试。')));
  dockPill(render()).props.onClick();
  dockPill(render()).props.onClick();
  f.advance(minute - 1);
  assert.equal(quotaCalls(f).length, 1, 'reopening during cooldown does not retry');
  f.advance(1);
  assert.equal(quotaCalls(f).length, 2, 'the visible dock retries at the end of the cooldown');
  quotaCalls(f)[1].resolve({ ok: false });
  await nextTick();
  dockRefresh(render()).props.onClick();
  assert.equal(quotaCalls(f).length, 3, 'manual refresh bypasses cooldown');
  quotaCalls(f)[2].resolve(quotaFixture(63, new Date(f.now()).toISOString()));
  await nextTick();
  f.advance(minute);
  assert.equal(quotaCalls(f).length, 3, 'success returns to the ordinary refresh cadence');
  f.models.set('dsh-peer:["host-1","session","s1"]', selected());
  assert.equal(f.dock('dsh-peer:["host-1","session","s1"]'), null);
  f.models.set('dsh-peer:["host-1","session","s1"]', selected('codex'));
  assert.equal(f.dock('dsh-peer:["host-1","session","s1"]'), null);
});

const peer = (id, host = 'laptop') => `dsh-peer:${JSON.stringify([host, 'session', id])}`;
const remoteFixture = ({ used = 25, google = true, refreshing = false } = {}) => ({
  schemaVersion: 1, generatedAt: localTime(22, 13, 44), refreshing,
  antigravity: { status: google ? 'ok' : 'unavailable', busy: refreshing, failed: false, quota: google ? {
    fetchedAt: localTime(22, 13, 42), credits: { remaining: 128 }, windows: [
      { group: 'Gemini', label: '5-hour limit', remainingPercent: 80, resetAt: localTime(22, 17, 20) },
      { group: 'Gemini', label: 'Weekly limit', remainingPercent: 63, resetAt: localTime(28, 15, 50) },
    ],
  } : null },
  subscriptions: { busy: refreshing, providers: ['codex', 'claude', 'grok', 'copilot'].map(provider => ({
    provider, accounts: Array.from({ length: provider === 'claude' ? 2 : 1 }, (_, i) => ({
      id: `account-${i + 1}`, label: 'fixture hidden alias@example.invalid', isDefault: i === 0, plan: 'pro',
      status: provider === 'copilot' ? 'unsupported' : 'ok', loadFailed: false, stale: false, refreshFailed: false,
      fetchedAt: Date.parse(localTime(22, 13, 42)), retryAt: null,
      windows: provider === 'copilot' ? [] : [{ kind: 'session', scope: '', usedPercent: used, resetsAt: null, durationMs: 18e6 }],
    })),
  })) },
});
const nodeText = tree => typeof tree === 'string' ? tree : Array.isArray(tree) ? tree.map(nodeText).join(' ') : nodeText(tree?.children ?? []);

function remoteDockFixture(lang, stockStatus) {
  const f = activate(lang, Date.parse(localTime(22, 13, 41)), { stockStatus });
  const requests = [], subscribers = new Set();
  let name = 'LAPTOP-7OI4OIO0';
  const service = {
    ownerOf(id) {
      const hostId = id.startsWith('dsh-peer:') ? JSON.parse(id.slice(9))[0] : id.startsWith('raw') ? 'laptop' : 'local';
      return { hostId, isRemote: hostId !== 'local', hostName: hostId === 'laptop' ? name : 'OTHER-PC' };
    },
    subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); },
  };
  const issue = (action, id, signal, options) => {
    const { hostId } = service.ownerOf(id);
    const pending = Promise.withResolvers();
    requests.push({ action, id, signal, options, resolve(snapshot, hostName) { pending.resolve({ ok: true, hostId, hostName, isRemote: true, snapshot }); },
      fail(reason, port, hostName) { pending.resolve({ ok: false, hostId, hostName, isRemote: true, reason, port, message: 'private failure stack' }); } });
    return pending.promise;
  };
  service.read = (id, signal) => issue('read', id, signal);
  service.refresh = (id, options, signal) => issue('refresh', id, signal, options);
  const detach = f.attachRemote(service);
  return { ...f, requests, latest: () => requests.at(-1), detach, rename(value) { name = value; for (const fn of subscribers) fn(); } };
}

test('remote Gemini uses the owning Host, quota windows, G1 credits and manual refresh, never local RPC', async t => {
  const f = remoteDockFixture('zh');
  const id = peer('s1');
  f.models.set(id, selected('antigravity', false));
  const render = () => f.renderBadge(f.dock(id));
  assert.ok(dockPill(render()), 'remote Antigravity does not depend on local routability');
  t.after(f.mount());
  assert.equal(f.latest().action, 'read');
  f.latest().resolve(remoteFixture(), 'REMOTE-WORKSTATION');
  await nextTick();
  assert.match(dockPill(render()).props['aria-label'], /5h 剩 80% · 每周剩 63% · 剩余 credits: 128/);
  dockPill(render()).props.onClick();
  assert.match(nodeText(dockDialog(render())), /归属主机：REMOTE-WORKSTATION/);
  assert.match(nodeText(dockDialog(render())), /获取时间：2026\/11\/22 13:42:00/);
  dockRefresh(render()).props.onClick();
  assert.equal(f.latest().action, 'refresh');
  assert.deepEqual({ ...f.latest().options }, { scope: 'antigravity' });
  f.latest().resolve(remoteFixture({ refreshing: true }));
  await nextTick();
  f.advance(1500);
  assert.equal(f.latest().action, 'read');
  f.latest().fail('port-not-allowed', 48620, 'RENAMED-HOST');
  await nextTick();
  const dialog = dockDialog(render());
  assert.match(nodeText(dialog), /端口 48620 加入 loopback\.ports/);
  assert.match(nodeText(dialog), /归属主机：RENAMED-HOST/);
  assert.equal(nodes(dialog).filter(node => node.props?.role === 'status').length, 1);
  assert.doesNotMatch(nodeText(dialog), /private failure stack/);
  assert.match(dockPill(render()).props['aria-label'], /63%.*上次结果/);
  const count = f.requests.length;
  dockPill(render()).props.onClick();
  dockPill(render()).props.onClick();
  assert.equal(f.requests.length, count + 1, 'reopening after a failure rechecks the configured port');
  assert.equal(f.latest().action, 'read');
  assert.deepEqual(f.calls, []);
});

test('remote Antigravity Claude uses the Google quota snapshot, not a Claude subscription or local RPC', async t => {
  const f = remoteDockFixture('en');
  const id = peer('claude');
  f.models.set(id, { current: { provider: 'antigravity', model: 'claude-sonnet-5-5' }, routable: false });
  const render = () => f.renderBadge(f.dock(id));
  render();
  t.after(f.mount());
  assert.equal(f.latest().id, id);
  const snapshot = remoteFixture();
  snapshot.antigravity.quota.windows.push({ group: 'Claude and GPT models', label: 'Weekly limit', remainingPercent: 100, resetAt: null });
  f.latest().resolve(snapshot, 'REMOTE-WORKSTATION');
  await nextTick();
  dockPill(render()).props.onClick();
  const dialog = dockDialog(render());
  assert.match(nodeText(dialog), /Session host: REMOTE-WORKSTATION/);
  assert.ok(nodes(dialog).some(row => row.props?.['aria-label'] === 'Claude / GPT models'
    && nodes(row).some(child => child.props?.['aria-valuenow'] === 100)
    && nodeText(row).includes('Reset time unknown')));
  assert.doesNotMatch(nodeText(dialog), /NaN|Invalid Date/);
  dockRefresh(render()).props.onClick();
  assert.deepEqual({ ...f.latest().options }, { scope: 'antigravity' });
  assert.deepEqual(f.calls, []);
});

test('remote subscription badges keep recent/hidden and used/remaining modes, including Copilot unsupported', async t => {
  for (const provider of ['codex', 'claude', 'grok', 'copilot']) {
    const f = remoteDockFixture('en');
    const id = 'raw-' + provider;
    f.models.set(id, selected(provider));
    const render = () => f.renderBadge(f.dock(id));
    render();
    const unmount = f.mount();
    t.after(unmount);
    f.latest().resolve(remoteFixture());
    await nextTick();
    const names = { codex: 'Codex', claude: 'Claude', grok: 'Grok', copilot: 'Copilot' };
    assert.match(dockPill(render()).props['aria-label'], new RegExp(names[provider]));
    dockPill(render()).props.onClick();
    assert.match(nodeText(dockDialog(render())), /Session host: LAPTOP-7OI4OIO0/);
    assert.match(nodeText(dockDialog(render())), /Account 1.*Account 2/);
    assert.doesNotMatch(nodeText(dockDialog(render())), /fixture hidden alias/);
    assert.match(nodeText(dockDialog(render())), /25% used/i);
    f.setQuotaMode('remaining');
    assert.match(nodeText(dockDialog(render())), /75% left|75% remaining/i);
    if (provider === 'copilot') assert.match(dockPill(render()).props['aria-label'], /not supported|not available|unavailable/i);
    dockRefresh(render()).props.onClick();
    assert.deepEqual({ ...f.latest().options }, { scope: 'subscriptions' });
    f.latest().fail('host-offline');
    await nextTick();
    assert.match(nodeText(dockDialog(render())), /remote host is offline/);
    assert.match(nodeText(dockDialog(render())), /75% left|75% remaining/i);
    f.models.set(id, selected('deepseek'));
    assert.match(dockPill(render()).props['aria-label'], new RegExp(names[provider]), 'recent provider remains visible');
    f.setBadgeMode('hidden');
    assert.equal(dockPill(render()), undefined);
    assert.deepEqual(f.calls, []);
    unmount();
  }
});

test('stock global Remote is fail-closed until confirmed; fast 404 restores the unchanged local dock', async () => {
  let status = { ok: true, value: { mode: 'remote', target: { deviceId: 'laptop', name: 'PC' } } };
  const f = activate('en', Date.now(), { stockStatus() { if (status) return status; throw new Error('HTTP 404'); } });
  const id = 'native-without-prefix';
  f.models.set(id, selected('codex'));
  assert.equal(f.dock(id), null);
  await nextTick();
  assert.equal(f.dock(id).type.name, 'RemoteQuotaDock');
  assert.equal(f.dock(id).props.service, undefined);
  assert.deepEqual(f.calls, []);
  status = undefined;
  for (const handler of f.events.get('connection/reset')) handler();
  await nextTick();
  assert.equal(f.dock(id).type.name, 'SubscriptionUsageBadge');
  assert.equal(f.dock(peer('s1')), null);
});

test('visible dock refreshes every ten minutes and pauses when hidden or switched away', async () => {
  const f = activate('zh', Date.parse(localTime(22, 13, 40, 9)));
  f.models.set('one', selected());
  const render = () => f.renderBadge(f.dock('one'));
  const resolveLatest = async () => {
    quotaCalls(f).at(-1).resolve(quotaFixture(63, new Date(f.now()).toISOString()));
    await nextTick();
  };
  f.setVisibility('hidden');
  render();
  const unmount = f.mount();
  assert.equal(statusCalls(f).length, 0);
  f.setVisibility('visible');
  await resolveDockStatus(f);
  assert.equal(quotaCalls(f).length, 1);
  await resolveLatest();
  f.advance(10 * minute - 1);
  assert.equal(quotaCalls(f).length, 1);
  f.advance(1);
  assert.equal(quotaCalls(f).length, 2);
  f.setVisibility('hidden');
  await resolveLatest();
  assert.equal(f.timers.size, 0, 'an in-flight result cannot reschedule the hidden page');
  f.modelsUpdated('antigravity');
  assert.equal(statusCalls(f).length, 1, 'hidden page unsubscribes from model updates');
  f.advance(11 * minute);
  assert.equal(quotaCalls(f).length, 2);
  f.setVisibility('visible');
  await resolveDockStatus(f);
  assert.equal(quotaCalls(f).length, 3, 'returning to the foreground catches up');
  await resolveLatest();
  f.setBadgeMode('hidden');
  assert.equal(render(), null);
  assert.equal(f.timers.size, 0);
  assert.equal(f.docEvents.size, 0);
  f.advance(11 * minute);
  f.modelsUpdated('antigravity');
  assert.equal(statusCalls(f).length, 2);
  f.setBadgeMode('recent');
  render();
  await resolveDockStatus(f);
  assert.equal(quotaCalls(f).length, 4);
  f.models.set('one', selected('codex'));
  assert.equal(f.dock('one').type.name, 'SubscriptionUsageBadge');
  unmount();
  await resolveLatest();
  assert.equal(f.timers.size, 0, 'a late response cannot restart an unmounted timer');
  assert.equal(f.docEvents.size, 0);
});

test('the dock catches each reset once, including one crossed in the background', async t => {
  const f = activate('zh', Date.parse(localTime(22, 13, 40, 9)));
  f.models.set('one', selected());
  const render = () => f.renderBadge(f.dock('one'));
  render();
  t.after(f.mount());
  await resolveDockStatus(f);
  const firstReset = new Date(f.now() + 2 * minute).toISOString();
  const resolveLatest = async resetAt => {
    quotaCalls(f).at(-1).resolve(quotaFixture(63, new Date(f.now()).toISOString(), resetAt));
    await nextTick();
  };
  await resolveLatest(firstReset);
  f.advance(2 * minute - 1);
  assert.equal(quotaCalls(f).length, 1);
  f.advance(1);
  assert.equal(quotaCalls(f).length, 2, 'refreshes at reset without waiting ten minutes');
  await resolveLatest(firstReset);
  f.advance(5 * minute - 1);
  dockPill(render()).props.onClick();
  assert.equal(quotaCalls(f).length, 2, 'a past reset in a new sample does not invalidate the cache');
  f.advance(5 * minute + 1);
  assert.equal(quotaCalls(f).length, 3);
  await resolveLatest(new Date(f.now() + minute).toISOString());
  f.setVisibility('hidden');
  f.advance(minute);
  assert.equal(quotaCalls(f).length, 3);
  f.setVisibility('visible');
  await resolveDockStatus(f);
  assert.equal(quotaCalls(f).length, 4, 'a reset invalidates a still-young sample on return');
});

test('a routable saved Google model starts watching only while actual status is ready', async t => {
  const f = activate('zh');
  f.models.set('one', selected());
  f.renderBadge(f.dock('one'));
  t.after(f.mount());
  await resolveDockStatus(f, 'signed-out');
  for (const status of ['missing-cli', 'unavailable']) {
    f.modelsUpdated('antigravity');
    await resolveDockStatus(f, status);
    f.advance(11 * minute);
    assert.equal(quotaCalls(f).length, 0);
    assert.equal(f.timers.size, 0);
  }
  f.modelsUpdated('antigravity');
  await resolveDockStatus(f);
  quotaCalls(f)[0].resolve(quotaFixture(63, new Date(f.now()).toISOString()));
  await nextTick();
  assert.equal(f.timers.size, 1);
  f.modelsUpdated('antigravity');
  assert.equal(f.timers.size, 0, 'status changes suspend the existing timer before rechecking');
  await resolveDockStatus(f, 'unavailable');
  f.advance(11 * minute);
  assert.equal(quotaCalls(f).length, 1, 'retained model IDs do not keep querying while unavailable');
});

test('settings and dock share quota, one in-flight refresh, and reset invalidates stale replies', async t => {
  const f = activate('zh', Date.parse(localTime(22, 13, 40, 9)));
  f.models.set('one', selected());
  f.render();
  t.after(f.mount());
  await nextTick();
  agyCalls(f)[0].resolve(available('ready'));
  await nextTick();
  const page = () => nodes(f.render());
  const dock = () => f.renderBadge(f.dock('one'));
  page().find(n => n.props?.id?.endsWith('-manage')).props.onClick();
  assert.equal(quotaCalls(f).length, 0, 'the toggle only changes expansion');
  page();
  assert.equal(quotaCalls(f).length, 1, 'expanding Manage automatically starts a query');
  dock();
  t.after(f.mount());
  await resolveDockStatus(f);
  dockPill(dock()).props.onClick();
  assert.equal(quotaCalls(f).length, 1, 'settings and composer join the same request');
  quotaCalls(f)[0].resolve(quotaFixture());
  await nextTick();
  assert.match(dockPill(dock()).props['aria-label'], /每周剩 63%/);
  assert.ok(page().some(n => n.type === 'button' && n.children.includes('刷新额度')));
  dockRefresh(dock()).props.onClick();
  assert.equal(quotaCalls(f).length, 2);
  assert.ok(page().some(n => n.props?.['aria-valuenow'] === 63));
  quotaCalls(f)[1].reject(new Error('fixture network failure'));
  await nextTick();
  assert.ok(nodes(dock()).some(n => n.children.includes('刷新失败，下面是上次查到的额度。')));
  assert.ok(page().some(n => n.children.includes('刷新失败，下面是上次查到的额度。')));
  dockRefresh(dock()).props.onClick();
  quotaCalls(f)[2].resolve(quotaFixture(72));
  await nextTick();
  assert.ok(page().some(n => n.props?.['aria-valuenow'] === 72));
  assert.match(dockPill(dock()).props['aria-label'], /每周剩 72%/);
  dockRefresh(dock()).props.onClick();
  for (const reset of f.events.get('connection/reset')) reset();
  assert.equal(quotaCalls(f)[3].args[3].aborted, true);
  quotaCalls(f)[3].resolve(quotaFixture(99));
  await nextTick();
  assert.match(dockPill(dock()).props['aria-label'], /点击查看用量/);
  assert.equal(page().some(n => n.props?.role === 'progressbar'), false);
  assert.equal(quotaCalls(f).length, 4, 'clearing the connection aborts and ignores the old result');
});

test('the shipped Client merges Google Antigravity into the single native Models footer and retains chat add-ons', () => {
  const { slots, locales } = activate();
  assert.deepEqual(slots.filter(entry => entry.name === footer).map(({ id, order }) => ({ id, order })), [
    { id: accountsSlot, order: 10 },
  ], 'no separate order-20 Google Antigravity card exists');
  assert.ok(slots.some(({ name, id }) => name === 'conversation.composer.dock' && id === 'subscription-usage'));
  assert.ok(slots.some(({ name, id }) => name === 'conversation.input.right' && id === 'codex-speed'));
  assert.doesNotMatch(source, /dangerouslySetInnerHTML|window\.open\([^\n]*antigravity|accounts\.google\.com|useStandaloneAgyComposer/);
  const copy = locales.get(endpoint);
  assert.deepEqual(Object.keys(copy.zh).sort(), Object.keys(copy.en).sort());
  assert.equal(copy.zh.title, 'Google Antigravity');
  assert.equal(copy.en.title, 'Google Antigravity');
  assert.match(copy.zh.ready, /聊天模型菜单/);
  assert.match(copy.zh['signed-out'], /官方 Antigravity CLI/);
  assert.equal(copy.zh.login, '登录');
  assert.equal(copy.zh.logout, '退出登录');
  assert.equal(copy.zh.refreshQuota, '刷新额度');
  assert.equal(copy.en.refreshQuota, 'Refresh quota');
  for (const dictionary of [copy.zh, copy.en]) assert.equal(Object.hasOwn(dictionary, 'permissionHint'), false);
});

test('Google Antigravity appears in outer connected list when ready and inside Add card when not ready', async () => {
  const f = activate();
  let view = f.render();
  assert.equal(agyCalls(f).length, 0);
  // Initially not ready: Add button is visible, no connected row for antigravity yet.
  assert.ok(nodes(view).some(n => n.type === 'button' && n.props?.className === 'dsh-enhanced-subscription-add-trigger'));
  assert.equal(nodes(view).some(n => n.props?.['data-subscription-provider'] === 'antigravity'), false);

  const unmount = f.mount();
  await nextTick();
  const statusCall = agyCalls(f)[0];
  assert.ok(statusCall, 'mount queries Google Antigravity status');
  const [channel, method, request, signal] = statusCall.args;
  assert.equal(channel, '/api');
  assert.equal(method, endpoint);
  assert.equal(JSON.stringify(request), '{"action":"status"}');

  statusCall.resolve(available('unavailable'));
  await nextTick();
  f.modelsUpdated('codex');
  await nextTick();
  assert.equal(agyCalls(f).length, 1);
  f.modelsUpdated('antigravity');
  await nextTick();
  const recovered = agyCalls(f).at(-1);
  assert.notEqual(recovered, statusCall);
  assert.equal(recovered.args[2].action, 'status');
  recovered.resolve(available('ready'));
  await nextTick();
  view = f.render();
  const connectedRow = nodes(view).find(n => n.props?.['data-subscription-provider'] === 'antigravity');
  assert.ok(connectedRow, 'ready Google Antigravity renders in outer connected list');
  const statusPill = nodes(connectedRow).find(n => n.props?.className === 'dsh-enhanced-subscription-state');
  assert.equal(statusPill.props['data-state'], 'connected');
  assert.ok(statusPill.children.includes('readyShort'));

  // Clicking Manage expands the inline details + Recheck + Logout buttons.
  const manageBtn = nodes(connectedRow).find(n => n.type === 'button' && n.props?.id?.endsWith('-manage'));
  manageBtn.props.onClick();
  view = f.render();
  const expandedRow = nodes(view).find(n => n.props?.['data-subscription-provider'] === 'antigravity');
  const body = nodes(expandedRow).find(n => n.props?.className === 'dsh-enhanced-subscription-body');
  assert.ok(body);
  const panel = nodes(body).find(n => n.props?.className === 'dsh-agy-panel');
  assert.deepEqual(Array.from(panel.children, child => child.props.className), ['dsh-agy-hero', 'dsh-agy-card', 'dsh-agy-card dsh-agy-switches']);
  assert.ok(nodes(panel.children[1]).some(n => n.props?.className === 'dsh-agy-card-title' && n.children.includes('quotaSectionTitle')));
  assert.equal(nodes(panel.children[2]).filter(n => n.type === 'input' && n.props?.role === 'switch' && n.props?.className === 'dsh-agy-switch').length, 2);
  assert.match(source, /\.dsh-agy-switch:checked::after\s*\{\s*transform: translateX\(14px\)/);
  assert.equal(nodes(body).some(n => n.type === 'p' && n.children.includes('permissionHint')), false);
  assert.ok(nodes(body).some(n => n.type === 'button' && n.children.includes('retry')));
  const logoutBtn = nodes(body).find(n => n.type === 'button' && n.children.includes('logout'));
  assert.ok(logoutBtn, 'connected Google Antigravity exposes official Logout button');

  // Clicking Logout issues { action: "logout" } and transitions back to signed-out.
  logoutBtn.props.onClick();
  await nextTick();
  const logoutCall = agyCalls(f).at(-1);
  assert.equal(JSON.stringify(logoutCall.args[2]), '{"action":"logout"}');
  logoutCall.resolve(available('signed-out'));
  await nextTick();
  view = f.render();
  assert.equal(nodes(view).some(n => n.props?.['data-subscription-provider'] === 'antigravity'), false, 'signed-out row moves out of connected list');

  unmount();
  assert.equal(signal.aborted, true);
});

for (const kind of ['schedule', 'goal']) test(`Google Manage exposes an independent ${kind} switch through settings RPC`, async t => {
  const f = activate();
  f.render();
  t.after(f.mount());
  await nextTick();
  agyCalls(f)[0].resolve(available('ready'));
  await nextTick();
  nodes(f.render()).find(n => n.props?.id?.endsWith('-manage')).props.onClick();
  const getSwitch = () => nodes(f.render()).find(n => n.props?.role === 'switch' && n.props['aria-describedby'].endsWith(`-${kind}-hint`));
  assert.equal(getSwitch().props.disabled, true);
  const load = agyCalls(f).find(call => call.args[2].action === `${kind}-status`);
  assert.ok(load);
  load.resolve({ ok: true, value: { enabled: true } });
  await nextTick();
  assert.equal(getSwitch().props.checked, true);
  getSwitch().props.onChange({ currentTarget: { checked: false } });
  const save = agyCalls(f).at(-1);
  assert.equal(JSON.stringify(save.args[2]), JSON.stringify({ action: `set-${kind}`, enabled: false }));
  save.resolve({ ok: true, value: { enabled: false } });
  await nextTick();
  assert.equal(getSwitch().props.checked, false);
});

test('connected Manage auto-checks on expand, caches for five minutes, and supports manual refresh', async t => {
  const f = activate(undefined, Date.parse(localTime(22, 13, 40, 9)));
  f.render();
  t.after(f.mount());
  await nextTick();
  agyCalls(f)[0].resolve(available('ready'));
  await nextTick();
  const row = () => nodes(f.render()).find(n => n.props?.['data-subscription-provider'] === 'antigravity');
  const button = (tree, label) => nodes(tree).find(n => n.type === 'button' && n.children.includes(label));
  const feedback = (tree, role, key) => nodes(tree).some(n => n.type === 'p' && n.props.role === role && n.children.includes(key));
  const toggleManage = () => nodes(row()).find(n => n.props?.id?.endsWith('-manage')).props.onClick();
  assert.equal(button(row(), 'refreshQuota'), undefined);
  assert.equal(quotaCalls(f).length, 0, 'the collapsed card does not query quota');
  toggleManage();
  row();
  assert.equal(quotaCalls(f).length, 1);
  assert.equal(JSON.stringify(agyCalls(f)[1].args.slice(0, 3)), JSON.stringify(['/api', endpoint, { action: 'quota' }]));
  const pending = button(row(), 'refreshQuota');
  assert.equal(pending.props['aria-disabled'], true);
  assert.ok(feedback(row(), 'status', 'openingQuota'));
  assert.ok(nodes(row()).some(n => n.props?.id?.endsWith('-manage')), 'query leaves the disclosure available');
  agyCalls(f)[1].resolve({ ok: true, value: {
    windows: [{ group: 'Gemini', label: 'Weekly', remainingPercent: 63, resetAt: '2026-11-28T15:02:14Z' }],
    credits: { remaining: 0, upgradeUrl: 'https://antigravity.google/g1-upgrade' }, fetchedAt: new Date(f.now()).toISOString(),
  } });
  await nextTick();
  let view = row();
  assert.ok(nodes(view).some(n => n.props?.role === 'progressbar' && n.props['aria-valuenow'] === 63));
  assert.ok(feedback(view, 'status', 'quotaUpdated'));
  assert.ok(nodes(view).some(n => n.type === 'small' && n.children.includes('quotaCredits') && n.children.includes(0)));
  assert.ok(nodes(view).some(n => n.props?.['data-state'] === 'connected' && n.children.includes('readyShort')));
  assert.equal(agyCalls(f).filter(call => !['schedule-status', 'goal-status'].includes(call.args[2].action)).length, 2, 'quota does not recheck connection status');
  toggleManage(); row();
  f.advance(5 * minute - 1);
  toggleManage(); row();
  assert.equal(quotaCalls(f).length, 1, 'fresh cache is reused');
  toggleManage(); row();
  f.advance(1);
  toggleManage(); row();
  assert.equal(quotaCalls(f).length, 2, 'expired cache triggers a new check');
  quotaCalls(f)[1].resolve(quotaFixture(63, new Date(f.now()).toISOString()));
  await nextTick();

  button(row(), 'refreshQuota').props.onClick();
  const refreshing = row();
  assert.ok(feedback(refreshing, 'status', 'openingQuota'));
  assert.ok(nodes(refreshing).some(n => n.props?.role === 'progressbar' && n.props['aria-valuenow'] === 63), 'keep the last result visible during refresh');
  assert.equal(button(refreshing, 'refreshQuota').props['aria-disabled'], true);
  quotaCalls(f)[2].resolve({ ok: false, error: { code: 'AGY_QUOTA_FAILED', message: 'synthetic' } });
  await nextTick();
  view = row();
  assert.ok(feedback(view, 'status', 'quotaStale'));
  assert.ok(nodes(view).some(n => n.props?.role === 'progressbar'));
  assert.equal(button(view, 'refreshQuota').props['aria-disabled'], false);
  assert.ok(nodes(view).some(n => n.props?.['data-state'] === 'connected'));
});

test('quota groups, cycle names, local time and threshold colors render in both languages', async t => {
  const at = (day, hour, minute) => new Date(2026, 10, day, hour, minute).toISOString();
  for (const lang of ['zh', 'en']) {
    const f = activate(lang, Date.parse(at(22, 13, 47)));
    f.render();
    t.after(f.mount());
    await nextTick();
    agyCalls(f)[0].resolve(available('ready'));
    await nextTick();
    const page = () => nodes(f.render());
    page().find(n => n.props?.id?.endsWith('-manage')).props.onClick();
    page(); // Commit the expanded card and its quota check.
    agyCalls(f)[1].resolve({ ok: true, value: { windows: [
      { group: 'Claude and GPT models', label: 'Weekly Limit Remaining', remainingPercent: 100, resetAt: null },
      { group: 'Claude and GPT models', label: 'Five Hour Limit Remaining', remainingPercent: 100, resetAt: null },
      { group: 'Gemini Models', label: 'Five Hour Limit Remaining', remainingPercent: 55, resetAt: at(22, 16, 53) },
      { group: 'Gemini Models', label: 'Weekly Limit Remaining', remainingPercent: 30, resetAt: at(28, 23, 2) },
      { group: 'Gemini 4 Argon', label: 'Gemini 4 Argon Weekly Limit', remainingPercent: 10, resetAt: at(22, 12, 0) },
    ], credits: { remaining: 0 }, fetchedAt: at(22, 13, 47) } });
    await nextTick();
    const rendered = page();
    assert.deepEqual(rendered.filter(n => n.props?.className === 'dsh-agy-quota-group').map(n => n.props['aria-label']),
      lang === 'zh' ? ['Gemini 模型', 'Claude / GPT 模型', 'Gemini 4 Argon'] : ['Gemini models', 'Claude / GPT models', 'Gemini 4 Argon']);
    assert.deepEqual(rendered.filter(n => n.props?.className === 'dsh-agy-quota-percent').map(n => [n.children[0], n.props.style.color]), [
      ['55%', 'var(--dsw-alias-state-success-primary)'], ['30%', 'var(--dsw-alias-state-warn-label)'],
      ['100%', 'var(--dsw-alias-state-success-primary)'], ['100%', 'var(--dsw-alias-state-success-primary)'],
      ['10%', 'var(--dsw-alias-state-error-primary)'],
    ]);
    const labels = rendered.flatMap(n => n.children.filter(child => typeof child === 'string'));
    const unknown = lang === 'zh' ? '重置时间未知' : 'Reset time unknown';
    assert.equal(labels.filter(label => label === unknown).length, 2);
    assert.doesNotMatch(labels.join(' '), /NaN|Invalid Date/);
    for (const label of lang === 'zh'
      ? ['周额度', '5 小时额度', '今天 16:53 重置', '11/28 23:02 重置', '13:47 更新', 'G1 积分余额', '重置时间已过，请刷新']
      : ['Weekly quota', '5-hour quota', 'Resets today at 16:53', 'Resets 11/28 23:02', 'Updated 13:47', 'G1 Credits balance', 'Reset time passed; refresh to check']) {
      assert.ok(labels.includes(label), label);
    }
    assert.equal(agyCalls(f).filter(call => !['schedule-status', 'goal-status'].includes(call.args[2].action)).length, 2);
  }
});

test('expanding Add subscription account replaces the dashed button with a native addCard containing unconnected Google Antigravity', async () => {
  const f = activate();
  f.render();
  const unmount = f.mount();
  await nextTick();
  agyCalls(f)[0].resolve(available('signed-out'));
  await nextTick();

  let view = f.render();
  const addTrigger = nodes(view).find(n => n.type === 'button' && n.props?.className === 'dsh-enhanced-subscription-add-trigger');
  assert.ok(addTrigger, 'dashed Add trigger visible when collapsed');
  assert.equal(nodes(view).some(n => n.props?.className === 'dsh-enhanced-subscription-add-card'), false);

  // Click "+ Add subscription account"
  addTrigger.props.onClick();
  view = f.render();
  assert.equal(nodes(view).some(n => n.props?.className === 'dsh-enhanced-subscription-add-trigger'), false, 'dashed trigger hides when add card is open');
  const addCard = nodes(view).find(n => n.props?.className === 'dsh-enhanced-subscription-add-card');
  assert.ok(addCard, 'native addCard container renders in place');
  const googleRow = nodes(addCard).find(n => n.props?.['data-subscription-provider'] === 'antigravity');
  assert.ok(googleRow, 'signed-out Google Antigravity appears inside the Add card');
  assert.equal(nodes(googleRow).some(n => n.type === 'button' && n.children.includes('refreshQuota')), false);

  // Click Login inside signed-out Google row triggers { action: "login" }
  const loginBtn = nodes(googleRow).find(n => n.type === 'button' && n.children.includes('login'));
  assert.ok(loginBtn, 'signed-out Google row shows Login button');
  loginBtn.props.onClick();
  await nextTick();
  const loginCall = agyCalls(f).at(-1);
  assert.equal(JSON.stringify(loginCall.args[2]), '{"action":"login"}');
  loginCall.resolve(available('ready'));
  await nextTick();

  // After login resolves ready, Google Antigravity moves into the outer connected list!
  view = f.render();
  const cancelBtn = nodes(view).find(n => n.type === 'button' && n.props?.className === 'dsh-enhanced-subscription-cancel');
  assert.ok(cancelBtn);
  cancelBtn.props.onClick();
  view = f.render();
  assert.ok(nodes(view).some(n => n.type === 'button' && n.props?.className === 'dsh-enhanced-subscription-add-trigger'));
  assert.equal(nodes(view).some(n => n.props?.className === 'dsh-enhanced-subscription-add-card'), false);
  assert.ok(nodes(view).some(n => n.props?.['data-subscription-provider'] === 'antigravity'), 'logged-in Google Antigravity stays in outer connected list');

  unmount();
});
