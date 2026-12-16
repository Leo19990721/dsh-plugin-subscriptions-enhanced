// ds-harness-remote 0.6.10 can keep an authenticated `agy acp` alive after
// session/list alone. Its CLI refreshes the same OS keyring as the subscription.
// Only use the local gateway's lifecycle. Never edit settings or signal a PID.
const id = 'antigravity';
const fail = (code = 'agy-remote-unsafe') => { throw Object.assign(new Error(code), { code }); };
const alive = child => child && child.exitCode == null && child.signalCode == null;

function idleChildren(gateway) {
  const client = gateway.backendInstances.get(id)?.client;
  if (gateway.closed || gateway.pendingReconfiguration.size || gateway.startPromise
    || gateway.backendHistoryChains.has(id) || gateway.restartTimers.has(id)
    || [...gateway.promptsInProgress.values(), ...gateway.approvals.values()].some(row => row.backend === id)
    || [...gateway.sessionOperations.keys()].some(key => key.startsWith(`${id}:`))
    || [...gateway.terminalOwners.keys()].some(key => /^(acp|antigravity):/.test(key))) fail('agy-remote-busy');
  // Reconfiguration also terminates live observation and tool streams. Merely
  // listing a session leaves routing metadata, which isn't activity by itself.
  for (const peer of gateway.peers.values()) {
    for (const [sid, backend] of gateway.sessionBackends) if (backend === id && peer.hasStreamFor(sid)) fail('agy-remote-busy');
    for (const [sid, row] of gateway.sessionCwds) if (row.backend === id && peer.hasStreamFor(sid)) fail('agy-remote-busy');
  }
  if (!client) return [];
  if (client.backend !== id || !client.isReady() || client.rpc.pending.size || client.modelBusy.size
    || client.pendingNew || client.loads.size || client.historyReading || client.closingSessions.size
    || client.retiringHistoryStops.size || client.prewarmedHistory?.client.startPromise) fail('agy-remote-busy');
  if (!client.process || (client.prewarmedHistory && !client.prewarmedHistory.client.process)) fail();
  const children = [client.process, client.prewarmedHistory?.client.process].filter(Boolean);
  // A shell exiting is not evidence that the CLI it launched also exited.
  if (children.some(child => /(?:^|[\\/])(?:cmd|powershell|pwsh|wscript|cscript|node)(?:\.exe)?$|\.(?:cmd|bat|ps1)$/i.test(child.spawnfile))) fail();
  return children;
}

export async function withRemoteAgyPaused(current, signal, change, logger, unconfirmed) {
  signal.throwIfAborted();
  // Remote close() can resolve after signalling a child, even if exit has not
  // been delivered. Preserve the actual handles across retries and hot reload.
  for (const child of unconfirmed) if (!alive(child)) unconfirmed.delete(child);
  if (unconfirmed.size) fail();
  const host = current();
  const gateway = host?.acp;
  async function changeAndCheck() {
    const result = await change();
    if (current()?.acp !== gateway || gateway?.closed || host?.closed) fail('agy-remote-changed');
    return result;
  }
  if (!host) return changeAndCheck();
  // Remote serializes live settings updates on this promise. Join that queue
  // so a concurrent user edit runs AFTER restoration, never overwritten by it.
  if (!gateway || typeof gateway.reconfigure !== 'function' || typeof host.backendUpdate?.then !== 'function') fail();
  const operation = host.backendUpdate.catch(() => {}).then(async () => {
    signal.throwIfAborted();
    if (current()?.acp !== gateway || host.closed) fail();
    const original = gateway.config;
    if (gateway.pendingReconfiguration.has(id) || gateway.launching.has(id)
      || [...gateway.startingClients.values()].some(row => row.id === id)) fail('agy-remote-busy');
    if (!original.enabled || !original.backends.some(row => row.id === id && row.enabled)) {
      if (gateway.backendInstances.has(id)) fail();
      return changeAndCheck();
    }
    const paused = { ...original, backends: original.backends.map(row => row.id === id ? { ...row, enabled: false } : row) };
    let children;
    try { children = idleChildren(gateway); }
    catch (error) { if (error.code === 'agy-remote-busy') throw error; fail(); }
    try {
      // reconfigure fences the backend synchronously before its first await.
      try { await gateway.reconfigure(paused); } catch { fail(); }
      signal.throwIfAborted();
      if (children.some(alive) || gateway.backendInstances.has(id) || gateway.config !== paused
        || current()?.acp !== gateway || gateway.closed || host.closed) fail();
      return await changeAndCheck();
    } finally {
      for (const child of children) if (alive(child)) unconfirmed.add(child);
      // A failed/cancelled OAuth operation also needs the original backend.
      // Never restart a detached gateway or undo a replacement configuration.
      if (!host.closed && !gateway.closed && gateway.config === paused) {
        try {
          if (current()?.acp === gateway) await gateway.reconfigure(original);
        } catch {
          logger?.warn?.('Could not restore Remote Antigravity ACP. Check Remote backend settings.');
        }
      }
    }
  });
  // Keep the queue independent of the login result and any sensitive errors.
  host.backendUpdate = operation.then(() => {}, () => {});
  return operation;
}
