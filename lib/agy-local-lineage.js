import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { goalRoundSource, isPluginReminder, isScheduleNotice, matchesOriginalInboxMessage, nativeJobRegistration, ownEvents, readCurrentGoal, scheduleOccurrences } from './agy-local-context.js';

const JOB_ORIGIN_RECORD = 'plugin:subscriptions-enhanced/agy-job-origin';
const jobOrigins = new Set(['trusted', 'scheduled', 'goal', 'denied']);
const displayNotice = message => isScheduleNotice(message) || message.source?.kind === 'working-directory';

const automation = message => ['schedule', 'webhook', 'goal'].includes(message.source?.kind) && !isScheduleNotice(message);
const actionable = message => ['user', 'agent-message', 'subagent-settled', 'tool-jobs'].includes(message.source?.kind) || automation(message) || isPluginReminder(message);
const pluginSource = message => typeof message.source?.kind === 'string' && /^plugin:/iu.test(message.source.kind);
const nonOwner = message => Boolean(message.source?.principal && message.source.principal.kind !== 'owner');
const nonReminderPlugin = message => pluginSource(message) && !isPluginReminder(message);
const uneditedFollowup = { uneditedFollowup: true };

export const defaultOn = value => (typeof value?.get === 'function' ? value.get() : value) !== false;

// Authority is tied to an exact live DSH Agent and a committed inbox occurrence.
export function installAgyLineage(ctx, matchesBackground = () => false, scheduleEnabled = () => true,
  matchesScheduledBackground = () => false, schedule, goalEnabled = () => true, appendRecord, pluginRemindersEnabled = () => true) {
  const ownerInput = new WeakMap();
  const pluginInbox = new WeakMap();
  const authorizedRoots = new WeakSet();
  const trees = new WeakMap();
  const admissions = new WeakMap();
  const claims = new WeakMap();
  const liveJobs = new WeakMap();
  const ownerHistory = new WeakSet();
  const claimedJobs = new WeakMap();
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
      goal: authorize.isGoal(exec.agent), trusted: admission?.trusted && !admission.blockedAutomation && !admission.signal.aborted
        && (!admission.scheduled || scheduleEnabled()) && (!admission.goal || goalEnabled())
        && (!admission.pluginReminder || pluginRemindersEnabled()), live: true };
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
  function hasOwnerInteraction(root) {
    if (ownerHistory.has(root)) return true;
    // A plugin followup needs a committed, own native owner message. A fork's
    // inherited transcript or a previously trusted Scheduler/Goal turn cannot authorize it.
    if (!root.session.snapshotEvents || !ownEvents(root.session).some(event => event.type === 'user/message'
      && event.surfaceOp === 'append' && isOwner(event.data.source))) return false;
    ownerHistory.add(root);
    return true;
  }
  const hasRootAuthority = root => authorizedRoots.has(root) || hasOwnerInteraction(root);
  const eligiblePluginRoot = (agent, root) => root === agent && hasOwnerInteraction(root);
  function jobAuthority(agent, root, message) {
    if (!root) return;
    const registration = nativeJobRegistration(agent.session, message);
    if (!registration) return;
    const { jobId } = registration.data;
    const live = liveJobs.get(agent)?.get(jobId);
    if (live) return live === 'denied' ? undefined : live;
    const events = ownEvents(agent.session);
    const saved = events.find(event => event.seq > registration.seq && event.type === JOB_ORIGIN_RECORD
      && event.ignorable === true && event.data.jobId === jobId && event.data.registration === registration.seq);
    if (saved) {
      const { version, origin, rootId, rootCreatedAt } = saved.data;
      return version === 1 && rootId === root.id && rootCreatedAt === root.session.header.createdAt
        && jobOrigins.has(origin) && origin !== 'denied' ? origin : undefined;
    }
    // Older logs may omit provenance. Do not infer a Codex child's authority
    // solely from its parent or the existence of a native job notice.
    if (!hasRootAuthority(root)) return;
    const start = events.findLast(event => event.seq < registration.seq && ['turn/start', 'turn/end'].includes(event.type));
    if (start?.type !== 'turn/start') return;
    const end = events.find(event => event.seq > registration.seq && event.type === 'turn/end');
    const stepInputs = events.filter(event => event.seq > start.seq && event.seq < registration.seq && event.type === 'user/message');
    if (stepInputs.some(event => event.data.source?.kind === 'webhook')) return;
    const verifiedAgy = end?.data.reason?.kind === 'completed' && events.some(event => event.seq > start.seq && event.seq < end.seq
      && event.type === 'assistant/message' && event.data.message.source?.provider === 'antigravity' && !event.data.interrupted);
    if (stepInputs.some(event => event.data.source?.kind === 'schedule')) {
      return verifiedAgy && stepInputs.some(event => scheduleOccurrences(event.data).length) ? 'scheduled' : undefined;
    }
    if (stepInputs.some(event => event.data.source?.kind === 'goal')) return verifiedAgy ? 'goal' : undefined;
    if (stepInputs.some(event => isOwner(event.data.source))) return 'trusted';
    // A completed ACP turn is evidence of admission, not interactive authority.
    if (verifiedAgy) return 'scheduled';
  }
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'job/registered') return;
    const agent = agents()?.get(session.id);
    if (agent?.session !== session) return;
    const root = rootOf(agent);
    if (!root) return;
    const admission = admissions.get(agent);
    const origin = admission?.trusted && !admission.blockedAutomation && !admission.signal.aborted
      && (!admission.pluginReminder || pluginRemindersEnabled())
      ? admission.scheduled ? 'scheduled' : admission.goal ? 'goal' : 'trusted' : 'denied';
    const jobs = liveJobs.get(agent) ?? new Map();
    jobs.set(event.data.jobId, origin);
    liveJobs.set(agent, jobs);
    if (appendRecord) queueMicrotask(() => {
      // Session publication is non-reentrant. Append the compact provenance
      // after the native registration, before the job notice can be claimed.
      try { appendRecord(session, JOB_ORIGIN_RECORD, { version: 1, jobId: event.data.jobId,
        registration: event.seq, rootId: root.id, rootCreatedAt: root.session.header.createdAt, origin }); }
      catch { /* A retired session or a partial Host upgrade cannot grant durable authority. */ }
    });
  }, { global: true });
  function carriesOwner(agent, message) {
    return isOwner(message.source) && ownerInput.get(agent)?.has(message.id) === true;
  }
  function markOwner(agent, message) {
    const ids = ownerInput.get(agent) ?? new Set();
    ids.add(message.id);
    ownerInput.set(agent, ids);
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
    const liveChild = agent !== root && hasRootAuthority(root) && agent.session.header.origin === 'subagent';
    if (agent !== root && member?.agent !== agent && !liveChild
      && !messages.every(message => ['trusted', 'scheduled', 'goal'].includes(callbackOf(agent, message)) || relayAuthority(agent, message))) return false;
    const admission = admissions.get(agent);
    return messages.every(message => {
      if (nonOwner(message)) return false;
      if (isPluginReminder(message)) return eligiblePluginRoot(agent, root) && pluginRemindersEnabled()
        && isDeepStrictEqual(admission?.pluginInputs?.get(message.id), message);
      if (automation(message)) return admission?.scheduleIds.has(message.id) || admission?.goalIds.has(message.id);
      if (carriesOwner(agent, message) || admission?.ownerIds?.has(message.id)) return true;
      const callback = callbackOf(agent, message);
      if (callback) return callback !== 'denied';
      if (relayAuthority(agent, message)) return true;
      if (isCallback(message)) return false;
      if (admissions.get(agent)?.jobIds?.has(message.id)) return true;
      if (!hasRootAuthority(root)) return false;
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
    if (isOwner(message.source)) markOwner(agent, message);
    const { source } = message;
    const root = rootOf(agent);
    if (!root) return;
    if (isPluginReminder(message) && eligiblePluginRoot(agent, root) && agent.inbox.nextTurn.includes(message)
      && matchesOriginalInboxMessage(agent.session, message, uneditedFollowup)) pluginInbox.set(message, agent);
    const witness = delegation.getStore();
    const run = runs.get(agent);
    if (source?.kind === 'user' && !source.rpcId && !source.principal && run && initialRuns.get(agent) === run) {
      initialRuns.delete(agent);
      if (run.origin === 'scheduled') {
        run.scheduledIds.add(message.id);
        markRelay(agent, message);
      } else {
        schedule?.markCallback(agent, message, 'goal', run.id);
        callbacks.set(message, 'goal');
      }
    }
    if (!isCallback(message) || callbackOf(agent, message)) return;
    const sender = agents()?.get(source.senderSessionId);
    const senderRun = trees.get(root)?.get(source.senderSessionId)?.run;
    const nativeRelay = source.kind === 'agent-message' && source.form === 'relay' && sender && rootOf(sender) === root
      && witness?.live && witness.sender === sender && witness.trusted;
    const nativeSettlement = source.kind === 'subagent-settled' && source.form === 'notice'
      && senderRun && !senderRun.ended && senderRun.parent === agent.id && !sender;
    // Settlement follows disposal and is bound to this exact run.
    const decision = nativeRelay
      ? witness.scheduled ? 'scheduled' : witness.goal ? 'goal' : 'trusted'
      : nativeSettlement && senderRun.trustedDispatch
        ? senderRun.scheduledIds.size ? 'scheduled' : senderRun.goalDispatch ? 'goal' : 'trusted'
        : 'denied';
    // Seal before inbox admission can move to another run with the same child ID.
    const saved = schedule?.markCallback(agent, message, decision, senderRun?.id);
    const accepted = saved === false && decision === 'scheduled' ? 'denied' : decision;
    callbacks.set(message, accepted);
    if (run && accepted !== 'denied') {
      run.trustedDispatch = true;
      if (decision === 'scheduled') run.scheduledIds.add(message.id);
      if (decision === 'goal') run.goalDispatch = true;
    }
  }, { global: true });
  ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    ownerInput.get(agent)?.delete(message.id);
    pluginInbox.delete(message);
  }, { global: true });
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    // Recovery claims native persisted queue entries without replaying
    // `inserted`. Restore authority only for the original inbox occurrence.
    if (isOwner(message.source) && !carriesOwner(agent, message)
      && matchesOriginalInboxMessage(agent.session, message)) markOwner(agent, message);
    const plugin = pluginSource(message);
    const originalPlugin = plugin && isPluginReminder(message) && eligiblePluginRoot(agent, rootOf(agent))
      && (pluginInbox.get(message) === agent || matchesOriginalInboxMessage(agent.session, message, uneditedFollowup));
    if (plugin) pluginInbox.delete(message);
    const scheduledBackground = matchesScheduledBackground(agent, message);
    if (message.source?.kind === 'tool-jobs' && !matchesBackground(agent, message)) {
      const authority = jobAuthority(agent, rootOf(agent), message);
      claimedJobs.set(message, authority ?? 'denied');
      if (authority === 'trusted' && !nonOwner(message)) return;
    }
    const job = claimedJobs.get(message);
    const goalRelay = callbackOf(agent, message) === 'goal' || schedule?.isGoalRelayId(agent, message);
    if (!plugin && !nonOwner(message) && !automation(message) && !isScheduleNotice(message) && !schedule?.isRelayId(agent, message)
      && !scheduledRelays.has(message) && !scheduledBackground && !job && !goalRelay) return;
    let claim = claims.get(agent);
    if (claim?.turn !== turn || claim.entered) {
      claims.set(agent, claim = { turn, blocked: true, generation: schedule?.signal });
    }
    claim.blocked = true;
    claim.scheduledBackground ||= scheduledBackground;
    if (originalPlugin) (claim.pluginInputs ??= new Set()).add(message);
    if (goalRoundSource(message)) (claim.goalRounds ??= new Set()).add(message);
  }, { global: true });
  ctx.on('agent/status', ({ agent, status }) => { if (status === 'idle') claims.delete(agent); }, { global: true });
  ctx.on('agent/pre-step', async ({ agent, messages, signal, turn, modelSelection }, next) => {
    const agy = modelSelection?.provider === 'antigravity';
    const root = rootOf(agent);
    // Snapshot the claimed activation before awaiting native receipt durability.
    const claim = claims.get(agent);
    const scheduledBackground = claim?.turn === turn && claim?.scheduledBackground;
    const scheduleIds = new Set(), goalIds = new Set();
    const knownRelay = messages.some(message => callbackOf(agent, message) === 'scheduled' || relayAuthority(agent, message));
    const knownGoal = messages.some(message => callbackOf(agent, message) === 'goal');
    const jobSources = messages.map(message => claimedJobs.get(message));
    const proposed = messages.filter(automation);
    const proposedPlugins = messages.filter(isPluginReminder);
    const claimedPlugins = claim && claim.turn === turn && !claim.entered ? claim.pluginInputs : undefined;
    const canAdmitPlugins = () => agy && eligiblePluginRoot(agent, root) && pluginRemindersEnabled() && !signal.aborted;
    // Instructions alone never wake ACP. Only mixed delivery is denied: a
    // pre-step instruction can still accompany normal owner chat as context.
    const badInbox = messages.some(nonOwner) || (proposedPlugins.length > 0 && messages.some(nonReminderPlugin));
    if (agy && proposed.length && root === agent && scheduleEnabled() && proposed.every(row => row.source.kind === 'schedule')) {
      for (const message of proposed) if (await schedule?.verify(agent, message, signal)) scheduleIds.add(message.id);
    }
    if (claim && claim.turn === turn) {
      claim.blocked = badInbox || (proposed.length > 0 && proposed.length !== scheduleIds.size) || messages.every(isScheduleNotice)
        || proposedPlugins.length > 0 && (!canAdmitPlugins() || proposedPlugins.some(message => !claimedPlugins?.has(message)))
        || jobSources.includes('denied') || messages.some(message => schedule?.isRelayId(agent, message) && (!scheduleEnabled() || !schedule.hasRelay(agent, message)));
      claim.pluginReminder = proposedPlugins.length > 0;
      claim.scheduled = scheduleIds.size > 0 || knownRelay || scheduledBackground || jobSources.includes('scheduled');
      claim.goal = knownGoal || jobSources.includes('goal') || messages.some(message => schedule?.isGoalRelayId(agent, message));
    }
    const admitted = await next();
    if (claim && claim.turn === turn) claim.entered = true;
    if (admitted.kind !== 'enter') return admitted;
    const actual = admitted.messages ?? messages;
    const actualPlugins = actual.filter(isPluginReminder);
    const pluginInputs = new Map();
    if (actualPlugins.length && canAdmitPlugins()) {
      for (const message of actualPlugins) if (claimedPlugins?.has(message) && proposedPlugins.includes(message)) pluginInputs.set(message.id, message);
    }
    const deniedPlugin = agy && (actualPlugins.length !== pluginInputs.size || proposedPlugins.some(message => !pluginInputs.has(message.id))
      || actualPlugins.length > 0 && actual.some(nonReminderPlugin));
    const goalInputs = actual.filter(message => message.source?.kind === 'goal');
    if (agy && goalInputs.length && ctx.get('goals')) {
      const [message] = goalInputs;
      const source = goalRoundSource(message);
      const goal = readCurrentGoal(ctx, agent);
      // The native driver marks a validated reservation as a new request
      // series. Also require the exact claim and current ref, before it is
      // appended and advances the native projection's round counter.
      const native = goalInputs.length === 1 && root === agent && admitted.startsRequestSeries === true
        && claim?.turn === turn && claim.goalRounds?.has(message) && proposed.length === 1 && proposed[0] === message
        && source && goal?.id === source.goalId && goal.revision === source.revision && goal.phase === 'active'
        && goal.activation === 'armed' && goal.roundsStarted + 1 === source.round && source.round <= goal.maxGoalRounds;
      if (!native || signal.aborted) return { kind: 'reject' };
      if (!goalEnabled()) {
        // Do not consume a round or let the driver requeue a denied round.
        ctx.get('goals').disarm(agent);
        return { kind: 'reject' };
      }
      goalIds.add(message.id);
      claim.goal = true;
      claim.blocked = false;
    }
    // The current cwd already travels through the committed DSH directory
    // projection. Display notices never start another ACP prompt.
    const visible = agy ? actual.filter(message => !displayNotice(message)) : actual;
    const inbound = visible.filter(actionable);
    const previous = admissions.get(agent);
    const stillTrusted = previous?.signal === signal && previous?.turn === turn && previous?.trusted;
    const jobIds = new Set();
    let scheduledJob = false, goalJob = false, deniedJob = false;
    for (const message of inbound) if (message.source?.kind === 'tool-jobs' && !matchesBackground(agent, message)) {
      const authority = claimedJobs.get(message);
      if (authority && authority !== 'denied' && messages.includes(message)) {
        jobIds.add(message.id);
        scheduledJob ||= authority === 'scheduled';
        goalJob ||= authority === 'goal';
      } else deniedJob = true;
    }
    const automated = inbound.filter(automation);
    const callbackDecisions = new Map(inbound.filter(message => isCallback(message) || callbackOf(agent, message) === 'goal'
      || schedule?.isGoalRelayId(agent, message)).map(message => [message.id, callbackOf(agent, message) ?? 'denied']));
    const tamperedRelay = [...callbackDecisions.values()].includes('denied')
      || inbound.some(message => rejectedRelays.has(message) || schedule?.isRelayId(agent, message) && !relayAuthority(agent, message));
    const inherited = scheduledBackground || scheduledJob || (previous?.turn === turn && previous?.scheduled)
      || [...callbackDecisions.values()].includes('scheduled') || inbound.some(message => relayAuthority(agent, message));
    const admittedIds = new Set(automated.filter(message => scheduleIds.has(message.id) && messages.includes(message)).map(message => message.id));
    const ownerIds = new Set(inbound.filter(message => carriesOwner(agent, message) && messages.includes(message)).map(message => message.id));
    const pluginReminder = Boolean(pluginInputs.size || !ownerIds.size && previous?.turn === turn && previous?.signal === signal && previous?.pluginReminder);
    const missingAutomation = proposed.some(message => !admittedIds.has(message.id) && !goalIds.has(message.id));
    const candidate = { signal, turn, scheduleIds: admittedIds, goalIds, jobIds, pluginInputs, pluginReminder,
      blockedAutomation: Boolean(badInbox || actual.some(nonOwner) || deniedPlugin || tamperedRelay || deniedJob || missingAutomation
        || automated.length > admittedIds.size + goalIds.size || previous && previous.turn === turn && previous.signal === signal && previous.blockedAutomation),
      scheduled: Boolean(inherited || tamperedRelay || admittedIds.size),
      goal: Boolean(goalIds.size || goalJob || [...callbackDecisions.values()].includes('goal') || previous?.turn === turn && previous?.goal),
      generation: claim?.scheduled ? claim.generation : previous?.turn === turn ? previous?.generation : undefined,
      callbackDecisions, ownerIds };
    if (claim && claim.turn === turn) claim.blocked ||= candidate.blockedAutomation;
    admissions.set(agent, candidate);
    candidate.trusted = Boolean(!candidate.blockedAutomation && root && (inbound.length
      ? accepts(agent, inbound) || !automated.length && candidate.ownerIds.size > 0 : stillTrusted));
    if (candidate.trusted && root === agent) authorizedRoots.add(root);
    const run = root && root !== agent && runs.get(agent);
    if (run && candidate.blockedAutomation) run.trustedDispatch = false;
    else if (run && candidate.trusted && !signal.aborted && (!agy || root.status !== 'running' || admissions.get(root)?.trusted)) {
      run.trustedDispatch = true;
      if (candidate.scheduled) for (const message of inbound) run.scheduledIds.add(message.id);
      if (candidate.goal) run.goalDispatch = true;
    }
    for (const message of inbound) ownerInput.get(agent)?.delete(message.id);
    // A native context refresh can accompany real work, but must not wake a
    // second ACP prompt on its own (e.g. just after update_goal has completed).
    return agy ? { ...admitted, messages: visible.every(message => message.source?.kind === 'runtime-context') ? [] : visible } : admitted;
  }, { global: true, prepend: true });
  ctx.on('subagent/start', ({ id, runId, parentSessionId, local }) => {
    const parent = agents()?.get(parentSessionId);
    const child = local ? agents()?.get(id) : undefined;
    // Cold activation validates the persisted parent catalog, descriptor, and
    // chain before publishing start; intermediate creators need not be live.
    const root = parent ? rootOf(parent) : child && rootOf(child);
    if (!root || local && (!child || rootOf(child) !== root || child.session.header.parentSession !== parentSessionId
      || !(child.session.header.delegationDepth > 0))) return;
    const entries = trees.get(root) ?? new Map();
    const witness = delegation.getStore();
    const parentAdmission = parent && admissions.get(parent);
    const initialAuthorized = Boolean(parentAdmission?.trusted && parent.status === 'running'
      && (!parentAdmission.pluginReminder || pluginRemindersEnabled())
      && (!witness || witness.sender !== parent || !witness.live || witness.trusted));
    const scheduled = Boolean(initialAuthorized && (admissions.get(parent)?.scheduled
      || witness?.live && witness.sender === parent && witness.scheduled));
    const goal = Boolean(initialAuthorized && !scheduled && (admissions.get(parent)?.goal
      || witness?.live && witness.sender === parent && witness.goal));
    const run = { id: runId, parent: parentSessionId, trustedDispatch: initialAuthorized,
      scheduledIds: new Set(), goalDispatch: goal, origin: scheduled ? 'scheduled' : goal ? 'goal' : undefined };
    const initial = child?.inbox.nextTurn.find(row => row.source?.kind === 'user' && !row.source.rpcId && !row.source.principal);
    if (child && run.origin) {
      if (!initial) initialRuns.set(child, run);
      else if (scheduled) { run.scheduledIds.add(initial.id); markRelay(child, initial); }
      else {
        schedule?.markCallback(child, initial, 'goal', run.id);
        callbacks.set(initial, 'goal');
      }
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
    run.ended = true;
    run.scheduledIds.clear();
  }, { global: true });
  function authorize(agent, messages, boundary) {
    const admission = admissions.get(agent);
    const root = rootOf(agent);
    if (admission?.blockedAutomation || root === agent && !admission?.trusted) return false;
    if (agent !== root && root?.status === 'running' && !admissions.get(root)?.trusted) return false;
    if (boundary?.steer) return messages.every(message => carriesOwner(agent, message));
    if (admission?.scheduled && (!scheduleEnabled() || admission.generation?.aborted) || admission?.goal && !goalEnabled()
      || admission?.pluginReminder && !pluginRemindersEnabled()) return false;
    if (admission?.goalIds.size) {
      // After commit, the native projection must have consumed the same round.
      const source = goalRoundSource(messages.find(message => admission.goalIds.has(message.id)));
      const goal = readCurrentGoal(ctx, agent);
      if (!source || goal?.id !== source.goalId || goal.revision !== source.revision
        || goal.phase !== 'active' || goal.activation !== 'armed' || goal.roundsStarted !== source.round) return false;
    }
    const accepted = accepts(agent, messages, boundary);
    if (accepted) {
      const entry = trees.get(root)?.get(agent.id);
      if (entry && entry.initial === undefined) entry.initial = messages.find(row => row.source?.kind === 'user' && !row.source.rpcId)?.id;
    }
    return accepted;
  }
  authorize.isScheduled = agent => Boolean(admissions.get(agent)?.scheduled);
  authorize.isGoal = agent => Boolean(admissions.get(agent)?.goal);
  authorize.isPluginReminder = agent => Boolean(admissions.get(agent)?.pluginReminder);
  const activeClaim = agent => agent.status === 'running' ? claims.get(agent) : undefined;
  authorize.auxiliarySignal = agent => {
    const claim = activeClaim(agent);
    return claim?.scheduled ? claim.generation : undefined;
  };
  authorize.blocksAuxiliary = agent => {
    const claim = activeClaim(agent);
    return Boolean(claim?.blocked || claim?.scheduled && (!scheduleEnabled() || claim.generation?.aborted)
      || (claim?.goal || admissions.get(agent)?.goal && agent.status === 'running') && !goalEnabled()
      || (claim?.pluginReminder || admissions.get(agent)?.pluginReminder && agent.status === 'running') && !pluginRemindersEnabled());
  };
  authorize.mayWake = agent => {
    const root = rootOf(agent);
    return Boolean(root && hasRootAuthority(root) && (root.status !== 'running' || admissions.get(root)?.trusted));
  };
  return authorize;
}
