import { readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { listenLocalHttp } from './agy-local-http.js';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

const timeoutMs = 5_000;

function canonicalPath(value) {
  try { return realpathSync.native(value); }
  catch { return resolve(value); }
}

function isDirectExecution() {
  const entry = process.argv[1];
  if (typeof entry !== 'string' || !entry.trim() || typeof import.meta.filename !== 'string' || !import.meta.filename.trim()) return false;
  const left = canonicalPath(entry);
  const right = canonicalPath(import.meta.filename);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

// Private per-process preflight. This endpoint returns a decision only;
// it neither returns file contents nor grants ACP permission.
export async function openAgyFileHook({ readOnly, reason, captureLease }, check) {
  const key = randomUUID();
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== `/${key}`) { res.writeHead(403).end(); return; }
    // Pin the originating turn lease before reading the async request body so a
    // slow request from a retired or parked turn cannot borrow a later turn's access.
    const ended = new AbortController();
    res.on('close', () => ended.abort());
    const signal = AbortSignal.any([ended.signal, AbortSignal.timeout(timeoutMs - 1_000)]);
    try {
      const lease = captureLease ? captureLease() : true;
      if (!lease) { res.writeHead(403).end(); return; }
      let bytes = 0;
      const parts = [];
      for await (const part of req) {
        if ((bytes += part.length) > 128 * 1024) { res.writeHead(413).end(); return; }
        parts.push(part);
      }
      if (captureLease && captureLease() !== lease) { res.writeHead(403).end(); return; }
      const { read, paths } = JSON.parse(Buffer.concat(parts));
      const allowed = (read === true || read === false && !readOnly) && Array.isArray(paths) && paths.length >= 1 && paths.length <= 2
        && paths.every(path => typeof path === 'string') && await check(paths, read, signal, lease);
      const stillValid = !captureLease || captureLease() === lease;
      if (!res.destroyed) res.writeHead(allowed && stillValid && !signal.aborted ? 204 : 403).end();
    } catch { if (!res.destroyed) res.writeHead(403).end(); }
  });
  await listenLocalHttp(server);
  server.unref();
  return {
    // Let the shell expand trusted child-only values, not paths interpolated into
    // cmd syntax. Scope ELECTRON_RUN_AS_NODE strictly to the hook command itself.
    command: process.platform === 'win32'
      ? (process.versions.electron
        ? 'set "ELECTRON_RUN_AS_NODE=1" && "%DSH_AGY_HOOK_NODE%" "%DSH_AGY_HOOK_SCRIPT%"'
        : '"%DSH_AGY_HOOK_NODE%" "%DSH_AGY_HOOK_SCRIPT%"')
      : (process.versions.electron
        ? 'ELECTRON_RUN_AS_NODE=1 "$DSH_AGY_HOOK_NODE" "$DSH_AGY_HOOK_SCRIPT"'
        : '"$DSH_AGY_HOOK_NODE" "$DSH_AGY_HOOK_SCRIPT"'),
    timeout: timeoutMs / 1_000,
    env: {
      DSH_AGY_HOOK_NODE: process.execPath,
      DSH_AGY_HOOK_SCRIPT: import.meta.filename,
      DSH_AGY_HOOK_URL: `http://127.0.0.1:${server.address().port}/${key}`,
      DSH_AGY_HOOK_REASON: reason,
    },
    close() { return new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); },
  };
}

if (isDirectExecution()) {
  let allowed = false;
  try {
    const { toolCall } = JSON.parse(readFileSync(0, 'utf8'));
    const { name, args } = toolCall;
    if (['read_file', 'write_file', 'edit_file'].includes(name)) {
      const paths = [args.Path, args.path].filter(path => path !== undefined);
      const response = await fetch(process.env.DSH_AGY_HOOK_URL, {
        method: 'POST', body: JSON.stringify({ read: name === 'read_file', paths }),
        signal: AbortSignal.timeout(timeoutMs - 1_500), redirect: 'error',
      });
      allowed = response.status === 204;
    }
  } catch { /* An unavailable preflight must not allow a built-in file tool. */ }
  console.log(JSON.stringify(allowed ? { decision: 'allow' } : { decision: 'deny', reason: process.env.DSH_AGY_HOOK_REASON
    ?? 'DSH file preflight is unavailable. Use DSH native tools and continue with a reply.' }));
}
