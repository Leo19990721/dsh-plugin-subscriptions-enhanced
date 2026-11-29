import { AsyncLocalStorage } from 'node:async_hooks';
import { isScheduleNotice } from './agy-local-context.js';

const automation = message => ['schedule', 'webhook', 'goal'].includes(message.source?.kind) && !isScheduleNotice(message);
const actionable = message => ['user', 'agent-message', 'subagent-settled', 'tool-jobs'].includes(message.source?.kind) || automation(message);

export const allowScheduledTasks = value => (typeof value?.get === 'function' ? value.get() : value) !== false;

// Authority is tied to an exact live DSH Agent and a committed inbox occurrence.
export function installAgyLineage(ctx, isLocalSubmission, matchesBackground = () => false, scheduleEnabled = () => true,
  matchesScheduledBackground = () => false, schedule) {
  const ownerInput = new WeakMap();
  const authorizedRoots = new WeakSet();
  const trees = new WeakMap();
  const admissions = new WeakMap();
  const claims = new WeakMap();
  const scheduledRelays = new WeakSet();
  const callbacks = new WeakMap();
  const isCallback = message => ['agent-message', 'subagent-settled'].includes(message.source?.kind);
  const callbackOf = (agent, message) => callbacks.get(message) ?? schedule?.callback(agent, message)
    ?? admissions.get(agent)?.callbackDecisions?.get(message.id);
  const rejectedRelays = new WeakSet();
  const runs = new WeakMap();
  const runIndex = new Map();
  const initialRuns = new WeakMap();
  const delegation = new AsyncLocalStorage();
  ctx.on('tools/execute', (exec, next) => {
    if (!exec.agent || !['subagent', 'subagent_fork', 'send_message'].includes(exec.name)) return next();
    const admission = admissions.get(exec.agent);
    const witness = { sender: exec.agent, scheduled: authorize.isScheduled(exec.agent),
      trusted: admission?.trusted && !admission.blockedAutomation, live: true };
    return delegation.run(witness, async () => {
      try { return await next(); } finally { witness.live = false; }
    });
  }, { global: true, prepend: true });
  const agents = () => ctx.get('agents');
  const subagents = agent => agent.ctx.get('subagents') ?? ctx.get('subagents');
  const isOwner = source => source?.kind === 'user' && typeof source.rpcId === 'string'
    && (!source.principal || source.principal.kind === 'owner');
  function rootOf(agent) {
    try {
      const child = agent.session.header.origin === 'subagent';
      const root = child ? subagents(agent)?.rootOf(agent) : agent;
      if (!root || agents()?.get(root.id) !== root || root.session.header.origin === 'subagent') return;
      return root;
    } catch { /* Detached or unowned native child. */ }
  }
  function carriesOwner(agent, message) {
    return isOwner(message.source) && ownerInput.get(agent)?.has(message.id) === true;
  }
  const relayAuthority = (agent, message) => scheduledRelays.has(message) || schedule?.hasRelay(agent, message);
  function markRelay(agent, message) {
    scheduledRelays.add(message);
    if (schedule?.markRelay(agent, message) === false) rejectedRelays.add(message);
  }
  function accepts(agent, messages, { step } = {}) {
    const root = rootOf(agent);
    if (!root || !messages.length) return false;
    const entries = trees.get(root);
    const member = agent !== root && entries?.get(agent.id);
    const liveChild = agent !== root && authorizedRoots.has(root) && agent.session.header.origin === 'subagent';
    if (agent !== root && member?.agent !== agent && !liveChild
      && !messages.every(message => ['trusted', 'scheduled'].includes(callbackOf(agent, message)) || relayAuthority(agent, message))) return false;
    return messages.every(message => {
      if (automation(message)) return admissions.get(agent)?.scheduleIds?.has(message.id) === true;
      if (carriesOwner(agent, message) || admissions.get(agent)?.ownerIds?.has(message.id)) return true;
      const callback = callbackOf(agent, message);
      if (callback) return callback !== 'denied';
      if (relayAuthority(agent, message)) return true;
      if (isCallback(message)) return false;
      if (!authorizedRoots.has(root)) return false;
      if (matchesBackground(agent, message)) return true;
      const { source } = message;
      if (source?.kind === 'user' && !source.rpcId && !source.principal && member?.initialAuthorized) {
        return member.initial === message.id || (member.initial === undefined && (step === undefined
          || !agent.session.snapshotEvents(agent.session.inheritedEventCount ?? 0).some(event =>
            event.seq < step && event.type === 'user/message' && event.data.source?.kind === 'user')));
      }
      return false;
    });
  }
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (isOwner(message.source)) {
      const ids = ownerInput.get(agent) ?? new Set();
      ids.add(message.id);
      ownerInput.set(agent, ids);
    }
    const { source } = message;
    const root = rootOf(agent);
    if (!root) return;
    const witness = delegation.getStore();
    const run = runs.get(agent);
    if (source?.kind === 'user' && !source.rpcId && !source.principal && run && initialRuns.get(agent) === run) {
      initialRuns.delete(agent);
      run.scheduledIds.add(message.id);
      markRelay(agent, message);
    }
    if (!isCallback(message) || callbackOf(agent, message)) return;
    const sender = agents()?.get(source.senderSessionId);
    const senderRun = trees.get(root)?.get(source.senderSessionId)?.run;
    const nativeRelay = source.kind === 'agent-message' && source.form === 'relay' && sender && rootOf(sender) === root
      && witness?.live && witness.sender === sender && witness.trusted;
    const nativeSettlement = source.kind === 'subagent-settled' && source.form === 'notice' && senderRun?.parent === agent.id;
    const decision = (nativeRelay && witness.scheduled || nativeSettlement && senderRun.scheduledIds.size > 0) ? 'scheduled'
      : (nativeRelay || nativeSettlement && senderRun.trustedDispatch) ? 'trusted' : 'denied';
    // Seal before inbox admission can move to another run with the same child ID.
    const saved = schedule?.markCallback(agent, message, decision, senderRun?.id);
    callbacks.set(message, saved === false ? 'denied' : decision);
    if (run && saved !== false && decision !== 'denied') {
      run.trustedDispatch = true;
      if (decision === 'scheduled') run.scheduledIds.add(message.id);
    }
  }, { global: true });
  ctx.on('agent/inbox/discarded', ({ agent, message }) => ownerInput.get(agent)?.delete(message.id), { global: true });
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    const scheduledBackground = matchesScheduledBackground(agent, message);
    if (!automation(message) && !isScheduleNotice(message) && !schedule?.isRelayId(agent, message)
      && !scheduledRelays.has(message) && !scheduledBackground) return;
    const current = claims.get(agent);
    if (current?.turn === turn && !current.entered) {
      current.blocked = true;
      current.scheduledBackground ||= scheduledBackground;
    } else claims.set(agent, { turn, blocked: true, scheduledBackground, generation: schedule?.signal });
  }, { global: true });
  ctx.on('agent/status', ({ agent, status }) => { if (status === 'idle') claims.delete(agent); }, { global: true });
  ctx.on('agent/pre-step', async ({ agent, messages, signal, turn, modelSelection }, next) => {
    const agy = modelSelection?.provider === 'antigravity';
    const root = rootOf(agent);
    // Snapshot the claimed activation before awaiting native receipt durability.
    const claim = claims.get(agent);
    const scheduledBackground = claim?.turn === turn && claim?.scheduledBackground;
    const scheduleIds = new Set();
    const knownRelay = messages.some(message => callbackOf(agent, message) === 'scheduled' || relayAuthority(agent, message));
    const proposed = messages.filter(automation);
    if (agy && proposed.length && root === agent && scheduleEnabled() && proposed.every(row => row.source.kind === 'schedule')) {
      for (const message of proposed) if (await schedule?.verify(agent, message, signal)) scheduleIds.add(message.id);
    }
    if (claim && claim.turn === turn) claim.blocked = proposed.length !== scheduleIds.size || messages.every(isScheduleNotice)
      || messages.some(message => schedule?.isRelayId(agent, message) && (!scheduleEnabled() || !schedule.hasRelay(agent, message)));
    if (claim && claim.turn === turn) claim.scheduled = scheduleIds.size > 0 || knownRelay || scheduledBackground;
    const admitted = await next();
    if (claim && claim.turn === turn) claim.entered = true;
    if (admitted.kind !== 'enter') return admitted;
    const actual = admitted.messages ?? messages;
    const visible = agy ? actual.filter(message => !isScheduleNotice(message)) : actual;
    // The actual consumed batch wins. A notice by itself must never spend a
    // model call merely because the loop appended projected runtime context.
    const onlyNotice = agy && messages.length > 0 && messages.every(isScheduleNotice)
      && !visible.some(message => message.source?.kind !== 'runtime-context');
    const inbound = visible.filter(actionable);
    const automated = inbound.filter(automation);
    const callbackDecisions = new Map(inbound.filter(isCallback).map(message => [message.id, callbackOf(agent, message) ?? 'denied']));
    const tamperedRelay = [...callbackDecisions.values()].includes('denied')
      || inbound.some(message => rejectedRelays.has(message) || schedule?.isRelayId(agent, message) && !relayAuthority(agent, message))
      || schedule?.healthy === false && inbound.some(message => ['agent-message', 'subagent-settled'].includes(message.source?.kind));
    const previous = admissions.get(agent);
    const inherited = scheduledBackground || (previous?.turn === turn && previous?.scheduled)
      || [...callbackDecisions.values()].includes('scheduled') || inbound.some(message => relayAuthority(agent, message));
    const admittedIds = new Set(automated.filter(message => scheduleIds.has(message.id) && messages.includes(message)).map(message => message.id));
    const candidate = { signal, turn, scheduleIds: admittedIds, blockedAutomation: tamperedRelay || automated.length > admittedIds.size,
      scheduled: Boolean(inherited || tamperedRelay || admittedIds.size),
      generation: claim?.scheduled ? claim.generation : previous?.turn === turn ? previous?.generation : undefined,
      callbackDecisions, ownerIds: new Set(inbound.filter(message => carriesOwner(agent, message) && messages.includes(message)).map(message => message.id)) };
    admissions.set(agent, candidate);
    candidate.trusted = Boolean(!candidate.blockedAutomation && root && (inbound.length
      ? (accepts(agent, inbound) || (!automated.length && candidate.ownerIds.size > 0)) : previous?.signal === signal && previous?.trusted));
    if (candidate.trusted && root === agent) authorizedRoots.add(root);
    const run = root && root !== agent && runs.get(agent);
    if (run && candidate.trusted && !candidate.scheduled && candidate.ownerIds.size && !signal.aborted
      && (!agy || root.status !== 'running' || admissions.get(root)?.trusted)) run.trustedDispatch = true;
    for (const message of inbound) ownerInput.get(agent)?.delete(message.id);
    return agy ? { ...admitted, messages: onlyNotice ? [] : visible } : admitted;
  }, { global: true, prepend: true });
  ctx.on('subagent/start', ({ id, runId, parentSessionId, local }) => {
    const parent = agents()?.get(parentSessionId);
    if (!parent) return;
    const root = rootOf(parent);
    if (!root) return;
    const child = local ? agents()?.get(id) : undefined;
    if (local && (!child || rootOf(child) !== root || !(child.session.header.delegationDepth > 0))) return;
    const entries = trees.get(root) ?? new Map();
    const witness = delegation.getStore();
    const initialAuthorized = Boolean(admissions.get(parent)?.trusted && parent.status === 'running');
    const scheduled = Boolean(initialAuthorized && witness?.live && witness.sender === parent && witness.scheduled);
    const run = { id: runId, parent: parentSessionId, trustedDispatch: initialAuthorized, scheduledIds: new Set() };
    const initial = child?.inbox.nextTurn.find(row => row.source?.kind === 'user');
    if (scheduled && child) {
      if (initial) { run.scheduledIds.add(initial.id); markRelay(child, initial); }
      else initialRuns.set(child, run);
    }
    if (child) runs.set(child, run);
    runIndex.set(runId, run);
    entries.set(id, { agent: child, parent: parentSessionId, run, initialAuthorized, initial: initial?.id });
    trees.set(root, entries);
  }, { global: true });
  ctx.on('subagent/end', ({ runId }) => {
    const run = runIndex.get(runId);
    runIndex.delete(runId);
    if (!run) return;
    // Native publication follows settlement insertion; that exact message now
    // owns the durable classification. Later activations never inherit it.
    run.scheduledIds.clear();
  }, { global: true });
  function authorize(agent, messages, boundary) {
    const admission = admissions.get(agent);
    const root = rootOf(agent);
    if (admission?.blockedAutomation || root === agent && !admission?.trusted) return false;
    if (agent !== root && root?.status === 'running' && !admissions.get(root)?.trusted) return false;
    if (boundary?.steer) return !admission?.scheduled && messages.every(message => carriesOwner(agent, message));
    if (admission?.scheduled && (!scheduleEnabled() || admission.generation?.aborted)) return false;
    const accepted = accepts(agent, messages, boundary);
    if (accepted) {
      const entry = trees.get(root)?.get(agent.id);
      if (entry && entry.initial === undefined) entry.initial = messages.find(row => row.source?.kind === 'user' && !row.source.rpcId)?.id;
    }
    return accepted;
  }
  authorize.isScheduled = agent => Boolean(admissions.get(agent)?.scheduled);
  const activeClaim = agent => agent.status === 'running' ? claims.get(agent) : undefined;
  authorize.auxiliarySignal = agent => {
    const claim = activeClaim(agent);
    return claim?.scheduled ? claim.generation : undefined;
  };
  authorize.blocksAuxiliary = agent => {
    const claim = activeClaim(agent);
    return Boolean(claim?.blocked || claim?.scheduled && (!scheduleEnabled() || claim.generation?.aborted));
  };
  authorize.mayWake = agent => {
    const root = rootOf(agent);
    return Boolean(root && authorizedRoots.has(root) && (root.status !== 'running' || admissions.get(root)?.trusted));
  };
  return authorize;
}
