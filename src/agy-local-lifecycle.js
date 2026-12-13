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
const sharedCacheMaxBytesDefault = 256 * 1024 * 1024;
const sharedCacheMaxAgeDefault = 7 * 24 * 60 * minute;
const sharedCacheGcName = /^\.npm-cache-gc-[0-9a-f-]{36}$/u;
const sharedCacheLockKey = '_shared-npm-cache';
const pendingLockName = /^\.pending-/u;
const pendingLockStaleMs = 60_000;
const auxLockName = /^aux-[0-9a-f-]{36}$/u;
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

function archivedIdSet(workspaceRegistry) {
  const ids = workspaceRegistry?.archivedSessionIds;
  if (Array.isArray(ids) || ids instanceof Set) return new Set(ids);
}

async function referencedRoots(host, signal) {
  const { sessionQuery, sessionPersistence, schedule, sessions, storageDomain, workspaceRegistry } = host ?? {};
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
  const archived = archivedIdSet(workspaceRegistry);
  const archivedByKey = new Map();
  for (const row of records) {
    const id = row?.header?.id;
    if (!isAgySessionId(id)) throw new Error('Invalid Antigravity session reference');
    if (row.live === false && row.persisted === true && row.header.origin === 'subagent') continue;
    if (row.live === false && row.persisted === true && archived?.has(id)) {
      archivedByKey.set(agyStateKey(id), id);
      continue;
    }
    kept.add(agyStateKey(id));
  }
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
  // Recheck the live store and archive state before each delete, not only in the async snapshot.
  return key => {
    if (kept.has(key) || sessions.list().some(session => agyStateKey(session.id) === key)) return false;
    const archivedId = archivedByKey.get(key);
    if (archivedId !== undefined && !archivedIdSet(workspaceRegistry)?.has(archivedId)) return false;
    return true;
  };
}

async function inspectSharedCache(cache, maxBytes, staleBefore, signal) {
  let totalBytes = 0, fileCount = 0, newestMtimeMs = 0;
  const stack = [cache];
  while (stack.length) {
    if (signal.aborted) return { shouldPrune: false };
    const current = stack.pop();
    let entries;
    try { entries = await readdir(current, { withFileTypes: true }); }
    catch (error) { if (missing(error) || locked(error)) continue; throw error; }
    for (const entry of entries) {
      if (signal.aborted) return { shouldPrune: false };
      if (entry.isSymbolicLink()) continue;
      const target = join(current, entry.name);
      let st;
      try { st = await lstat(target); }
      catch (error) { if (missing(error) || locked(error)) continue; throw error; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) { stack.push(target); continue; }
      if (!st.isFile()) continue;
      fileCount++;
      totalBytes += st.size;
      if (st.mtimeMs > newestMtimeMs) newestMtimeMs = st.mtimeMs;
      if (totalBytes > maxBytes) return { shouldPrune: true };
    }
  }
  return { shouldPrune: fileCount > 0 && newestMtimeMs < staleBefore };
}

/** Owns persistent DSH chat directories; catalog and auxiliary state are excluded from GC. */
export function createAgyStorageLifecycle(root, { bindingIsValid, logger, sharedCacheMaxBytes = sharedCacheMaxBytesDefault,
  sharedCacheMaxAgeMs = sharedCacheMaxAgeDefault } = {}) {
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
      await waitSharedCacheIdle(signal);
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

  async function releaseWithRetry(lease) {
    const delays = [50, 150, 300];
    for (let attempt = 0; ; attempt++) {
      try { await lease.release(); return; }
      catch (error) {
        if (!locked(error) || attempt >= delays.length) throw error;
        await delay(delays[attempt]);
      }
    }
  }

  async function drainRetiringLeases() {
    for (const entry of [...retiring.values()]) {
      await entry.release().catch(() => {});
    }
  }

  async function waitSharedCacheIdle(signal) {
    const cacheLock = join(locks, sharedCacheLockKey);
    const deadline = performance.now() + leaseWaitMs;
    for (;;) {
      signal?.throwIfAborted();
      if (!await entryAt(cacheLock)) return;
      // Clear an abandoned shared-cache lock if its owner process is already gone.
      const lease = await acquireLease(locks, sharedCacheLockKey).catch(error => {
        if (!locked(error) || !signal || performance.now() >= deadline) throw leaseCleanupFault(error);
      });
      if (lease) { await releaseWithRetry(lease); return; }
      if (!signal || performance.now() >= deadline) {
        throw Object.assign(new Error('Antigravity shared cache maintenance in progress'), { code: 'session-in-use' });
      }
      await delay(leaseRecheckMs, undefined, { signal });
    }
  }

  async function acquireAuxiliary(signal) {
    const key = `aux-${randomUUID()}`;
    const pending = take(key, signal);
    acquiring.set(key, pending);
    let lease;
    try { lease = await pending; }
    finally { if (acquiring.get(key) === pending) acquiring.delete(key); }
    const release = () => releaseWithRetry(lease);
    try { await waitSharedCacheIdle(signal); }
    catch (error) { await release().catch(warn); throw error; }
    return { child: lease.child, release };
  }

  async function reapStaleLocks(now) {
    if (!await entryAt(locks) || !await ordinaryAgyDirectory(locks)) return;
    const entries = await readdir(locks, { withFileTypes: true }).catch(error => { if (missing(error)) return []; throw error; });
    for (const entry of entries) {
      const target = join(locks, entry.name);
      if (entry.isDirectory() && pendingLockName.test(entry.name)) {
        const st = await entryAt(target);
        if (st && st.mtimeMs < now - pendingLockStaleMs && await ordinaryAgyDirectory(target)) {
          await rm(target, { recursive: true, force: true, maxRetries: 2 }).catch(warn);
        }
      } else if (entry.isDirectory() && (auxLockName.test(entry.name) || stateName.test(entry.name) || entry.name === sharedCacheLockKey)) {
        const probe = await acquireLease(locks, entry.name).catch(() => undefined);
        if (probe) await releaseWithRetry(probe).catch(warn);
      }
    }
  }

  async function hasOnlyLock(ownKey) {
    if (acquiring.size) return false;
    if (!await entryAt(locks)) return true;
    if (!await ordinaryAgyDirectory(locks)) return false;
    const entries = await readdir(locks).catch(error => { if (missing(error)) return []; throw error; });
    return entries.length === 1 && entries[0] === ownKey;
  }

  async function pruneSharedNpmCache(now, signal) {
    const shared = join(root, '_shared');
    if (signal.aborted || !await ordinaryAgyDirectory(shared)) return;
    for (const entry of await readdir(shared, { withFileTypes: true }).catch(error => { if (missing(error)) return []; throw error; })) {
      if (signal.aborted) return;
      if (!entry.isDirectory() || !sharedCacheGcName.test(entry.name)) continue;
      const leftover = join(shared, entry.name);
      if (await ordinaryAgyDirectory(leftover)) {
        await rm(leftover, { recursive: true, force: true, maxRetries: 2 }).catch(warn);
      }
    }
    await drainRetiringLeases();
    if (signal.aborted || held.size || acquiring.size) return;
    await reapStaleLocks(now);
    if (signal.aborted || held.size || acquiring.size) return;
    const cache = join(shared, 'npm-cache');
    if (!await ordinaryAgyDirectory(cache)) return;
    const { shouldPrune } = await inspectSharedCache(cache, sharedCacheMaxBytes, now - sharedCacheMaxAgeMs, signal);
    if (!shouldPrune || signal.aborted || held.size || acquiring.size) return;
    const cacheLease = await acquireLease(locks, sharedCacheLockKey).catch(() => undefined);
    if (!cacheLease) return;
    let staged;
    try {
      if (signal.aborted || acquiring.size || held.size !== 1) return;
      if (!await hasOnlyLock(sharedCacheLockKey)) return;
      if (!await ordinaryAgyDirectory(cache)) return;
      const target = join(shared, `.npm-cache-gc-${randomUUID()}`);
      try {
        await rename(cache, target);
        staged = target;
      } catch (error) {
        if (!missing(error) && !locked(error)) warn(error);
      }
    } finally {
      await releaseWithRetry(cacheLease).catch(warn);
    }
    if (staged) await rm(staged, { recursive: true, force: true, maxRetries: 2 }).catch(warn);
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
          const owner = ownerFile(dir), id = await readJson(owner);
          // Legacy binding.json has no DSH session ID. A valid binding plus a
          // hash-named root can be checked against the complete Host catalog by hash.
          const owned = (isAgySessionId(id) && agyStateKey(id) === key)
            || (!await entryAt(owner) && bindingIsValid(await readJson(join(dir, 'binding.json'))));
          await removeAgySessionCaches(dir, { cold: owned, now, staleAgeMs: orphanGrace, bindingIsValid });
          if (!getHost || !owned || used > now - orphanGrace) return;
          orphans.push([key, dir, used]);
        });
      } catch (error) { warn(error); }
    }
    if (orphans.length && !signal.aborted) {
      let canDelete;
      try { canDelete = await referencedRoots(getHost(), signal); }
      catch (error) { if (!signal.aborted) warn(error); }
      if (canDelete) {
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
    }
    if (!signal.aborted) {
      try { await pruneSharedNpmCache(now, signal); }
      catch (error) { if (!signal.aborted) warn(error); }
    }
  }

  return {
    acquire,
    acquireAuxiliary,
    waitSharedCacheIdle,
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
