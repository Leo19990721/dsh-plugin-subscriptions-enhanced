import { execFile } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { isDeepStrictEqual, promisify } from 'node:util';
import { mkdir, open as openFile, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { delimiter, join, resolve, win32 } from 'node:path';
import { AgyAcpClient, AgyAcpError, AgyAcpErrorCode as ACP } from './agy-acp-client.js';
import { agyPathKey, agyWindowsEnv, discoverAgyExecutable, isLocalAgyPath, sameAgyPath, verifiedAgyExecutable } from './agy-launch.js';
import { LOCAL_FRAME_BYTES } from './agy-local-context.js';
import { agyProxyEnv, agyProxySnapshot, agyRecoveryFingerprint } from './agy-local-proxy.js';
import { agentsHomePath, agentsSkillsPath, agyBrainMediaAccess, agySkillMirrorAccess, AGY_RULE_CHUNK_BYTES, computeAgyWorkspaceContentFingerprint, dshHomePath, ensureAgyDirectory, inventoryAgyWorkspace, loadAgyMcpNamespaceKey,
  ordinaryAgyDirectory, ordinaryAgyFile, readAgyRulesWithContent, retireAgyLegacyBrowserCaches, syncAgyRules, syncAgySkills, withinAgyWritableRoots } from './agy-local-storage.js';
import { openAgyFileHook } from './agy-local-file-hook.js';
import { agySubagentHookConfig } from './agy-local-subagent-hook.js';
import { agyStateKey, createAgyStorageLifecycle } from './agy-local-lifecycle.js';
import { isAgySessionId } from './agy-session.js';
import { createAgyTurnSession } from './agy-turn-session.js';

const BLOCKED_AGY_ALL_ASYNC_TOOLS_MATCHER = '^(invoke_subagent|define_subagent|manage_subagents|send_message|swarm|run_workflow)$';
const BLOCKED_AGY_ASYNC_TOOLS_MATCHER = '^(define_subagent|manage_subagents|swarm|run_workflow)$';
const FILTERED_AGY_SUBAGENT_TOOLS_MATCHER = '^(invoke_subagent|send_message)$';
const DSH_DENY_SUBAGENT_FILE = 'dsh-deny-subagent.json';
const DSH_DENY_QUESTION_FILE = 'dsh-deny-ask-question.json';
const DSH_DENY_UPDATE_STEPS_FILE = 'dsh-deny-update-steps.json';
const DSH_DENY_SCHEDULE_FILE = 'dsh-deny-schedule.json';
const DSH_DENY_RESTRICTED_FILE = 'dsh-deny-restricted-tools.json';
const RETIREMENT_RECHECK_MS = 300;
const restrictedMode = mode => mode === 'workspace-write' || mode === 'read-only';
const catalogs = globalThis[Symbol.for('dsh-subscriptions-enhanced.agy-catalogs')] ??= new Map();

// A catalog checkout lasts through transport retirement, not just setup.
async function checkoutCatalog(root, signal) {
  signal.throwIfAborted();
  const key = agyPathKey(root), previous = catalogs.get(key);
  const done = Promise.withResolvers();
  const tail = previous ? previous.then(() => done.promise) : done.promise;
  catalogs.set(key, tail);
  void tail.then(() => { if (catalogs.get(key) === tail) catalogs.delete(key); });
  try {
    if (previous) {
      const cancelled = Promise.withResolvers();
      const stop = () => cancelled.reject(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
      try { await Promise.race([previous, cancelled.promise]); }
      finally { signal.removeEventListener('abort', stop); }
    }
    signal.throwIfAborted();
    return () => done.resolve();
  } catch (error) { done.resolve(); throw error; }
}

function restrictedToolsFor(mode, bridgeName, { shell = [], persistent = false } = {}) {
  const blocked = ['run_command', 'manage_task'];
  const readOnly = mode === 'read-only';
  if (readOnly) blocked.push('write_file', 'edit_file');
  const alias = name => `\`mcp_${bridgeName}_${name}\``;
  const bridge = bridgeName && `${alias('tool_catalog')} and ${alias('tool_call')}`;
  const files = readOnly
    ? 'Do not create, edit, or delete files. Use built-in `read_file` only in the workspace, authorised extra folders, or for approved attachments, skills and the conversation archive.'
    : 'Use built-in `read_file`, `write_file` and `edit_file` in the workspace or authorised extra folders. Approved attachments, skills and the conversation archive are read-only. Save drafts in the workspace if Desktop is outside the writable folders.';
  const outside = bridge ? `For outside files, use DSH native ${readOnly ? '`read`' : '`read`, `write` or `edit`'} via ${bridge}, subject to DSH permissions.`
    : 'Keep file operations within the allowed paths.';
  const commands = bridge && shell.length ? `Run commands with ${shell.map(alias).join(' or ')} or look up the native shell via ${bridge}.`
    : bridge && persistent ? `Use \`terminal_open\` and \`terminal_send\` via ${bridge}.`
      : 'No DSH terminal tools are available.';
  const reply = 'Continue and reply with the result.';
  return {
    matcher: `^(${blocked.join('|')})$`,
    fileMatcher: readOnly ? '^read_file$' : '^(read_file|write_file|edit_file)$',
    guidance: `## DSH restricted mode\n\n\`${mode}\` blocks built-in ${blocked.map(name => `\`${name}\``).join(', ')}. ${files} ${outside} ${commands} ${reply}`,
    deny: { decision: 'deny', reason: `DSH \`${mode}\` policy blocked this built-in tool; the user did not deny it. ${outside} ${commands} ${reply}` },
    fileReason: `DSH \`${mode}\` policy blocks built-in file tools outside their authorised scope. ${outside} ${reply}`,
  };
}
function mcpGuidanceFor({ hasPwsh = false, hasReadImage = false, hasTodo = false, hasQuota = false } = {}) {
  const lines = [
    '## DeepSeek Harness tools',
    'Use declared `mcp_dsh_*` functions directly. Otherwise use `mcp_dsh_tool_catalog` for the exact name and schema, then `mcp_dsh_tool_call` with `name` and `arguments_json`. Built-in `call_mcp_tool` is not the DSH bridge.',
  ];
  if (hasPwsh) {
    lines.push('- Windows shell: built-in `run_command` runs on an isolated desktop (`WinSta0\\exebox-*`); prefer `mcp_dsh_pwsh` for host desktop/GUI/window control, long-running services, or DSH `working_directory`/`job_*` integration.');
  }
  lines.push('- Images: use built-in `read_file` for local images and `[Resource offloaded to file:///.../media_*]`.'
    + (hasReadImage ? ' Use `mcp_dsh_read_image` for a DSH `attachmentId` when editing.' : '')
    + ' Native Gemini / Nano Banana: `invoke_subagent` with `TypeName: "image-generator"` (`Workspace` omitted or `"inherit"`).');
  if (hasTodo) lines.push('- Task list: use `mcp_dsh_todo_write` instead of built-in `update_steps`.');
  if (hasQuota) lines.push('- Quota: use `mcp_dsh_subscription_quota_status` to check the relevant model before reassigning quota-blocked work.');
  return lines.join('\n');
}
const DSH_QUESTION_GUIDANCE = '## DeepSeek Harness questions\n'
  + 'Use `mcp_dsh_ask_user_question` (`multi_select: true` for multiple choices), or call `ask_user_question` via the catalog. The Antigravity terminal is not visible.';
const denyQuestionFor = bridgeQuestions => ({
  decision: 'deny',
  reason: bridgeQuestions
    ? 'Use mcp_dsh_ask_user_question (or look up ask_user_question with mcp_dsh_tool_catalog and invoke it with mcp_dsh_tool_call). Antigravity terminal questions are not visible.'
    : 'In DeepSeek Harness, Antigravity built-in ask_question is not visible to the user. Ask the user directly in your reply text instead.',
});
const denyUpdateStepsFor = bridgeTodo => ({
  decision: 'deny',
  reason: bridgeTodo
    ? 'In DeepSeek Harness, built-in update_steps is not visible in the DSH UI. Use mcp_dsh_todo_write instead (or look up todo_write with mcp_dsh_tool_catalog and invoke it with mcp_dsh_tool_call).'
    : 'In DeepSeek Harness, built-in update_steps is not visible in the DSH UI. Complete the task directly without calling update_steps.',
});
const denyScheduleFor = bridgeSchedules => ({
  decision: 'deny',
  reason: bridgeSchedules
    ? 'In DeepSeek Harness, Antigravity built-in schedule callbacks cannot reach DSH. Look up native schedule_create, schedule_list, schedule_view or schedule_edit with mcp_dsh_tool_catalog and invoke them with mcp_dsh_tool_call instead.'
    : 'In DeepSeek Harness, Antigravity built-in schedule callbacks cannot reach DSH and are disabled. Do not use built-in schedule; complete the task directly or inform the user.',
});
const DSH_SCHEDULE_GUIDANCE = '## DeepSeek Harness scheduled tasks\n'
  + 'Use native `schedule_create`, `schedule_list`, `schedule_view` and `schedule_edit` via the catalog. Create or modify tasks only at the user’s explicit request; prior explicit user authorization for the running scheduled task remains valid.';
const DSH_WORK_GUIDANCE = '## DeepSeek Harness turn boundaries\n'
  + 'Finish available work in this turn; end when done or genuinely waiting on a callback, input or permission. On quota or tool failure, report what failed and verify side effects before retrying.';
const NATIVE_SUBAGENT_GUIDANCE = '## DeepSeek Harness subagents\n'
  + 'Use `mcp_dsh_subagent`, `mcp_dsh_send_message`, `mcp_dsh_list_agents`, `mcp_dsh_wait_agent` and `mcp_dsh_list_subagent_models` or their exact catalog names. Other built-in subagents do not deliver callbacks to DSH. After dispatch, continue independent work; DSH delivers callbacks when finished.';

const denyPayloadFor = nativeSubagents => ({
  decision: 'deny',
  reason: nativeSubagents
    ? 'In DeepSeek Harness, Antigravity built-in subagent/swarm/workflow tools (including self, research, and custom subagents) are disabled because their background callbacks are invisible to DSH and dropped after turn end; only built-in invoke_subagent with TypeName "image-generator" (Workspace omitted or "inherit") is allowed for native Gemini / Nano Banana image generation and editing. For general subagents, use DSH native tools instead: mcp_dsh_subagent, mcp_dsh_send_message, mcp_dsh_list_agents, mcp_dsh_wait_agent, mcp_dsh_list_subagent_models. If a direct function is missing, look up its exact DSH name using mcp_dsh_tool_catalog and invoke it using mcp_dsh_tool_call.'
    : 'In DeepSeek Harness, Antigravity built-in subagent/swarm/workflow tools (including self, research, and custom subagents) are disabled because their background callbacks are invisible to DSH and dropped after turn end; only built-in invoke_subagent with TypeName "image-generator" (Workspace omitted or "inherit") is allowed for native Gemini / Nano Banana image generation and editing. Complete other tasks directly in this turn.',
});

function hooksFor(restricted, fileHook, subagentHook) {
  const run = (matcher, command, timeout = 5) => ({ matcher, hooks: [{ type: 'command', command, timeout }] });
  // The CLI runs global command hooks in the directory containing hooks.json.
  const read = (matcher, file) => run(matcher, `${process.platform === 'win32' ? 'type' : 'cat'} ${file}`);
  return {
    'dsh-native-subagents-only': { PreToolUse: subagentHook
      ? [
        read(BLOCKED_AGY_ASYNC_TOOLS_MATCHER, DSH_DENY_SUBAGENT_FILE),
        run(FILTERED_AGY_SUBAGENT_TOOLS_MATCHER, subagentHook.command, subagentHook.timeout),
      ]
      : [read(BLOCKED_AGY_ALL_ASYNC_TOOLS_MATCHER, DSH_DENY_SUBAGENT_FILE)] },
    'dsh-native-questions-only': { PreToolUse: [read('^ask_question$', DSH_DENY_QUESTION_FILE)] },
    'dsh-native-todo-only': { PreToolUse: [read('^update_steps$', DSH_DENY_UPDATE_STEPS_FILE)] },
    'dsh-native-schedule-only': { PreToolUse: [read('^schedule$', DSH_DENY_SCHEDULE_FILE)] },
    ...(restricted ? {
      'dsh-restricted-tools': { PreToolUse: [read(restricted.matcher, DSH_DENY_RESTRICTED_FILE)] },
      'dsh-restricted-files': { PreToolUse: [run(restricted.fileMatcher, fileHook.command, fileHook.timeout)] },
    } : {}),
  };
}

const settingsFor = (mode, hostFileReview = false) => {
  const restricted = restrictedMode(mode);
  // With allowNonWorkspaceAccess enabled, agy can auto-read external files
  // even with an explicit Ask rule. Keep it off so external reads reach ACP.
  const ask = [...(hostFileReview ? ['read_file(*)'] : []), ...(mode === 'workspace-write' ? ['write_file(*)'] : [])];
  return {
    useG1Credits: false,
    agentMode: '', // Override agy's default Auto mode; DSH owns the requested tool policy.
    toolPermission: mode === 'full' ? 'always-proceed' : 'request-review',
    allowNonWorkspaceAccess: !restricted,
    enableTerminalSandbox: restricted,
    // The CLI sandbox is not the DSH Windows ACL sandbox. The PreToolUse
    // hook explains policy denials; keep the static rules and Host approval fence.
    ...(restricted ? { permissions: {
      deny: ['command(*)', 'unsandboxed(*)', 'execute_url(*)', ...(mode === 'read-only' ? ['write_file(*)'] : [])],
      ...(ask.length ? { ask } : {}),
    } } : {}),
  };
};
// Keep the user's normal Windows paths/profile without copying provider credentials from the Host environment.
const quotaUserKeys = new Set([
  'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432',
  'USERNAME', 'USERDOMAIN', 'COMPUTERNAME', 'PROCESSOR_ARCHITECTURE', 'LANG', 'LC_ALL',
]);
const runPrint = promisify(execFile);
const quotaLabel = /^[\p{L}\p{N} .(),&+/_-]{1,100}$/u;
const resetTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
const rowsOf = (output, preserveColumns = false) => output.split(/\r?\n/u)
  .map(line => (preserveColumns ? line : line.trim()).split('\t').map(cell => cell.trim()));

export function parseAgyQuota(usage, balance, fetchedAt = new Date().toISOString()) {
  const windows = [];
  const seen = new Set();
  for (const row of rowsOf(usage, true)) {
    const [group, label, percent, resetAt] = row;
    // The CLI omits the last field for some quota groups, or prints it empty.
    if ((row.length !== 3 && row.length !== 4) || !quotaLabel.test(group) || !quotaLabel.test(label)
      || !/^\d{1,3}(?:\.\d+)?%$/u.test(percent)
      || (resetAt && (!resetTime.test(resetAt) || !Number.isFinite(Date.parse(resetAt))))) continue;
    const remainingPercent = Number(percent.slice(0, -1));
    const key = `${group}\t${label}`;
    if (remainingPercent > 100 || seen.has(key)) continue;
    seen.add(key);
    windows.push({ group, label, remainingPercent, resetAt: resetAt || null });
    if (windows.length === 64) break;
  }
  const rows = rowsOf(balance);
  const remaining = rows.find(row => row.length === 2 && row[0] === 'Remaining credits' && /^\d+(?:\.\d+)?$/u.test(row[1]))?.[1];
  if (!windows.length || remaining === undefined || !Number.isFinite(Number(remaining))) throw fault('quota-output-invalid');
  const upgradeUrl = 'https://antigravity.google/g1-upgrade';
  return { windows, credits: { remaining: Number(remaining),
    ...(rows.some(row => row.length === 2 && row[0] === 'Upgrade' && row[1] === upgradeUrl) ? { upgradeUrl } : {}) }, fetchedAt };
}
const missing = error => error?.code === 'ENOENT';
const bindingIsValid = row => isAgySessionId(row?.officialId) && isLocalAgyPath(row.cwd)
  && Number.isSafeInteger(row.createdAt) && Number.isSafeInteger(row.throughTurn) && row.throughTurn >= 0
  && (row.throughStep === undefined || Number.isSafeInteger(row.throughStep) && row.throughStep >= 0)
  && (row.invalid === undefined || row.invalid === true);
const fault = (code, cause) => Object.assign(new Error(`Antigravity: ${code}`, cause !== undefined ? { cause } : undefined), { code });

// Keep this ownership separate from the session and its Agent callbacks. A
// timed-out transport still has its ChildProcess and exact storage checkout.
function processReaper(release, logger) {
  const done = Promise.withResolvers();
  let transport, exited, retired, cleaning, retry, forget;
  function confirmExit() {
    exited = true;
    transport = undefined;
    return cleaning ??= Promise.resolve().then(release).then(() => {
      clearTimeout(retry);
      forget?.();
      forget = undefined;
      done.resolve();
    }).catch(error => { cleaning = undefined; throw error; });
  }
  function retryCleanup() {
    return confirmExit().catch(() => {
      retry ??= setTimeout(() => { retry = undefined; void retryCleanup(); }, 1000).unref();
    });
  }
  return {
    reclaimed: done.promise, confirmExit,
    attach(client) { transport = client; },
    onExit() { exited = true; if (retired) return retryCleanup(); },
    retire() { retired = true; if (exited) void retryCleanup(); },
    trackRemoval(remove) { forget = remove; },
    detach() { forget = undefined; },
    terminate() { if (!exited) terminateTransport(transport, logger); },
    async reap(signal, ms = RETIREMENT_RECHECK_MS) {
      if (!exited && !await transport.waitForExit?.(ms, signal)) return false;
      signal?.throwIfAborted();
      await confirmExit();
      return true;
    },
  };
}

function terminateTransport(transport, logger) {
  // The production transport can signal immediately, even after close timed out.
  void Promise.resolve(transport.terminate ? transport.terminate() : transport.close()).catch(error => {
    if (error?.code !== ACP.CLOSE_TIMEOUT) logger?.warn?.(`Antigravity process could not be reaped: ${error?.code ?? 'unknown error'}`);
  });
}

function releaseProcessStorage(lease, releaseCatalog, auxiliaryRoot, auxLease) {
  return async () => {
    try {
      if (lease) {
        try { await lease.release(); }
        catch (cause) { throw fault('lease-cleanup-failed', cause); }
      } else if (auxiliaryRoot) await rm(auxiliaryRoot, { recursive: true, force: true, maxRetries: 2 });
    } finally {
      if (auxLease) {
        try { await auxLease.release(); }
        catch { /* auxiliary cache lease release is best-effort */ }
      }
      releaseCatalog?.();
    }
  };
}

async function actualDirectory(cwd) {
  try {
    if (isLocalAgyPath(cwd)) {
      const canonical = await realpath(cwd);
      if (isLocalAgyPath(canonical) && (await stat(canonical)).isDirectory()) return canonical;
    }
  } catch { /* report a stable error instead of a host path */ }
  throw fault('workspace-unavailable');
}

// ACP can encode an executor failure as normal assistant text + end_turn.
// Corroborate it against this child and this prompt, never a previous log or
// a quoted error in the model's answer. No log contents leave this function.
async function agyTransportProbe(dir, pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !await ordinaryAgyDirectory(dir)) return;
  const names = (await readdir(dir)).filter(name => /^acp-server-\d{8}_\d{6}-\d+\.log$/u.test(name)
    && name.endsWith(`-${pid}.log`)).sort();
  if (!names.length) return;
  const path = join(dir, names.at(-1));
  if (!await ordinaryAgyFile(path)) return;
  const initial = await stat(path, { bigint: true });
  return async () => {
    if (!await ordinaryAgyFile(path)) return false;
    const file = await openFile(path, 'r');
    try {
      const current = await file.stat({ bigint: true });
      if (current.ino !== initial.ino || current.dev !== initial.dev || current.size <= initial.size) return false;
      const bytes = Number(current.size - initial.size);
      const length = Math.min(65536, bytes);
      const data = Buffer.alloc(length);
      const { bytesRead } = await file.read(data, 0, length, Number(current.size) - length);
      const tail = data.toString('utf8', 0, bytesRead);
      const marker = '] ACP Request received: session/prompt';
      const start = tail.lastIndexOf(marker);
      if (start === -1) {
        if (bytes <= length) return false;
        const head = Buffer.alloc(4096);
        const read = await file.read(head, 0, head.length, Number(initial.size));
        if (!head.toString('utf8', 0, read.bytesRead).includes(marker)) return false;
      }
      return /^E\d{4} [\d:.]+\s+\d+ errorreport\.go:\d+\] agent executor error: generating and executing: transport error \(NotFound, HTTP 404\):/mu.test(tail.slice(Math.max(0, start)));
    } finally { await file.close(); }
  };
}

/** Each DSH conversation owns a stable CLI home, separate from the standalone agy settings. */
export function createLocalAgy({ executable, proxy, dataDir, agentsFile } = {}, {
  verify = verifiedAgyExecutable, makeTransport = options => new AgyAcpClient(options), resolveProxy = agyProxyEnv,
  printQuota = runPrint, parentEnv = process.env, logger, timeoutMs = 60_000, timeLimits, gc,
} = {}) {
  const inherited = key => {
    const name = Object.keys(parentEnv).find(name => name.toUpperCase() === key);
    return name === undefined ? undefined : parentEnv[name];
  };
  const localAppData = inherited('LOCALAPPDATA');
  const resolveBinary = () => executable ? verify(executable) : discoverAgyExecutable(undefined, parentEnv, verify);
  const stateDir = dataDir ?? dshHomePath(parentEnv, 'plugin-data', 'subscriptions-enhanced', 'agy');
  const skillsSource = dshHomePath(parentEnv, 'skills');
  const agentsHomeSource = agentsHomePath(parentEnv);
  const agentsSkillsSource = agentsSkillsPath(parentEnv);
  const sessions = new Map(), retirements = new Map(), opening = new Set();
  const storage = createAgyStorageLifecycle(stateDir, { bindingIsValid, logger, ...gc });
  let disposed = false, namespaceKey;
  function trackProcess(close, reaper, id) {
    sessions.set(close, reaper);
    reaper.trackRemoval(() => {
      sessions.delete(close);
      if (retirements.get(id) === reaper) retirements.delete(id);
    });
  }
  function openTracked(...args) {
    return track(open(...args));
  }
  function track(work) {
    const result = work.finally(() => opening.delete(result));
    opening.add(result);
    return result;
  }
  function terminate() {
    disposed = true;
    for (const reaper of sessions.values()) reaper.terminate();
  }

  async function mcpNamespace(id, createdAt) {
    if (disposed) throw fault('closed');
    if (!isLocalAgyPath(stateDir)) throw fault('invalid-data-dir');
    if (!isAgySessionId(id) || !Number.isSafeInteger(createdAt) || createdAt < 0) throw fault('invalid-session');
    const secret = await (namespaceKey ??= loadAgyMcpNamespaceKey(stateDir).catch(error => {
      namespaceKey = undefined;
      if (error?.code === 'invalid-mcp-namespace-key') throw error;
      throw fault('mcp-namespace-key-unavailable', error);
    }));
    if (disposed) throw fault('closed');
    const tag = createHmac('sha256', secret).update(`${id}\0${createdAt}`).digest('hex').slice(0, 24);
    return `dsh${tag}`;
  }

  const directory = id => {
    if (!isLocalAgyPath(stateDir)) throw fault('invalid-data-dir');
    return join(stateDir, id === undefined ? 'catalog' : agyStateKey(id));
  };

  const contextCwd = (requested, canonical) => sameAgyPath(resolve(requested), canonical) ? canonical : undefined;
  const warnSkillSync = (phase, error) => {
    const detail = [error?.code, error?.message].filter(Boolean).join(' ') || String(error);
    logger?.warn?.(`Antigravity ${phase} failed: ${detail}`);
  };

  async function workspaceInventory(cwd, signal) {
    try { return await inventoryAgyWorkspace({ cwd, agentsFile, agentsHome: agentsHomeSource, globalSkills: skillsSource, agentsSkills: agentsSkillsSource, signal }); }
    catch (error) {
      signal?.throwIfAborted();
      warnSkillSync('workspace inventory', error);
      throw fault('skill-sync-failed', error);
    }
  }

  async function resolveProxySnapshot(signal) {
    signal?.throwIfAborted();
    if (disposed) throw fault('closed');
    const snapshot = agyProxySnapshot(await resolveProxy(proxy, parentEnv, undefined, signal));
    signal?.throwIfAborted();
    if (disposed) throw fault('closed');
    return snapshot;
  }

  async function proxyFingerprint(signal) {
    return (await resolveProxySnapshot(signal)).fingerprint;
  }

  const recoveryFingerprint = signal => agyRecoveryFingerprint(proxy, parentEnv, signal);

  async function workspaceFingerprint(cwd, signal) {
    signal?.throwIfAborted();
    if (disposed) throw fault('closed');
    const canonical = await actualDirectory(cwd);
    return (await workspaceInventory(contextCwd(cwd, canonical), signal)).fingerprint;
  }

  async function workspaceContentFingerprint(cwd, signal) {
    signal?.throwIfAborted();
    if (disposed) throw fault('closed');
    const canonical = await actualDirectory(cwd);
    const contextDir = contextCwd(cwd, canonical);
    const inventory = await workspaceInventory(contextDir, signal);
    const contentFingerprint = await computeAgyWorkspaceContentFingerprint(inventory, { signal }).catch(() => undefined);
    if (!contentFingerprint) return undefined;
    // Re-check the stat snapshot after hashing so concurrent edits fail closed.
    const verified = await workspaceInventory(contextDir, signal).catch(() => undefined);
    if (!verified || verified.fingerprint !== inventory.fingerprint) return undefined;
    return { fingerprint: inventory.fingerprint, contentFingerprint };
  }

  async function materializeWorkspace(settingsDir, cwd, signal) {
    // The same lease protects setup, the live process and all retirement work.
    const inventory = await workspaceInventory(cwd, signal);
    try {
      const { sections: rules, ruleDigests, remainingBytes } = await readAgyRulesWithContent(inventory, { signal });
      const synced = await syncAgySkills(inventory, settingsDir, signal, { maxContentBytes: remainingBytes });
      const contentFingerprint = await computeAgyWorkspaceContentFingerprint(inventory, {
        signal,
        maxBytes: remainingBytes,
        ruleDigests,
        skillsContentDigest: synced?.skillsContentDigest,
      }).catch(() => undefined);
      return { rules, fingerprint: inventory.fingerprint, contentFingerprint };
    } catch (error) {
      signal.throwIfAborted();
      warnSkillSync('skill sync', error);
      throw fault('skill-sync-failed', error);
    }
  }

  // Drain every preparation write before releasing a failed setup's lease.
  async function finishSetup(writes) {
    const failed = (await Promise.allSettled(writes)).find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  async function childEnv(areas, proxies) {
    const cache = join(stateDir, '_shared', 'npm-cache');
    await ensureAgyDirectory(cache);
    // ACP has a child-only environment. In particular, do not forward any
    // case variant of an external cache setting into this private namespace.
    const env = { ...agyWindowsEnv(areas, parentEnv), ...proxies, AGY_CLI_DISABLE_AUTO_UPDATE: 'true', npm_config_cache: cache };
    const path = inherited('PATH');
    if (path) env.PATH += delimiter + path;
    for (const key of ['ProgramFiles', 'ProgramFiles(x86)']) {
      const value = inherited(key.toUpperCase());
      if (value) env[key] = value;
    }
    return env;
  }

  async function readBinding(id) {
    try {
      const row = JSON.parse(await readFile(join(directory(id), 'binding.json'), 'utf8'));
      return bindingIsValid(row) ? row : undefined;
    } catch (error) {
      if (!missing(error) && !(error instanceof SyntaxError)) throw error;
    }
  }

  async function writeBinding(id, row, signal) {
    signal?.throwIfAborted();
    if (!bindingIsValid(row)) throw fault('invalid-binding');
    const dir = directory(id);
    if (!await ordinaryAgyDirectory(dir)) throw fault('invalid-data-dir');
    const file = join(dir, 'binding.json');
    const temporary = join(dir, `binding-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(row) + '\n', { flag: 'wx', signal });
      signal?.throwIfAborted();
      await rename(temporary, file);
    } finally { await rm(temporary, { force: true }); }
  }

  async function restoreBinding(id, expected, previous) {
    if (isDeepStrictEqual(await readBinding(id), expected)) await writeBinding(id, previous);
  }

  function rollbackBinding(id, expected, previous) {
    // After the peer retires, reacquire before comparing against the new owner.
    return storage.withLease(id, () => restoreBinding(id, expected, previous));
  }

  async function confirmRetirement(id, signal) {
    const pending = retirements.get(id);
    if (!pending) return;
    // Cancellation belongs to this send; the child and its cleanup outlive it.
    if (!await pending.reap(signal)) throw new AgyAcpError(ACP.CLOSE_TIMEOUT);
  }

  async function open(signal, { id, cwd: requestedCwd, mode = 'read-only', officialId, expectedBinding, mcpServers = [], onPermission, checkFileAccess, captureFileLease,
    onBackgroundUpdate, onBackgroundPermission, onDisconnect, persona, nativeSubagents = false, nativeQuestions = false,
    nativeTodo = false, nativeReadImage = false, nativeSchedules = false, nativeQuota = false, terminalTools, ephemeral = false } = {}) {
    if (disposed) throw fault('closed');
    signal.throwIfAborted();
    const catalog = id === undefined && !ephemeral;
    // Avoid Windows reserved DOS device names (such as `aux`) in isolated CLI homes.
    const root = ephemeral ? join(directory(undefined), '..', 'ephemeral', randomUUID()) : directory(id);
    if (!catalog && !ephemeral && !['full', 'review', 'workspace-write', 'read-only'].includes(mode)) throw fault('invalid-policy');
    const useIsolatedWork = catalog || ephemeral;
    if (!useIsolatedWork && !isAgySessionId(id)) throw fault('invalid-session');
    if (!useIsolatedWork) await confirmRetirement(id, signal);
    const binary = await resolveBinary();
    signal.throwIfAborted();
    if (disposed) throw fault('closed');
    const lease = useIsolatedWork ? undefined : await storage.acquire(id, signal);
    const auxLease = useIsolatedWork ? await storage.acquireAuxiliary(signal) : undefined;
    let releaseCatalog;
    try { releaseCatalog = catalog ? await checkoutCatalog(root, signal) : undefined; }
    catch (error) { await auxLease?.release(); throw error; }
    let close, transport, fileHook, reaper, awaitingExit, ownsAuxiliaryRoot = false, closing;
    let bindingWrite = Promise.resolve();
    function withBinding(work) {
      if (closing) throw fault('binding-changed');
      const pending = bindingWrite.then(work);
      bindingWrite = pending.catch(() => {});
      return pending;
    }
    const activeLease = lease ?? auxLease;
    const releaseStorage = () => releaseProcessStorage(lease, releaseCatalog, ownsAuxiliaryRoot ? root : undefined, auxLease)();
    async function closeHook() {
      if (fileHook) { const hook = fileHook; fileHook = undefined; await hook.close(); }
    }
    try {
      if (lease && expectedBinding && !isDeepStrictEqual(await readBinding(id), expectedBinding.row)) throw fault('binding-changed');
      const areas = Object.fromEntries(['home', 'local', 'roaming', 'scratch'].map(name => [name, join(root, name)]));
      const geminiDir = join(areas.home, '.gemini');
      const settingsDir = join(geminiDir, 'antigravity-cli');
      const configDir = join(geminiDir, 'config');
      const isolatedWork = join(root, 'workspace');
      if (ephemeral) {
        await ensureAgyDirectory(join(root, '..'));
        await mkdir(root);
        ownsAuxiliaryRoot = true;
      }
      await finishSetup([...Object.values(areas), settingsDir, ...(!catalog ? [configDir] : []),
        ...(useIsolatedWork ? [isolatedWork] : [])].map(ensureAgyDirectory));
      const [cwd, proxySnapshot] = await Promise.all([actualDirectory(useIsolatedWork ? isolatedWork : requestedCwd), resolveProxySnapshot(signal)]);
      const workspace = useIsolatedWork ? undefined : await materializeWorkspace(settingsDir, contextCwd(requestedCwd, cwd), signal);
      const bridgeName = !useIsolatedWork && mcpServers[0]?.name;
      const bridgeQuestions = Boolean(bridgeName && nativeQuestions);
      const bridgeTodo = Boolean(bridgeName && nativeTodo);
      const bridgeSchedules = Boolean(bridgeName && nativeSchedules);
      const bridgeGuidance = text => bridgeName ? text.replaceAll('mcp_dsh_', `mcp_${bridgeName}_`) : text;
      const effectiveMode = ephemeral ? 'read-only' : mode;
      const restricted = !catalog && restrictedMode(effectiveMode) ? restrictedToolsFor(effectiveMode, bridgeName, terminalTools) : undefined;
      if (restricted) fileHook = await openAgyFileHook({ reason: restricted.fileReason, readOnly: effectiveMode === 'read-only', captureLease: captureFileLease }, checkFileAccess ?? (async (paths, read) => {
        for (const path of paths) {
          const brainMedia = await agyBrainMediaAccess(settingsDir, path, cwd, read);
          if (brainMedia === false || (brainMedia === undefined && !await withinAgyWritableRoots(path, cwd, cwd))) return false;
        }
        return true;
      }));
      const subagentDenyReason = bridgeGuidance(denyPayloadFor(Boolean(bridgeName && nativeSubagents)).reason);
      const subagentHook = !useIsolatedWork ? agySubagentHookConfig(subagentDenyReason) : undefined;
      const mcpGuidance = bridgeName ? bridgeGuidance(mcpGuidanceFor({
        hasPwsh: Boolean(terminalTools?.shell?.includes('pwsh')),
        hasReadImage: Boolean(nativeReadImage),
        hasTodo: bridgeTodo, hasQuota: nativeQuota,
      })) : undefined;
      const geminiPrefix = [!useIsolatedWork && DSH_WORK_GUIDANCE, mcpGuidance,
        bridgeName && nativeSubagents && bridgeGuidance(NATIVE_SUBAGENT_GUIDANCE),
        bridgeQuestions && bridgeGuidance(DSH_QUESTION_GUIDANCE),
        !useIsolatedWork && nativeSchedules && DSH_SCHEDULE_GUIDANCE, restricted?.guidance].filter(Boolean).join('\n\n');
      const inlinePersona = !useIsolatedWork && persona;
      const candidateGemini = [geminiPrefix, inlinePersona].filter(Boolean).join('\n\n');
      const offloadPersona = Boolean(inlinePersona && !catalog && Buffer.byteLength(candidateGemini, 'utf8') > AGY_RULE_CHUNK_BYTES);
      const geminiBody = offloadPersona ? geminiPrefix : candidateGemini;
      const ruleSections = offloadPersona
        ? [...(workspace?.rules ?? []), `## Assistant persona\n\n${inlinePersona}`]
        : (workspace?.rules ?? []);
      await finishSetup([
        writeFile(join(settingsDir, 'settings.json'), JSON.stringify(settingsFor(effectiveMode, !useIsolatedWork && typeof onPermission === 'function'))),
        // Keep GEMINI.md concise (DSH protocol + restricted mode + short persona) so it never approaches agy's 24,000 B cap;
        // global/workspace AGENTS.md rules (and oversized persona) are split into <=20,000 B always_on files under config/rules/.
        writeFile(join(geminiDir, 'GEMINI.md'), geminiBody),
        ...(!catalog ? [
          syncAgyRules(ruleSections, join(configDir, 'rules'), signal),
          writeFile(join(configDir, DSH_DENY_SUBAGENT_FILE), JSON.stringify({ decision: 'deny', reason: subagentDenyReason })),
          writeFile(join(configDir, DSH_DENY_QUESTION_FILE), JSON.stringify({ decision: 'deny', reason: bridgeGuidance(denyQuestionFor(bridgeQuestions).reason) })),
          writeFile(join(configDir, DSH_DENY_UPDATE_STEPS_FILE), JSON.stringify({ decision: 'deny', reason: bridgeGuidance(denyUpdateStepsFor(bridgeTodo).reason) })),
          writeFile(join(configDir, DSH_DENY_SCHEDULE_FILE), JSON.stringify({ decision: 'deny', reason: bridgeGuidance(denyScheduleFor(bridgeSchedules).reason) })),
          writeFile(join(configDir, 'hooks.json'), JSON.stringify(hooksFor(restricted, fileHook, subagentHook))),
          restricted ? writeFile(join(configDir, DSH_DENY_RESTRICTED_FILE), JSON.stringify(restricted.deny))
            : rm(join(configDir, DSH_DENY_RESTRICTED_FILE), { force: true }),
        ] : []),
      ]);
      const env = { ...await childEnv(areas, proxySnapshot.env), ...subagentHook?.env, ...fileHook?.env };
      signal.throwIfAborted();
      if (disposed) throw fault('closed');
      reaper = processReaper(releaseProcessStorage(lease, releaseCatalog, ownsAuxiliaryRoot ? root : undefined, auxLease), logger);
      let childPid;
      const session = createAgyTurnSession({ cwd, mcpServers, onPermission, onBackgroundUpdate, onBackgroundPermission, onDisconnect, captureHistory: false,
        timeLimits, ignoreUnchangedConfigNotices: true, ...(catalog ? { configTimeoutMs: 2_000 } : {}), makeClient(hooks) {
        transport = makeTransport({ ...hooks, executable: binary, cwd, env, timeoutMs,
          onSpawn: pid => { childPid = pid; if (pid) activeLease?.child(pid); }, onExit: reaper.onExit,
          permissionMode: !ephemeral && (mode === 'full' || mode === 'review') ? mode : 'sandbox', allowMcpServers: mcpServers.length > 0,
          maxFrameBytes: LOCAL_FRAME_BYTES,
        });
        return {
          async start() {
            activeLease?.child(0);
            const result = await transport.start();
            signal.throwIfAborted();
            return result;
          },
          request: (...args) => transport.request(...args), notify: (...args) => transport.notify(...args), close: () => transport.close(),
        };
      } });
      reaper.attach(transport);
      const cancelOpen = reaper.terminate;
      const closePeer = () => closing ??= (async () => {
        await bindingWrite;
        await closeHook();
        // Retain the exact owner across a failed process reap or lease removal.
        if (lease) retirements.set(id, reaper);
        try { await session.close(); }
        catch (error) {
          if (error?.code !== ACP.CLOSE_TIMEOUT) throw error;
          awaitingExit = true;
          reaper.retire();
          if (!await reaper.reap(undefined, 0)) throw error;
        } finally { signal.removeEventListener('abort', cancelOpen); }
      })();
      close = async () => {
        if (!awaitingExit) await closePeer();
        else if (!await reaper.reap(undefined, 0)) return closePeer();
        await reaper.confirmExit();
      };
      // makeClient constructs the transport synchronously, before initialize can await I/O.
      trackProcess(close, reaper, id);
      signal.addEventListener('abort', cancelOpen, { once: true });
      try { await session.open(officialId); }
      finally { if (!useIsolatedWork) signal.removeEventListener('abort', cancelOpen); }
      signal.throwIfAborted();
      if (disposed || closing) throw fault('closed');
      if (!session.options) throw fault('catalog-unavailable');
      return { id: session.id, get options() { return session.options; }, get capabilities() { return session.capabilities; },
        workspaceFingerprint: workspace?.fingerprint, workspaceContentFingerprint: workspace?.contentFingerprint, proxyFingerprint: proxySnapshot.fingerprint,
        ...(lease && {
          writeBinding: (row, control) => withBinding(() => writeBinding(id, row, control)),
          rollbackBinding: (expected, previous) => withBinding(() => restoreBinding(id, expected, previous)),
        }),
        ...(restricted && {
          skillMirrorAccess: (value, from, read) => agySkillMirrorAccess(settingsDir, value, from, read),
          brainMediaAccess: (value, from, read) => agyBrainMediaAccess(settingsDir, value, from, read),
        }),
        prepare: session.prepare, cancelBackground: session.cancelBackground,
        async runTurn(input, options) {
          const confirm = await agyTransportProbe(join(settingsDir, 'log'), childPid).catch(() => undefined);
          let tail = '', length = 0;
          const result = await session.runTurn(input, { ...options, onDelta(value) {
            length += value.length;
            tail = (tail + value).slice(-256);
            options.onDelta(value);
          } });
          const alert = /(?:^|\n)⚠\uFE0F? NOT_FOUND \(code 404\): Requested entity was not found\.\s*$/u.exec(tail);
          if (result.stopReason === 'end_turn' && alert && confirm && await confirm().catch(() => false)) {
            return { ...result, transportStatus: 404, alertOnly: length === tail.length && !tail.slice(0, alert.index).trim() };
          }
          return result;
        },
        terminate: cancelOpen, close };
    } catch (error) {
      if (close) await close();
      else { await closeHook(); await releaseStorage(); }
      throw error;
    }
  }

  async function runAuthAction(signal, action) {
    const releaseCatalog = await checkoutCatalog(directory(undefined), signal);
    let auxLease;
    try { auxLease = await storage.acquireAuxiliary(signal); }
    catch (error) { releaseCatalog(); throw error; }
    const release = async () => {
      try { await auxLease.release(); }
      finally { releaseCatalog(); }
    };
    let transport, close;
    try {
      if (disposed) throw fault('closed');
      const binary = await resolveBinary();
      signal.throwIfAborted();
      if (disposed) throw fault('closed');
      const root = directory(undefined);
      const areas = Object.fromEntries(['home', 'local', 'roaming', 'scratch'].map(name => [name, join(root, name)]));
      const geminiDir = join(areas.home, '.gemini');
      const settingsDir = join(geminiDir, 'antigravity-cli');
      const isolatedWork = join(root, 'workspace');
      await finishSetup([...Object.values(areas), settingsDir, isolatedWork].map(ensureAgyDirectory));
      const [cwd, { env: proxies }] = await Promise.all([actualDirectory(isolatedWork), resolveProxySnapshot(signal)]);
      await writeFile(join(settingsDir, 'settings.json'), JSON.stringify(settingsFor('read-only')));
      // Login gives only this child the real LOCALAPPDATA for its browser.
      const env = await childEnv(action === 'login' ? { ...areas, local: localAppData } : areas, proxies);
      signal.throwIfAborted();
      if (disposed) throw fault('closed');

      const reaper = processReaper(release, logger);
      transport = makeTransport({
        executable: binary, cwd, env, timeoutMs,
        onSpawn: pid => { if (pid) auxLease.child(pid); },
        permissionMode: 'sandbox', allowAuthentication: true, allowMcpServers: false,
        maxFrameBytes: LOCAL_FRAME_BYTES, onExit: reaper.onExit,
      });
      reaper.attach(transport);
      let closing;
      close = () => closing ??= transport.close().then(reaper.confirmExit, async error => {
        if (error?.code !== ACP.CLOSE_TIMEOUT) { await reaper.confirmExit(); throw error; }
        reaper.retire();
        if (!await reaper.reap(undefined, 0)) throw error;
      });
      trackProcess(close, reaper);
      const onAbort = reaper.terminate;
      signal.addEventListener('abort', onAbort, { once: true });
      let reaped = false;
      try {
        auxLease.child(0);
        await transport.start();
        signal.throwIfAborted();
        if (action === 'login') await transport.authenticate('oauth-personal');
        else await transport.logout();
        signal.throwIfAborted();
      } finally {
        signal.removeEventListener('abort', onAbort);
        try { await close(); reaped = true; }
        catch (error) { if (error?.code === ACP.CLOSE_TIMEOUT) throw error; }
      }
      if (action === 'login' && reaped && !signal.aborted && !disposed) await retireAgyLegacyBrowserCaches(parentEnv, localAppData, stateDir);
    } finally { if (!close) await release(); }
  }

  async function fetchQuota(signal) {
    if (disposed) throw fault('closed');
    signal?.throwIfAborted();
    const binary = await resolveBinary();
    signal?.throwIfAborted();
    const { env: proxies } = await resolveProxySnapshot(signal);
    const env = Object.fromEntries(Object.keys(parentEnv).filter(key => quotaUserKeys.has(key.toUpperCase()))
      .map(key => [key.toUpperCase(), parentEnv[key]]));
    Object.assign(env, proxies, { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
    const system = env.SYSTEMROOT ?? env.WINDIR;
    const cwd = env.USERPROFILE ?? env.HOME;
    if (!system || !win32.isAbsolute(system) || !cwd || !win32.isAbsolute(cwd)) throw fault('invalid-environment');
    signal?.throwIfAborted();
    if (disposed) throw fault('closed');

    const cancel = new AbortController();
    const options = { cwd, env, windowsHide: true, shell: false, timeout: 20_000, maxBuffer: 128 * 1024,
      encoding: 'utf8', signal: signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal };
    const query = command => printQuota(binary, ['--print', command, '--print-timeout', '15s'], options);
    try {
      const [usage, balance] = await Promise.all([query('/usage'), query('/credits')]);
      return parseAgyQuota(usage.stdout, balance.stdout);
    } catch { throw fault('quota-query-failed'); }
    finally { cancel.abort(); }
  }

  const authenticate = signal => track(runAuthAction(signal, 'login'));
  const logout = signal => track(runAuthAction(signal, 'logout'));
  const historyArchivePath = id => id === undefined ? undefined : join(directory(id), 'dsh-history-archive.md');

  return Object.freeze({ open: openTracked, mcpNamespace, workspaceFingerprint, workspaceContentFingerprint, proxyFingerprint, recoveryFingerprint,
    hasPendingChildren: () => sessions.size > 0 || opening.size > 0,
    readBinding, writeBinding, rollbackBinding, historyArchivePath, authenticate, logout, fetchQuota,
    collectGarbage: storage.collectGarbage, stopGarbage: storage.dispose, terminate, async dispose(retain) {
      disposed = true;
      await Promise.allSettled([namespaceKey, storage.dispose(), ...opening, ...[...sessions.keys()].map(close => close())]);
      if (retain) {
        for (const reaper of sessions.values()) {
          reaper.detach(); // The Host handle must not retain the runtime's close callbacks.
          reaper.retire();
          retain(reaper);
        }
        sessions.clear();
        retirements.clear();
      }
    } });
}
