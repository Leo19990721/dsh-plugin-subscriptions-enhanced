import { createServer } from 'node:http';
import { publicQuotaPlan } from './subscription-quota.js';

export const REMOTE_QUOTA_DEFAULT_PORT = 48619;
const BODY_LIMIT = 4 * 1024;
const GOOGLE_STALE_MS = 5 * 60_000;
const PROVIDERS = ['codex', 'claude', 'grok', 'copilot'];
const SCOPES = ['all', 'antigravity', 'subscriptions'];
const googleGroups = new Map([
  ['gemini', 'Gemini'], ['gemini models', 'Gemini'], ['claude and gpt models', 'Claude and GPT models'],
  ['claude / gpt models', 'Claude and GPT models'], ['gemini 4 neon', 'Gemini 4 Neon'],
  ['gemini 4 hydrogen', 'Gemini 4 Hydrogen'], ['gemini 4 argon', 'Gemini 4 Argon'],
]);
const claudeScopes = { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku', fable: 'Fable' };
const lower = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const percent = value => Math.max(0, Math.min(100, value));
const epoch = value => Number.isFinite(value) && value >= 0 && value <= 8.64e15 ? value : null;
const iso = value => typeof value === 'string' && epoch(Date.parse(value)) !== null
  ? new Date(value).toISOString() : null;

// No free-form upstream text survives the wire projection, not even labels or scopes.
export function redactRemoteGoogleQuota(value) {
  const fetchedAt = iso(value?.fetchedAt);
  const remaining = value?.credits?.remaining;
  if (!fetchedAt || !Number.isFinite(remaining) || remaining < 0 || !Array.isArray(value.windows)) return;
  const windows = [];
  for (const row of value.windows) {
    const resetAt = iso(row?.resetAt);
    if (!Number.isFinite(row?.remainingPercent) || (row.resetAt != null && resetAt === null)) continue;
    const label = lower(row.label);
    const cycle = /\bweekly(?: limit(?: remaining)?)?$/u.test(label) ? 'Weekly limit'
      : /\b(?:5-hour|five hour)(?: limit(?: remaining)?)?$/u.test(label) ? '5-hour limit' : 'Limit';
    windows.push({ group: googleGroups.get(lower(row.group)) ?? 'Other', label: cycle,
      remainingPercent: percent(row.remainingPercent), resetAt });
  }
  if (windows.length) return { fetchedAt, credits: { remaining }, windows };
}

export function remoteGoogleQuotaView(quota, busy, failed, now) {
  const stale = quota && (failed || now - Date.parse(quota.fetchedAt) >= GOOGLE_STALE_MS
    || quota.windows.some(row => Date.parse(row.resetAt) <= now));
  return { status: quota ? (stale ? 'stale' : 'ok') : 'unavailable', busy, failed, quota: quota ?? null };
}

function accountView(provider, account, index, usage, failed, now) {
  const windows = [];
  if (Array.isArray(usage?.windows) && provider !== 'copilot') for (const row of usage.windows) {
    if (!Number.isFinite(row?.usedPercent)) continue;
    const kind = row.kind === 'session' || row.kind === 'weekly' ? row.kind : 'other';
    const model = provider === 'claude' && /^(?:claude[- ])?(opus|sonnet|haiku|fable)(?:[- ]\d+(?:[.-]\d+)*)?$/u.exec(lower(row.scope));
    windows.push({ kind, scope: model ? claudeScopes[model[1]] : '', usedPercent: percent(row.usedPercent),
      resetsAt: epoch(row.resetsAt), durationMs: Number.isFinite(row.durationMs) && row.durationMs > 0 ? row.durationMs : null });
  }
  const supported = provider !== 'copilot' && usage?.supported !== false;
  const refreshFailed = supported && (failed || usage?.refreshFailed === true);
  const stale = windows.length > 0 && (refreshFailed || usage.stale === true || windows.some(row => row.resetsAt !== null && row.resetsAt <= now));
  return { id: `account-${index + 1}`, label: `Account ${index + 1}`, isDefault: index === 0,
    plan: publicQuotaPlan(usage?.plan) ?? publicQuotaPlan(account.plan) ?? null,
    status: !supported ? 'unsupported' : !windows.length ? 'unavailable' : stale ? 'stale' : 'ok',
    loadFailed: refreshFailed && !windows.length, stale, refreshFailed,
    fetchedAt: supported ? epoch(usage?.fetchedAt) : null, retryAt: supported ? epoch(usage?.retryAt) : null, windows };
}

/** Read-only view over existing usage caches. Roster I/O and usage refresh stay off GET. */
export function createRemoteQuotaState({ listAccounts, poolPeek, poolRefresh, googlePeek, googleRefresh, now = Date.now }) {
  const rosters = new Map(), rosterReads = new Map(), failures = new Map(), flights = new Map();
  const stop = new AbortController();

  function loadRoster(provider, replace = false) {
    const existing = rosterReads.get(provider);
    if (existing && !replace) return existing;
    const read = Promise.resolve().then(() => {
      if (!stop.signal.aborted) return listAccounts(provider);
    }).then(rows => {
      if (stop.signal.aborted || rosterReads.get(provider) !== read || !rows) return;
      const accounts = rows.map(({ key, plan }) => ({ key, plan: publicQuotaPlan(plan) }));
      rosters.set(provider, accounts);
      const keys = new Set(accounts.map(row => row.key));
      const failed = failures.get(provider);
      if (failed) for (const key of failed) if (!keys.has(key)) failed.delete(key);
    }).catch(() => { /* Keep the last confirmed roster; never return store errors. */ }).then(async () => {
      if (rosterReads.get(provider) === read) rosterReads.delete(provider);
      else await rosterReads.get(provider); // A newer auth event superseded this read.
      return rosters.get(provider) ?? [];
    });
    rosterReads.set(provider, read);
    return read;
  }

  function run(target, task) {
    if (stop.signal.aborted || flights.has(target)) return;
    const flight = Promise.resolve().then(() => { if (!stop.signal.aborted) return task(); })
      .catch(() => {}).finally(() => flights.delete(target));
    flights.set(target, flight);
  }

  async function refreshProvider(provider) {
    // Copilot has no usage endpoint; its roster is kept current by auth events.
    if (provider === 'copilot' && rosters.has(provider)) return;
    const accounts = await loadRoster(provider);
    if (provider === 'copilot' || stop.signal.aborted) return;
    let failed = failures.get(provider);
    if (!failed) failures.set(provider, failed = new Set());
    await Promise.all(accounts.map(async ({ key }) => {
      try { await poolRefresh(provider, key, true); failed.delete(key); }
      catch { if (!stop.signal.aborted) failed.add(key); }
    }));
  }

  return {
    syncAccounts(provider) { return Promise.all((provider === undefined ? PROVIDERS : [provider]).map(id => loadRoster(id, provider !== undefined))); },
    authChanged(provider, key) {
      if (stop.signal.aborted) return;
      failures.get(provider)?.delete(key);
      void loadRoster(provider, true);
    },
    peek() {
      const time = now();
      const google = googlePeek(time) ?? remoteGoogleQuotaView(undefined, false, false, time);
      const googleBusy = google.busy || flights.has('antigravity');
      const busy = PROVIDERS.some(provider => flights.has(provider));
      return { schemaVersion: 1, generatedAt: new Date(time).toISOString(), refreshing: googleBusy || busy,
        antigravity: { status: google.status, busy: googleBusy, failed: google.failed, quota: google.quota },
        subscriptions: { busy, providers: PROVIDERS.map(provider => ({ provider,
          accounts: (rosters.get(provider) ?? []).map((account, index) => accountView(provider, account, index,
            poolPeek(provider, account.key, time), failures.get(provider)?.has(account.key) === true, time)),
        })) } };
    },
    refresh({ scope = 'all', provider } = {}) {
      if (provider === 'antigravity') scope = 'antigravity';
      if (scope !== 'subscriptions') run('antigravity', () => googleRefresh(stop.signal));
      if (scope !== 'antigravity') for (const target of provider ? [provider] : PROVIDERS) run(target, () => refreshProvider(target));
    },
    dispose() { stop.abort(); },
  };
}

function reply(response, status, body, headers = {}) {
  response.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8', ...headers });
  response.end(JSON.stringify(body));
}

async function readRefreshBody(request) {
  const chunks = [];
  let length = 0;
  // Keep the socket writable if an oversized chunk makes us stop reading early.
  if (Number(request.headers['content-length']) > BODY_LIMIT) return { status: 413 };
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > BODY_LIMIT) return { status: 413 };
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks, length).toString('utf8');
  let value;
  try { value = text.trim() ? JSON.parse(text) : {}; }
  catch { return { status: 400 }; }
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => key !== 'scope' && key !== 'provider')
    || (Object.hasOwn(value, 'scope') && !SCOPES.includes(value.scope))
    || (Object.hasOwn(value, 'provider') && value.provider !== 'antigravity' && !PROVIDERS.includes(value.provider))) return { status: 400 };
  return { value };
}

/** The official Remote loopback tunnel connects to IPv4 and supplies a local Host header. */
export function startRemoteQuotaServer(state, port = REMOTE_QUOTA_DEFAULT_PORT, warn = () => {}) {
  if (port === 0) return;
  const authorities = new Set(['127.0.0.1', 'localhost', `127.0.0.1:${port}`, `localhost:${port}`]);
  const server = createServer(async (request, response) => {
    const method = request.url === '/quota' ? 'GET' : request.url === '/quota/refresh' ? 'POST' : undefined;
    if (!method) return reply(response, 404, { error: 'not-found' });
    if (request.method !== method) return reply(response, 405, { error: 'method-not-allowed' }, { Allow: method });
    if (!authorities.has(request.headers.host) || request.headers.origin !== undefined || request.headers['sec-fetch-site'] === 'cross-site') {
      return reply(response, 403, { error: 'forbidden' });
    }
    try {
      if (method === 'GET') return reply(response, 200, state.peek());
      const { status, value } = await readRefreshBody(request);
      if (response.destroyed) return;
      if (status) {
        if (status === 413) request.resume();
        return reply(response, status, { error: status === 413 ? 'body-too-large' : 'invalid-body' },
          status === 413 ? { Connection: 'close' } : undefined);
      }
      state.refresh(value);
      const snapshot = state.peek();
      return reply(response, 202, { accepted: true, refreshing: snapshot.refreshing, snapshot });
    } catch {
      if (!response.destroyed && !response.headersSent) reply(response, 503, { error: 'unavailable' });
    }
  });
  let closing;
  const close = () => closing ??= new Promise(resolve => {
    state.dispose();
    server.close(() => resolve());
    server.closeAllConnections();
  });
  const unavailable = error => {
    warn(`Local Remote quota service disabled on 127.0.0.1:${port}${error?.code === 'EADDRINUSE' ? ' (port already in use)' : ''}.`);
    void close();
  };
  server.on('error', unavailable);
  try { server.listen(port, '127.0.0.1').unref(); }
  catch (error) { unavailable(error); }
  return { server, close };
}
