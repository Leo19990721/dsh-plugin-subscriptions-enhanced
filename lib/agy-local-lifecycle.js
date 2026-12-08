import { createHash, randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, mkdtemp, readFile, readdir, rename, rm, rmdir, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { agyPathKey } from './agy-launch.js';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { ensureAgyDirectory, ordinaryAgyDirectory, ordinaryAgyFile, removeAgySessionCaches } from './agy-local-storage.js';
import { isAgySessionId } from './agy-session.js';

const minute = 60_000;
const cacheCooldown = 10 * minute;
const orphanGrace = 24 * 60 * minute;
const leaseRecheckMs = 50;
const leaseWaitMs = 3_000;
const ownerFile = dir => join(dir, '.dsh-session-owner');
const stateName = /^[a-f0-9]{64}$/u;
const leaseName = /^[0-9a-f-]{36}\.json$/u;
const missing = error => error?.code === 'ENOENT';
const locked = error => ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(error?.code);
const leaseCleanupFault = cause => Object.assign(new Error('Antigravity lease cleanup failed', { cause }), { code: 'lease-cleanup-failed' });
// The exact released lease survives runtime replacement, not a PID-only guess
// about whether another live owner still has binding writes to finish.
const held = globalThis[Symbol.for('dsh-subscriptions-enhanced.agy-held-leases')] ??= new Set();
const retiring = globalThis[Symbol.for('dsh-subscriptions-enhanced.agy-retiring-leases')] ??= new Map();
const entryAt = path => lstat(path).catch(error => { if (!missing(error)) throw error; });
const readJson = async path => {
  if (!await ordinaryAgyFile(path)) return;
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (!missing(error) && !(error instanceof SyntaxError)) throw error; }
};
const isPid = pid => Number.isSafeInteger(pid) && pid > 0;
export const agyStateKey = id => createHash('sha256').update(id).digest('hex');

function processExists(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

async function removeEmptyLock(lock) {
  try { await rmdir(lock); }
  catch (error) { if (!missing(error) && error.code !== 'ENOTEMPTY') throw error; }
}

async function removeLock(lock, record) {
  try { await unlink(record); }
  catch (error) { if (!missing(error)) throw error; }
  await removeEmptyLock(lock);
}

async function lastSessionUse(dir) {
  if (!await ordinaryAgyDirectory(dir)) return Infinity;
  const owner = ownerFile(dir), entry = await entryAt(owner);
  if (entry) return await ordinaryAgyFile(owner) ? entry.mtimeMs : Infinity;
  const binding = join(dir, 'binding.json'), archive = join(dir, 'dsh-history-archive.md');
  return Math.max((await entryAt(dir))?.mtimeMs ?? Infinity, (await entryAt(binding))?.mtimeMs ?? 0,
    (await entryAt(archive))?.mtimeMs ?? 0);
}

// A non-empty, atomically published directory is the lock. Its unique entry
// prevents two contenders from both removing a retired owner's lease.
async function acquireLease(locks, key) {
  await ensureAgyDirectory(locks);
  const lock = join(locks, key);
  if (await entryAt(lock)) {
    if (!await ordinaryAgyDirectory(lock)) return;
    const entries = await readdir(lock).catch(error => { if (!missing(error)) throw error; return []; });
    const retired = retiring.get(agyPathKey(lock));
    if (retired && (!entries.length || entries.length === 1 && entries[0] === retired.name)) {
      await retired.release();
    } else if (!entries.length) await removeEmptyLock(lock);
    else {
      if (entries.length !== 1 || !leaseName.test(entries[0])) return;
      const record = join(lock, entries[0]), owner = await readJson(record);
      if (!isPid(owner?.host)) return;
      // A same-Host PID is stale only after its child has exited and no
      // local owner can still be preparing or finalizing binding writes.
      if (owner.host === process.pid ? held.has(agyPathKey(record)) || !isPid(owner.child) || processExists(owner.child)
        : processExists(owner.host) || owner.child !== null && (!isPid(owner.child) || processExists(owner.child))) return;
      await removeLock(lock, record);
    }
    if (await entryAt(lock)) return;
  }
  const name = `${randomUUID()}.json`, stage = await mkdtemp(join(locks, '.pending-'));
  const record = join(lock, name), owner = { host: process.pid, child: null };
  try {
    await writeFile(join(stage, name), JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
    try { await rename(stage, lock); }
    catch (error) {
      if (['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code) && await entryAt(lock)) return;
      throw error;
    }
  } finally {
    // After a successful rename, stage is absent. Never remove an entry by the live lock path.
    await rm(stage, { recursive: true, force: true });
  }
  const identity = agyPathKey(record), lockKey = agyPathKey(lock);
  held.add(identity);
  const retired = { name, release };
  let removing, released = false;
  function release() {
    if (released) return;
    if (!removing) {
      retiring.set(lockKey, retired);
      removing = removeLock(lock, record).then(() => {
        released = true;
        held.delete(identity);
        if (retiring.get(lockKey) === retired) retiring.delete(lockKey);
      }).finally(() => { removing = undefined; });
    }
    return removing;
  }
  return {
    child(pid) {
      // 0 means launch began but no child PID has been confirmed yet. If the
      // Host crashes in that gap, leave the uncertain lease alone.
      owner.child = pid;
      const stage = `${record}.tmp`;
      writeFileSync(stage, JSON.stringify(owner), { flag: 'wx', flush: true });
      try { renameSync(stage, record); }
      finally { rmSync(stage, { force: true }); }
    },
    release,
  };
}

async function markSessionUsed(dir, id) {
  const file = ownerFile(dir);
  if (!await entryAt(file)) {
    await writeFile(file, JSON.stringify(id) + '\n', { flag: 'wx', mode: 0o600 });
  } else {
    if (await readJson(file) !== id) throw new Error('Antigravity session owner mismatch');
    const now = new Date();
    await utimes(file, now, now);
  }
}

async function referencedRoots(host, signal) {
  const { sessionQuery, sessionPersistence, schedule, sessions, storageDomain } = host ?? {};
  if (typeof sessionQuery?.listSessions !== 'function' || typeof sessionPersistence?.list !== 'function'
    || typeof schedule?.catalog !== 'function' || typeof sessions?.list !== 'function') return;
  const records = await sessionQuery.listSessions(signal);
  if (!Array.isArray(records)) return;
  signal.throwIfAborted();
  const scheduled = await schedule.catalog();
  if (!Array.isArray(scheduled)) return;
  const add = (set, id) => {
    if (!isAgySessionId(id)) throw new Error('Invalid Antigravity session reference');
    set.add(agyStateKey(id));
  };
  const kept = new Set();
  for (const row of records) add(kept, row.header.id);
  for (const row of scheduled) {
    if (['session', 'new_once'].includes(row.target.kind)) add(kept, row.target.sessionId);
    else if (row.target.kind !== 'new') throw new Error('Unknown schedule target');
    for (const id of row.involvedSessionIds) add(kept, id);
    if (row.lastDelivery) add(kept, row.lastDelivery.targetSessionId);
  }
  // The public catalog excludes an in-flight reservation for a fresh target.
  const pending = storageDomain?.get('schedule')?.table('tasks');
  if (scheduled.some(row => row.target.kind === 'new') && !pending) return;
  for (const [, row] of pending?.entries() ?? []) {
    if (row.pendingDelivery) add(kept, row.pendingDelivery.targetSessionId);
    for (const receipt of row.deliveryHistory?.records ?? []) add(kept, receipt.targetSessionId);
  }
  // Recheck the live store before each delete, not only in the async corpus snapshot.
  return key => !kept.has(key) && !sessions.list().some(session => agyStateKey(session.id) === key);
}

/** Owns persistent DSH chat directories; catalog and auxiliary state are excluded from GC. */
export function createAgyStorageLifecycle(root, { bindingIsValid, logger }) {
  const locks = join(root, '_shared', 'leases');
  const controller = new AbortController();
  const acquiring = new Map(), cleaning = new Map();
  let sweep;
  const warn = error => logger?.warn?.(`Antigravity storage cleanup deferred: ${error?.code ?? error?.message ?? 'unknown error'}`);

  async function take(key, signal) {
    await cleaning.get(key);
    const deadline = performance.now() + leaseWaitMs;
    for (;;) {
      signal?.throwIfAborted();
      const lease = await acquireLease(locks, key).catch(error => {
        if (!locked(error) || !signal || performance.now() >= deadline) throw leaseCleanupFault(error);
      });
      if (lease) return lease;
      if (!signal || performance.now() >= deadline) {
        throw Object.assign(new Error('Antigravity session already in use'), { code: 'session-in-use' });
      }
      await delay(leaseRecheckMs, undefined, { signal });
    }
  }

  async function acquire(id, signal) {
    const key = agyStateKey(id), dir = join(root, key);
    const pending = take(key, signal);
    acquiring.set(key, pending);
    let lease;
    try { lease = await pending; }
    finally { if (acquiring.get(key) === pending) acquiring.delete(key); }
    try {
      await ensureAgyDirectory(dir);
      await markSessionUsed(dir, id);
    } catch (error) {
      await lease.release();
      throw error;
    }
    let cleaned;
    return {
      child: lease.child,
      async release() {
        try {
          // Retrying a lock removal must never clean a successor's files.
          await (cleaned ??= (async () => {
            if (!await ordinaryAgyDirectory(dir)) return;
            await markSessionUsed(dir, id);
            await removeAgySessionCaches(dir);
          })().catch(warn));
        } finally { await lease.release(); }
      },
    };
  }

  async function withColdLease(key, clean) {
    if (acquiring.has(key) || controller.signal.aborted) return;
    const work = (async () => {
      const lease = await acquireLease(locks, key);
      if (!lease) return;
      try { if (!controller.signal.aborted) await clean(); }
      finally { await lease.release(); }
    })().catch(warn).finally(() => cleaning.delete(key));
    cleaning.set(key, work);
    await work;
  }

  async function collect(getHost) {
    if (!await ordinaryAgyDirectory(root)) return;
    const signal = controller.signal;
    const now = Date.now();
    const orphans = [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (signal.aborted) return;
      const key = entry.name;
      if (!entry.isDirectory() || !stateName.test(key)) continue;
      const dir = join(root, key);
      try {
        if (await lastSessionUse(dir) > now - cacheCooldown) continue;
        await withColdLease(key, async () => {
          const used = await lastSessionUse(dir);
          if (signal.aborted || used > now - cacheCooldown) return;
          await removeAgySessionCaches(dir);
          if (!getHost || used > now - orphanGrace) return;
          const owner = ownerFile(dir), id = await readJson(owner);
          // Legacy binding.json has no DSH session ID. A valid binding plus a
          // hash-named root can be checked against the complete Host catalog by hash.
          if ((isAgySessionId(id) && agyStateKey(id) === key)
            || (!await entryAt(owner) && bindingIsValid(await readJson(join(dir, 'binding.json'))))) orphans.push([key, dir, used]);
        });
      } catch (error) { warn(error); }
    }
    if (!orphans.length || signal.aborted) return;
    let canDelete;
    try { canDelete = await referencedRoots(getHost(), signal); }
    catch (error) { if (!signal.aborted) warn(error); return; }
    if (!canDelete) return;
    for (const [key, dir, used] of orphans) {
      if (signal.aborted) return;
      if (!canDelete(key)) continue;
      await withColdLease(key, async () => {
        if (await lastSessionUse(dir) === used && !signal.aborted && canDelete(key)) {
          await rm(dir, { recursive: true, force: true, maxRetries: 2 });
        }
      });
    }
  }

  return {
    acquire,
    // Serialize a checkpoint rollback even after the ACP lifetime ended.
    async withLease(id, work) {
      const lease = await take(agyStateKey(id), new AbortController().signal);
      try { return await work(); }
      finally { await lease.release(); }
    },
    collectGarbage(getHost) {
      if (controller.signal.aborted) return;
      return sweep ??= collect(getHost).catch(warn).finally(() => { sweep = undefined; });
    },
    async dispose() { controller.abort(); await sweep; },
  };
}
