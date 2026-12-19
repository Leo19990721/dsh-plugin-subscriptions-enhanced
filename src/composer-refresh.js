// Local composer only. The directory is already kept up to date by DSH, including
// model selection, credentials, catalog replacement and connection generations.
const COMPOSER_CHECK_MS = 60_000;

// A slot can be injected before the optional resolver exists. Share one live
// binding per mounted session, re-resolving it on recovery or generation change.
function composerDirectories(models, owners, view) {
  const bindings = new Map();
  function resolve(id) {
    try { return models()?.directoryFor(id); }
    catch { return undefined; } // Its session scope may already have closed.
  }
  function bind(id) {
    const listeners = new Set();
    let directory, off, timer, pending, stopped = false;
    const eligible = () => !stopped && view.getSnapshot().active && remoteQuotaOwner(owners.getSnapshot(), id)?.isRemote === false;
    function schedule() {
      const model = directory?.store?.getSnapshot();
      if (!eligible() || pending || (model && !['idle', 'error', 'loading'].includes(model.status))) {
        clearTimeout(timer); timer = undefined;
      } else timer ??= setTimeout(retry, COMPOSER_CHECK_MS);
    }
    function changed() {
      schedule();
      for (const notify of listeners) notify();
    }
    function connect() {
      const next = resolve(id);
      if (directory?.store !== next?.store) {
        off?.();
        pending = undefined;
        directory = next;
        off = directory?.store?.subscribe?.(changed);
        changed();
      } else schedule();
    }
    async function retry() {
      timer = undefined;
      if (!eligible()) return;
      connect();
      if (!timer || !directory?.load) return;
      clearTimeout(timer); timer = undefined;
      const token = pending = {};
      try { await directory.load(); } catch { /* retry only after another quiet minute */ }
      if (pending !== token || stopped) return;
      pending = undefined;
      changed();
    }
    const offView = view.subscribe(connect), offOwner = owners.subscribe(connect);
    connect();
    return { listeners, read: () => directory?.store?.getSnapshot(), dispose() {
      stopped = true; clearTimeout(timer); off?.(); offView(); offOwner(); bindings.delete(id);
    } };
  }
  return {
    store: id => ({
      getSnapshot() { return bindings.has(id) ? bindings.get(id).read() : resolve(id)?.store?.getSnapshot(); },
      subscribe(fn) {
        if (!bindings.has(id)) bindings.set(id, bind(id));
        const entry = bindings.get(id);
        entry.listeners.add(fn);
        return () => { if (entry.listeners.delete(fn) && !entry.listeners.size) entry.dispose(); };
      },
    }),
    dispose() { for (const entry of bindings.values()) entry.dispose(); },
  };
}

function installComposerRefresh(ctx, connection, owners) {
  const listeners = new Set(), speeds = new Set();
  const models = () => ctx.get('modelDirectories');
  const view = { getSnapshot: () => snapshot, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
  const directories = composerDirectories(models, owners, view);
  const online = () => !connection.generation || !!connection.generation.getSnapshot();
  const visible = () => document.visibilityState !== 'hidden';
  let disposed = false, epoch = 0;
  let snapshot = { epoch, active: visible() && online(), online: online() };
  function publish(reset = false) {
    if (disposed) return;
    if (reset) {
      const usage = cache(connection.rpc);
      usage.values.clear();
      usage.epoch = ++epoch;
    }
    snapshot = { epoch, active: visible() && online(), online: online() };
    for (const notify of listeners) notify();
  }
  const changed = id => {
    for (const watcher of speeds) if (watcher.sessionId === id) watcher.refresh();
  };
  ctx.on('command/executed', (id, name, result) => {
    if (name === 'speed' && result?.kind === 'success') changed(id);
  });
  if (!connection.generation) ctx.on('connection/reset', () => publish(true));
  ctx.effect(() => {
    const visibility = () => publish();
    document.addEventListener('visibilitychange', visibility);
    const offConnection = connection.generation?.subscribe(() => publish(true));
    // The Host replaces adapter handles on login, logout and default change.
    let queued = false;
    const offAdapters = ctx.get('remote')?.$on?.('llm/adapters-updated', () => {
      if (queued) return;
      queued = true;
      Promise.resolve().then(() => { queued = false; publish(true); });
    });
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', visibility);
      offConnection?.(); offAdapters?.();
      directories.dispose();
      for (const watcher of speeds) watcher.dispose();
      listeners.clear();
    };
  }, 'subscriptions-enhanced: composer refresh');

  function selection(id) {
    if (disposed || !visible() || !online() || remoteQuotaOwner(owners.getSnapshot(), id)?.isRemote !== false) return;
    const model = directories.store(id).getSnapshot();
    if (isComposerCodex(model)) return model.current;
  }
  function watchSpeed(sessionId, expected, update) {
    const load = createSpeedLoader(connection, sessionId, api);
    const started = epoch;
    let current, timer, stopped = false;
    const eligible = () => !stopped && epoch === started && selection(sessionId)?.model === expected;
    function refresh() {
      clearTimeout(timer);
      current?.abort();
      if (!eligible()) return;
      const request = current = new AbortController();
      // Retry even if an older transport ignores AbortSignal and never settles.
      function settle(delay) {
        if (current !== request) return;
        clearTimeout(timer);
        current = undefined;
        if (eligible()) timer = setTimeout(refresh, delay);
      }
      timer = setTimeout(() => { request.abort(); settle(10_000); }, 15_000);
      load(request.signal).then(value => {
        if (!request.signal.aborted && eligible()) update(value);
        settle(COMPOSER_CHECK_MS);
      }, () => {
        settle(10_000);
      });
    }
    const watcher = { sessionId, refresh, dispose() {
      stopped = true; clearTimeout(timer); current?.abort(); speeds.delete(watcher);
    } };
    speeds.add(watcher);
    refresh();
    return watcher;
  }
  const api = { ...view, directory: directories.store, selection, watchSpeed, changed,
    setter: id => createSpeedSetter(connection, id, api) };
  return api;
}

function isComposerCodex(model) {
  return model?.current?.provider === 'codex' && !!model.current.model && model.routable !== false
    && !model.pending && !['error', 'loading', 'idle'].includes(model.status);
}

function ComposerSpeed({ sessionId, composer, remoteQuotaClient, useSpeedModel, t }) {
  const model = useSpeedModel(readAgyDockModel);
  const view = react.useSyncExternalStore(composer.subscribe, composer.getSnapshot);
  const ownership = react.useSyncExternalStore(remoteQuotaClient.subscribe, remoteQuotaClient.getSnapshot);
  const owner = remoteQuotaOwner(ownership, sessionId);
  if (!view.active || owner?.isRemote !== false || !isComposerCodex(model)) return null;
  const key = JSON.stringify([sessionId, owner.hostId, view.epoch, model.current.model]);
  return react.createElement(SpeedSelect, { key, sessionId, composer, model, t });
}
