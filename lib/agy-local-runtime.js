import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { delimiter, join, resolve, win32 } from 'node:path';
import { AgyAcpClient } from './agy-acp-client.js';
import { agyWindowsEnv, discoverAgyExecutable, isLocalAgyPath, sameAgyPath, verifiedAgyExecutable } from './agy-launch.js';
import { LOCAL_FRAME_BYTES } from './agy-local-context.js';
import { agyProxyEnv, agyProxySnapshot, agyRecoveryFingerprint } from './agy-local-proxy.js';
import { agentsSkillsPath, agySkillMirrorAccess, dshHomePath, ensureAgyDirectory, inventoryAgyWorkspace, ordinaryAgyDirectory,
  readAgyRules, retireAgyLegacyBrowserCaches, syncAgySkills } from './agy-local-storage.js';
import { agyStateKey, createAgyStorageLifecycle } from './agy-local-lifecycle.js';
import { isAgySessionId } from './agy-session.js';
import { createAgyTurnSession } from './agy-turn-session.js';

const BLOCKED_AGY_ASYNC_TOOLS_MATCHER = '^(invoke_subagent|define_subagent|manage_subagents|send_message|swarm|run_workflow|schedule)$';
const DSH_DENY_SUBAGENT_FILE = 'dsh-deny-subagent.json';
const DSH_DENY_QUESTION_FILE = 'dsh-deny-ask-question.json';
const DSH_DENY_RESTRICTED_FILE = 'dsh-deny-restricted-tools.json';
const restrictedMode = mode => mode === 'workspace-write' || mode === 'read-only';

function restrictedToolsFor(mode, bridgeName, { shell = [], persistent = false } = {}) {
  const blocked = ['run_command', 'manage_task'];
  const readOnly = mode === 'read-only';
  if (readOnly) blocked.push('write_file', 'edit_file');
  const alias = name => `\`mcp_${bridgeName}_${name}\``;
  const routes = [];
  if (bridgeName && shell.length) routes.push(`For commands, use ${shell.map(alias).join(' or ')} directly (or look up and invoke the original tool name through ${alias('tool_catalog')} and ${alias('tool_call')}).`);
  else if (bridgeName && persistent) routes.push(`For commands, look up and invoke \`terminal_open\` and \`terminal_send\` through ${alias('tool_catalog')} and ${alias('tool_call')}.`);
  else routes.push('No DSH terminal tools are available. Work without a terminal.');
  const files = readOnly
    ? 'Use built-in `read_file` only in the workspace, authorised extra folders, or for approved attachments, skills and the conversation archive.'
    : 'Keep built-in `read_file`, `write_file` and `edit_file` within the workspace or authorised extra folders. Approved attachments, skills and the conversation archive are read-only. Save drafts in the workspace when the desktop is outside the writable folders.';
  const outsideFiles = bridgeName && `For any outside file operation, prefer DSH's native ${readOnly ? '`read` tool' : '`read`, `write` or `edit` tools'} if enabled, via ${alias('tool_catalog')} and ${alias('tool_call')}; follow DSH permissions.`;
  const next = [
    readOnly && 'Do not create, edit, or delete files in read-only mode.',
    files, outsideFiles, ...routes,
    'Continue the task and reply with the result, even when no tool is needed.',
  ].filter(Boolean).join(' ');
  return {
    matcher: `^(${blocked.join('|')})$`,
    guidance: `## DSH restricted mode\n\nDSH is running in \`${mode}\` mode. DSH policy disables the built-in Antigravity tools ${blocked.map(name => `\`${name}\``).join(', ')}. ${next}`,
    deny: { decision: 'deny', reason: `DSH \`${mode}\` policy blocked this built-in Antigravity tool; the user did not deny it. ${next}` },
  };
}
const DSH_MCP_GUIDANCE = '## DeepSeek Harness tools\n'
  + '- Use a direct `mcp_dsh_*` function when declared. For other DSH tools (including Playwright), use `mcp_dsh_tool_catalog`: search by capability or pass the exact DSH tool name to get its full input schema. Run it with `mcp_dsh_tool_call`, passing that exact `name` and its JSON argument object encoded as `arguments_json`. Do not use Antigravity `call_mcp_tool` for this bridge.';
const DSH_QUESTION_GUIDANCE = '## DeepSeek Harness questions\n'
  + '- Use `mcp_dsh_ask_user_question` (set `multi_select: true` when several choices are allowed), '
  + 'or use the DSH catalog and call `ask_user_question` by its exact name if the direct function is unavailable. '
  + 'It opens the user-facing DSH question panel; the Antigravity terminal is not visible.';
const denyQuestion = { decision: 'deny', reason: 'Use mcp_dsh_ask_user_question (or look up ask_user_question with mcp_dsh_tool_catalog and invoke it with mcp_dsh_tool_call). Antigravity terminal questions are not visible.' };
const DSH_SCHEDULE_GUIDANCE = '## DeepSeek Harness scheduled tasks\n'
  + '- Use DSH native `schedule_create`, `schedule_list`, `schedule_view`, and `schedule_edit` via the DSH tool catalog. Never use Antigravity’s built-in `schedule`. Only create or modify scheduled tasks at the user’s explicit request; prior explicit user authorization for the running scheduled task remains valid.';
const NATIVE_SUBAGENT_GUIDANCE = [
  '## DeepSeek Harness Subagent & Background Rules',
  '- Never call Antigravity built-in `invoke_subagent`, `define_subagent`, `manage_subagents`, `send_message`, `swarm`, `run_workflow`, or `schedule` tools; their background callbacks are invisible to DeepSeek Harness and dropped after the turn ends.',
  '- To delegate work to subagents, ALWAYS use the DeepSeek Harness native tools (`mcp_dsh_subagent`, `mcp_dsh_send_message`, `mcp_dsh_list_agents`, `mcp_dsh_wait_agent`, `mcp_dsh_list_subagent_models`). If a direct function is missing, look up and invoke its exact DSH name through `mcp_dsh_tool_catalog` and `mcp_dsh_tool_call`. After delegating, finish your turn cleanly so DSH displays the running subagents and wakes you automatically when they complete.',
].join('\n');

const denyPayloadFor = nativeSubagents => ({
  decision: 'deny',
  reason: nativeSubagents
    ? 'In DeepSeek Harness, Antigravity built-in subagent/swarm/workflow/schedule tools are disabled because their background callbacks are invisible to DSH and dropped after turn end. Use DSH native tools instead: mcp_dsh_subagent, mcp_dsh_send_message, mcp_dsh_list_agents, mcp_dsh_wait_agent, mcp_dsh_list_subagent_models. If a direct function is missing, look up its exact DSH name using mcp_dsh_tool_catalog and invoke it using mcp_dsh_tool_call.'
    : 'In DeepSeek Harness, Antigravity built-in subagent/swarm/workflow/schedule tools are disabled because their background callbacks are invisible to DSH and dropped after turn end. Complete the task directly in this turn.',
});

function hooksFor(nativeQuestions, restricted, platform = process.platform) {
  const read = (matcher, file) => ({ matcher, hooks: [{ type: 'command',
    command: platform === 'win32' ? `type ${file}` : `cat ${file}`, timeout: 5 }] });
  return {
    'dsh-native-subagents-only': { PreToolUse: [read(BLOCKED_AGY_ASYNC_TOOLS_MATCHER, DSH_DENY_SUBAGENT_FILE)] },
    ...(nativeQuestions ? { 'dsh-native-questions-only': { PreToolUse: [read('^ask_question$', DSH_DENY_QUESTION_FILE)] } } : {}),
    ...(restricted ? { 'dsh-restricted-tools': { PreToolUse: [read(restricted.matcher, DSH_DENY_RESTRICTED_FILE)] } } : {}),
  };
}

const settingsFor = (mode, hostFileReview = false) => {
  const restricted = restrictedMode(mode);
  // With a DSH permission handler, permit requests (not access) for external
  // paths. Explicit Ask rules take precedence over the CLI workspace/preset
  // defaults, so the Host must check the exact paths before each approval.
  const ask = [...(hostFileReview ? ['read_file(*)'] : []), ...(mode === 'workspace-write' ? ['write_file(*)'] : [])];
  return {
    useG1Credits: false,
    agentMode: '', // Override agy's default Auto mode; DSH owns the requested tool policy.
    toolPermission: mode === 'full' ? 'always-proceed' : 'request-review',
    allowNonWorkspaceAccess: !restricted || hostFileReview,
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
const rowsOf = output => output.split(/\r?\n/u).map(line => line.trim().split('\t').map(cell => cell.trim()));

export function parseAgyQuota(usage, balance, fetchedAt = new Date().toISOString()) {
  const windows = [];
  const seen = new Set();
  for (const row of rowsOf(usage)) {
    const [group, label, percent, resetAt] = row;
    if (row.length !== 4 || !quotaLabel.test(group) || !quotaLabel.test(label)
      || !/^\d{1,3}(?:\.\d+)?%$/u.test(percent) || !resetTime.test(resetAt) || !Number.isFinite(Date.parse(resetAt))) continue;
    const remainingPercent = Number(percent.slice(0, -1));
    const key = `${group}\t${label}`;
    if (remainingPercent > 100 || seen.has(key)) continue;
    seen.add(key);
    windows.push({ group, label, remainingPercent, resetAt });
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

async function actualDirectory(cwd) {
  try {
    if (isLocalAgyPath(cwd)) {
      const canonical = await realpath(cwd);
      if (isLocalAgyPath(canonical) && (await stat(canonical)).isDirectory()) return canonical;
    }
  } catch { /* report a stable error instead of a host path */ }
  throw fault('workspace-unavailable');
}

/** Each DSH conversation owns a stable CLI home, separate from the standalone agy settings. */
export function createLocalAgy({ executable, proxy, dataDir, agentsFile } = {}, {
  verify = verifiedAgyExecutable, makeTransport = options => new AgyAcpClient(options), resolveProxy = agyProxyEnv,
  printQuota = runPrint, parentEnv = process.env, logger, timeoutMs = 60_000, timeLimits,
} = {}) {
  const inherited = key => {
    const name = Object.keys(parentEnv).find(name => name.toUpperCase() === key);
    return name === undefined ? undefined : parentEnv[name];
  };
  const localAppData = inherited('LOCALAPPDATA');
  const resolveBinary = () => executable ? verify(executable) : discoverAgyExecutable(undefined, parentEnv, verify);
  const stateDir = dataDir ?? dshHomePath(parentEnv, 'plugin-data', 'subscriptions-enhanced', 'agy');
  const skillsSource = dshHomePath(parentEnv, 'skills');
  const agentsSkillsSource = agentsSkillsPath(parentEnv);
  const sessions = new Set();
  const storage = createAgyStorageLifecycle(stateDir, { bindingIsValid, logger });
  let disposed = false;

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
    try { return await inventoryAgyWorkspace({ cwd, agentsFile, globalSkills: skillsSource, agentsSkills: agentsSkillsSource, signal }); }
    catch (error) {
      signal?.throwIfAborted();
      warnSkillSync('workspace inventory', error);
      throw fault('skill-sync-failed', error);
    }
  }

  async function resolveProxySnapshot(signal) {
    signal?.throwIfAborted();
    if (disposed) throw fault('closed');
    const snapshot = agyProxySnapshot(await resolveProxy(proxy, parentEnv));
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

  async function materializeWorkspace(settingsDir, cwd, signal) {
    // The same lease protects setup, the live process and all retirement work.
    const inventory = await workspaceInventory(cwd, signal);
    try {
      const rules = await readAgyRules(inventory);
      await syncAgySkills(inventory, settingsDir, signal);
      return { rules, fingerprint: inventory.fingerprint };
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

  async function open(signal, { id, cwd: requestedCwd, mode = 'read-only', officialId, mcpServers = [], onPermission, onBackgroundUpdate, onBackgroundPermission, onDisconnect, persona, nativeSubagents = false, nativeQuestions = false, nativeSchedules = false, terminalTools, ephemeral = false } = {}) {
    if (disposed) throw fault('closed');
    signal.throwIfAborted();
    const binary = await resolveBinary();
    signal.throwIfAborted();
    if (disposed) throw fault('closed');
    const catalog = id === undefined && !ephemeral;
    const root = ephemeral ? join(directory(undefined), '..', 'aux', randomUUID()) : directory(id);
    if (!catalog && !ephemeral && !['full', 'review', 'workspace-write', 'read-only'].includes(mode)) throw fault('invalid-policy');
    const useIsolatedWork = catalog || ephemeral;
    if (!useIsolatedWork && !isAgySessionId(id)) throw fault('invalid-session');
    const lease = useIsolatedWork ? undefined : await storage.acquire(id);
    let close, released, ownsAuxiliaryRoot = false;
    const releaseStorage = () => released ??= lease ? lease.release() : ownsAuxiliaryRoot
      ? rm(root, { recursive: true, force: true, maxRetries: 2 }).catch(error => warnSkillSync('auxiliary cleanup', error)) : Promise.resolve();
    try {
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
      const bridgeGuidance = text => text.replaceAll('mcp_dsh_', `mcp_${bridgeName}_`);
      const restricted = !useIsolatedWork && restrictedMode(mode) ? restrictedToolsFor(mode, bridgeName, terminalTools) : undefined;
      await finishSetup([
        writeFile(join(settingsDir, 'settings.json'), JSON.stringify(settingsFor(ephemeral ? 'read-only' : mode, !useIsolatedWork && typeof onPermission === 'function'))),
        writeFile(join(geminiDir, 'GEMINI.md'), [...(workspace?.rules ?? []), !useIsolatedWork && persona,
          bridgeName && bridgeGuidance(DSH_MCP_GUIDANCE),
          bridgeName && nativeSubagents && bridgeGuidance(NATIVE_SUBAGENT_GUIDANCE),
          bridgeQuestions && bridgeGuidance(DSH_QUESTION_GUIDANCE),
          !useIsolatedWork && nativeSchedules && DSH_SCHEDULE_GUIDANCE, restricted?.guidance].filter(Boolean).join('\n\n')),
        ...(!catalog ? [
          writeFile(join(configDir, DSH_DENY_SUBAGENT_FILE), JSON.stringify({ decision: 'deny', reason: bridgeGuidance(denyPayloadFor(Boolean(bridgeName && nativeSubagents)).reason) })),
          writeFile(join(configDir, 'hooks.json'), JSON.stringify(hooksFor(bridgeQuestions, restricted))),
          restricted ? writeFile(join(configDir, DSH_DENY_RESTRICTED_FILE), JSON.stringify(restricted.deny))
            : rm(join(configDir, DSH_DENY_RESTRICTED_FILE), { force: true }),
          ...(bridgeQuestions ? [writeFile(join(configDir, DSH_DENY_QUESTION_FILE), JSON.stringify({ ...denyQuestion, reason: bridgeGuidance(denyQuestion.reason) }))] : []),
        ] : []),
      ]);
      const env = await childEnv(areas, proxySnapshot.env);
      signal.throwIfAborted();
      if (disposed) throw fault('closed');
      const session = createAgyTurnSession({ cwd, mcpServers, onPermission, onBackgroundUpdate, onBackgroundPermission, onDisconnect, captureHistory: false,
        timeLimits, ignoreUnchangedConfigNotices: true, ...(catalog ? { configTimeoutMs: 2_000 } : {}), makeClient(hooks) {
        const transport = makeTransport({ ...hooks, executable: binary, cwd, env, timeoutMs,
          onSpawn: pid => { if (pid) lease?.child(pid); }, onExit: releaseStorage,
          permissionMode: !ephemeral && (mode === 'full' || mode === 'review') ? mode : 'sandbox', allowMcpServers: mcpServers.length > 0,
          maxFrameBytes: LOCAL_FRAME_BYTES,
        });
        return {
          async start() {
            lease?.child(0);
            const result = await transport.start();
            signal.throwIfAborted();
            return result;
          },
          request: (...args) => transport.request(...args), notify: (...args) => transport.notify(...args), close: () => transport.close(),
        };
      } });
      let closing;
      close = () => closing ??= session.close().then(releaseStorage).finally(() => sessions.delete(close));
      sessions.add(close);
      await session.open(officialId);
      signal.throwIfAborted();
      if (disposed || closing) throw fault('closed');
      if (!session.options) throw fault('catalog-unavailable');
      return { id: session.id, get options() { return session.options; }, get capabilities() { return session.capabilities; },
        workspaceFingerprint: workspace?.fingerprint, proxyFingerprint: proxySnapshot.fingerprint,
        ...(restricted && { skillMirrorAccess: (value, from, read) => agySkillMirrorAccess(settingsDir, value, from, read) }),
        prepare: session.prepare, runTurn: session.runTurn, cancelBackground: session.cancelBackground, close };
    } catch (error) {
      await (close ? close() : releaseStorage());
      throw error;
    }
  }

  async function runAuthAction(signal, action) {
    if (disposed) throw fault('closed');
    signal.throwIfAborted();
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
    // Login launches the system browser. Give only this child the real LOCALAPPDATA;
    // the CLI's home/settings, roaming and scratch directories remain private.
    const env = await childEnv(action === 'login' ? { ...areas, local: localAppData } : areas, proxies);
    signal.throwIfAborted();
    if (disposed) throw fault('closed');

    const transport = makeTransport({
      executable: binary, cwd, env, timeoutMs,
      permissionMode: 'sandbox', allowAuthentication: true, allowMcpServers: false,
      maxFrameBytes: LOCAL_FRAME_BYTES,
    });
    let closing;
    const close = () => closing ??= transport.close().finally(() => sessions.delete(close));
    sessions.add(close);
    const onAbort = () => { void close(); };
    signal.addEventListener('abort', onAbort, { once: true });
    let reaped = false;
    try {
      await transport.start();
      signal.throwIfAborted();
      if (action === 'login') await transport.authenticate('oauth-personal');
      else if (action === 'logout') await transport.logout();
      else throw fault('invalid-auth-action');
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener('abort', onAbort);
      reaped = await close().then(() => true, () => false);
    }
    if (action === 'login' && reaped && !signal.aborted && !disposed) {
      await retireAgyLegacyBrowserCaches(parentEnv, localAppData, stateDir);
    }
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

  const authenticate = signal => runAuthAction(signal, 'login');
  const logout = signal => runAuthAction(signal, 'logout');
  const historyArchivePath = id => id === undefined ? undefined : join(directory(id), 'dsh-history-archive.md');

  return Object.freeze({ open, workspaceFingerprint, proxyFingerprint, recoveryFingerprint, readBinding, writeBinding, historyArchivePath, authenticate, logout, fetchQuota,
    collectGarbage: storage.collectGarbage, async dispose() {
    disposed = true;
    await Promise.allSettled([storage.dispose(), ...[...sessions].map(close => close())]);
  } });
}
