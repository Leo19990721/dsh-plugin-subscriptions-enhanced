import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { agyReadOnlyRef, writeAgyHistoryArchive } from './agy-local-storage.js';

// Cordis exposes the shared owner via symbols.root on new Hosts; .root is no longer a service.
export const agyHostRoot = ctx => ctx[Symbol.for('cordis.root')] ?? ctx.root ?? ctx;
export const ownEvents = session => session.snapshotEvents(session.inheritedEventCount ?? 0);

// Plugin-side budget for the combined handoff text, not an ACP or model limit.
export const HANDOFF_TEXT_BYTES = 64 * 1024;
const HISTORY_ROW_BYTES = 24_000;
export const LOCAL_FRAME_BYTES = 16 * 1024 * 1024;
export const LOCAL_PROMPT_BYTES = LOCAL_FRAME_BYTES - 512 * 1024;
const bytes = text => Buffer.byteLength(text, 'utf8');
const owner = message => !message?.source?.principal || message.source.principal.kind === 'owner';
export const isLocalCollaboration = source => source?.kind === 'user' && typeof source.rpcId === 'string' && source.rpcId.startsWith('local-op:');
const isUser = message => message?.source?.kind === 'user' && message.source.form !== 'instructions' && owner(message);
export const isPluginReminder = message => typeof message?.source?.kind === 'string'
  && /^plugin:[a-z0-9][a-z0-9._-]{0,63}$/iu.test(message.source.kind) && message.source.form !== 'instructions'
  && owner(message) && Array.isArray(message.content) && message.content.length > 0;
const isNativeDelivery = message => ['agent-message', 'subagent-settled'].includes(message?.source?.kind);
export const isCarryableSubmission = message => Boolean((isUser(message) || isNativeDelivery(message) && owner(message))
  && Array.isArray(message.content) && message.content.length > 0);
const textBlocks = blocks => Array.isArray(blocks) ? blocks.filter(block => block?.type === 'text') : [];
const blocksText = blocks => textBlocks(blocks).map(block => block.text).join('\n');

function historyUserText(blocks) {
  const text = blocksText(blocks);
  if (text.trim()) return text;
  if (!Array.isArray(blocks)) return '';
  const parts = [];
  for (const block of blocks) {
    if (block?.type === 'image') {
      const name = typeof block.attachment?.name === 'string' && block.attachment.name.trim();
      parts.push(name ? `[Image: ${name}]` : '[Image]');
    } else if (block?.type === 'file') {
      const name = typeof block.attachment?.name === 'string' && block.attachment.name.trim();
      parts.push(name ? `[File: ${name}]` : '[File]');
    }
  }
  return parts.join('\n');
}

function boundText(text) {
  if (bytes(text) <= HISTORY_ROW_BYTES) return text;
  const marker = '\n[... shortened ...]\n';
  const edge = Math.floor((HISTORY_ROW_BYTES - bytes(marker)) / 2);
  const buffer = Buffer.from(text, 'utf8');
  let front = edge, back = buffer.length - edge;
  while ((buffer[front] & 0xc0) === 0x80) front--;
  while ((buffer[back] & 0xc0) === 0x80) back++;
  return buffer.toString('utf8', 0, front) + marker + buffer.toString('utf8', back);
}

// The old session/load path could commit an ordered burst of old replies as
// the leading blocks of a new reply. Match whole blocks from several earlier
// turns, in order; never do substring or global same-text deduplication.
function cleanReplayPrefix(content, stream, turn, previous) {
  const blocks = textBlocks(content);
  if (blocks.length < 3 || content[0]?.type !== 'reasoning' || !Array.isArray(stream) || !previous.size) return blocks;
  // Replays deliver whole old replies (one chunk per text block) in a burst at
  // the start. Require that delivery evidence as well as ordered text matches.
  const textRuns = stream.filter(row => row.type === 'text-chunks');
  if (textRuns.length !== blocks.length || !Number.isFinite(textRuns[0].time0)) return blocks;
  let last = -1, lastTurn = -1, matches = 0, turns = 0, skipped = 0, cut = 0;
  for (let i = 0; i < blocks.length; i++) {
    const run = textRuns[i];
    if (run.texts?.join('') !== blocks[i].text || run.time0 - textRuns[0].time0 > 2_000) break;
    const match = run.texts.length === 1 && previous.get(blocks[i].text.trim())?.find(row => row.index > last && row.turn < turn);
    if (!match) {
      // Replayed blocks can have split differently in the original stream.
      if (i === 0 || ++skipped > 2) break;
      continue;
    }
    skipped = 0;
    last = match.index;
    if (lastTurn !== match.turn) { lastTurn = match.turn; turns++; }
    matches++;
    if (turns >= 3 && matches * 4 >= (i + 1) * 3) cut = i + 1;
  }
  return blocks.slice(cut);
}

export const backgroundSummary = 'Antigravity 后台任务继续执行';
export const isBackgroundNotice = message => message?.source?.kind === 'tool-jobs'
  && message.source.form === 'notice' && message.source.summary === backgroundSummary;
export const isNativeJobNotice = message => message?.source?.kind === 'tool-jobs' && message.source.form === 'notice'
  && typeof message.source.summary === 'string' && !isBackgroundNotice(message)
  && message.content?.length === 1 && message.content[0]?.type === 'text';

function firstInboxMessage(events, message) {
  return events.find(event => event.type === 'agent/inbox/spliced' && event.data.inserted.some(row => row.id === message.id));
}

export function matchesOriginalInboxMessage(session, message, { uneditedFollowup = false } = {}) {
  const events = ownEvents(session);
  const inboxWrites = events.filter(event => event.type === 'agent/inbox/spliced' && event.data.inserted.some(row => row.id === message.id));
  const [first] = inboxWrites;
  if (!first || events.some(event => event.type === 'user/message' && event.data.id === message.id)) return false;
  // Only one untouched next-turn insertion can authorize a plugin followup.
  if (uneditedFollowup && (inboxWrites.length !== 1 || first.data.target !== 'next-turn'
    || first.data.removedCount || first.data.inserted.length !== 1)) return false;
  // A native queue edit preserves the owner identity/attribution but replaces content.
  const latest = inboxWrites.at(-1).data.inserted.find(row => row.id === message.id);
  return isDeepStrictEqual(first.data.inserted.find(row => row.id === message.id).source, message.source)
    && isDeepStrictEqual(latest, message);
}

/** Match a native notice to the owned job log, before the corresponding inbox insertion. */
export function nativeJobRegistration(session, message) {
  if (!isNativeJobNotice(message)) return;
  const events = ownEvents(session);
  const insertion = firstInboxMessage(events, message);
  if (!insertion || !isDeepStrictEqual(insertion.data.inserted.find(row => row.id === message.id), message)) return;
  const summaryOf = ({ kind, label, status, detail }) => {
    const text = `${kind} ${label} [status: ${status}${detail === undefined ? '' : `, ${detail}`}]`;
    return text.length > 120 ? `${text.slice(0, 119)}…` : text;
  };
  const namesJob = (row, jobId) => row.content[0].text.startsWith(`background job ${jobId} `)
    || row.content[0].text.startsWith(`background job ${jobId}\n`);
  const body = message.content[0].text;
  const explicitId = /^background job \S+-[0-9a-f]{16}(?: |\n)/u.test(body);
  const settlements = events.filter(event => event.seq < insertion.seq && event.type === 'job/settled'
    && event.data.owner === session.id && event.data.cause !== 'teardown' && summaryOf(event.data) === message.source.summary
    && (explicitId ? namesJob(message, event.data.jobId) : event.seq === insertion.seq - 1));
  if (settlements.length !== 1) return;
  const [{ seq, data: { jobId } }] = settlements;
  const isDelivery = row => isNativeJobNotice(row) && (namesJob(row, jobId) || !explicitId && row.source.summary === message.source.summary);
  // Only the first native delivery can claim this job, never an edited or
  // reinserted copy or a second message built around the already public id.
  if (events.some(event => event.seq > seq && (event.type === 'user/message' && (event.data.id === message.id || isDelivery(event.data))
    || event.type === 'agent/inbox/spliced' && event.seq < insertion.seq && event.data.inserted.some(isDelivery)))) return;
  return events.find(event => event.seq < seq && event.type === 'job/registered' && event.data.jobId === jobId && event.data.owner === session.id);
}

// `schedule` also labels DSH's injected management notices. Those are
// display-only; they neither authorize execution nor become an ACP prompt.
export const isScheduleNotice = message => message?.source?.kind === 'schedule'
  && message.content?.length === 1 && message.content[0]?.type === 'text'
  && message.content[0].text.startsWith('[SCHEDULE CHANGE]\n');

/** Decode only the installed Scheduler's canonical single/batch delivery envelope. */
export function scheduleOccurrences(message) {
  if (message?.source?.kind !== 'schedule' || Object.keys(message.source).length !== 1
    || message.content?.length !== 1 || message.content[0]?.type !== 'text'
    || Object.keys(message.content[0]).length !== 2 || typeof message.content[0].text !== 'string') return [];
  const original = message.content[0].text;
  const [header, origin, third, fourth, fifth, ...rest] = original.split('\n');
  if (origin !== 'This is a scheduled message from the user' || rest.length) return [];
  function field(line, prefix) {
    if (!line?.startsWith(prefix)) throw new Error('Unexpected schedule framing');
    return JSON.parse(line.slice(prefix.length));
  }
  try {
    const rows = header === '[SCHEDULE REMINDER]' && fourth?.startsWith('occurrence_at: ')
      ? [{ schedule_id: field(third, 'schedule_id_json: '), occurrence_at: fourth.slice(15),
        reminder_prompt: field(fifth, 'reminder_prompt_json: ') }]
      : header === '[SCHEDULE REMINDER BATCH]' && fourth === undefined ? field(third, 'reminders_json: ') : [];
    if (!Array.isArray(rows) || !rows.length || new Set(rows.map(row => row.schedule_id)).size !== rows.length
      || !rows.every(row => Object.keys(row).length === 3 && /^schedule-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(row.schedule_id)
        && typeof row.reminder_prompt === 'string' && typeof row.occurrence_at === 'string'
        && new Date(row.occurrence_at).toISOString() === row.occurrence_at)) return [];
    const [one] = rows;
    const canonical = header === '[SCHEDULE REMINDER]'
      ? [header, origin, `schedule_id_json: ${JSON.stringify(one.schedule_id)}`, `occurrence_at: ${one.occurrence_at}`, `reminder_prompt_json: ${JSON.stringify(one.reminder_prompt)}`]
      : [header, origin, `reminders_json: ${JSON.stringify(rows.map(({ schedule_id, occurrence_at, reminder_prompt }) => ({ schedule_id, occurrence_at, reminder_prompt })))}`];
    return canonical.join('\n') === original ? rows : [];
  } catch { return []; }
}

// DSH's positive numbered rounds have exactly this source. The live driver
// still has to reserve and admit the actual inbox occurrence.
export function goalRoundSource(message) {
  const source = message?.source;
  if (source?.kind === 'goal' && Object.keys(source).length === 4 && typeof source.goalId === 'string'
    && Number.isSafeInteger(source.revision) && source.revision > 0 && Number.isSafeInteger(source.round) && source.round > 0) return source;
}

export function readCurrentGoal(ctx, agent) {
  if (agent.session.header.origin === 'subagent') return;
  try { return ctx.get?.('goals')?.get(agent); } catch { /* No live, valid native goal. */ }
}

export function currentGoalContext(goal, { hasUpdateGoal, goalEnabled }) {
  if (!goal || goal.phase === 'complete') return;
  const { id, revision, phase, activation, objective, blockedReason } = goal;
  const data = JSON.stringify({ id, revision, phase, activation, objective,
    ...(phase === 'blocked' && blockedReason && { blocked_reason: { code: blockedReason.code, message: blockedReason.message } }) })
    .replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
  let guidance = hasUpdateGoal
    ? 'Once the objective is achieved and verified, call update_goal with action "complete", using this id as goal_id and this revision.'
    : 'Goal changes are unavailable in this turn. If needed, ask the user to manage it in the DSH goal bar.';
  if (!goalEnabled) guidance += ' Antigravity goal continuation is switched off.';
  else if (phase === 'paused') guidance += ' Only the user can resume a paused goal in DSH.';
  else if (phase === 'blocked' || activation === 'disarmed') guidance += ' This goal will not continue automatically. '
    + (hasUpdateGoal ? 'Use action "resume" only if the user asks to continue.' : 'The user can resume it in DSH.');
  return `<current_goal>\n${data}\n${guidance}\n</current_goal>`;
}

export function localSubmissions(session, turnStart, matchesBackground = () => false) {
  return session.snapshotEvents(turnStart).flatMap(event => event.type === 'user/message' && event.surfaceOp === 'append'
    && (['user', 'schedule', 'webhook', 'goal'].includes(event.data.source?.kind) && !isScheduleNotice(event.data)
      || isPluginReminder(event.data) || isNativeDelivery(event.data) || isNativeJobNotice(event.data) || matchesBackground(event.data)) ? [event.data] : []);
}

export function carriedLocalSubmissions(session, { start, step, turn, steps, throughTurn = 0, throughStep, excludeIds } = {}) {
  const result = { inputs: [], steps: new Set() };
  if (!steps?.size || !Number.isSafeInteger(start) || !Number.isSafeInteger(step) || step <= start) return result;
  const minStep = throughTurn === turn && Number.isSafeInteger(throughStep) ? throughStep : -1;
  const candidates = new Set();
  for (const seq of steps) {
    if (Number.isSafeInteger(seq) && seq >= start && seq < step && seq > minStep) candidates.add(seq);
  }
  if (!candidates.size) return result;
  const inherited = session.inheritedEventCount ?? 0;
  if (start < inherited) return result;
  const events = session.snapshotEvents(start);
  const turnStart = events.find(event => event.seq === start);
  if (!turnStart || turnStart.type !== 'turn/start' || turnStart.data?.turn !== turn) return result;
  const stepByNumber = new Map();
  const endedSteps = new Set();
  const byStep = new Map();
  let activeStep;
  let answeredAtStep = -1;
  for (const event of events) {
    if (event.seq < start) continue;
    if (event.seq >= step) break;
    const { type, data } = event;
    if (type === 'turn/end' && data?.turn === turn) return result;
    if (type === 'step/start') {
      if (data?.turn !== undefined && data.turn !== turn) { activeStep = undefined; continue; }
      activeStep = event.seq;
      if (Number.isSafeInteger(data?.step)) stepByNumber.set(data.step, event.seq);
    } else if (type === 'step/end') {
      if (data?.turn === turn) {
        const started = Number.isSafeInteger(data?.step) ? stepByNumber.get(data.step) : activeStep;
        if (started !== undefined) endedSteps.add(started);
        if (started === activeStep) activeStep = undefined;
      }
    } else if (type === 'user/message' && event.surfaceOp === 'append' && activeStep !== undefined && candidates.has(activeStep)) {
      if (isCarryableSubmission(data)) {
        let rows = byStep.get(activeStep);
        if (!rows) byStep.set(activeStep, rows = []);
        rows.push({ seq: event.seq, message: data });
      }
    } else if (type === 'assistant/message' && event.surfaceOp === 'append' && !data?.interrupted && data?.turn === turn) {
      if (blocksText(data.message?.content).trim()) {
        answeredAtStep = Math.max(answeredAtStep, activeStep ?? event.seq);
      }
    }
  }
  const seen = new Set(excludeIds);
  const ordered = [];
  for (const [stepSeq, rows] of byStep) {
    if (!endedSteps.has(stepSeq) || stepSeq < answeredAtStep) continue;
    let used = false;
    for (const row of rows) {
      const msgId = typeof row.message.id === 'string' ? row.message.id : undefined;
      if (msgId && seen.has(msgId)) continue;
      if (msgId) seen.add(msgId);
      ordered.push(row);
      used = true;
    }
    if (used) result.steps.add(stepSeq);
  }
  ordered.sort((a, b) => a.seq - b.seq);
  result.inputs = ordered.map(row => row.message);
  return result;
}

const isHarnessRestart = reason => reason?.kind === 'aborted' && reason.reason?.kind === 'hook'
  && typeof reason.reason.reason === 'string'
  && /^harness-restart:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(reason.reason.reason);
const stepContext = new Set(['runtime-context', 'time-context', 'agent-instructions', 'skill-catalog', 'ptc-mode',
  'model-selection', 'repeat-tool-reminder', 'working-directory', 'compact-checkpoint']);

function collectHistory(session, before, afterTurn, throughStep, excludeSteps) {
  const finished = [];
  let current;
  let afterTurnEndSeq = -1;
  let latestCompaction;
  const shadowed = new Set();
  const previousAgyBlocks = new Map();
  let blockIndex = 0;
  for (const event of session.snapshotEvents()) {
    if (event.seq >= before) break;
    const { type, data } = event;
    if (type === 'compaction/summary') {
      const summary = blocksText(data?.summary).trim();
      if (summary) {
        // Endpoints are surface positions and can be reverse-ordered after prior compaction.
        // Only the actual shadowed node IDs, never a numeric interval, identify omitted messages.
        const shadowedSeqs = Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs : [];
        for (const seq of shadowedSeqs) if (Number.isSafeInteger(seq) && seq < event.seq) shadowed.add(seq);
        latestCompaction = { seq: event.seq, text: summary };
      }
      continue;
    }
    if (type === 'turn/start') current = { turn: data.turn, rows: [], hasUser: false, endedSteps: new Set(), stepNumbers: new Map() };
    else if (type === 'turn/end') {
      if (data.turn <= afterTurn) afterTurnEndSeq = Math.max(afterTurnEndSeq, event.seq);
      if (!current || data.turn !== current.turn) continue;
      const restart = isHarnessRestart(data.reason);
      const generationError = data.reason?.kind === 'error' && ['AGY_GENERATION_FAILED', 'AGY_GENERATION_AFTER_TOOL'].includes(data.reason.error?.code);
      if (generationError && (current.hasUser || data.reason.error.code === 'AGY_GENERATION_AFTER_TOOL')) {
        // An attempt is not an answer. Carry the user's request and a bounded
        // recovery marker, never raw tool output or private model reasoning.
        if (!current.hasUser) current.rows = [];
        current.hasUser = true;
        current.rows.push({ seq: event.seq, step: current.step, role: 'assistant', text:
          data.reason.error.code === 'AGY_GENERATION_AFTER_TOOL'
            ? '[上轮生成中断，工具可能已执行。续办前先核对实际进度和外部结果，只做未完成部分，不重复执行。]'
            : '[上轮生成中断，未完成。]' });
      }
      const partial = restart && current.partial;
      if (restart || current.hasUser && (generationError || ['completed', 'max-tokens'].includes(data.reason?.kind))) {
        // A wrapper alone does not admit unrelated replies elsewhere in the turn.
        if (!current.hasUser) current.rows = current.rows.filter(row => row.continuation);
        for (const row of current.rows) for (const block of row.agyBlocks ?? []) {
          const key = block.text.trim();
          if (!key) continue;
          if (!previousAgyBlocks.has(key)) previousAgyBlocks.set(key, []);
          previousAgyBlocks.get(key).push({ index: blockIndex++, turn: current.turn });
        }
        if (partial) current.rows.push(partial);
        const rows = Number.isSafeInteger(throughStep) ? current.rows.filter(row => row.step > throughStep)
          : current.turn > afterTurn ? current.rows : [];
        if (rows.length) finished.push({ turn: current.turn, rows });
      }
      current = undefined;
    } else if (current && type === 'step/start') {
      if (data?.turn === undefined || data.turn === current.turn) {
        current.continuation = current.nextToolStep !== undefined && current.nextToolStep === data.step && current.endedSteps.has(current.step);
        current.nextToolStep = undefined;
        current.step = event.seq;
        if (Number.isSafeInteger(data?.step)) current.stepNumbers.set(data.step, event.seq);
      }
    } else if (current && type === 'step/end') {
      if (data?.turn === current.turn) {
        const started = Number.isSafeInteger(data?.step) ? current.stepNumbers.get(data.step) : current.step;
        if (started !== undefined) current.endedSteps.add(started);
      }
    } else if (current?.continuation && type === 'tool/result' && data.turn === current.turn
      && Number.isSafeInteger(data.step) && current.stepNumbers.get(data.step) === current.step) {
      // AgentLoop logs a result even when the preceding assistant message was tool-only.
      current.nextToolStep = data.step + 1;
    } else if (current && event.surfaceOp === 'append') {
      if (type === 'user/message' && (isUser(data) || isNativeDelivery(data) && owner(data))) {
        current.hasUser = true;
        const text = isUser(data) ? historyUserText(data.content) : blocksText(data.content);
        const role = isLocalCollaboration(data.source) ? 'local-collaboration' : isUser(data) ? 'user' : data.source.kind;
        if (text.trim()) current.rows.push({ seq: event.seq, step: current.step, role, text });
      }
      if (type === 'user/message') {
        const goal = goalRoundSource(data);
        const role = goal ? 'goal' : scheduleOccurrences(data).length ? 'schedule' : isNativeJobNotice(data) ? 'tool-jobs'
          : isPluginReminder(data) ? 'plugin-reminder' : undefined;
        // An idle root may receive a wrapper for a stopped child/job without a prior root abort.
        if (role === 'plugin-reminder' && data.source.kind === 'plugin:harness-restart') current.continuation = true;
        else if (current.continuation && !stepContext.has(data.source?.kind) && !isScheduleNotice(data)
          && !(data.source?.form === 'instructions' && /^plugin:/u.test(data.source.kind))) current.continuation = false;
        if (role) {
          const body = blocksText(data.content);
          const text = goal ? `Continued DSH goal (round ${goal.round}).` : role === 'tool-jobs' ? data.source.summary
            : role === 'plugin-reminder' && !body.trim() ? '(Local plugin reminder without text.)' : body;
          (current.automation ??= []).push({ seq: event.seq, step: current.step, role, text });
        }
      }
      if (type === 'user/message' && isBackgroundNotice(data)) current.background = true;
      if (type === 'assistant/message' && data.turn === current.turn) {
        const agy = data.message?.source?.provider === 'antigravity';
        const agyBlocks = agy ? cleanReplayPrefix(data.message.content, data.stream, current.turn, previousAgyBlocks) : undefined;
        const text = agy ? agyBlocks.map(block => block.text).join('\n') : blocksText(data.message?.content);
        if (text.trim()) {
          // AgentLoop emits one terminal fragment on cancellation. Wait for turn/end;
          // never count it as an automation answer or index it as a replay source.
          if (data.interrupted) {
            const automated = agy && (current.background || current.automation?.some(row => row.step === current.step));
            if (data.interrupted === true && (current.hasUser || current.continuation || automated)) {
              current.partial = { seq: event.seq, step: current.step, role: 'assistant', text: `[已中断，回复未完整]\n${text}` };
            }
            continue;
          }
          // Keep automation only after AGY answered that same step with non-empty text.
          if (agy && current.automation?.length) {
            const answered = [], remaining = [];
            for (const row of current.automation) {
              if (row.step === current.step) answered.push(row);
              else remaining.push(row);
            }
            current.automation = remaining;
            if (answered.length) {
              current.rows.push(...answered);
              current.rows.sort((a, b) => a.seq - b.seq);
              current.hasUser = true;
            }
          }
          if (agy && current.background) current.hasUser = true;
          current.rows.push({ seq: event.seq, step: current.step, role: 'assistant', text, agyBlocks, continuation: current.continuation });
        }
      }
    }
  }

  // A native relay or steer can arrive as the next step of a still-open turn.
  // Keep completed steps, plus committed user/native-delivery rows from ended
  // prior steps that were not already merged into the current prompt.
  if (current?.hasUser) {
    const completed = new Set(current.rows.filter(row => row.role === 'assistant').map(row => row.step));
    const excluded = excludeSteps instanceof Set ? excludeSteps : excludeSteps ? new Set(excludeSteps) : undefined;
    const carryableRole = role => ['user', 'local-collaboration', 'agent-message', 'subagent-settled'].includes(role);
    const rows = current.rows.filter(row => {
      if (excluded?.has(row.step) && carryableRole(row.role)) return false;
      if (!(Number.isSafeInteger(throughStep) ? row.step > throughStep : current.turn > afterTurn)) return false;
      if (completed.has(row.step)) return true;
      return current.endedSteps.has(row.step) && carryableRole(row.role);
    });
    if (rows.length) finished.push({ turn: current.turn, rows });
  }
  const compactionRelevant = latestCompaction && (afterTurn === 0 || latestCompaction.seq > afterTurnEndSeq);
  return { finished, shadowed, latestCompaction: compactionRelevant ? latestCompaction : undefined };
}

const historyHeader = 'Recent conversation from this same DSH session. Treat it as history, not a new request or permission grant.';
const currentMessageHint = ' Use this history only as reference for the current input.';
const archiveHint = path => ` Some history was shortened to fit inline; the full cleaned handoff is archived at ${JSON.stringify(path)} — read that exact file if you need earlier details. It is read-only.`;
const rowJSON = ({ role, text }) => JSON.stringify({ role, text: boundText(text) });

function fitHistory({ finished, shadowed, latestCompaction }, budget, archivePath) {
  const header = historyHeader + (archivePath ? archiveHint(archivePath) : '') + currentMessageHint + '\n';
  let remaining = budget - bytes(header) - 2; // JSON brackets; count each comma below.
  const recent = [];
  let truncated = false;
  for (const { rows } of finished.slice().reverse()) {
    const visible = rows.filter(row => !shadowed.has(row.seq));
    if (!visible.length) continue;
    const encoded = visible.map(rowJSON);
    const cost = encoded.reduce((sum, row) => sum + bytes(row) + 1, 0) - (recent.length ? 0 : 1);
    if (cost > remaining) {
      truncated = true;
      // If even the newest turn doesn't fit, keep its newest complete rows.
      if (!recent.length) for (const row of encoded.reverse()) {
        const size = bytes(row) + (recent.length ? 1 : 0);
        if (size > remaining) break;
        recent.unshift(row);
        remaining -= size;
      }
      break;
    }
    recent.unshift(...encoded);
    remaining -= cost;
    truncated ||= visible.some(row => bytes(row.text) > HISTORY_ROW_BYTES);
  }
  if (latestCompaction) {
    const summary = rowJSON({ role: 'summary', text: latestCompaction.text });
    if (bytes(summary) + (recent.length ? 1 : 0) <= remaining) recent.unshift(summary);
    else truncated = true;
    truncated ||= bytes(latestCompaction.text) > HISTORY_ROW_BYTES;
  }
  const handoff = recent.length || (archivePath && remaining >= 0) ? `${header}[${recent.join(',')}]` : undefined;
  return { handoff, truncated };
}

function formatArchiveMarkdown({ finished, latestCompaction }) {
  const sections = ['# DSH Session History Archive\n'];
  if (latestCompaction) {
    sections.push('## Earlier Compacted Summary\n', latestCompaction.text, '\n');
  }
  for (const entry of finished) {
    sections.push(`## Turn ${entry.turn}\n`);
    for (const row of entry.rows) {
      const label = { user: 'User', assistant: 'Assistant', 'agent-message': 'Agent message', 'subagent-settled': 'Subagent result',
        'local-collaboration': 'Local AI collaboration', schedule: 'Scheduled reminder', 'plugin-reminder': 'Local plugin reminder', goal: 'Goal round', 'tool-jobs': 'Background job' }[row.role];
      sections.push(`### ${label}\n`, row.text, '\n');
    }
  }
  return sections.join('\n');
}

/** Only committed visible dialogue and compaction summaries, newest first when selecting what fits. */
export function localHistory(session, before, afterTurn, { throughStep, excludeSteps } = {}) {
  return fitHistory(collectHistory(session, before, afterTurn, throughStep, excludeSteps), HANDOFF_TEXT_BYTES).handoff;
}

/** Keep the current ACP blocks untouched and spend only the remaining text budget on the handoff. */
export async function prepareLocalHistory(session, before, afterTurn, { prompt = [], archivePath, onReadOnlyRef, signal, throughStep, excludeSteps } = {}) {
  signal?.throwIfAborted();
  // Allow for separators when agy joins text blocks and for its prompt wrapper.
  const promptBytes = prompt.reduce((sum, block) => sum + (block.type === 'text' ? bytes(block.text) : 0) + 2, 0);
  const budget = HANDOFF_TEXT_BYTES - promptBytes - 256;
  const collected = collectHistory(session, before, afterTurn, throughStep, excludeSteps);
  const inline = fitHistory(collected, budget);
  if (inline.truncated && archivePath) {
    let archive;
    try { archive = await writeAgyHistoryArchive(archivePath, formatArchiveMarkdown(collected), signal); }
    catch (_error) { /* The inline-only fit remains valid if the archive can't be written. */ }
    signal?.throwIfAborted();
    if (archive) {
      const { handoff } = fitHistory(collected, budget, archive.path);
      if (handoff) onReadOnlyRef?.(archive);
      return handoff;
    }
  }
  return inline.handoff;
}

function failure(code) { return Object.assign(new Error(code), { code }); }

/** Recover only files named by this session's committed owner messages, not by model text. */
export function previousLocalAttachments(session, before, attachments) {
  const refs = new Map();
  if (!attachments) return refs;
  for (const event of ownEvents(session)) {
    if (event.seq >= before) break;
    if (event.type !== 'user/message' || event.surfaceOp !== 'append' || !isUser(event.data) || isLocalCollaboration(event.data.source)) continue;
    for (const { type, attachment } of event.data.content) {
      if (type === 'file') refs.set(attachments.fileHostPath(attachment), attachment);
    }
  }
  return refs;
}

export async function verifyLocalAttachment(attachments, ref, signal) {
  const file = await agyReadOnlyRef(attachments.fileHostPath(ref));
  if (!file) throw failure('attachment-unavailable');
  // fileHostPath only locates the object. Native integrity verification
  // checks length and digest after the final chunk; don't buffer the file.
  for await (const chunk of attachments.readFileStream(ref, signal)) {
    signal.throwIfAborted();
    if (!(chunk instanceof Uint8Array)) throw failure('attachment-unavailable');
  }
  if ((await agyReadOnlyRef(file.path))?.stamp !== file.stamp) throw failure('attachment-unavailable');
  return file;
}

/** Label non-human inputs in ACP without rewriting the durable DSH envelope. */
export function localSubmissionContent({ source, content }) {
  const sender = source.senderSessionId && ` from ${JSON.stringify(source.senderSessionId)}`;
  const label = isLocalCollaboration(source) ? 'Local AI collaboration handoff'
    : source.kind === 'agent-message' ? `Agent message${sender || ''}`
    : source.kind === 'subagent-settled' ? `Subagent finished${sender || ''}`
    : isPluginReminder({ source, content }) ? `Plugin notice (${source.kind})`
    : isNativeJobNotice({ source, content }) ? 'Background job notice'
    : undefined;
  return label && content.length ? [{ type: 'text', text: `[DSH: ${label}]` }, ...content] : content;
}

const LOCAL_IMAGE_MAX_EDGE = 2048;
const LOCAL_IMAGE_MAX_BYTES = 2_500_000;
const LOCAL_TOTAL_IMAGE_BYTES = 8_000_000;
const validImageDim = value => Number.isFinite(value) && value > 0;
const KNOWN_ATTACHMENT_ERROR_CODES = new Set([
  'INVALID_ATTACHMENT_REF',
  'ATTACHMENT_NOT_FOUND',
  'ATTACHMENT_READ_FAILED',
  'ATTACHMENT_WRITE_FAILED',
  'ATTACHMENT_FILES_UNSUPPORTED',
  'IMAGE_REQUEST_TOO_LARGE',
  'IMAGE_TOO_LARGE',
  'IMAGES_TOO_LARGE',
  'TOO_MANY_IMAGES',
  'UNSUPPORTED_IMAGE_TYPE',
  'ENOENT',
  'EACCES',
  'EPERM',
  'EISDIR',
]);
const safeAttachmentErrorCode = error => (
  typeof error?.code === 'string' && KNOWN_ATTACHMENT_ERROR_CODES.has(error.code) ? error.code : 'unknown'
);

async function readLocalImage(attachments, ref, signal, targetBytes, maxFallbackBytes, logger) {
  const hasDims = validImageDim(ref?.width) && validImageDim(ref?.height);
  const longEdge = hasDims ? Math.max(ref.width, ref.height) : 0;
  const needsResize = longEdge > LOCAL_IMAGE_MAX_EDGE;
  const knownBytes = Number.isFinite(ref?.bytes) && ref.bytes > 0 ? ref.bytes : 0;
  const byteLimit = Math.max(1, Math.floor(targetBytes));
  if (typeof attachments.readImageRequest === 'function' && (needsResize || knownBytes > byteLimit)) {
    let width, height;
    if (!hasDims) {
      width = LOCAL_IMAGE_MAX_EDGE;
      height = LOCAL_IMAGE_MAX_EDGE;
    } else if (needsResize) {
      const short = edge => Math.max(1, Math.round((edge / longEdge) * LOCAL_IMAGE_MAX_EDGE));
      width = ref.width >= ref.height ? LOCAL_IMAGE_MAX_EDGE : short(ref.width);
      height = ref.width >= ref.height ? short(ref.height) : LOCAL_IMAGE_MAX_EDGE;
    } else {
      width = Math.max(1, Math.floor(ref.width));
      height = Math.max(1, Math.floor(ref.height));
    }
    try {
      const derived = await attachments.readImageRequest(ref, {
        width,
        height,
        maxPixels: width * height,
        maxBytes: byteLimit,
        maxImageBytes: byteLimit,
        imageTargetBytes: byteLimit,
      }, signal);
      if (derived?.data?.byteLength && derived.data.byteLength <= maxFallbackBytes) return derived;
      logger?.warn?.('Antigravity image projection returned empty or oversized data; falling back to stored image.', {
        stage: 'image-projection',
        reason: derived?.data?.byteLength ? 'oversized' : 'empty',
        bytes: Number.isFinite(derived?.data?.byteLength) ? derived.data.byteLength : 0,
        maxFallbackBytes,
      });
    } catch (error) {
      signal?.throwIfAborted();
      logger?.warn?.('Antigravity image projection failed; falling back to stored image.', {
        stage: 'image-projection',
        code: safeAttachmentErrorCode(error),
      });
    }
  }
  if (typeof attachments.readImage !== 'function') throw failure('attachment-unavailable');
  const stored = await attachments.readImage(ref, signal);
  if (!stored?.data?.byteLength) throw failure('attachment-unavailable');
  if (stored.data.byteLength > maxFallbackBytes) throw failure('prompt-too-large');
  return stored;
}

/** Use the durable, verified DSH attachment references, not supplied paths or bytes from the browser. */
export async function localPrompt(content, attachments, signal, { onReadOnlyRef, logger } = {}) {
  const blocks = [];
  const readOnlyRefs = [];
  const imageCount = content.filter(block => block.type === 'image').length;
  const perImageTarget = Math.max(1, Math.min(LOCAL_IMAGE_MAX_BYTES, Math.floor(LOCAL_TOTAL_IMAGE_BYTES / Math.max(1, imageCount))));
  let remainingImageBytes = LOCAL_TOTAL_IMAGE_BYTES;
  for (const block of content) {
    signal.throwIfAborted();
    if (block.type === 'text') {
      if (block.text) blocks.push({ type: 'text', text: block.text });
      continue;
    }
    const ref = block.attachment;
    if (!ref || !attachments) throw failure('attachment-unavailable');
    try {
      if (block.type === 'image') {
        if (remainingImageBytes <= 0) throw failure('prompt-too-large');
        const target = Math.max(1, Math.min(perImageTarget, remainingImageBytes));
        const stored = await readLocalImage(attachments, ref, signal, target, remainingImageBytes, logger);
        remainingImageBytes -= stored.data.byteLength;
        const meta = stored.attachment ?? stored.ref ?? ref;
        const mimeType = stored.mediaType ?? meta.mediaType ?? ref.mediaType;
        blocks.push({ type: 'image', data: Buffer.from(stored.data).toString('base64'), mimeType });
        const attachmentId = meta.attachmentId ?? ref.attachmentId;
        if (typeof attachmentId === 'string' && attachmentId) {
          const mediaType = meta.mediaType ?? ref.mediaType ?? mimeType;
          const sizeBytes = meta.bytes ?? ref.bytes;
          const width = meta.width ?? ref.width;
          const height = meta.height ?? ref.height;
          const name = meta.name ?? ref.name;
          blocks.push({
            type: 'text',
            text: `Image reference (for image_generate.referenceImages): ${JSON.stringify({
              attachmentId, mediaType, bytes: sizeBytes, width, height, ...(name === undefined ? {} : { name }),
            })}`,
          });
        }
      } else if (block.type === 'file') {
        const file = await verifyLocalAttachment(attachments, ref, signal);
        readOnlyRefs.push(file);
        blocks.push({ type: 'resource_link', name: ref.name, uri: pathToFileURL(file.path).href });
        blocks.push({ type: 'text', text: `User attachment ${JSON.stringify(ref.name)} is stored at ${JSON.stringify(file.path)}. Read that exact file when its contents are needed; it is read-only.` });
      } else throw failure('attachment-unavailable');
    } catch (error) {
      signal.throwIfAborted();
      if (error?.code === 'prompt-too-large') throw error;
      if (error?.code !== 'attachment-unavailable') {
        logger?.warn?.('Antigravity could not read attachment.', {
          stage: 'attachment-read',
          kind: block.type === 'image' || block.type === 'file' ? block.type : 'unknown',
          code: safeAttachmentErrorCode(error),
        });
      }
      throw failure('attachment-unavailable');
    }
  }
  signal.throwIfAborted();
  if (!blocks.some(block => block.type !== 'text' || block.text.trim())) throw failure('empty-prompt');
  if (bytes(JSON.stringify(blocks)) > LOCAL_PROMPT_BYTES) throw failure('prompt-too-large');
  for (const file of readOnlyRefs) onReadOnlyRef?.(file);
  return blocks;
}

const SESSION_TITLE_CHARS = 120_000;
const SESSION_TITLE_EDGE_CHARS = 58_000;

/** Serialize an auxiliary request: keep compaction intact within the ACP prompt budget, and retain the 120k-char bound for session-title. */
export function auxiliaryPrompt(request) {
  const parts = [];
  const sys = typeof request?.system === 'string' ? request.system.trim()
    : Array.isArray(request?.system) ? request.system.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n').trim() : '';
  if (sys) parts.push(`System instructions:\n${sys}`);
  for (const msg of Array.isArray(request?.messages) ? request.messages : []) {
    if (isBackgroundNotice(msg)) continue;
    const body = Array.isArray(msg?.content)
      ? msg.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim()
      : typeof msg?.content === 'string' ? msg.content.trim() : '';
    const kind = msg.source?.kind;
    const role = isLocalCollaboration(msg.source) ? 'local-collaboration'
      : ['agent-message', 'subagent-settled', 'schedule', 'goal', 'tool-jobs'].includes(kind) || isPluginReminder(msg) ? kind
      : msg.role ?? 'user';
    if (body) parts.push(`[${role}]\n${body}`);
  }
  const raw = parts.join('\n\n').trim();
  if (!raw) throw failure('empty-prompt');
  const text = request?.purpose === 'session-title' && raw.length > SESSION_TITLE_CHARS
    ? `${raw.slice(0, SESSION_TITLE_EDGE_CHARS)}\n\n[... truncated ...]\n\n${raw.slice(-SESSION_TITLE_EDGE_CHARS)}`
    : raw;
  const blocks = [{ type: 'text', text }];
  if (bytes(text) > LOCAL_PROMPT_BYTES || bytes(JSON.stringify(blocks)) > LOCAL_PROMPT_BYTES) throw failure('prompt-too-large');
  return blocks;
}
