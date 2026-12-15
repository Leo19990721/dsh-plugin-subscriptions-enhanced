import { randomBytes } from 'node:crypto';

export const AGY_DIAGNOSTICS_VERSION = 1;

export function createCorrelationId() {
  return randomBytes(4).toString('hex');
}

const safeInt = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
  ? value : undefined;
const safeNum = value => typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const CORR_RE = /^[0-9a-f]{8,16}$/u;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/u;
const TOKEN_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/u;

const ALLOWED_EVENTS = new Set(['open', 'turn', 'park', 'retire', 'close']);
const ALLOWED_ORIGINS = new Set(['main', 'subagent']);
const ALLOWED_PURPOSES = new Set(['chat', 'background', 'compaction', 'session-title']);
const ALLOWED_OPEN_MODES = new Set(['reuse', 'reuse-parked', 'resume', 'new']);
const ALLOWED_CONSISTENCY = new Set(['absent', 'exact', 'plus-thought', 'mismatch']);
const ALLOWED_USAGE_KINDS = new Set(['reported', 'context-only', 'unknown']);
const ALLOWED_COLD = new Set([true, false, 'unknown']);
const ALLOWED_ROUTE_FIELDS = new Set([
  'mode', 'approvalPolicy', 'workspaceRoot', 'additionalWritableRoots',
  'preset', 'persona', 'workspace', 'proxy', 'compaction',
  'useMcp', 'nativeTodo', 'nativeReadImage', 'nativeSchedules',
  'terminalTools', 'declarations', 'cwd',
]);

const matchToken = (value, re) => typeof value === 'string' && re.test(value) ? value : undefined;

/** Allowlist-only telemetry record; never admits raw IDs, paths, fingerprints, route keys or content. */
export function sanitizeAgyDiagnostic(payload) {
  if (!payload || typeof payload !== 'object') return undefined;
  if (!ALLOWED_EVENTS.has(payload.event)) return undefined;
  const record = { v: AGY_DIAGNOSTICS_VERSION, event: payload.event };
  const corr = matchToken(payload.corr, CORR_RE);
  if (corr) record.corr = corr;
  if (ALLOWED_ORIGINS.has(payload.origin)) record.origin = payload.origin;
  if (ALLOWED_PURPOSES.has(payload.purpose)) record.purpose = payload.purpose;
  const turn = safeInt(payload.turn);
  if (turn !== undefined) record.turn = turn;
  const step = safeInt(payload.step);
  if (step !== undefined) record.step = step;
  const model = matchToken(payload.model, MODEL_RE);
  if (model) record.model = model;
  if (ALLOWED_OPEN_MODES.has(payload.openMode)) record.openMode = payload.openMode;
  const closeReason = matchToken(payload.closeReason, TOKEN_RE);
  if (closeReason) record.closeReason = closeReason;
  const freshReason = matchToken(payload.freshReason, TOKEN_RE);
  if (freshReason) record.freshReason = freshReason;
  if (typeof payload.resumeFallback === 'boolean') record.resumeFallback = payload.resumeFallback;
  if (Array.isArray(payload.changedFields)) {
    const fields = [...new Set(payload.changedFields.filter(name => ALLOWED_ROUTE_FIELDS.has(name)))];
    if (fields.length) record.changedFields = fields;
  }
  const idleMs = safeInt(payload.idleMs);
  if (idleMs !== undefined) record.idleMs = idleMs;
  const outcome = matchToken(payload.outcome, TOKEN_RE);
  if (outcome) record.outcome = outcome;
  if (typeof payload.compactionChanged === 'boolean') record.compactionChanged = payload.compactionChanged;
  if (ALLOWED_USAGE_KINDS.has(payload.usageKind)) record.usageKind = payload.usageKind;
  for (const key of ['rawInput', 'cacheRead', 'cacheWrite', 'output', 'contextUsed', 'contextSize']) {
    const num = safeInt(payload[key]);
    if (num !== undefined) record[key] = num;
  }
  if (typeof payload.thoughtPresent === 'boolean') record.thoughtPresent = payload.thoughtPresent;
  if (typeof payload.totalPresent === 'boolean') record.totalPresent = payload.totalPresent;
  if (ALLOWED_CONSISTENCY.has(payload.totalConsistency)) record.totalConsistency = payload.totalConsistency;
  const cacheHitPct = safeNum(payload.cacheHitPct);
  if (cacheHitPct !== undefined) record.cacheHitPct = cacheHitPct;
  if (ALLOWED_COLD.has(payload.coldCache)) record.coldCache = payload.coldCache;
  return record;
}

export function emitAgyDiagnostic(logger, payload) {
  try {
    if (typeof logger?.debug !== 'function') return;
    const record = sanitizeAgyDiagnostic(payload);
    if (!record) return;
    Promise.resolve(logger.debug(`agy-cache-diag ${JSON.stringify(record)}`)).catch(() => {});
  } catch {
    // Diagnostics must never disrupt chat execution.
  }
}
