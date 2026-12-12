import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { LlmError } from '@deepseek-ai/dsh-llm';
import { agyHostRoot, scheduleOccurrences } from './agy-local-context.js';
import { agyPathKey, isLocalAgyPath } from './agy-launch.js';

const ledgerWriters = Symbol.for('dsh-subscriptions-enhanced.agy-ledger-writers');

const atKey = (id, createdAt, messageId) => JSON.stringify([id, createdAt, messageId]);
const isCallback = row => ['relay', 'goal-relay', 'trusted-callback', 'denied-callback'].includes(row?.kind);
const isSettlementRelay = (row, message) => row?.kind === 'relay' && row.runId
  && message?.source?.kind === 'subagent-settled' && message.source.form === 'notice';
const digest = message => createHash('sha256').update(JSON.stringify([message.id, message.source, message.content])).digest('hex');
const ownEvents = session => session.snapshotEvents(session.inheritedEventCount ?? 0);
const consumed = (session, id) => ownEvents(session).some(event => event.type === 'user/message' && event.data.id === id);
const firstInsertion = (session, id) => ownEvents(session).find(event => event.type === 'agent/inbox/spliced'
  && event.data.inserted?.some(message => message.id === id));
async function abortable(promise, signal) {
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers();
  const stop = () => cancelled.reject(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  try { return await Promise.race([promise, cancelled.promise]); }
  finally { signal.removeEventListener('abort', stop); }
}
const denied = () => new LlmError('Antigravity 定时执行已关闭。', 'AGY_CHAT_ONLY');

/** Keep only pending delivery fingerprints, independent of native schedule retention. */
export function installScheduleAdmission(ctx, dataDir, enabled, profileDir, files = { mkdirSync, readFileSync, renameSync, writeFileSync }) {
  if (!isLocalAgyPath(dataDir)) return;
  const profile = normalize(profileDir || dataDir);
  const profileKey = createHash('sha256').update(process.platform === 'win32' ? profile.toLowerCase() : profile).digest('hex');
  const file = join(dataDir, `scheduler-admission-${profileKey}.json`);
  const writers = agyHostRoot(ctx)[ledgerWriters] ??= new Map();
  const key = agyPathKey(file), writer = {};
  let ledger = writers.get(key);
  if (!ledger) {
    ledger = { rows: new Map(), healthy: true, refs: 0 };
    try {
      const stored = JSON.parse(files.readFileSync(file, 'utf8'));
      if (stored.version !== 1 || !Array.isArray(stored.rows)) throw new Error('Invalid schedule ledger');
      for (const row of stored.rows) {
        if (typeof row?.sessionId !== 'string' || !Number.isSafeInteger(row.createdAt) || typeof row.messageId !== 'string'
          || !/^[0-9a-f]{64}$/u.test(row.hash) || !(row.kind === 'delivery' || isCallback(row))) throw new Error('Invalid schedule ledger row');
        ledger.rows.set(atKey(row.sessionId, row.createdAt, row.messageId), row);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') { ledger.healthy = false; ctx.logger?.warn('Antigravity schedule admission storage unavailable.'); }
    }
    writers.set(key, ledger);
  }
  const { rows } = ledger;
  // A draining lineage can commit a callback during HMR, but only the
  // mounted admission may resume a delivery or reap a durable entry.
  ledger.writer = writer;
  ledger.refs++;
  const ownsLedger = () => ledger.writer === writer;
  const releaseLedger = () => { if (--ledger.refs === 0) writers.delete(key); };
  let retainedCallbacks = false;
  const pending = new Map(), recovery = new Map();
  const transactions = new AsyncLocalStorage();
  const disposing = new WeakSet();
  let runtimeHooks = false;
  const lifecycle = new AbortController();
  let toggle = new AbortController();
  function save() {
    if (!ledger.healthy) return false;
    try {
      files.mkdirSync(dataDir, { recursive: true });
      const temporary = `${file}.${randomUUID()}.tmp`;
      files.writeFileSync(temporary, JSON.stringify({ version: 1, rows: [...rows.values()] }), { flag: 'wx', mode: 0o600, flush: true });
      files.renameSync(temporary, file);
      return true;
    } catch {
      ledger.healthy = false;
      for (const [key] of pending) settle(key, false);
      ctx.logger?.warn('Antigravity could not persist schedule admission.');
      return false;
    }
  }
  function settle(key, accepted) {
    const row = pending.get(key);
    if (!row) return;
    pending.delete(key);
    row.ready.resolve(accepted);
  }
  const identity = (session, messageId) => atKey(session.id, session.header.createdAt, messageId);
  function seal(session, message, kind, runId) {
    if (!ledger.healthy || !ownsLedger() && (kind === 'delivery' || !retainedCallbacks)) return false;
    const key = identity(session, message.id);
    if (rows.has(key)) return rows.get(key).hash === digest(message) && rows.get(key).kind === kind;
    rows.set(key, { sessionId: session.id, createdAt: session.header.createdAt, messageId: message.id, hash: digest(message), kind,
      ...(runId === undefined ? {} : { runId }) });
    return save();
  }
  function valid(session, message, kind) {
    const row = rows.get(identity(session, message.id));
    return ledger.healthy && row?.kind === kind && row.hash === digest(message);
  }
  function callback(agent, message) {
    const row = rows.get(identity(agent.session, message.id));
    if (!isCallback(row)) return;
    if (row.hash !== digest(message) || row.kind === 'denied-callback' || row.kind === 'relay' && !ledger.healthy) return 'denied';
    return row.kind === 'relay' ? 'scheduled' : row.kind === 'goal-relay' ? 'goal' : 'trusted';
  }
  function findReceipt(task, message, target, occurrence) {
    return task?.deliveryHistory?.records?.some(row => row.messageId === message.id && row.targetSessionId === target
      && row.scheduledAt === occurrence.occurrence_at && row.prompt === occurrence.reminder_prompt);
  }
  const tasks = () => ctx.get('storageDomain')?.get('schedule')?.table('tasks');
  function inspect(agent, message) {
    const { session } = agent;
    if (consumed(session, message.id) || reconcile(session, new Set([message.id])).get(message.id)?.terminal) return;
    const inserted = firstInsertion(session, message.id);
    const latest = ownEvents(session).findLast(event => event.type === 'agent/inbox/spliced'
      && event.data.inserted?.some(row => row.id === message.id));
    if (inserted?.data.target !== 'next-turn' || latest?.data.target !== 'next-turn') return;
    const original = inserted.data.inserted.find(row => row.id === message.id);
    if (digest(original) !== digest(message)) return;
    const incidents = scheduleOccurrences(original);
    if (incidents.length) return { original, incidents };
  }
  function attest(agent, message, live) {
    if (!ownsLedger() || !ledger.healthy) return false;
    const candidate = inspect(agent, message);
    if (!candidate) return false;
    if (valid(agent.session, candidate.original, 'delivery')) return true;
    const table = tasks();
    const { original, incidents } = candidate;
    if (!table || !incidents.every(row => findReceipt(table.get(row.schedule_id), original, agent.id, row))) return false;
    // Check all receipts sharing this identity, not just caller-listed members.
    const ids = new Set(incidents.map(row => row.schedule_id));
    for (const [id, task] of table.entries()) if (!ids.has(id)
      && task.deliveryHistory?.records?.some(row => row.messageId === original.id && row.targetSessionId === agent.id)) return false;
    // During live dispatch, the authoritative inbox witness additionally pins the exact first envelope.
    if (live && live.hash !== digest(original)) return false;
    return seal(agent.session, original, 'delivery');
  }
  function observeNativeSend(agent, message) {
    const transaction = transactions.getStore();
    if (!ownsLedger() || !transaction || !ledger.healthy || !scheduleOccurrences(message).length || pending.has(identity(agent.session, message.id))) return;
    const key = identity(agent.session, message.id);
    const prior = firstInsertion(agent.session, message.id);
    if (prior || consumed(agent.session, message.id)) return; // recovery must use the original receipt, never a new witness
    pending.set(key, { agent, message, hash: digest(message), ready: Promise.withResolvers() });
    transaction.add(key);
    return key;
  }
  const proxies = new WeakMap();
  const wakeOriginal = (agent, message) => {
    // The installed native driver exposes wakeDriver at runtime although its
    // TypeScript declaration marks it private. Prefer it so the original queue
    // order and durable insertion remain untouched. Older drivers can use
    // Scheduler's own same-ID remove/followup recovery convention.
    if (typeof agent.wakeDriver === 'function') agent.wakeDriver();
    else { agent.inbox.remove(message.id); agent.followup(message); }
  };
  ctx.on('schedule/resolve-agent', async (id, next) => {
    const agent = await next();
    if (ctx.get('agents')?.get(id) !== agent) return agent;
    let proxy = proxies.get(agent);
    if (!proxy) {
      proxy = new Proxy(agent, { get(target, key) {
        if (key === 'followup') return message => {
          const witness = observeNativeSend(agent, message);
          try { return agent.followup(message); }
          catch (error) {
            if (witness) { pending.get(witness)?.ready.resolve(false); pending.delete(witness); }
            throw error;
          }
        };
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
      proxies.set(agent, proxy);
    }
    return proxy;
  }, { global: true, prepend: true });
  // Both timer delivery and Run Now use this native FIFO. The callback returns
  // after flush and every receipt write, including paths swallowed by the timer.
  // The feature stays fail-closed when this installed capability is absent.
  ctx.inject?.(['schedule'], scope => {
    const facade = scope.schedule;
    const service = facade[Symbol.for('cordis.original')] ?? facade;
    const original = service.serialize;
    if (typeof original !== 'function') return;
    const wrapped = function (work) {
      return original.call(this, () => {
        const keys = new Set();
        return transactions.run(keys, async () => {
          try { return await work(); }
          finally {
            for (const key of keys) {
              const live = pending.get(key);
              if (!live) continue;
              let accepted = false;
              try { accepted = attest(live.agent, live.message, live); } catch { /* failed transaction */ }
              settle(key, accepted);
            }
          }
        });
      });
    };
    try { service.serialize = wrapped; } catch { return; }
    runtimeHooks = service.serialize === wrapped;
    scope.effect(() => () => { runtimeHooks = false; if (service.serialize === wrapped) service.serialize = original; });
  });
  const sessions = ctx.get('sessions');
  function flushPrune(session, key, row) {
    queueMicrotask(async () => {
      try {
        if (ownsLedger() && await sessions?.flush(session) && ownsLedger() && rows.get(key) === row) {
          rows.delete(key);
          save();
        }
      } catch { /* Startup can reconcile a native persisted cancellation. */ }
    });
  }
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'user/message') return;
    const key = identity(session, event.data.id);
    settle(key, false);
    const row = rows.get(key);
    if (row) flushPrune(session, key, row);
  }, { global: true });
  // DSH records one generic canceled splice for both Stop and teardown. Pin
  // the exact synchronous cancel cause before the installed inbox clears it.
  const cancellationHooks = new Map();
  function hookCancellation(agent) {
    if (cancellationHooks.has(agent)) return;
    const cancel = agent.cancel;
    if (typeof cancel !== 'function') return;
    const wrapper = function (cause, options) {
      if (cause?.kind === 'disposed') disposing.add(agent);
      try { return cancel.call(this, cause, options); }
      finally { disposing.delete(agent); }
    };
    agent.cancel = wrapper;
    cancellationHooks.set(agent, () => { if (agent.cancel === wrapper) agent.cancel = cancel; });
  }
  ctx.on('agent/created', ({ agent }) => { hookCancellation(agent); }, { global: true });
  for (const agent of ctx.get?.('agents')?.list?.() ?? []) hookCancellation(agent);
  ctx.effect(() => () => { for (const restore of cancellationHooks.values()) restore(); cancellationHooks.clear(); });
  ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    const { session } = agent;
    const key = identity(session, message.id), row = rows.get(key);
    const latest = ownEvents(session).at(-1);
    // Replacements retain the identity; altered content is rejected at admit.
    if (latest?.type === 'agent/inbox/spliced' && latest.data.inserted.some(item => item.id === message.id)) return;
    settle(key, false);
    if (!row) return;
    if (disposing.has(agent) && row.kind === 'delivery') {
      if (!ownsLedger()) return;
      rows.set(key, { ...row, disposed: latest?.seq });
      save();
    } else flushPrune(session, key, row);
  }, { global: true });
  ctx.on('agent/disposed', ({ agent }) => {
    cancellationHooks.get(agent)?.(); cancellationHooks.delete(agent);
    for (const [key, live] of pending) if (live.agent === agent) settle(key, false);
  }, { global: true });

  function reconcile(session, ids) {
    const queues = { 'next-turn': [], 'next-step': [] }, result = new Map();
    let turn;
    for (const event of ownEvents(session)) {
      if (event.type === 'turn/start') turn = event.data.turn;
      if (event.type === 'turn/end') {
        const { reason } = event.data;
        const interrupted = reason?.kind === 'interrupted' || reason?.kind === 'aborted' && reason.reason?.kind === 'disposed';
        const deferrableEnd = reason?.kind === 'completed' || reason?.kind === 'max-tokens'
          || reason?.kind === 'error' && reason.error?.code === 'NO_ADAPTER';
        if (!interrupted) for (const [id, item] of result) if (item.claim === event.data.turn) {
          result.set(id, item.deferred && deferrableEnd ? { restore: item.restore, deferred: true } : { terminal: true });
        }
        turn = undefined;
      }
      if (event.type === 'user/message' && ids.has(event.data.id)) {
        result.set(event.data.id, { terminal: true });
      }
      if (event.type !== 'agent/inbox/spliced') continue;
      const { target, start, removedCount, inserted, outcome } = event.data;
      for (const removed of queues[target].splice(start, removedCount ?? 0, ...inserted)) {
        if (!ids.has(removed.id) || result.get(removed.id)?.terminal) continue;
        const row = rows.get(identity(session, removed.id));
        const claim = outcome === undefined && turn !== undefined ? { claim: turn } : {};
        if (target === 'next-step' && claim.claim !== undefined && isSettlementRelay(row, removed)) {
          result.set(removed.id, { ...claim, restore: removed, claimSeq: event.seq, deferred: row.disposed === event.seq });
        } else if (target === 'next-turn' && (outcome === undefined || row?.disposed === event.seq)) {
          result.set(removed.id, { ...claim, restore: removed });
        } else result.set(removed.id, isCallback(row) && outcome === undefined ? claim : { withdrawn: true });
      }
      for (const message of inserted) if (ids.has(message.id) && !result.get(message.id)?.terminal) {
        const relay = isCallback(rows.get(identity(session, message.id)));
        result.set(message.id, target === 'next-turn' || relay ? { pending: message, target } : { withdrawn: true });
      }
    }
    return result;
  }
  function deferSettlements(session, messages, turn) {
    const deferred = new Set();
    if (!retainedCallbacks) return deferred;
    const ids = new Set(messages.filter(message => isSettlementRelay(rows.get(identity(session, message.id)), message)).map(message => message.id));
    if (!ids.size) return deferred;
    for (const [id, item] of reconcile(session, ids)) {
      if (item.claim !== turn || item.claimSeq === undefined || !valid(session, item.restore, 'relay')) continue;
      // Reuse the exact disposal splice marker. This applies only to the
      // retired native claim, not to ordinary consumption or a user removal.
      const key = identity(session, id);
      rows.set(key, { ...rows.get(key), disposed: item.claimSeq });
      deferred.add(id);
    }
    if (deferred.size && !save()) deferred.clear();
    return deferred;
  }
  function recoverable(session, ids, prune) {
    const actionable = [];
    for (const [id, item] of reconcile(session, ids)) {
      const key = identity(session, id), row = rows.get(key);
      if (isCallback(row)) {
        // Recover native followup or a next-step claim explicitly deferred
        // by the retiring adapter. Unclaimed teardown injection stays parked.
        const message = item.target === 'next-turn' ? item.pending : item.deferred ? item.restore : undefined;
        if (isSettlementRelay(row, message) && valid(session, message, 'relay')) actionable.push(item);
        continue;
      }
      const message = item.pending ?? item.restore;
      if (!message || !attest({ session, id: session.id }, message)) {
        if (prune && row && ownsLedger()) { rows.delete(key); save(); }
      } else actionable.push(item);
    }
    return actionable;
  }
  async function driveRecovery(agent, ids) {
    const attemptedRestorations = new Set();
    for (;;) {
      await abortable(agent.whenIdle(), lifecycle.signal);
      if (!ownsLedger() || !enabled() || ctx.get('agents')?.get(agent.id) !== agent || agent.model.current()?.provider !== 'antigravity') return;
      const next = recoverable(agent.session, ids, true);
      const existing = next.find(item => item.pending);
      const restore = next.find(item => item.restore && !attemptedRestorations.has(item.restore.id))?.restore;
      if (!existing && !restore) return;
      const count = agent.session.seq;
      if (existing) wakeOriginal(agent, existing.pending);
      else {
        // A native pre-step gate may claim again without admitting the body.
        // Do not loop on that same ID, but keep driving other verified work.
        attemptedRestorations.add(restore.id);
        agent.followup(restore);
      }
      await abortable(agent.whenIdle(), lifecycle.signal);
      if (agent.session.seq === count) return;
    }
  }
  let recoverScope;
  async function recover(scope) {
    if (!ownsLedger() || !ledger.healthy || !enabled()) return;
    const candidates = new Map();
    const add = (id, messageId) => (candidates.get(id) ?? candidates.set(id, new Set()).get(id)).add(messageId);
    for (const row of rows.values()) add(row.sessionId, row.messageId);
    for (const [, task] of tasks()?.entries() ?? []) {
      const receipt = task.lastDelivery;
      if (receipt?.targetSessionId) add(receipt.targetSessionId, receipt.messageId);
    }
    for (const [id, ids] of candidates) {
      if (!ownsLedger() || !enabled()) return;
      if (scope.get('workspaceRegistry')?.archivedSessionIds.includes(id) || recovery.has(id)) continue;
      let eligible;
      try {
        const observation = await scope.sessionQuery.observeSession(id, { signal: lifecycle.signal });
        try {
          if (!ownsLedger()) return;
          const { header, inheritedEventCount, projections } = observation;
          if (header.id !== id || projections?.meta?.modelSelection?.error) continue;
          // Reconcile only this immutable cut; observing a cold session must not resume it.
          const session = { id, header, inheritedEventCount,
            snapshotEvents: start => observation.events.slice(start) };
          const relayIds = new Set([...ids].filter(messageId => isCallback(rows.get(identity(session, messageId)))));
          if (relayIds.size) {
            // Keep unresolved claims; prune only missing or terminal occurrences.
            const relayState = reconcile(session, relayIds);
            let dirty = false;
            for (const messageId of relayIds) {
              const state = relayState.get(messageId);
              if (!state || state.terminal || state.withdrawn) dirty = rows.delete(identity(session, messageId)) || dirty;
            }
            if (dirty) save();
          }
          if (header.origin === 'subagent') continue;
          const model = projections?.values.modelSelection;
          const pendingWork = recoverable(session, ids, true);
          eligible = (model?.next ?? model?.pending ?? model?.lastUsed)?.provider === 'antigravity' && pendingWork.length > 0 ? ids : false;
        } finally { observation[Symbol.dispose](); }
      } catch (error) {
        if (ownsLedger() && error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
          let dirty = false;
          for (const [key, row] of rows) if (row.sessionId === id) { rows.delete(key); dirty = true; }
          if (dirty) save();
        }
        continue;
      }
      if (!eligible || !ownsLedger() || !enabled()) continue;
      const work = (async () => {
        const { agent } = await abortable(scope.sessionController.resolveAgent(id), lifecycle.signal);
        if (agent) await driveRecovery(agent, eligible);
      })().catch(() => {
        if (!lifecycle.signal.aborted) ctx.logger?.warn('Antigravity could not restore a pending schedule delivery.');
      });
      recovery.set(id, work);
      void work.finally(() => recovery.delete(id));
    }
  }
  ctx.inject?.(['sessionController', 'schedule', 'storageDomain', 'sessionQuery', 'sessionProjections'], scope => {
    recoverScope = scope;
    const run = () => { void recover(scope).catch(() => ctx.logger?.warn('Antigravity could not restore pending schedule deliveries.')); };
    const ready = scope.get('appReady');
    if (ready) ready.onReady(run); else queueMicrotask(run);
  });
  ctx.effect(() => () => {
    if (ownsLedger()) ledger.writer = undefined;
    lifecycle.abort();
    for (const row of pending.values()) row.ready.resolve(false);
    pending.clear();
    releaseLedger();
  });
  return {
    retainCallbacks() {
      retainedCallbacks = true;
      ledger.refs++;
      return () => { retainedCallbacks = false; releaseLedger(); };
    },
    async verify(agent, message, signal) {
      if (!ownsLedger() || !enabled() || signal.aborted || !ledger.healthy || !runtimeHooks) return false;
      const live = pending.get(identity(agent.session, message.id));
      try {
        if (!live) return attest(agent, message);
        if (live.hash !== digest(message) || !inspect(agent, message)) return false;
        // Native durability has no arbitrary wall-clock limit. Stop, unload and
        // live disable end this wait, never convert pending state to trust.
        const control = AbortSignal.any([signal, lifecycle.signal, toggle.signal]);
        return await abortable(live.ready.promise, control) && enabled() && attest(agent, message, live);
      } catch { return false; }
    },
    toggle() {
      if (!enabled()) { toggle.abort(denied()); toggle = new AbortController(); }
      else if (recoverScope) void recover(recoverScope).catch(() => {});
    },
    deferSettlements,
    markRelay: (agent, message) => seal(agent.session, message, 'relay'),
    hasRelay: (agent, message) => callback(agent, message) === 'scheduled',
    isRelayId: (agent, message) => rows.get(identity(agent.session, message.id))?.kind === 'relay',
    isGoalRelayId: (agent, message) => rows.get(identity(agent.session, message.id))?.kind === 'goal-relay',
    callback,
    markCallback: (agent, message, decision, runId) => seal(agent.session, message,
      decision === 'scheduled' ? 'relay' : decision === 'goal' ? 'goal-relay'
        : decision === 'trusted' ? 'trusted-callback' : 'denied-callback', runId),
    get signal() { return toggle.signal; },
  };
}
