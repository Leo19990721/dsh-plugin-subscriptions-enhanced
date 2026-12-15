import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, isAbsolute, resolve, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { agyPathKey, isLocalAgyPath, sameAgyPath } from './agy-launch.js';

const absent = error => error?.code === 'ENOENT';
const skippableFsError = error => ['ENOENT', 'ENOTDIR', 'ELOOP', 'EPERM', 'EACCES', 'EBUSY', 'UNKNOWN'].includes(error?.code);
const mirrorMarker = '.dsh-skill-mirror';
const expandTilde = value => value.replace(/^~(?=$|[\\/])/u, () => homedir());
const envValue = (parent, key) => {
  if (!parent) return undefined;
  const found = Object.keys(parent).find(name => name.toUpperCase() === key);
  return found === undefined ? undefined : parent[found]?.trim() || undefined;
};
export function dshHomePath(parent, ...parts) {
  const home = envValue(parent, 'DSH_HOME') ?? join(homedir(), '.dsh');
  return resolve(expandTilde(home), ...parts);
}
export function agentsHomePath(parent) {
  const explicit = envValue(parent, 'DSH_AGENTS_HOME');
  if (explicit) return resolve(expandTilde(explicit));
  const userHome = envValue(parent, 'USERPROFILE') ?? envValue(parent, 'HOME');
  if (userHome) return resolve(expandTilde(userHome), '.agents');
  // When parentEnv is stripped to only DSH_HOME (e.g. isolated tests), avoid leaking host ~/.agents.
  if (envValue(parent, 'DSH_HOME')) return undefined;
  return resolve(homedir(), '.agents');
}
export function agentsSkillsPath(parent) {
  const root = agentsHomePath(parent);
  return root ? join(root, 'skills') : undefined;
}

// realpath equality also rejects a junction or symlink in an ancestor, not just at the leaf.
async function ordinaryEntry(path, type) {
  if (!isLocalAgyPath(path)) return;
  try {
    const entry = await lstat(path, { bigint: true });
    if ((type === 'dir' ? entry.isDirectory() : entry.isFile()) && sameAgyPath(path, await realpath(path))) return entry;
  } catch (error) {
    if (!skippableFsError(error)) throw error;
  }
}
export const ordinaryAgyDirectory = async path => Boolean(await ordinaryEntry(path, 'dir'));
export const ordinaryAgyFile = async path => Boolean(await ordinaryEntry(path, 'file'));
const ordinary = (path, type) => type === 'dir' ? ordinaryAgyDirectory(path) : ordinaryAgyFile(path);

export async function ensureAgyDirectory(path) {
  if (!isLocalAgyPath(path)) throw new Error('Unsafe Antigravity data directory');
  if (!await lstat(path).catch(error => { if (!absent(error)) throw error; })) {
    const parent = dirname(path);
    if (parent === path) throw new Error('Antigravity data directory unavailable');
    await ensureAgyDirectory(parent);
    await mkdir(path).catch(error => { if (error.code !== 'EEXIST') throw error; });
  }
  if (!await ordinaryAgyDirectory(path)) throw new Error('Unsafe Antigravity data directory');
}
const compareNames = (a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
const entriesOf = async path => {
  try { return (await readdir(path, { withFileTypes: true })).sort(compareNames); }
  catch (error) {
    if (skippableFsError(error)) return [];
    throw error;
  }
};
const stamp = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

const MAX_RULE_SOURCE_BYTES = 1024n * 1024n;
const WORKSPACE_RULE_NAMES = ['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md'];
export const AGY_RULE_CHUNK_BYTES = 20_000;
const AGY_RULE_FRONTMATTER = '---\ntrigger: always_on\n---\n\n';
const AGY_RULE_FILE = /^dsh-rule-\d+\.md$/iu;

async function fileEntry(path) {
  const entry = await ordinaryEntry(path, 'file');
  if (entry) return { path, stamp: stamp(entry) };
}

async function ruleFileEntry(path) {
  const entry = await ordinaryEntry(path, 'file');
  if (entry && entry.size <= MAX_RULE_SOURCE_BYTES) return { path, stamp: stamp(entry) };
}

async function hasGitMarker(dir) {
  try {
    const entry = await lstat(join(dir, '.git'));
    return entry.isDirectory() || entry.isFile();
  } catch (error) {
    if (skippableFsError(error)) return false;
    throw error;
  }
}

async function workspaceRuleDirs(cwd, signal) {
  const chain = [];
  let dir = cwd;
  for (;;) {
    signal?.throwIfAborted();
    chain.unshift(dir);
    if (await hasGitMarker(dir)) return chain;
    const parent = dirname(dir);
    if (parent === dir || !await ordinary(parent, 'dir')) return [cwd];
    dir = parent;
  }
}

async function skillCandidates(root, signal) {
  const result = new Map();
  if (!root || !await ordinary(root, 'dir')) return result;
  const entries = await entriesOf(root);
  // As in DSH, a directory entry wins over flat Markdown of the same name.
  for (const entry of entries) {
    signal?.throwIfAborted();
    if (entry.name.startsWith('.') || !entry.isDirectory()) continue;
    const path = join(root, entry.name), key = entry.name.toLowerCase();
    if (!result.has(key) && await ordinary(path, 'dir') && await ordinary(join(path, 'SKILL.md'), 'file')) {
      result.set(key, { name: entry.name, path, tree: true });
    }
  }
  for (const entry of entries) {
    signal?.throwIfAborted();
    if (entry.name.startsWith('.') || !entry.isFile() || !entry.name.endsWith('.md')) continue;
    const name = entry.name.slice(0, -3), path = join(root, entry.name), key = name.toLowerCase();
    if (!result.has(key)) {
      const file = await fileEntry(path);
      if (file) result.set(key, { name, file });
    }
  }
  return result;
}

async function skillTree(root, signal) {
  const entries = [];
  async function visit(directory) {
    for (const entry of await entriesOf(directory)) {
      signal?.throwIfAborted();
      if (entry.name.toLowerCase() === '.git') continue;
      const path = join(directory, entry.name), name = relative(root, path);
      if (entry.isDirectory() && await ordinary(path, 'dir')) {
        entries.push({ name });
        await visit(path);
      } else if (entry.isFile()) {
        const file = await fileEntry(path);
        if (file) entries.push({ name, file });
      }
    }
  }
  await visit(root);
  return entries;
}

/** Inventory configured global rules, project-root-to-cwd rules and effective DSH skills. Never read their bodies here. */
export async function inventoryAgyWorkspace({ cwd, agentsFile, agentsHome, globalSkills, agentsSkills, signal }) {
  signal?.throwIfAborted();
  const ordinaryCwd = cwd && await ordinary(cwd, 'dir');
  const localAgents = ordinaryCwd ? join(cwd, '.agents') : undefined;
  const localAgentsSkills = localAgents && await ordinary(localAgents, 'dir') ? join(localAgents, 'skills') : undefined;
  const localDsh = ordinaryCwd ? join(cwd, '.dsh') : undefined;
  const localSkills = localDsh && await ordinary(localDsh, 'dir') ? join(localDsh, 'skills') : undefined;
  const globalUserCandidate = globalSkills ? join(globalSkills, 'user') : undefined;
  const globalUserSkills = globalUserCandidate && await ordinary(globalUserCandidate, 'dir')
    && !await ordinary(join(globalUserCandidate, 'SKILL.md'), 'file') ? globalUserCandidate : undefined;
  const resolvedAgentsHome = agentsHome ?? (agentsSkills ? dirname(agentsSkills) : undefined);
  const globalCandidates = [];
  if (agentsFile !== '') {
    if (resolvedAgentsHome) globalCandidates.push({ path: join(resolvedAgentsHome, 'AGENTS.md'), scope: 'Global', label: 'AGENTS.md' });
    if (agentsFile) {
      const resolved = resolve(agentsFile);
      globalCandidates.push({ path: resolved, scope: 'Global', label: basename(resolved) });
    }
  }
  const [userAgents, userGrouped, global, workspaceAgents, workspace, ruleDirs] = await Promise.all([
    skillCandidates(agentsSkills, signal),
    skillCandidates(globalUserSkills, signal),
    skillCandidates(globalSkills, signal),
    skillCandidates(localAgentsSkills, signal),
    skillCandidates(localSkills, signal),
    ordinaryCwd ? workspaceRuleDirs(cwd, signal) : [],
  ]);
  const workspaceCandidates = [];
  for (const dir of ruleDirs) {
    for (const name of WORKSPACE_RULE_NAMES) {
      const path = join(dir, name);
      const label = sameAgyPath(dir, cwd) ? name : relative(cwd, path).replaceAll('\\', '/');
      workspaceCandidates.push({ path, scope: 'Workspace', label });
    }
  }
  const uniqueCandidates = [];
  for (const candidate of [...globalCandidates, ...workspaceCandidates]) {
    if (!uniqueCandidates.some(existing => sameAgyPath(existing.path, candidate.path))) uniqueCandidates.push(candidate);
  }
  const resolvedRules = await Promise.all(uniqueCandidates.map(async candidate => {
    signal?.throwIfAborted();
    const entry = await ruleFileEntry(candidate.path);
    return entry ? { ...entry, scope: candidate.scope, label: candidate.label } : undefined;
  }));
  const merged = new Map();
  for (const [scope, source] of [
    ['agents-user', userAgents],
    ['dsh-user', userGrouped],
    ['dsh-global', global],
    ['workspace-agents', workspaceAgents],
    ['workspace-dsh', workspace],
  ]) {
    for (const [key, skill] of source) merged.set(key, { ...skill, sourceScope: scope });
  }
  const rules = resolvedRules.filter(Boolean);
  const hash = createHash('sha256');
  const record = value => hash.update(JSON.stringify(value) + '\n');
  const skills = [];
  for (const skill of [...merged.values()].sort(compareNames)) {
    signal?.throwIfAborted();
    const entries = skill.tree ? await skillTree(skill.path, signal) : [{ name: 'SKILL.md', file: skill.file }];
    // If a definition was removed during inventory, fail rather than mirror a partial skill.
    if (!entries.some(entry => sameAgyPath(entry.name, 'SKILL.md') && entry.file)) throw new Error('Skill definition changed');
    record(['skill', skill.name]);
    for (const entry of entries) record(entry);
    const sourcePath = skill.path ?? skill.file?.path;
    skills.push({ name: skill.name, sourceScope: skill.sourceScope, sourcePath: sourcePath ? agyPathKey(sourcePath) : '', entries });
  }
  signal?.throwIfAborted();
  const skillsFingerprint = hash.copy().digest('hex');
  for (const file of rules) record(['rules', file]);
  return { rules, skills, skillsFingerprint, fingerprint: hash.digest('hex') };
}

async function useSourceFile({ path, stamp: expected }, use, identify = stamp) {
  const checkPath = async () => {
    const entry = await ordinaryEntry(path, 'file');
    return entry && identify(entry) === expected;
  };
  if (!await checkPath()) throw new Error('Workspace context source changed');
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const unchanged = async () => {
      const stat = await handle.stat({ bigint: true });
      return stat.isFile() && identify(stat) === expected;
    };
    if (!await unchanged() || !await checkPath()) throw new Error('Workspace context source changed');
    const result = await use(handle);
    if (!await unchanged() || !await checkPath()) throw new Error('Workspace context source changed');
    return result;
  } finally { await handle.close(); }
}

export const AGY_WORKSPACE_CONTENT_BUDGET_BYTES = 8 * 1024 * 1024;
const WORKSPACE_HASH_CHUNK_BYTES = 64 * 1024;
const SKILL_MARKER_CONTENT_VERSION = 2;
const SHA256_HEX = /^[0-9a-f]{64}$/u;

function ruleContentEntry(file, digest) {
  return ['rule', file.scope, file.label ?? 'AGENTS.md', agyPathKey(file.path), digest];
}
function skillHeaderEntry(skill) {
  return ['skill', skill.name, skill.sourceScope ?? '', skill.sourcePath ?? ''];
}
function skillFileEntry(name, file, digest) {
  return ['file', name, file?.path ? agyPathKey(file.path) : '', digest];
}

async function hashHandleWithinBudget(handle, budget, signal) {
  signal?.throwIfAborted();
  const st = await handle.stat({ bigint: true });
  if (st.size > BigInt(budget.remaining)) {
    budget.exceeded = true;
    return undefined;
  }
  const digest = createHash('sha256');
  const chunk = Buffer.allocUnsafe(Math.min(WORKSPACE_HASH_CHUNK_BYTES, Math.max(1, Number(st.size))));
  let offset = 0;
  for (;;) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
    budget.remaining -= bytesRead;
    if (budget.remaining < 0) {
      budget.exceeded = true;
      return undefined;
    }
    digest.update(chunk.subarray(0, bytesRead));
  }
  return digest.digest('hex');
}

function combineWorkspaceContentDigest(inventory, ruleDigests, skillsContentDigest) {
  if (!ruleDigests || typeof skillsContentDigest !== 'string') return undefined;
  const hash = createHash('sha256');
  hash.update(JSON.stringify(['skills-content', skillsContentDigest]) + '\n');
  for (let i = 0; i < inventory.rules.length; i++) {
    const digest = ruleDigests[i];
    if (typeof digest !== 'string') return undefined;
    hash.update(JSON.stringify(ruleContentEntry(inventory.rules[i], digest)) + '\n');
  }
  return hash.digest('hex');
}

export async function readAgyRulesWithContent(inventory, { signal, maxBytes = AGY_WORKSPACE_CONTENT_BUDGET_BYTES } = {}) {
  const budget = { remaining: maxBytes, exceeded: false };
  const sections = [];
  const digests = [];
  for (const file of inventory.rules) {
    signal?.throwIfAborted();
    const raw = await useSourceFile(file, handle => handle.readFile());
    if (!budget.exceeded) {
      budget.remaining -= raw.byteLength;
      if (budget.remaining < 0) budget.exceeded = true;
      else digests.push(createHash('sha256').update(raw).digest('hex'));
    }
    const body = raw.toString('utf8');
    if (body.trim()) sections.push(`## ${file.scope} instructions (${file.label ?? 'AGENTS.md'})\n\n${body}`);
  }
  return {
    sections,
    ruleDigests: budget.exceeded ? undefined : digests,
    remainingBytes: Math.max(0, budget.remaining),
  };
}

async function computeSkillsContentDigest(inventory, budget, signal) {
  if (budget.exceeded) return undefined;
  const hash = createHash('sha256');
  for (const skill of inventory.skills) {
    signal?.throwIfAborted();
    hash.update(JSON.stringify(skillHeaderEntry(skill)) + '\n');
    for (const { name, file } of skill.entries) {
      signal?.throwIfAborted();
      if (!file) {
        hash.update(JSON.stringify(['dir', name]) + '\n');
        continue;
      }
      const digest = await useSourceFile(file, handle => hashHandleWithinBudget(handle, budget, signal));
      if (!digest || budget.exceeded) return undefined;
      hash.update(JSON.stringify(skillFileEntry(name, file, digest)) + '\n');
    }
  }
  return hash.digest('hex');
}

/** Independent bounded content digest for ACP process reuse; fails closed to undefined on any error or budget overflow. */
export async function computeAgyWorkspaceContentFingerprint(inventory, { signal, maxBytes = AGY_WORKSPACE_CONTENT_BUDGET_BYTES, ruleDigests, skillsContentDigest } = {}) {
  signal?.throwIfAborted();
  const budget = { remaining: maxBytes, exceeded: false };
  let resolvedRuleDigests = ruleDigests;
  if (!resolvedRuleDigests) {
    resolvedRuleDigests = [];
    for (const file of inventory.rules) {
      signal?.throwIfAborted();
      const digest = await useSourceFile(file, handle => hashHandleWithinBudget(handle, budget, signal));
      if (!digest || budget.exceeded) return undefined;
      resolvedRuleDigests.push(digest);
    }
  }
  let resolvedSkillsDigest = skillsContentDigest;
  if (resolvedSkillsDigest === null) return undefined;
  if (typeof resolvedSkillsDigest !== 'string') {
    resolvedSkillsDigest = await computeSkillsContentDigest(inventory, budget, signal);
  }
  return combineWorkspaceContentDigest(inventory, resolvedRuleDigests, resolvedSkillsDigest);
}

export async function readAgyRules(inventory) {
  const sections = await Promise.all(inventory.rules.map(async file => {
    const body = await useSourceFile(file, handle => handle.readFile('utf8'));
    return body.trim() ? `## ${file.scope} instructions (${file.label ?? 'AGENTS.md'})\n\n${body}` : '';
  }));
  return sections.filter(Boolean);
}

function splitUtf8Line(line, maxBytes) {
  const pieces = [];
  let current = '';
  let currentBytes = 0;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (current && currentBytes + chBytes > maxBytes) {
      pieces.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

function splitMarkdownBlocks(text) {
  const lines = text.split('\n');
  const blocks = [];
  let current = [];
  let fence = null;
  for (const line of lines) {
    // CommonMark §4.5: fenced code blocks allow at most 3 leading spaces, and backtick
    // opening info strings cannot contain another backtick (e.g. ```foo``` inline spans).
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fenceMatch) {
      const [, marker, rest] = fenceMatch;
      if (!fence) {
        if (marker[0] === '~' || !rest.includes('`')) fence = { char: marker[0], len: marker.length };
      } else if (marker[0] === fence.char && marker.length >= fence.len && /^[ \t]*\r?$/u.test(rest)) {
        fence = null;
      }
    }
    if (!fence && /^#{1,6}[ \t]/u.test(line) && current.length) {
      blocks.push(current.join('\n'));
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length) blocks.push(current.join('\n'));
  return blocks;
}

/** Split rule sections into <=maxBytes UTF-8 chunks with always_on YAML frontmatter. */
export function splitAgyRules(sections, maxBytes = AGY_RULE_CHUNK_BYTES) {
  const full = (sections ?? []).filter(section => typeof section === 'string' && section.trim()).join('\n\n');
  if (!full) return [];
  const budget = maxBytes - Buffer.byteLength(AGY_RULE_FRONTMATTER, 'utf8');
  if (budget < 64) throw new RangeError('Rule chunk budget too small');
  const chunks = [];
  let current = '';
  let currentBytes = 0;
  const flush = () => {
    if (current) {
      chunks.push(AGY_RULE_FRONTMATTER + current);
      current = '';
      currentBytes = 0;
    }
  };
  const appendUnit = unit => {
    const unitBytes = Buffer.byteLength(unit, 'utf8');
    if (!current) {
      current = unit;
      currentBytes = unitBytes;
    } else if (currentBytes + 1 + unitBytes <= budget) {
      current += '\n' + unit;
      currentBytes += 1 + unitBytes;
    } else {
      flush();
      current = unit;
      currentBytes = unitBytes;
    }
  };
  for (const block of splitMarkdownBlocks(full)) {
    const blockBytes = Buffer.byteLength(block, 'utf8');
    if (blockBytes <= budget) {
      appendUnit(block);
      continue;
    }
    for (const line of block.split('\n')) {
      if (Buffer.byteLength(line, 'utf8') <= budget) {
        appendUnit(line);
      } else {
        const lineBudget = current ? budget - currentBytes - 1 : budget;
        if (lineBudget >= 64) {
          const pieces = splitUtf8Line(line, lineBudget);
          const first = pieces.shift();
          appendUnit(first);
          flush();
          for (const piece of splitUtf8Line(pieces.join(''), budget)) {
            chunks.push(AGY_RULE_FRONTMATTER + piece);
          }
        } else {
          flush();
          for (const piece of splitUtf8Line(line, budget)) {
            chunks.push(AGY_RULE_FRONTMATTER + piece);
          }
        }
      }
    }
  }
  flush();
  return chunks;
}

/** Write split always_on rule files into config/rules/ atomically after clearing old dsh-rule-*.md slices. */
export async function syncAgyRules(sections, rulesDir, signal) {
  signal?.throwIfAborted();
  const chunks = splitAgyRules(sections);
  await ensureAgyDirectory(rulesDir);
  for (const entry of await entriesOf(rulesDir)) {
    signal?.throwIfAborted();
    if (!AGY_RULE_FILE.test(entry.name)) continue;
    const target = join(rulesDir, entry.name);
    if (entry.isFile() && await ordinaryAgyFile(target)) {
      await unlink(target).catch(error => { if (!absent(error)) throw error; });
    } else {
      // Directory, junction, symlink, or special entry colliding with managed rule files: fail closed.
      throw new Error(`Unsafe Antigravity rule entry: ${entry.name}`);
    }
  }
  const written = [];
  for (let i = 0; i < chunks.length; i++) {
    signal?.throwIfAborted();
    const name = `dsh-rule-${String(i + 1).padStart(2, '0')}.md`;
    const target = join(rulesDir, name);
    const temporary = join(rulesDir, `.dsh-rule-${randomUUID()}.tmp`);
    const handle = await open(temporary, 'wx', 0o600);
    try {
      try { await handle.writeFile(chunks[i], { encoding: 'utf8', signal }); }
      finally { await handle.close(); }
      signal?.throwIfAborted();
      if (!await ordinaryAgyFile(temporary)) throw new Error('Unsafe Antigravity rule stage');
      await renameWithRetry(temporary, target);
    } finally {
      await unlink(temporary).catch(error => { if (!absent(error)) throw error; });
    }
    written.push(name);
  }
  return written;
}

async function renameWithRetry(from, to) {
  const delays = process.platform === 'win32' ? [50, 150, 300] : [];
  for (let attempt = 0; ; attempt++) {
    try { return await rename(from, to); }
    catch (error) {
      if (attempt >= delays.length || !['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) throw error;
      await new Promise(resolve => setTimeout(resolve, delays[attempt]));
    }
  }
}

const entryAt = path => lstat(path).catch(error => { if (!absent(error)) throw error; });

/** Publish the shared secret only after the complete 64-character hex key is on disk. */
export async function loadAgyMcpNamespaceKey(stateDir) {
  const shared = join(stateDir, '_shared'), path = join(shared, 'mcp-namespace-key');
  await ensureAgyDirectory(shared);
  if (!await entryAt(path)) {
    const secret = randomBytes(32), stage = join(shared, `.mcp-namespace-key-${randomUUID()}.tmp`);
    const handle = await open(stage, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(secret.toString('hex'));
        await handle.sync();
      } finally { await handle.close(); }
      if (!await ordinaryAgyFile(stage)) throw new Error('Unsafe Antigravity MCP namespace key stage');
      // Exclusive create on the final path alone would expose a partial key.
      // Linking the finished file publishes it atomically without replacing a winner.
      try { await link(stage, path); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    } finally { await unlink(stage).catch(error => { if (!absent(error)) throw error; }); }
  }
  const existing = await ordinaryEntry(path, 'file');
  // A concurrent publisher can remove the staging link while we read. This
  // changes ctime and link count, but not the published file or its contents.
  const keyStamp = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':');
  const hex = existing?.size === 64n
    ? await useSourceFile({ path, stamp: keyStamp(existing) }, handle => handle.readFile('utf8'), keyStamp)
    : undefined;
  if (!hex || !/^[0-9a-f]{64}$/u.test(hex)) {
    throw Object.assign(new Error('Invalid Antigravity MCP namespace key'), { code: 'invalid-mcp-namespace-key' });
  }
  return Buffer.from(hex, 'hex');
}

const mirrorOwned = dir => ordinaryAgyFile(join(dir, mirrorMarker));

async function officialSkillsAlias(legacy, migrated) {
  if (!(await entryAt(legacy))?.isSymbolicLink() || !await ordinaryAgyDirectory(dirname(migrated))) return false;
  const target = await realpath(legacy).catch(error => { if (!skippableFsError(error)) throw error; });
  return Boolean(target && sameAgyPath(target, migrated));
}

// Stamp the mirror itself as well as its source manifest. A locally altered or
// incomplete mirror must be regenerated even if the source hasn't changed.
async function mirrorFingerprint(dir, signal) {
  const hash = createHash('sha256');
  async function visit(parent) {
    for (const entry of (await readdir(parent, { withFileTypes: true })).sort(compareNames)) {
      signal.throwIfAborted();
      if (parent === dir && entry.name === mirrorMarker) continue;
      const path = join(parent, entry.name), name = relative(dir, path);
      if (entry.isDirectory() && await ordinaryAgyDirectory(path)) {
        hash.update(JSON.stringify([name]) + '\n');
        if (!await visit(path)) return false;
      } else if (entry.isFile()) {
        const file = await fileEntry(path);
        if (!file) return false;
        hash.update(JSON.stringify([name, file.stamp]) + '\n');
      } else return false;
    }
    return true;
  }
  if (await visit(dir)) return hash.digest('hex');
}

const skillMirrorPaths = settingsDir => [join(settingsDir, 'skills'), join(dirname(settingsDir), 'config', 'skills')];

/** Materialize the inventory in the private agy home before the CLI scans it. */
export async function syncAgySkills(inventory, settingsDir, signal, { maxContentBytes = AGY_WORKSPACE_CONTENT_BUDGET_BYTES } = {}) {
  if (!await ordinaryAgyDirectory(settingsDir)) throw new Error('Unsafe Antigravity settings directory');
  const [legacy, migrated] = skillMirrorPaths(settingsDir);
  const legacyEntry = await entryAt(legacy), migratedEntry = await entryAt(migrated);
  if (migratedEntry && !await ordinaryAgyDirectory(migrated)) throw new Error('Unsafe Antigravity skills directory');
  const alias = legacyEntry?.isSymbolicLink() && await officialSkillsAlias(legacy, migrated);
  if (legacyEntry && !alias && !await ordinaryAgyDirectory(legacy)) throw new Error('Unsafe Antigravity skills directory');
  // The CLI leaves its migration marker even when creating the return link
  // failed. Cache retirement keeps the marker but can remove both mirrors.
  const skills = alias || (!legacyEntry && migratedEntry) || await ordinaryAgyFile(join(dirname(migrated), '.migrated'))
    ? migrated : legacy;
  const targetParent = dirname(skills), existing = skills === legacy ? legacyEntry : migratedEntry;
  const owned = existing && await mirrorOwned(skills);
  if (owned) {
    let marker;
    try { marker = JSON.parse(await readFile(join(skills, mirrorMarker), 'utf8')); }
    catch (error) { if (!(error instanceof SyntaxError) && !absent(error)) throw error; }
    if (marker?.source === inventory.skillsFingerprint && typeof marker.mirror === 'string'
      && marker.mirror === await mirrorFingerprint(skills, signal).catch(error => { if (!skippableFsError(error)) throw error; })) {
      signal.throwIfAborted();
      if (marker.contentVersion === SKILL_MARKER_CONTENT_VERSION
        && typeof marker.content === 'string' && SHA256_HEX.test(marker.content)
        && Number.isSafeInteger(marker.contentBytes) && marker.contentBytes >= 0) {
        return marker.contentBytes <= maxContentBytes
          ? { skillsContentDigest: marker.content }
          : { skillsContentDigest: null };
      }
      return {};
    }
  }
  const budget = { remaining: maxContentBytes, exceeded: false, used: 0 };
  const contentHash = createHash('sha256');
  const stage = await mkdtemp(join(targetParent, '.dsh-skills-'));
  try {
    await writeFile(join(stage, mirrorMarker), '', { flag: 'wx' });
    for (const skill of inventory.skills) {
      signal.throwIfAborted();
      if (!budget.exceeded) contentHash.update(JSON.stringify(skillHeaderEntry(skill)) + '\n');
      const target = join(stage, skill.name);
      await mkdir(target);
      for (const { name, file } of skill.entries) {
        signal.throwIfAborted();
        const path = join(target, name);
        if (file) {
          let fileHash = budget.exceeded ? undefined : createHash('sha256');
          await useSourceFile(file, handle => {
            const tap = new Transform({
              transform(chunk, _enc, cb) {
                if (fileHash && !budget.exceeded) {
                  budget.remaining -= chunk.byteLength;
                  budget.used += chunk.byteLength;
                  if (budget.remaining < 0) {
                    budget.exceeded = true;
                    fileHash = undefined;
                  } else {
                    fileHash.update(chunk);
                  }
                }
                cb(null, chunk);
              },
            });
            return pipeline(handle.createReadStream({ autoClose: false }), tap, createWriteStream(path, { flags: 'wx' }), { signal });
          });
          if (fileHash && !budget.exceeded) contentHash.update(JSON.stringify(skillFileEntry(name, file, fileHash.digest('hex'))) + '\n');
        } else {
          if (!budget.exceeded) contentHash.update(JSON.stringify(['dir', name]) + '\n');
          await mkdir(path);
        }
      }
    }
    signal.throwIfAborted();
    const skillsContentDigest = budget.exceeded ? undefined : contentHash.digest('hex');
    await writeFile(join(stage, mirrorMarker), JSON.stringify({
      source: inventory.skillsFingerprint,
      mirror: await mirrorFingerprint(stage, signal),
      ...(skillsContentDigest !== undefined ? {
        contentVersion: SKILL_MARKER_CONTENT_VERSION,
        content: skillsContentDigest,
        contentBytes: budget.used,
      } : {}),
    }) + '\n');
    signal.throwIfAborted();
    const previous = existing ? join(targetParent, `.dsh-skills-previous-${randomUUID()}`) : undefined;
    // Keep an unowned existing directory as a reversible backup, never recursively delete it.
    if (previous) await renameWithRetry(skills, previous);
    try { await renameWithRetry(stage, skills); }
    catch (error) {
      if (previous) await renameWithRetry(previous, skills);
      throw error;
    }
    if (owned) await rm(previous, { recursive: true, force: true, maxRetries: 2 });
    return skillsContentDigest !== undefined ? { skillsContentDigest } : { skillsContentDigest: null };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

const MCP_DSH_SERVER_DIR = /^dsh[0-9a-f]{24}$/u;
const AGY_UUID_DIR = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu;
const AGY_UUID_PB = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.pb$/iu;
const AGY_LOG_KEEP = 10;
const AGY_LOG_MAX_AGE_MS = 7 * 24 * 3600_000;
const AGY_STALE_DEFAULT_MS = 24 * 3600_000;
const mtimeMsOf = stat => Number(stat.mtimeNs / 1_000_000n);
const birthOrMtimeMsOf = (stat, now) => {
  const mtime = mtimeMsOf(stat);
  if (typeof stat.birthtimeNs === 'bigint' && stat.birthtimeNs > 0n) {
    const birth = Number(stat.birthtimeNs / 1_000_000n);
    if (birth > 0 && birth <= now + 60_000) return Math.min(birth, mtime);
  }
  return mtime;
};

async function removeLocalCacheDir(local, name, removeDir) {
  const cache = join(local, name);
  const entry = await entryAt(cache);
  if (entry?.isSymbolicLink()) await unlink(cache).catch(error => { if (!absent(error)) throw error; });
  else if (entry?.isDirectory() && await ordinaryAgyDirectory(cache)) await removeDir(cache);
}

async function pruneScratchDir(scratch, removeDir) {
  if (!await ordinaryAgyDirectory(scratch)) return;
  for (const entry of await entriesOf(scratch)) {
    const target = join(scratch, entry.name);
    if (entry.isSymbolicLink()) await unlink(target).catch(error => { if (!absent(error)) throw error; });
    else if (entry.isDirectory() && await ordinaryAgyDirectory(target)) await removeDir(target);
    else if (entry.isFile() && await ordinaryAgyFile(target)) await unlink(target).catch(error => { if (!absent(error)) throw error; });
  }
}

async function pruneStaleMcpDirs(settings, cutoffMs, removeDir) {
  const mcpDir = join(settings, 'mcp');
  if (!await ordinaryAgyDirectory(mcpDir)) return;
  const dirs = [];
  for (const entry of await entriesOf(mcpDir)) {
    if (!entry.isDirectory() || !MCP_DSH_SERVER_DIR.test(entry.name)) continue;
    const target = join(mcpDir, entry.name);
    const st = await ordinaryEntry(target, 'dir');
    if (st) dirs.push({ target, mtimeNs: st.mtimeNs, mtimeMs: mtimeMsOf(st) });
  }
  dirs.sort((a, b) => (b.mtimeNs > a.mtimeNs ? 1 : b.mtimeNs < a.mtimeNs ? -1 : 0));
  for (let i = 1; i < dirs.length; i++) {
    if (dirs[i].mtimeMs < cutoffMs) await removeDir(dirs[i].target);
  }
}

async function pruneOldCliLogs(settings, now) {
  const logDir = join(settings, 'log');
  if (!await ordinaryAgyDirectory(logDir)) return;
  const files = [];
  for (const entry of await entriesOf(logDir)) {
    if (!entry.isFile()) continue;
    const target = join(logDir, entry.name);
    const st = await ordinaryEntry(target, 'file');
    if (st) files.push({ target, mtimeNs: st.mtimeNs, mtimeMs: mtimeMsOf(st) });
  }
  files.sort((a, b) => (b.mtimeNs > a.mtimeNs ? 1 : b.mtimeNs < a.mtimeNs ? -1 : 0));
  const cutoff = now - AGY_LOG_MAX_AGE_MS;
  for (let i = AGY_LOG_KEEP; i < files.length; i++) {
    if (files[i].mtimeMs < cutoff) {
      await unlink(files[i].target).catch(error => { if (!absent(error)) throw error; });
    }
  }
}

async function latestTreeMtimeMs(dir, cutoffMs) {
  const rootStat = await ordinaryEntry(dir, 'dir');
  if (!rootStat) return undefined;
  let latest = mtimeMsOf(rootStat);
  if (latest >= cutoffMs) return latest;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try { entries = await readdir(current, { withFileTypes: true }); }
    catch (error) { if (skippableFsError(error)) return undefined; throw error; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const target = join(current, entry.name);
      let st;
      try { st = await lstat(target, { bigint: true }); }
      catch (error) { if (skippableFsError(error)) return undefined; throw error; }
      if (st.isSymbolicLink()) continue;
      const ms = mtimeMsOf(st);
      if (ms > latest) latest = ms;
      if (latest >= cutoffMs) return latest;
      if (st.isDirectory()) stack.push(target);
    }
  }
  return latest;
}

async function pruneObsoleteConversations(root, settings, now, cutoffMs, bindingIsValid, removeDir) {
  if (typeof bindingIsValid !== 'function') return;
  const bindingPath = join(root, 'binding.json');
  if (!await ordinaryAgyFile(bindingPath)) return;
  let binding;
  try { binding = JSON.parse(await readFile(bindingPath, 'utf8')); }
  catch { return; }
  if (!bindingIsValid(binding)) return;
  const keepId = binding.officialId.toLowerCase();

  const conversationsDir = join(settings, 'conversations');
  const brainDir = join(settings, 'brain');
  const readDirStrict = async dir => {
    const st = await entryAt(dir);
    if (!st) return { exists: false, entries: [] };
    if (!st.isDirectory() || !await ordinaryAgyDirectory(dir)) return { exists: true, unreadable: true, entries: [] };
    try { return { exists: true, entries: (await readdir(dir, { withFileTypes: true })).sort(compareNames) }; }
    catch (error) { if (absent(error)) return { exists: false, entries: [] }; return { exists: true, unreadable: true, entries: [] }; }
  };
  const conv = await readDirStrict(conversationsDir);
  const brain = await readDirStrict(brainDir);
  if (conv.unreadable || brain.unreadable || (!conv.exists && !brain.exists)) return;

  // Fail closed until the active officialId itself has existed past the grace window
  // so a fresh reset cannot delete the prior conversation's history or media early.
  const keepTimes = [];
  for (const entry of conv.entries) {
    if (!entry.isFile()) continue;
    const match = AGY_UUID_PB.exec(entry.name);
    if (!match || match[1].toLowerCase() !== keepId) continue;
    const st = await ordinaryEntry(join(conversationsDir, entry.name), 'file');
    if (st) keepTimes.push(birthOrMtimeMsOf(st, now));
  }
  for (const entry of brain.entries) {
    if (!entry.isDirectory()) continue;
    const match = AGY_UUID_DIR.exec(entry.name);
    if (!match || match[1].toLowerCase() !== keepId) continue;
    const st = await ordinaryEntry(join(brainDir, entry.name), 'dir');
    if (st) keepTimes.push(birthOrMtimeMsOf(st, now));
  }
  if (!keepTimes.length || Math.max(...keepTimes) >= cutoffMs) return;

  // Group candidates by UUID so pb and brain share one freshness decision (best-effort removal of both).
  const candidates = new Map();
  const slot = uuid => {
    let row = candidates.get(uuid);
    if (!row) { row = {}; candidates.set(uuid, row); }
    return row;
  };
  for (const entry of conv.entries) {
    if (!entry.isFile()) continue;
    const match = AGY_UUID_PB.exec(entry.name);
    if (!match) continue;
    const uuid = match[1].toLowerCase();
    if (uuid !== keepId) slot(uuid).pb = join(conversationsDir, entry.name);
  }
  for (const entry of brain.entries) {
    if (!entry.isDirectory()) continue;
    const match = AGY_UUID_DIR.exec(entry.name);
    if (!match) continue;
    const uuid = match[1].toLowerCase();
    if (uuid !== keepId) slot(uuid).brain = join(brainDir, entry.name);
  }

  for (const { pb, brain } of candidates.values()) {
    let latestMs = -Infinity;
    if (pb) {
      const st = await ordinaryEntry(pb, 'file');
      if (!st) continue;
      latestMs = Math.max(latestMs, mtimeMsOf(st));
    }
    if (latestMs >= cutoffMs) continue;
    if (brain) {
      const brainLatest = await latestTreeMtimeMs(brain, cutoffMs);
      if (brainLatest === undefined) continue;
      latestMs = Math.max(latestMs, brainLatest);
    }
    if (latestMs >= cutoffMs || latestMs === -Infinity) continue;
    if (pb) await unlink(pb).catch(error => { if (!absent(error)) throw error; });
    if (brain) await removeDir(brain);
  }
}

export async function removeAgySessionCaches(root, { cold = false, now = Date.now(), staleAgeMs = AGY_STALE_DEFAULT_MS, bindingIsValid } = {}) {
  if (!await ordinaryAgyDirectory(root)) return;
  const gemini = join(root, 'home', '.gemini');
  const settings = join(gemini, 'antigravity-cli'), config = join(gemini, 'config');
  const [legacy, migrated] = skillMirrorPaths(settings);
  const local = join(root, 'local');
  const removeDir = path => rm(path, { recursive: true, force: true, maxRetries: 2 });
  if (await ordinaryAgyDirectory(local)) {
    await removeLocalCacheDir(local, 'npm-cache', removeDir);
  }
  for (const parent of [settings, config]) {
    if (!await ordinaryAgyDirectory(parent)) continue;
    const skills = join(parent, 'skills');
    if (await ordinaryAgyDirectory(skills) && await mirrorOwned(skills)) {
      if (parent === config && await ordinaryAgyDirectory(settings) && await officialSkillsAlias(legacy, migrated)) await unlink(legacy);
      await removeDir(skills);
    }
    for (const entry of await entriesOf(parent)) {
      if (!entry.isDirectory() || !/^\.dsh-skills-(?:[A-Za-z0-9]{6}|previous-[0-9a-f-]{36})$/u.test(entry.name)) continue;
      const staged = join(parent, entry.name);
      if (await ordinaryAgyDirectory(staged) && await mirrorOwned(staged)) await removeDir(staged);
    }
  }
  if (cold) {
    const cutoffMs = now - staleAgeMs;
    if (await ordinaryAgyDirectory(local)) await removeLocalCacheDir(local, 'pnpm-cache', removeDir);
    await pruneScratchDir(join(root, 'scratch'), removeDir);
    if (await ordinaryAgyDirectory(settings)) {
      await pruneStaleMcpDirs(settings, cutoffMs, removeDir);
      await pruneOldCliLogs(settings, now);
      await pruneObsoleteConversations(root, settings, now, cutoffMs, bindingIsValid, removeDir);
    }
  }
}

const encloses = (directory, target) => {
  const path = relative(directory, target);
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
};

function permissionPath(value, cwd) {
  if (typeof value !== 'string' || !value || !isLocalAgyPath(cwd) || /[\p{Cc}\p{Cf}]/u.test(value)) return;
  const path = process.platform === 'win32' ? value.replace(/^\/(?=[a-z]:[\\/])/iu, '') : value;
  if (process.platform === 'win32') {
    const driveAbsolute = /^[a-z]:[\\/]/iu.test(path);
    if ((!driveAbsolute && /^[\\/]/u.test(path)) || (driveAbsolute ? path.slice(2) : path).includes(':')) return;
    // Windows can interpret trailing spaces/dots as another spelling (including a traversal).
    if (path.split(/[\\/]/u).some(part => part !== '.' && /[. ]$/u.test(part))) return;
  }
  // Never collapse a raw traversal across a link: some platform file APIs resolve it physically, not lexically.
  if (path.split(process.platform === 'win32' ? /[\\/]/u : '/').includes('..')) return;
  const absolute = resolve(cwd, path);
  if (isLocalAgyPath(absolute)) return absolute;
}

/** Resolve only this session's managed mirror, including the CLI's known migration alias. */
export async function agySkillMirrorAccess(settingsDir, value, cwd, read) {
  const path = permissionPath(value, cwd);
  if (!path) return;
  const [legacy, migrated] = skillMirrorPaths(settingsDir);
  const spelling = [legacy, migrated].find(root => encloses(root, path));
  if (!spelling) return;
  if (read !== true) return false;
  try {
    const root = spelling === legacy && await officialSkillsAlias(legacy, migrated) ? migrated : spelling;
    const part = relative(spelling, path);
    return !sameAgyPath(part, mirrorMarker) && await mirrorOwned(root) && await ordinaryAgyFile(join(root, part));
  } catch { return false; }
}

const BRAIN_SEGMENT = /^[A-Za-z0-9._-]+$/u;
const BRAIN_MEDIA_FILE = /^media_[A-Za-z0-9._-]+$/u;
const BRAIN_IMAGE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.(?:png|jpe?g|webp|gif)$/iu;
const isBrainSegment = part => BRAIN_SEGMENT.test(part) && part !== '.' && part !== '..';

/** Allow read-only access strictly to offloaded media and image files under this session's brain directory. */
export async function agyBrainMediaAccess(settingsDir, value, cwd, read) {
  const path = permissionPath(value, cwd);
  if (!path) return;
  const brainRoot = join(settingsDir, 'brain');
  if (!encloses(brainRoot, path)) return;
  if (read !== true) return false;
  const parts = relative(brainRoot, path).split(sep);
  if (!isBrainSegment(parts[0])) return false;
  const isStepMedia = parts.length === 5 && parts[1] === '.system_generated' && parts[2] === 'steps'
    && isBrainSegment(parts[3]) && BRAIN_MEDIA_FILE.test(parts[4]);
  const isBrainImage = parts.length === 2 && BRAIN_IMAGE_FILE.test(parts[1]);
  const isUploadedImage = parts.length === 3 && parts[1] === '.user_uploaded' && BRAIN_IMAGE_FILE.test(parts[2]);
  if (!isStepMedia && !isBrainImage && !isUploadedImage) return false;
  try {
    return await ordinaryAgyDirectory(brainRoot) && await ordinaryAgyFile(path);
  } catch { return false; }
}

/** Capture an exact, ordinary local file identity; neither directories nor aliases create grants. */
export async function agyReadOnlyRef(path) {
  const entry = await ordinaryEntry(path, 'file');
  if (!entry) return;
  return Object.freeze({ path: resolve(path), stamp: stamp(entry) });
}

/** Compare exact spelling even when the file was removed or changed; useful for denying writes. */
export function isAgyReadOnlyRefPath(value, cwd, grant) {
  const path = permissionPath(value, cwd);
  return Boolean(path && grant && sameAgyPath(path, grant.path));
}

/** Recheck the same spelling and identity; a renamed/replaced file or alias needs a fresh grant. */
export async function matchesAgyReadOnlyRef(value, cwd, grant) {
  const path = permissionPath(value, cwd);
  if (!path || !grant || !sameAgyPath(path, grant.path)) return false;
  try { return (await agyReadOnlyRef(path))?.stamp === grant.stamp; }
  catch { return false; }
}

/** Additional DSH writable roots are explicit ordinary directories, never aliases. */
export async function withinAgyWritableRoots(value, cwd, workspaceRoot, additionalWritableRoots = []) {
  const path = permissionPath(value, cwd);
  if (!path || !Array.isArray(additionalWritableRoots)) return false;
  try {
    const candidates = [];
    if (isLocalAgyPath(workspaceRoot)) {
      const workspace = await realpath(workspaceRoot);
      if (isLocalAgyPath(workspace) && (await stat(workspace)).isDirectory()) candidates.push([workspaceRoot, workspace]);
    }
    for (const root of additionalWritableRoots) {
      if (await ordinary(root, 'dir')) candidates.push([root, root]);
    }
    // An external symlink into the workspace is also unsafe to delete: check
    // the reported spelling as well as the canonical future path.
    const roots = candidates.filter(([spelling, canonical]) => encloses(spelling, path) || encloses(canonical, path));
    if (!roots.length) return false;
    const suffix = [];
    let parent = path;
    for (;;) {
      try {
        const resolved = await realpath(parent);
        const target = resolve(resolved, ...suffix);
        return isLocalAgyPath(target) && roots.some(([, root]) => encloses(root, target));
      } catch (error) {
        if (!absent(error)) return false;
        // ENOENT for a dangling link is not a missing path component we may grant.
        if (await lstat(parent).then(() => true, error => { if (absent(error)) return false; throw error; })) return false;
        const ancestor = dirname(parent);
        if (ancestor === parent) return false;
        suffix.unshift(relative(ancestor, parent));
        parent = ancestor;
      }
    }
  } catch { return false; }
}

/** Atomically publish the cleaned transcript at a file in the existing private session directory. */
export async function writeAgyHistoryArchive(path, body, signal) {
  signal?.throwIfAborted();
  if (!isLocalAgyPath(path) || !await ordinary(dirname(path), 'dir')) return;
  const existing = await lstat(path).catch(error => { if (!absent(error)) throw error; });
  if (existing && !existing.isFile()) return;
  const temporary = join(dirname(path), `.dsh-history-${randomUUID()}.tmp`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try { await handle.writeFile(body, { encoding: 'utf8', signal }); }
    finally { await handle.close(); }
    signal?.throwIfAborted();
    if (!await ordinary(temporary, 'file')) return;
    await rename(temporary, path);
    return await agyReadOnlyRef(path);
  } finally { await unlink(temporary).catch(error => { if (!absent(error)) throw error; }); }
}

const defaultAgyRoots = parent => [dshHomePath(parent), dshHomePath(parent, 'profiles', 'desktop')]
  .map(home => join(home, 'plugin-data', 'subscriptions-enhanced', 'agy'));

/** Retire only the old plugin-owned Windows cache, preserving it alongside its original path. */
export async function retireAgyLegacyBrowserCaches(parent, localAppData, currentDataDir) {
  if (process.platform !== 'win32' || !isLocalAgyPath(localAppData)) return;
  const defaultRoots = defaultAgyRoots(parent);
  // A custom runtime (including test/smoke harnesses) must never migrate the default user's data.
  if (!defaultRoots.some(root => sameAgyPath(root, currentDataDir))) return;
  let privateLocal;
  try { privateLocal = await realpath(localAppData); } catch { return; }
  for (const root of defaultRoots) {
    const cache = join(root, 'catalog', 'local', 'Microsoft');
    if (!isLocalAgyPath(cache) || encloses(privateLocal, cache) || encloses(cache, privateLocal)) continue;
    try {
      if (!await ordinary(cache, 'dir')) continue;
      const layouts = new Map([['Windows', 'Caches'], ['Edge', 'User Data']]);
      const directories = await readdir(cache);
      if (!directories.length) continue;
      const recognized = await Promise.all(directories.map(async name => {
        const child = layouts.get(name);
        const dir = join(cache, name);
        if (!child || !await ordinary(dir, 'dir') || !await ordinary(join(dir, child), 'dir')) return false;
        const entries = await readdir(dir);
        return entries.length === 1 && entries[0] === child;
      }));
      // Do not move unfamiliar siblings. Keep the entire recognized legacy tree intact as a reversible backup.
      if (recognized.every(Boolean)) await rename(cache, `${cache}.dsh-retired-${randomUUID()}`);
    } catch { /* Active, inaccessible or changed cache: leave it in place; OAuth has already completed. */ }
  }
}
