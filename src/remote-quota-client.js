const REMOTE_QUOTA_CLIENT_PORT = 48619;
const REMOTE_QUOTA_POLL_MS = 1_500;
const REMOTE_QUOTA_POLL_WINDOW_MS = 25_000;
const REMOTE_QUOTA_AUTO_COOLDOWN_MS = 60_000;
const remoteQuotaReasons = new Set(['host-offline', 'port-not-allowed', 'service-unavailable', 'timeout', 'unavailable']);
const remoteQuotaProviders = ['codex', 'claude', 'grok', 'copilot'];

function remoteQuotaNeedsRefresh(snapshot, target, now) {
  // Remote Google quota stays cached until the user explicitly refreshes it.
  if (target.scope === 'antigravity') return false;
  if (target.provider === 'copilot') return false; // There is no Copilot usage endpoint.
  const accounts = snapshot.subscriptions.providers.find(row => row.provider === target.provider)?.accounts ?? [];
  return accounts.length === 0 || accounts.some(row => row.status !== 'unsupported'
    && !(Number.isFinite(row.retryAt) && row.retryAt > now)
    && (row.status === 'stale' || row.status === 'unavailable' || !row.windows.length));
}

/** Host-scoped, in-memory observations. Each dock owns its own abortable interest. */
export function createRemoteQuotaCache({ now = Date.now, schedule = setTimeout, cancel = clearTimeout } = {}) {
  const hosts = new Map();
  const active = new Set();
  function host(id) {
    let entry = hosts.get(id);
    if (entry) return entry;
    let snapshot = {};
    const listeners = new Set();
    entry = {
      getSnapshot: () => snapshot,
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      publish(next) { snapshot = { ...snapshot, ...next }; for (const fn of listeners) fn(); },
      attempted: new Map(),
    };
    hosts.set(id, entry);
    return entry;
  }

  function watch(service, sessionId, hostId, target) {
    const entry = host(hostId);
    const stop = new AbortController();
    const scopeKey = target.provider ?? target.scope;
    let request, timer, deadline, surveyed = false, tried = false;
    const sameOwner = () => {
      try {
        const owner = service.ownerOf(sessionId);
        return owner?.isRemote === true && owner.hostId === hostId;
      } catch { return false; }
    };
    function stopPolling() {
      if (timer !== undefined) cancel(timer);
      if (deadline !== undefined) cancel(deadline);
      timer = deadline = undefined;
    }
    function fail(reason, port, hostName) {
      stopPolling();
      entry.publish({ reason, port, busy: false, refreshing: false, ...(hostName ? { hostName } : {}) });
    }
    function poll() {
      deadline ??= schedule(() => {
        request?.abort();
        fail('timeout');
      }, REMOTE_QUOTA_POLL_WINDOW_MS);
      timer = schedule(() => { timer = undefined; read(); }, REMOTE_QUOTA_POLL_MS);
    }
    function considerAuto(snapshot) {
      if (tried || !remoteQuotaNeedsRefresh(snapshot, target, now())) return;
      tried = true;
      if (now() - (entry.attempted.get(scopeKey) ?? -Infinity) < REMOTE_QUOTA_AUTO_COOLDOWN_MS) return;
      entry.attempted.set(scopeKey, now());
      void send(target);
    }

    async function send(options) {
      if (stop.signal.aborted || request || !sameOwner()) return;
      const controller = new AbortController();
      request = controller;
      if (options) stopPolling();
      entry.publish({ busy: true });
      // A service returning after a switch/disposal must not write even to the old Host cache.
      const signal = AbortSignal.any([stop.signal, controller.signal]);
      try {
        const result = options === undefined ? await service.read(sessionId, signal) : await service.refresh(sessionId, options, signal);
        if (signal.aborted || !sameOwner()) return;
        if (result?.hostId !== hostId || result.isRemote !== true) return fail('unavailable');
        const hostName = typeof result.hostName === 'string' && result.hostName ? result.hostName : undefined;
        if (result.ok !== true) return fail(remoteQuotaReasons.has(result.reason) ? result.reason : 'unavailable',
          Number.isInteger(result.port) && result.port >= 1024 && result.port <= 65535 ? result.port : undefined, hostName);
        const snapshot = result.snapshot;
        if (snapshot?.schemaVersion !== 1 || !snapshot.antigravity || !Array.isArray(snapshot.subscriptions?.providers)) return fail('unavailable');
        const refreshing = result.refreshing ?? snapshot.refreshing;
        surveyed = true;
        entry.publish({ snapshot, refreshing: refreshing === true, busy: false, reason: undefined, port: undefined, ...(hostName ? { hostName } : {}) });
        if (refreshing) poll();
        else {
          stopPolling();
          if (!options) {
            request = undefined;
            considerAuto(snapshot);
          }
        }
      } catch {
        if (!signal.aborted && sameOwner()) fail('unavailable');
      } finally {
        if (request === controller) request = undefined;
      }
    }
    function read() {
      if (timer !== undefined) { cancel(timer); timer = undefined; }
      void send();
    }
    const unsubscribe = service.subscribe?.(() => read());
    const dispose = () => {
      stop.abort();
      stopPolling();
      unsubscribe?.();
      if (entry.getSnapshot().busy) entry.publish({ busy: false });
      active.delete(dispose);
    };
    active.add(dispose);
    read();
    return { read, refresh() {
      if (!surveyed && request) return; // Initial ownership/read is still pending.
      if (!entry.getSnapshot().refreshing) {
        tried = true;
        void send({ scope: target.scope });
      }
    }, dispose };
  }
  return { host, watch, dispose() { for (const off of active) off(); hosts.clear(); } };
}

const localQuotaOwner = Object.freeze({ isRemote: false, hostId: 'local' });

export function remoteQuotaOwner(state, sessionId) {
  if (typeof sessionId !== 'string') return;
  if (state?.service) {
    try {
      const owner = state.service.ownerOf(sessionId);
      if (typeof owner?.hostId === 'string' && typeof owner.isRemote === 'boolean') return owner;
    } catch { /* No local quota without confirmed ownership. */ }
    return;
  }
  if (sessionId.startsWith('dsh-peer:')) return;
  return state?.stockOwner;
}

export function installRemoteQuotaClient(ctx, connection) {
  const cache = createRemoteQuotaCache();
  let state = {}, stopped = false, stockRequest, hadRemoteService = false;
  const listeners = new Set();
  const publish = next => {
    if (stopped) return;
    state = { ...state, ...next };
    for (const notify of listeners) notify();
  };
  async function probeStockOwner() {
    if (stopped || state.service) return;
    // Older Connection facades without this capability do not carry stock global Remote.
    if (connection.isLoopback === undefined) { publish({ stockOwner: localQuotaOwner }); return; }
    stockRequest?.abort();
    const controller = new AbortController();
    stockRequest = controller;
    try {
      const result = await connection.rpc.call('/ds-harness-remote', 'status', {}, controller.signal);
      if (controller.signal.aborted || state.service) return;
      const status = result?.ok === true ? result.value : undefined;
      if (status?.mode === 'remote' || status?.connectedTargetDeviceId) {
        publish({ stockOwner: { isRemote: true, hostId: status.target?.deviceId ?? status.connectedTargetDeviceId ?? '', hostName: status.target?.name } });
      } else if (status?.mode === 'local') publish({ stockOwner: localQuotaOwner });
    } catch (error) {
      if (controller.signal.aborted || state.service) return;
      // Without Remote, frontend-static answers an unmatched POST with 405.
      // RPC omits Allow. Only accept its exact local route error; a 405 during
      // a Remote reset or service unload is not evidence of a switch to local.
      const localStaticFallback = connection.isLoopback === true && !hadRemoteService && !state.stockOwner?.isRemote
        && error?.message === 'transport failure for /ds-harness-remote/status: HTTP 405';
      if (localStaticFallback || /\bHTTP 404\b/u.test(error?.message ?? '')) publish({ stockOwner: localQuotaOwner });
    } finally {
      if (stockRequest === controller) stockRequest = undefined;
    }
  }
  ctx.effect(() => () => { stopped = true; stockRequest?.abort(); cache.dispose(); listeners.clear(); });
  ctx.inject(['remoteSubscriptionQuota'], scope => {
    const service = scope.get('remoteSubscriptionQuota');
    scope.effect(() => {
      stockRequest?.abort();
      hadRemoteService = true;
      publish({ service });
      const off = service.subscribe(() => publish({}));
      return () => {
        off();
        if (state.service !== service) return;
        // Before the stock probe returns, retain only an already confirmed remote fallback.
        publish({ service: undefined, stockOwner: state.stockOwner?.isRemote ? state.stockOwner : undefined });
        void probeStockOwner();
      };
    }, 'subscriptions-enhanced: Remote quota service binding');
  });
  ctx.on('connection/reset', () => {
    if (state.service) return;
    if (!state.stockOwner?.isRemote) publish({ stockOwner: undefined });
    void probeStockOwner();
  });
  void probeStockOwner();
  return { cache, subscribe(notify) { listeners.add(notify); return () => listeners.delete(notify); }, getSnapshot: () => state };
}
