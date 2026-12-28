import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { agyStateKey } from './agy-local-lifecycle.js';
import { withRemoteAgyPaused } from './agy-local-remote-auth.js';
import { agyReadOnlyRef, isAgyReadOnlyRefPath, matchesAgyReadOnlyRef, withinAgyWritableRoots } from './agy-local-storage.js';
import { LlmAdapter, LlmError, createUserMessage, resolveRetryPolicy, isAgentLoopRequest } from '@deepseek-ai/dsh-llm';
import { agyHostRoot, auxiliaryPrompt, backgroundSummary, carriedLocalSubmissions, currentGoalContext, isBackgroundNotice, isCarryableSubmission,
  isLocalCollaboration, prepareLocalHistory, localPrompt, localSubmissionContent, localSubmissions, previousLocalAttachments, readCurrentGoal,
  verifyLocalAttachment } from './agy-local-context.js';
import { backgroundEvent, backgroundWave, trackAgyTool } from './agy-local-background.js';
import { createCorrelationId, emitAgyDiagnostic } from './agy-local-diagnostics.js';
import { agyMcpDeclarations, agyMcpTerminalTools, agyMcpTools, captureAgyToolSet, openAgyMcp } from './agy-local-mcp.js';
import { isAgyClaudeModel, isLocalAgyModel } from './agy-identity.js';
import { normalizeGoogleQuota, peekGoogleQuota, shouldRefreshGoogleQuota } from './subscription-quota.js';
import { redactRemoteGoogleQuota, remoteGoogleQuotaView } from './remote-quota-host.js';
import { resolveAgyPresetPersona } from './agy-local-persona.js';
import { agyProgress, agyQuotaReset, agyUsageEnvelope } from './agy-local-progress.js';
import { AGY_TOOL_RECORD, rememberAgyTool } from './agy-local-tool-data.js';
import { AgyAcpError, AgyAcpErrorCode as ACP } from './agy-acp-client.js';
import { createLocalAgy } from './agy-local-runtime.js';
import { agyPathKey, isLocalAgyPath, sameAgyPath } from './agy-launch.js';
import { WRITING_PRESET } from './writing-policy.js';

export const GOOGLE = 'antigravity';
const NO_RETRY = resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'Google subscription');
// DSH-side budget; the ACP model selector does not advertise context windows.
const DSH_CONTEXT_BUDGET = 1_000_000;
const CATALOG_RETRY_MS = 5_000;
const RECOVERY_CHECK_MS = 3_000;
const QUOTA_RETRY_MS = 5 * 60_000;
const READY_CATALOG_RECHECK_MS = 60 * 60_000;
const UNAVAILABLE_RECHECK_MS = 5 * 60_000;
const SIGNED_OUT_RECHECK_MS = 10 * 60_000;
const MISSING_CLI_RECHECK_MS = 15 * 60_000;
const ACP_MAIN_IDLE_MS = 60 * 60_000;
const ACP_SUBAGENT_IDLE_MS = 10 * 60_000;
const MAX_PARKED_SUBAGENTS = 16;
const SUBAGENT_PARK_END_TIMEOUT_MS = 2_000;
const GC_START_DELAY_MS = 30_000;
const GC_INTERVAL_MS = 60 * 60_000;
// Cordis 4 ships FiberState as an erased const enum.
const CORDIS_UNLOADING = 5;
const hostOwner = Symbol.for('dsh-subscriptions-enhanced.agy-host-owner');
const subagentDiagnosticsKey = Symbol.for('dsh-harness-enhanced.subagent-diagnostics');
const SUBAGENT_DIAGNOSTIC_TIMEOUT_MS = 1_500;
const SUBAGENT_DIAGNOSTIC_MAX_CHARS = 1_024;

async function resolveSubagentDiagnostics(root, messages, signal) {
  const resolver = root?.[subagentDiagnosticsKey]?.resolveDiagnostic;
  if (typeof resolver !== 'function') return [];
  const seen = new Set();
  const extra = [];
  for (const message of messages) {
    if (signal?.aborted) break;
    const source = message?.source;
    if (source?.kind !== 'subagent-settled' || source.stopReason !== 'error'
      || typeof source.senderSessionId !== 'string' || !source.senderSessionId || seen.has(source.senderSessionId)) continue;
    seen.add(source.senderSessionId);
    const existing = Array.isArray(message.content)
      ? message.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
      : '';
    let timer, onAbort;
    try {
      const racers = [
        Promise.resolve().then(() => resolver(source.senderSessionId)).catch(() => undefined),
        new Promise(resolve => {
          timer = setTimeout(() => resolve(undefined), SUBAGENT_DIAGNOSTIC_TIMEOUT_MS);
          timer.unref?.();
        }),
      ];
      if (signal) {
        racers.push(new Promise(resolve => {
          onAbort = () => resolve(undefined);
          signal.addEventListener('abort', onAbort, { once: true });
        }));
      }
      const raw = await Promise.race(racers);
      if (signal?.aborted || typeof raw !== 'string') continue;
      const text = raw.trim().slice(0, SUBAGENT_DIAGNOSTIC_MAX_CHARS);
      if (text && !existing.includes(text)) extra.push({ type: 'text', text });
    } catch {
      // Optional read-only diagnostics must never disrupt normal delivery.
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }
  return extra;
}
const WRITING_PERSONA = '你是一名中文写作助手，帮助用户起草、修改和整理文字材料。';
const effortOrder = ['low', 'medium', 'high', 'xhigh'];
const effortNames = ['Low', 'Medium', 'High', 'Extra'];
const fallbackCounts = new Map([
  ['gemini-4-neon', 4], ['gemini-4-hydrogen', 4], ['gemini-4-argon', 3], ['gemini-3.8-flash', 3],
]);
function fallbackReasoning(id) {
  const count = isAgyClaudeModel(id) ? 3 : fallbackCounts.get(id);
  if (count) return {
    efforts: effortOrder.slice(0, count).map((id, index) => ({ id, name: effortNames[index] })),
    defaultEffort: 'high',
  };
}
function reasoningOf(thoughtLevel) {
  if (!thoughtLevel?.options.length) return undefined;
  return {
    efforts: thoughtLevel.options.map(({ value, name }) => ({ id: value, name })),
    defaultEffort: thoughtLevel.currentValue,
  };
}
function compatibleEffort(requested, efforts = []) {
  if (requested === undefined || efforts.some(({ id }) => id === requested)) return requested;
  return effortOrder.findLast(id => efforts.some(effort => effort.id === id)) ?? efforts.at(-1)?.id;
}
function configuredEffort(model, defaultEfforts) {
  if (!defaultEfforts || typeof defaultEfforts !== 'object' || !Object.hasOwn(defaultEfforts, model)) return undefined;
  const value = defaultEfforts[model];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
function applyDefaultEffort(row, defaultEfforts) {
  if (!row?.reasoning?.efforts?.length) return row;
  const preferred = configuredEffort(row.id, defaultEfforts);
  if (!preferred || row.reasoning.defaultEffort === preferred || !row.reasoning.efforts.some(entry => entry.id === preferred)) return row;
  return { ...row, reasoning: { ...row.reasoning, defaultEffort: preferred } };
}
const modelRow = (id, name, images, reasoning) => ({ provider: GOOGLE, id, name, inputModalities: images ? ['text', 'image'] : ['text'],
  context: { contextWindow: DSH_CONTEXT_BUDGET }, ...(reasoning ? { reasoning } : {}) });
const modelRows = (options, images, reasoning) => options?.model.options.filter(({ value }) => isLocalAgyModel(value))
  .map(({ value, name }) => modelRow(value, name, images, reasoning.has(value) ? reasoning.get(value) : fallbackReasoning(value))) ?? [];
const chooseOfficialModel = () => new LlmError('请选择 Google Antigravity 官方目录中的模型。', 'AGY_MODEL_UNAVAILABLE');

async function prepareLocalModel(session, { model, reasoningEffort }, signal, defaultEfforts) {
  const preferred = reasoningEffort === undefined ? configuredEffort(model, defaultEfforts) : undefined;
  if ((reasoningEffort !== undefined || preferred !== undefined) && session.options?.model.currentValue !== model) {
    // The previous model's levels do not describe the newly selected model.
    await session.prepare({ model }, signal);
  }
  const liveEfforts = reasoningOf(session.options?.thoughtLevel)?.efforts;
  const effectiveEffort = reasoningEffort !== undefined
    ? compatibleEffort(reasoningEffort, liveEfforts)
    : (preferred !== undefined && liveEfforts?.some(entry => entry.id === preferred) ? preferred : undefined);
  await session.prepare({ model, reasoningEffort: effectiveEffort }, signal);
}
const composedPreset = agent => agent.ctx.get('agentPresets')?.composedPreset(agent.ctx);
function canonicalizeJson(value) {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value !== null && typeof value === 'object') {
    const out = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) out[key] = canonicalizeJson(entry);
    }
    return out;
  }
  return value;
}
const canLoadFallback = error => ['history-unavailable', 'history-too-large', 'RPC_ERROR', 'invalid-session',
  'config-unconfirmed', 'catalog-unavailable'].includes(error?.code);
const cancelledPermission = { outcome: { outcome: 'cancelled' } };
const localErrorCode = error => error?.cause instanceof AgyAcpError ? error.cause.code : error?.code;
const quotaExhausted = (reset, tools) => new LlmError(
  `Google Antigravity 个人额度已用完，${reset} 后重置。${tools ? `工具报告：${tools}。` : ''}如已调用工具，请核实实际改动或外部操作，再从确认的位置继续。DSH 没有重发。`,
  'AGY_QUOTA_EXHAUSTED',
);
const generationFailed = (retried, touched, summary) => new LlmError(
  `Google Antigravity 生成中断（HTTP 404）。${retried ? '已重试一次。' : ''}`
  + (touched ? `检测到工具活动${summary ? `：${summary}` : ''}。未重放操作，续办前请先核对实际进度。`
    : '本轮未完成，请稍后继续。'),
  touched ? 'AGY_GENERATION_AFTER_TOOL' : 'AGY_GENERATION_FAILED',
);

function asLocalError(error) {
  if (error instanceof LlmError) return error;
  const code = localErrorCode(error);
  if (code === 'agy-remote-busy') return new LlmError('DSH Remote 的 Antigravity 正在使用中，请等远程操作结束后再切换账号。', 'AGY_BUSY');
  if (code === 'agy-remote-unsafe') return new LlmError('未能确认旧的 Antigravity 进程已退出，未更改登录。请检查 DSH Remote 的 Antigravity 后端。', 'AGY_AUTH_NOT_DRAINED');
  if (code === 'agy-remote-changed') return new LlmError('登录操作期间 DSH Remote 已切换，请重新检查 Antigravity 登录状态。', 'AGY_AUTH_RECHECK');
  if (code === ACP.AUTH_REQUIRED || code === 'AUTH_REQUIRED' || code === 'auth-required') {
    return new LlmError('请先在 Google 官方 Antigravity CLI 登录，然后重新检查。', 'AGY_LOGIN_REQUIRED');
  }
  if (['missing-cli', 'unsupported-cli'].includes(code)) {
    return new LlmError('找不到可用的 Google 官方 Antigravity CLI。请检查安装路径。', 'AGY_CLI_UNAVAILABLE');
  }
  if (['model-unavailable', 'reasoning-effort-unavailable', 'config-unconfirmed'].includes(code)) {
    return new LlmError('当前 Google 账号无法使用所选 Antigravity 模型或思考档位，请重新选择。', 'AGY_MODEL_UNAVAILABLE');
  }
  if (code === 'workspace-unavailable') return new LlmError('当前 DSH 会话没有可用的本机工作目录。', 'AGY_WORKSPACE_UNAVAILABLE');
  if (code === 'attachment-unavailable') return new LlmError('Google Antigravity 无法读取这份附件，请重新添加。', 'AGY_ATTACHMENT_UNAVAILABLE');
  if (code === 'prompt-too-large') {
    return new LlmError('这条消息和附件超过 ACP 单次传输大小；请分开发送，或把大段正文保存为文件。', 'AGY_PROMPT_TOO_LARGE');
  }
  if (code === ACP.FRAME_TOO_LARGE) return new LlmError('Google Antigravity 的单条 ACP 消息超过传输上限，操作已中止。请缩短消息或减少单次工具输出。', 'AGY_FRAME_TOO_LARGE');
  if (code === ACP.SPAWN_FAILED) return new LlmError('无法启动 Google Antigravity 本机进程，请检查 CLI 安装。', 'AGY_CLI_START_FAILED');
  if (code === ACP.IO) return new LlmError('与 Google Antigravity 本机进程的通信意外中断。DSH 没有重发。', 'AGY_PROCESS_IO');
  if (code === ACP.PROTOCOL || code === ACP.UNSUPPORTED_PROTOCOL) {
    return new LlmError('Google Antigravity 没有返回可用的 ACP 协议消息。请检查官方 CLI 是否支持 ACP。', 'AGY_PROTOCOL_ERROR');
  }
  if (code === ACP.TIMEOUT) return new LlmError('Google Antigravity 长时间未响应，操作已超时。DSH 没有重发。', 'AGY_TIMEOUT');
  if (code === ACP.PROCESS_EXIT) return new LlmError('Google Antigravity 本机进程意外退出。DSH 没有重发。', 'AGY_PROCESS_EXIT');
  if (code === 'session-in-use') return new LlmError('当前会话的 Google Antigravity 进程正在使用其隔离目录，请稍后再试。', 'AGY_BUSY');
  if (code === 'lease-cleanup-failed' || code === 'binding-changed') {
    return new LlmError('当前会话的 Antigravity 交接未完成，请在同一会话重试。', 'AGY_HANDOFF_FAILED');
  }
  if (code === ACP.CLOSE_TIMEOUT) return new LlmError('旧的 Google Antigravity 进程仍未退出，请稍后在当前会话重试。', 'AGY_CLI_STILL_RUNNING');
  if (code === ACP.LIMIT_EXCEEDED) return new LlmError('Google Antigravity 待处理请求或写入积压超过上限，本次操作已中止。DSH 没有重发。', 'AGY_LIMIT_EXCEEDED');
  if (code === 'turn-too-large') return new LlmError('Google Antigravity 本轮正文和思考输出超过 32 MiB，已中止。请将任务拆成多轮。', 'AGY_TURN_TOO_LARGE');
  if (code === 'history-too-large') return new LlmError('Google Antigravity 会话历史超过可恢复的大小。', 'AGY_HISTORY_TOO_LARGE');
  if (error?.code === 'turn-unconfirmed') return new LlmError('Google Antigravity 未确认本轮结果；已执行的操作可能仍然生效。DSH 没有重发。', 'AGY_TURN_UNCONFIRMED');
  if (code === 'invalid-proxy') return new LlmError('Google Antigravity 的代理配置无效，请检查 google.proxy。', 'AGY_INVALID_PROXY');
  if (code === 'invalid-mcp-namespace-key' || code === 'mcp-namespace-key-unavailable') {
    return new LlmError('无法使用 Antigravity 的本机 MCP 命名密钥，请检查数据目录及密钥文件。', 'AGY_MCP_NAMESPACE_UNAVAILABLE');
  }
  if (code === 'skill-sync-failed') return new LlmError('无法将 DSH 技能复制到当前 Antigravity 会话，请检查技能目录和文件权限。', 'AGY_SKILL_SYNC_FAILED');
  return new LlmError('Google Antigravity 连接未完成。请检查网络和本机代理；DSH 没有重发。', 'AGY_CONNECTION_FAILED');
}

function executionPolicy(agent, ctx) {
  const sandboxService = agent.ctx.get('sandboxPolicy') ?? ctx.get('sandboxPolicy');
  const sandbox = sandboxService?.resolve({ session: agent.session });
  const approval = agent.ctx.get('approval') ?? ctx.get('approval');
  const policy = approval?.overrideOf(agent.session) ?? approval?.config?.policy ?? 'ask';
  const mode = sandbox?.mode === 'danger-full-access' ? (policy === 'never' ? 'full' : 'review')
    : sandbox?.mode === 'workspace-write' ? 'workspace-write' : 'read-only';
  const directory = agent.ctx.get('workingDirectory') ?? ctx.get('workingDirectory');
  // Never run local ACP in a stale local directory after the Host switches to a remote target.
  const cwd = directory?.host?.(agent.session) ? undefined : directory?.get(agent.session) ?? agent.session.header.cwd ?? sandbox?.workspaceRoot;
  return { mode, approval, approvalPolicy: policy, workspaceRoot: sandbox?.workspaceRoot, additionalWritableRoots: [...(sandbox?.additionalWritableRoots ?? [])], cwd };
}

async function permitsAgyPaths(paths, policy, readOnlyAccess, read, signal) {
  for (const subject of paths) {
    const access = await readOnlyAccess?.(subject, policy.cwd, read, signal);
    if (access === false || (access === undefined && !await withinAgyWritableRoots(subject, policy.cwd, policy.workspaceRoot,
      policy.additionalWritableRoots))) return false;
  }
  return !signal.aborted;
}

export async function agyLocalPermission(ctx, agent, params, signal, readOnlyAccess, bridge) {
  const policy = executionPolicy(agent, ctx);
  const { toolCall, options } = params;
  if (signal.aborted || !Array.isArray(options) || !options.length || options.length > 16) return cancelledPermission;

  const ids = options.map(option => option?.optionId);
  if (ids.some(id => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length) return cancelledPermission;
  const choice = kind => {
    const matches = options.filter(option => option.kind === kind);
    return matches.length === 1 ? matches[0].optionId : undefined;
  };
  const allow = choice('allow_once'), always = choice('allow_always'), deny = choice('reject_once');
  const selected = optionId => optionId ? { outcome: { outcome: 'selected', optionId } } : cancelledPermission;
  if ((!allow && !always) || typeof toolCall?.toolCallId !== 'string' || !toolCall.toolCallId) return selected(deny);
  const samePolicy = () => {
    const current = executionPolicy(agent, ctx);
    return current.mode === policy.mode && current.cwd === policy.cwd && current.workspaceRoot === policy.workspaceRoot
      && Boolean(current.approval) === Boolean(policy.approval) && current.approvalPolicy === policy.approvalPolicy
      && JSON.stringify(current.additionalWritableRoots) === JSON.stringify(policy.additionalWritableRoots);
  };
  const restricted = policy.mode === 'read-only' || policy.mode === 'workspace-write';
  // This one-shot ACP grant only reaches our loopback bridge. The DSH
  // pipeline remains responsible for the actual native tool's permissions.
  if ((restricted || policy.mode === 'review') && toolCall.kind === 'other') {
    const permitted = await bridge?.permitsAcpTool(toolCall, signal);
    if (signal.aborted) return cancelledPermission;
    if (permitted) return selected(samePolicy() ? allow ?? deny : deny);
    if (restricted) return selected(deny);
  }
  let permittedPaths = async () => true;
  if (restricted && toolCall.kind !== 'fetch') {
    // ACP locations use the class of the operation as well as path(s). Never
    // ask the user to override the DSH sandbox for a command or unknown action.
    if (toolCall.kind !== 'read' && !(policy.mode === 'workspace-write' && ['edit', 'delete'].includes(toolCall.kind))) return selected(deny);
    const locations = toolCall.locations;
    if (locations !== undefined && !Array.isArray(locations)) return selected(deny);
    const reported = locations?.map(location => location?.path) ?? [];
    const rawPaths = [toolCall.rawInput?.Path, toolCall.rawInput?.path].filter(value => value !== undefined);
    const paths = [...new Set([...reported, ...rawPaths])];
    if (!paths.length || paths.length > 32) return selected(deny);
    permittedPaths = () => permitsAgyPaths(paths, policy, readOnlyAccess, toolCall.kind === 'read', signal);
    if (!await permittedPaths()) return selected(deny);
  }
  if (signal.aborted) return cancelledPermission;
  if (!samePolicy()) return selected(deny);
  // Host-validated reads are already within the session's scope. A read
  // approval must never promote to a persistent ACP grant.
  if ((restricted && toolCall.kind === 'read') || policy.approvalPolicy === 'never') return selected(allow ?? deny);
  if (!policy.approval) return selected(deny);
  const reason = String(toolCall.title ?? toolCall.kind ?? '工具操作').replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 1000);
  const approvalSignal = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  const outcome = await policy.approval.request({ agent, toolName: 'Google Antigravity', reason, signal: approvalSignal });
  if (signal.aborted) return cancelledPermission;
  if (approvalSignal.aborted || !samePolicy() || !await permittedPaths()) return selected(deny);
  if (approvalSignal.aborted || !samePolicy()) return selected(deny);
  // Current Desktop only returns allowed-once. Never promote a one-shot
  // decision to a persistent ACP grant merely because the peer offers it.
  if (outcome === 'allowed-always') return selected(restricted ? allow ?? deny : always ?? allow);
  return selected(outcome === 'allowed-once' ? allow ?? deny : deny);
}

function createHostOwner(root) {
  const generations = new Set(), retired = new Set();
  const signals = ['SIGINT', 'SIGTERM'];
  let offStatus, offRoot, shutdown;
  function releaseHooks() {
    if (generations.size || retired.size || !offRoot) return;
    offStatus();
    offRoot();
    offStatus = offRoot = undefined;
    for (const name of signals) process.off(name, stop);
    process.off('disconnect', stop);
    process.off('exit', terminate);
  }
  function terminate() {
    for (const generation of generations) generation.terminate();
    for (const child of retired) child.terminate();
  }
  function stop() {
    // Cordis publishes UNLOADING before service teardown. Send the signals
    // in this call; the root effect only waits for the resulting cleanup.
    if (shutdown) { terminate(); return shutdown; }
    const alreadyRetired = new Set(retired);
    const work = [...generations].map(generation => generation.shutdown());
    for (const child of alreadyRetired) { child.terminate(); work.push(child.reap()); }
    return shutdown = Promise.allSettled(work).then(() => Promise.allSettled(
      [...retired].filter(child => !alreadyRetired.has(child)).map(child => child.reap()),
    ));
  }
  return {
    generations, hasRetired: () => retired.size > 0, checkpoints: new Map(), rollbacks: new Map(), closing: new Map(), undispatched: new Map(),
    add(generation) {
      generations.add(generation);
      if (!root.fiber || offRoot) return;
      shutdown = undefined;
      offStatus = root.on('internal/status', fiber => {
        if (fiber === root.fiber && fiber.state === CORDIS_UNLOADING) stop();
      }, { prepend: true });
      offRoot = root.effect(() => () => shutdown, 'Antigravity Host shutdown');
      for (const name of signals) if (process.listenerCount(name)) process.prependListener(name, stop);
      if (process.connected) process.prependListener('disconnect', stop);
      process.on('exit', terminate);
    },
    remove(generation) { generations.delete(generation); releaseHooks(); },
    retain(child) {
      retired.add(child);
      void child.reclaimed.then(() => { retired.delete(child); releaseHooks(); });
      // A runtime can transfer its timed-out handle during root teardown.
      if (shutdown) child.terminate();
    },
  };
}

/** Install an ordinary DSH adapter; it owns the ACP process, not the chat surface. */
export function mountLocalGoogle(ctx, config = {}, runtime = createLocalAgy(config, { logger: ctx.logger }), authorize = () => true) {
  const pluginLifetime = new AbortController();
  const hostAsync = new AsyncResource('subscriptions-enhanced.agy-host');
  const root = agyHostRoot(ctx);
  const logger = ctx.logger;
  const agents = ctx.get?.('agents'), sessions = ctx.get?.('sessions');
  const owner = root[hostOwner] ??= createHostOwner(root);
  owner.undispatched ??= new Map();
  owner.authEpoch ??= 0;
  const activeSubagentRuns = new Map();
  const endedSubagentRuns = new Map();
  const isArchivedSession = sessionId => {
    if (!sessionId) return false;
    const archived = ctx.get?.('workspaceRegistry')?.archivedSessionIds;
    if (archived instanceof Set) return archived.has(sessionId);
    return Array.isArray(archived) && archived.includes(sessionId);
  };
  const resolveRootSessionId = agent => {
    if (!agent) return undefined;
    try {
      const subagentsService = agent.ctx?.get?.('subagents') ?? ctx.get?.('subagents');
      const rootAgent = agent.session?.header?.origin === 'subagent' ? subagentsService?.rootOf?.(agent) : agent;
      if (rootAgent?.id) return rootAgent.id;
    } catch { /* Detached or unowned native child. */ }
    return agent.session?.header?.parentSession ?? agent.id;
  };
  const bindingKey = id => config.dataDir ? agyPathKey(join(config.dataDir, agyStateKey(id), 'binding.json')) : id;
  function readUndispatched(id, turn, createdAt) {
    const key = bindingKey(id);
    const entry = owner.undispatched.get(key);
    if (!entry) return;
    if (entry.turn !== turn || entry.createdAt !== createdAt) {
      owner.undispatched.delete(key);
      return;
    }
    return entry;
  }
  function recordUndispatched(id, turn, createdAt, stepSeq) {
    const key = bindingKey(id);
    const current = owner.undispatched.get(key);
    if (current && current.turn === turn && current.createdAt === createdAt) current.steps.add(stepSeq);
    else owner.undispatched.set(key, { turn, createdAt, steps: new Set([stepSeq]) });
  }
  function consumeUndispatched(id, turn, createdAt, steps) {
    if (!steps?.size) return;
    const key = bindingKey(id);
    const entry = owner.undispatched.get(key);
    if (!entry) return;
    if (entry.turn !== turn || entry.createdAt !== createdAt) {
      owner.undispatched.delete(key);
      return;
    }
    for (const stepSeq of steps) entry.steps.delete(stepSeq);
    if (!entry.steps.size) owner.undispatched.delete(key);
  }
  const subjectCreatedAt = subject => subject?.header?.createdAt ?? subject?.session?.header?.createdAt;
  function clearUndispatched(id, createdAt, turn) {
    const key = bindingKey(id);
    const entry = owner.undispatched.get(key);
    if (!entry || entry.createdAt !== createdAt) return;
    if (turn === undefined || entry.turn === turn) owner.undispatched.delete(key);
  }
  const nativeCall = new AsyncLocalStorage();
  // DSH may clone the marked request while projecting durable file/image blocks.
  // Retain the native witness around iteration, not just generator construction.
  ctx.on('llm/stream', (request, next) => {
    if (request.provider !== GOOGLE || !isAgentLoopRequest(request)) return next();
    return (async function* () {
      const iterator = nativeCall.run(request, () => next()[Symbol.asyncIterator]());
      try {
        for (;;) {
          const next = await nativeCall.run(request, () => iterator.next());
          if (next.done) break;
          yield next.value;
        }
      } finally { await nativeCall.run(request, () => iterator.return?.()); }
    })();
  }, { global: true });
  const chats = new Map();
  const closingChats = new Set();
  const checkpointWrites = new Set();
  let auxiliaryInFlight = 0;
  const generation = {
    chats, retire: abandon, closeIdle: closeIdleChat,
    authBusy: () => authInFlight, auxiliaryBusy: () => auxiliaryInFlight > 0,
    catalogFlight: () => loading, hasPendingChildren: () => runtime.hasPendingChildren?.(),
    terminate, shutdown: hardShutdown,
  };
  const authBusy = () => [...owner.generations].some(item => item.authBusy());
  const rootListeners = [];
  let shutdown, disposal, stopping, released;
  const allowedMcp = config.mcp;
  let catalog, catalogError, images = false, loading, backgroundCatalog = false, authInFlight, quotaFlight, quotaCache;
  let remoteQuota, remoteQuotaFailed = false;
  let quotaFailed = false, quotaNeedsHealthCheck = false, quotaNeedsRead = false;
  let quotaRetryAt = -Infinity, backgroundQuota, wasReady = false, signedOutByUser = false;
  let status = 'unchecked';
  let failedAt = -Infinity, checkedAt = -Infinity, failedProxyFingerprint, observation, recoveryTimer;

  function stopRecovery() {
    clearTimeout(recoveryTimer);
    recoveryTimer = undefined;
  }

  const proxyChanged = fingerprint => fingerprint !== undefined && fingerprint !== failedProxyFingerprint;

  function watchRecovery() {
    if (!runtime.recoveryFingerprint || recoveryTimer || loading || signedOutByUser || status !== 'unavailable' || pluginLifetime.signal.aborted) return;
    recoveryTimer = setTimeout(async () => {
      recoveryTimer = undefined;
      try {
        const fingerprint = await observeRecovery();
        if (!loading && status === 'unavailable' && !pluginLifetime.signal.aborted && proxyChanged(fingerprint)) {
          await probeCatalog(true, fingerprint);
        }
      } finally { watchRecovery(); }
    }, RECOVERY_CHECK_MS).unref();
  }

  function observeRecovery() {
    observation ??= Promise.resolve().then(() => runtime.recoveryFingerprint?.(pluginLifetime.signal)).catch(() => {
      if (!pluginLifetime.signal.aborted) ctx.logger.warn('Could not read the Antigravity local network state.');
    }).finally(() => { observation = undefined; });
    return observation;
  }

  function refresh(options, { imageSupport = false, notify = true, reasoning = new Map(), emptyStatus = 'unavailable', fault, fingerprint } = {}) {
    const next = modelRows(options, imageSupport, reasoning);
    const nextStatus = next.length ? 'ready' : emptyStatus;
    if (nextStatus === 'ready') {
      wasReady = true;
      signedOutByUser = false;
      if (status !== 'ready') {
        quotaRetryAt = -Infinity;
        quotaNeedsRead = true;
      }
    }
    checkedAt = Date.now();
    // The native send controller checks listModels before stream(). Retain
    // the last verified IDs across a transient outage for that admission;
    // stream() still probes again before dispatching to an available model.
    const rows = nextStatus === 'unavailable' && catalog?.length ? catalog : next;
    const changed = status !== nextStatus || JSON.stringify(catalog) !== JSON.stringify(rows);
    if (rows === next) images = imageSupport;
    catalog = rows;
    catalogError = fault;
    status = nextStatus;
    if (status === 'signed-out' || status === 'missing-cli') clearQuota();
    if (status === 'unavailable') {
      if (quotaCache) quotaCache.failed = true;
      if (remoteQuota) remoteQuotaFailed = true;
      failedAt = checkedAt;
      failedProxyFingerprint = fingerprint;
      watchRecovery();
    } else {
      failedAt = -Infinity;
      failedProxyFingerprint = undefined;
      stopRecovery();
    }
    if (notify && changed && !pluginLifetime.signal.aborted) ctx.emit('llm/models-updated', GOOGLE);
  }

  function probeCatalog(force, fingerprint, backgroundSignal, afterAuth = false) {
    if (loading || pluginLifetime.signal.aborted || backgroundSignal?.aborted || (!afterAuth && authBusy())) return loading;
    stopRecovery();
    backgroundCatalog = Boolean(backgroundSignal);
    const notify = force || status !== 'unchecked';
    const signal = backgroundSignal
      ? AbortSignal.any([pluginLifetime.signal, backgroundSignal, AbortSignal.timeout(25_000)]) : pluginLifetime.signal;
    return loading = (async () => {
      let session;
      // Remember what was in use at the start: changes while ACP is opening
      // must still be detectable if that attempt fails.
      fingerprint ??= await observeRecovery();
      if (pluginLifetime.signal.aborted || backgroundSignal?.aborted) return;
      try {
        signal.throwIfAborted();
        session = await runtime.open(signal);
        const initial = session.options;
        const reasoning = new Map([[initial.model.currentValue, reasoningOf(initial.thoughtLevel)]]);
        const probe = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
        // The catalog uses an isolated session. Model setters only, no inference.
        for (const { value } of initial.model.options) {
          if (probe.aborted) break;
          if (!isLocalAgyModel(value) || reasoning.has(value)) continue;
          try {
            const selected = await session.prepare({ model: value }, probe);
            reasoning.set(value, reasoningOf(selected.thoughtLevel));
          } catch {
            // Real failures fence this session. Preserve the initial catalog
            // and use the known fallback for unconfirmed models.
            if (!session.options) break;
          }
        }
        if (!signal.aborted) refresh(initial, {
          imageSupport: session.capabilities?.promptCapabilities?.image === true, notify, reasoning, fingerprint,
        });
        else signal.throwIfAborted();
      } catch (error) {
        if (!pluginLifetime.signal.aborted && !backgroundSignal?.aborted) {
          const fault = signal.aborted ? asLocalError({ code: ACP.TIMEOUT }) : asLocalError(error);
          const emptyStatus = fault.code === 'AGY_LOGIN_REQUIRED' ? 'signed-out' : fault.code === 'AGY_CLI_UNAVAILABLE' ? 'missing-cli' : 'unavailable';
          refresh(undefined, { notify, emptyStatus, fault, fingerprint });
        }
      } finally { await session?.close().catch(() => {}); }
    })().finally(() => { loading = undefined; backgroundCatalog = false; watchRecovery(); });
  }

  async function inspect(force = false, forSend = false) {
    const pending = loading;
    // The hourly probe has its own ACP session. Already verified models stay
    // usable for foreground sends while it runs, unless the user asks to recheck.
    if (pending && backgroundCatalog && status === 'ready' && !force) return { status, modelCount: catalog?.length ?? 0 };
    if (pending) await pending;
    if (!loading && !pluginLifetime.signal.aborted) {
      const unavailable = status === 'unavailable';
      if (!pending && (force || !catalog || (unavailable && (forSend || Date.now() - failedAt >= CATALOG_RETRY_MS)))) {
        probeCatalog(force);
      } else if (unavailable) {
        const fingerprint = await observeRecovery();
        if (status === 'unavailable' && proxyChanged(fingerprint)) probeCatalog(force, fingerprint);
      }
    }
    await loading;
    return { status, modelCount: catalog?.length ?? 0 };
  }

  const detached = fn => hostAsync.runInAsyncScope(fn);
  const pruneEndedSubagentRuns = () => {
    const cutoff = Date.now() - 15_000;
    for (const [key, entry] of endedSubagentRuns) {
      if (entry.at < cutoff || endedSubagentRuns.size > 64) endedSubagentRuns.delete(key);
    }
  };
  function clearChatTimers(chat) {
    clearTimeout(chat.idleTimer);
    chat.idleTimer = undefined;
    clearTimeout(chat.pendingParkTimer);
    chat.pendingParkTimer = undefined;
  }
  function sameOwner(chat) {
    const agent = chat?.agent;
    if (!agent || chat.state !== 'attached') return false;
    const selected = agent.model.current();
    return chats.get(chat.id) === chat && agents?.get(chat.id) === agent
      && selected?.provider === GOOGLE && selected.model === chat.armedModel;
  }
  function matchesBackground(agent, message) {
    const chat = chats.get(agent.id), bg = chat?.bg;
    return Boolean(!pluginLifetime.signal.aborted && bg && !bg.claimed && chat.agent === agent && sameOwner(chat)
      && bg.token === message.id && isBackgroundNotice(message));
  }
  function matchesScheduledBackground(agent, message) {
    return matchesBackground(agent, message) && chats.get(agent.id)?.armedScheduled === true;
  }
  const isIgnorableParkedUpdate = update => update?.sessionUpdate === 'usage_update'
    || update?.sessionUpdate === 'config_option_update'
    || update?.sessionUpdate === 'available_commands_update';

  function createEpochHooks(chat, epoch, bridge, restricted) {
    const captureFileLease = () => {
      const access = chat.activeAccess;
      if (!access || chat.state !== 'attached' || chat.epoch !== epoch || access.epoch !== epoch) return undefined;
      if (!access.policy()) return undefined;
      const isForeground = Boolean(chat.foregroundPermission && chat.agent === access.agent);
      const isArmedBg = Boolean(chat.armed && !pluginLifetime.signal.aborted && !authBusy()
        && chat.agent === access.agent && sameOwner(chat)
        && (!authorize.mayWake || authorize.mayWake(access.agent)));
      return isForeground || isArmedBg ? access : undefined;
    };
    return {
      ...(restricted ? {
        captureFileLease,
        async checkFileAccess(paths, read, signal, fileLease) {
          const access = fileLease && typeof fileLease === 'object' ? fileLease : captureFileLease();
          if (access?.epoch === epoch) access.noteActivity?.();
          const live = () => Boolean(access && captureFileLease() === access);
          return Boolean(live() && await permitsAgyPaths(paths, { cwd: access.cwd, workspaceRoot: access.workspaceRoot,
            additionalWritableRoots: access.additionalWritableRoots }, access.refs, read, signal) && live());
        },
      } : {}),
      onBackgroundUpdate(update) {
        if (chat.epoch !== epoch) return;
        if (chat.state === 'pendingPark' || chat.state === 'parked') {
          if (!isIgnorableParkedUpdate(update)) void evictChat(chat, 'parked-background-update');
          return;
        }
        if (chat.state === 'claiming') {
          if (!isIgnorableParkedUpdate(update)) {
            chat.claimingInvalidated = true;
            chat.cancel?.(new LlmError('Antigravity 停泊会话出现未预期后台活动，已重置。', 'AGY_HANDOFF_FAILED'));
            abandon(chat, 'claiming-background-update');
          }
          return;
        }
        const event = backgroundEvent(update, bridge?.servers[0].name);
        if (event) ensureBackgroundWave(chat, epoch, event);
      },
      onBackgroundPermission(params) {
        if (chat.epoch !== epoch) return cancelledPermission;
        if (chat.state === 'pendingPark' || chat.state === 'parked') {
          void evictChat(chat, 'parked-background-permission');
          return cancelledPermission;
        }
        if (chat.state === 'claiming') {
          chat.claimingInvalidated = true;
          chat.cancel?.(new LlmError('Antigravity 停泊会话出现未预期权限请求，已重置。', 'AGY_HANDOFF_FAILED'));
          abandon(chat, 'claiming-background-permission');
          return cancelledPermission;
        }
        return ensureBackgroundWave(chat, epoch)?.permission(params) ?? cancelledPermission;
      },
      onDisconnect() {
        if (chat.epoch !== epoch) return;
        chat.armed = false;
        chat.bg?.finish();
        if (chat.state === 'pendingPark' || chat.state === 'parked') {
          void evictChat(chat, 'parked-disconnect');
          return;
        }
        if (chat.state === 'claiming') {
          chat.claimingInvalidated = true;
          chat.cancel?.(new LlmError('Antigravity 停泊会话已断开，已重置。', 'AGY_HANDOFF_FAILED'));
          abandon(chat, 'claiming-disconnect');
          return;
        }
        if (!chat.running && !chat.bg) abandon(chat, 'disconnect');
      },
      async onPermission(params, control) {
        if (chat.epoch !== epoch || !chat.foregroundPermission) return cancelledPermission;
        epoch.approvals++;
        try { return await chat.foregroundPermission(params, control, bridge); }
        finally {
          epoch.approvals--;
          if (chat.epoch === epoch) chat.bg?.permissionCount(epoch.approvals);
        }
      },
    };
  }

  function openEpochSession(chat, signal, { id, cwd, mode, officialId, persona, diskBinding, restricted, bridge, toolFlags }) {
    const epoch = chat.epoch = { approvals: 0 };
    chat.toolCards = new Map();
    const hooks = createEpochHooks(chat, epoch, bridge, restricted);
    return detached(() => runtime.open(signal, {
      id, cwd, mode, officialId, persona, expectedBinding: { row: diskBinding },
      ...hooks,
      ...toolFlags,
      mcpServers: bridge?.servers,
    }));
  }

  function ensureBackgroundWave(chat, epoch, event) {
    if (pluginLifetime.signal.aborted || authBusy() || chat.state !== 'attached' || chat.epoch !== epoch || !chat.armed || !chat.session?.options) {
      if (authBusy() && chat.session) abandon(chat, 'auth-changing');
      return;
    }
    if (!sameOwner(chat) || !chat.policy?.()) { abandon(chat, 'policy-change'); return; }
    if (authorize.mayWake && !authorize.mayWake(chat.agent)) {
      if (chat.bg) abandon(chat, 'wake-denied');
      return;
    }
    let bg = chat.bg;
    if (!bg) {
      if (event?.kind === 'usage') return;
      const message = createUserMessage({ source: { kind: 'tool-jobs', form: 'notice', summary: backgroundSummary },
        content: [] });
      // createUserMessage supplies a fresh cryptographic UUID. Only this live
      // chat/process generation can redeem it; the durable row is not authority.
      bg = chat.bg = backgroundWave({ ...config.backgroundTiming, token: message.id, activeTools: chat.activeTools,
        onSeal() { if (bg.claimed && chat.bg === bg) chat.bg = undefined; },
        onRetire() { if (chat.epoch === epoch && (!chat.bg || chat.bg === bg)) abandon(chat, 'wave-retired'); },
      });
      bg.permissionCount(epoch.approvals);
      chat.bridge?.beginWave(bg);
      if (event) bg.push(event);
      if (chat.bg !== bg || bg.sealed) return;
      try { chat.agent.followup(message); }
      catch { abandon(chat, 'followup-failed'); return; }
    } else if (event) bg.push(event);
    return chat.bg === bg && !bg.sealed ? bg : undefined;
  }
  function discardBackground(chat) {
    const { bg, agent } = chat;
    chat.bg = undefined;
    bg?.dispose();
    // Session rejects a nested durable append during model/selection publication.
    if (bg && !bg.claimed && agent) queueMicrotask(() => {
      try { agent.inbox.remove(bg.token); } catch { /* disposed inbox */ }
    });
  }
  function revokeLiveAuthority(chat) {
    chat.armed = false;
    chat.armedModel = undefined;
    chat.armedScheduled = undefined;
    chat.armedPluginReminder = undefined;
    chat.foregroundPermission = undefined;
    chat.activeAccess = undefined;
    chat.policy = undefined;
    chat.refs = undefined;
    chat.activeTools = undefined;
    chat.toolCards = undefined;
    if (chat.epoch) chat.epoch.directTools = undefined;
    chat.bridge?.park?.();
    chat.bridge?.setTurn(undefined);
    discardBackground(chat);
  }

  async function closeChat(chat, confirm = false, reason = 'close') {
    clearChatTimers(chat);
    if (!chat.closing || chat.session || chat.bridge || chat.openingBridge) {
      const { session, bridge, openingBridge } = chat;
      const hadLive = Boolean(session || bridge || openingBridge);
      const idleMs = hadLive && chat.lastActivityAt !== undefined && !chat.running
        ? Math.max(0, Date.now() - chat.lastActivityAt) : undefined;
      revokeLiveAuthority(chat);
      chat.epoch = undefined;
      chat.mode = undefined;
      chat.dirtyRoute = false;
      chat.authEpoch = undefined;
      chat.routeKey = undefined;
      chat.routeParts = undefined;
      chat.session = chat.bridge = chat.openingBridge = undefined;
      if (hadLive) {
        emitAgyDiagnostic(logger, {
          event: 'close', corr: chat.corr,
          origin: chat.isSubagent ? 'subagent' : 'main',
          closeReason: reason, idleMs,
        });
      }
      const key = bindingKey(chat.id);
      const pending = chat.closing = Promise.allSettled([bridge?.close(), openingBridge?.then(bridge => bridge.close()),
        chat.closing, chat.rollback]).then(async results => {
        try { await session?.close(); }
        catch (error) { return error; }
        return results.find(result => result.status === 'rejected')?.reason;
      });
      if (session) owner.closing.set(key, pending);
      closingChats.add(pending);
      void pending.then(() => {
        closingChats.delete(pending);
        if (owner.closing.get(key) === pending) owner.closing.delete(key);
        if (chat.closing === pending) chat.closing = undefined;
      });
    }
    const fault = await chat.closing;
    if (confirm && fault) throw fault;
    return fault;
  }

  function closeIdleChat(chat, reason = 'auth-change') {
    if (chat.running || chat.bg || chat.retiring || chat.provisional || chat.state === 'claiming') return;
    if (chats.get(chat.id) === chat) chats.delete(chat.id);
    chat.state = 'closing';
    chat.agent = undefined;
    chat.sessionRef = undefined;
    chat.claimingAgent = undefined;
    chat.claimingSession = undefined;
    chat.disposingSubjects = undefined;
    chat.parkedAt = undefined;
    return closeChat(chat, false, reason);
  }

  function evictChat(chat, reason) {
    if (!chat) return Promise.resolve();
    clearChatTimers(chat);
    if (chats.get(chat.id) === chat) chats.delete(chat.id);
    chat.state = 'closing';
    chat.agent = undefined;
    chat.sessionRef = undefined;
    chat.claimingAgent = undefined;
    chat.claimingSession = undefined;
    chat.disposingSubjects = undefined;
    chat.parkedAt = undefined;
    return Promise.allSettled([chat.rollback, closeChat(chat, false, reason)]).then(() => {
      if (pluginLifetime.signal.aborted) finishRuntimeIfIdle();
    });
  }

  function evictParkedSubtree(ancestorId, reason) {
    if (!ancestorId) return;
    const revoked = new Set([ancestorId]);
    for (let changed = true; changed;) {
      changed = false;
      for (const candidate of [...chats.values()]) {
        if (revoked.has(candidate.id)) continue;
        if ((candidate.state === 'pendingPark' || candidate.state === 'parked' || candidate.state === 'claiming')
          && (revoked.has(candidate.parentSession) || revoked.has(candidate.rootSessionId))) {
          revoked.add(candidate.id);
          changed = true;
          if (candidate.state === 'claiming') {
            candidate.claimingInvalidated = true;
            void disposeChatEntry(candidate, reason);
          } else {
            void evictChat(candidate, reason);
          }
        }
      }
    }
  }

  function evictExcessParked(keepChat) {
    const parked = [...chats.values()]
      .filter(item => item.state === 'parked' && item !== keepChat)
      .sort((left, right) => (left.parkedAt ?? 0) - (right.parkedAt ?? 0));
    while (parked.length >= MAX_PARKED_SUBAGENTS) {
      const victim = parked.shift();
      if (victim) void evictChat(victim, 'park-lru-evicted');
    }
  }

  function canEnterPendingPark(chat) {
    if (!chat?.isSubagent || chat.state !== 'attached') return false;
    if (pluginLifetime.signal.aborted || shutdown || authBusy()) return false;
    if (chat.authEpoch !== owner.authEpoch || chat.dirtyRoute) return false;
    if (chat.running || chat.bg || chat.provisional || chat.rollback || chat.retiring || chat.draining || chat.closing) return false;
    if (!chat.session?.options) return false;
    if (!chat.lastTurnCompleted) return false;
    if (!chat.binding?.officialId || chat.binding.invalid === true || chat.binding.createdAt !== chat.createdAt) return false;
    if (!chat.persisted || !isDeepStrictEqual(chat.persisted, chat.binding)) return false;
    if ((chat.activeTools?.size ?? 0) > 0) return false;
    if ((chat.epoch?.approvals ?? 0) > 0) return false;
    if ((chat.bridge?.totalInFlight ?? chat.bridge?.inFlight ?? 0) > 0) return false;
    if (typeof chat.runId !== 'string' || !chat.runId) return false;
    if (typeof chat.parentSession !== 'string' || !chat.parentSession) return false;
    if (isArchivedSession(chat.id) || isArchivedSession(chat.parentSession) || isArchivedSession(chat.rootSessionId)) return false;
    if (agents && chat.rootSessionId && !agents.get(chat.rootSessionId)) return false;
    return true;
  }

  function promoteToParked(chat) {
    if (chat.state !== 'pendingPark' || chats.get(chat.id) !== chat) return false;
    clearTimeout(chat.pendingParkTimer);
    chat.pendingParkTimer = undefined;
    if (pluginLifetime.signal.aborted || shutdown || authBusy() || chat.authEpoch !== owner.authEpoch || chat.dirtyRoute
      || !chat.session?.options || chat.closing || chat.retiring || chat.draining
      || (chat.bridge?.totalInFlight ?? chat.bridge?.inFlight ?? 0) > 0
      || (chat.epoch?.approvals ?? 0) > 0
      || isArchivedSession(chat.id) || isArchivedSession(chat.parentSession) || isArchivedSession(chat.rootSessionId)
      || (agents && chat.rootSessionId && !agents.get(chat.rootSessionId))) {
      void evictChat(chat, 'park-precondition-lost');
      return false;
    }
    chat.state = 'parked';
    chat.parkedAt = Date.now();
    chat.lastActivityAt = chat.parkedAt;
    evictExcessParked(chat);
    armIdleRetirement(chat);
    emitAgyDiagnostic(logger, { event: 'park', corr: chat.corr, origin: 'subagent', outcome: 'parked' });
    return true;
  }

  function enterPendingPark(chat) {
    clearChatTimers(chat);
    const paired = new WeakSet();
    if (chat.agent) paired.add(chat.agent);
    if (chat.sessionRef) paired.add(chat.sessionRef);
    chat.disposingSubjects = paired;
    chat.state = 'pendingPark';
    chat.agent = undefined;
    chat.sessionRef = undefined;
    chat.lastTurnCompleted = false;
    revokeLiveAuthority(chat);
    pruneEndedSubagentRuns();
    const alreadyEnded = endedSubagentRuns.get(chat.runId);
    if (alreadyEnded && alreadyEnded.id === chat.id) {
      endedSubagentRuns.delete(chat.runId);
      if (Date.now() - alreadyEnded.at <= 15_000 && alreadyEnded.local && alreadyEnded.stopReason === 'completed') {
        promoteToParked(chat);
      } else {
        void evictChat(chat, `park-rejected-${alreadyEnded.stopReason ?? 'unknown'}`);
      }
      return;
    }
    const runId = chat.runId;
    chat.pendingParkTimer = detached(() => setTimeout(() => {
      if (activeSubagentRuns.get(chat.id)?.runId === runId) activeSubagentRuns.delete(chat.id);
      endedSubagentRuns.delete(runId);
      if (chat.state === 'pendingPark' && chat.runId === runId && chats.get(chat.id) === chat) {
        void evictChat(chat, 'park-end-timeout');
      }
    }, SUBAGENT_PARK_END_TIMEOUT_MS).unref());
  }

  // There is no cancel acknowledgement for an unsolicited generation. Queue
  // session/cancel then reap the process before a new prompt can use the ID.
  function retireBackground(chat, reason = 'retire-background') {
    if (chat.retiring) return chat.retiring;
    const session = chat.session;
    chat.armed = false;
    const cancelled = Promise.resolve(session?.cancelBackground?.()).catch(() => {});
    const closed = closeChat(chat, true, reason);
    chat.retiring = Promise.all([cancelled, closed]).finally(() => { chat.retiring = undefined; });
    return chat.retiring;
  }

  async function writeCheckpoint(chat, row, signal) {
    if (chat.session?.writeBinding) await chat.session.writeBinding(row, signal);
    else await runtime.writeBinding?.(chat.id, row, signal);
    chat.persisted = row;
    if (chat.provisional) chat.provisional.expected = row;
  }

  function takeCheckpoint(chat, turn, start) {
    const saved = owner.checkpoints.get(bindingKey(chat.id));
    if (!saved || saved.chat === chat || saved.chat.sessionRef !== chat.sessionRef || saved.turn !== turn || saved.turnStart !== start) return;
    const { chat: previous, retire } = saved;
    previous.provisional = undefined;
    saved.chat = chat;
    saved.retire = finishRetired;
    chat.provisional = saved;
    chat.persisted = saved.expected;
    retire(previous);
  }

  async function checkpoint(chat, start, step, turn, signal, requireWrite = false) {
    signal.throwIfAborted();
    const previous = chat.binding;
    const next = { ...previous, throughTurn: turn, throughStep: step };
    if (chat.provisional?.turn !== turn || chat.provisional?.turnStart !== start) {
      chat.provisional = { chat, retire: finishRetired, turn, turnStart: start, previous, start: chat.completed, expected: chat.persisted };
      owner.checkpoints.set(bindingKey(chat.id), chat.provisional);
    }
    if (next.officialId) {
      try { await writeCheckpoint(chat, next, signal); }
      catch (error) {
        if (!signal.aborted) {
          if (requireWrite) throw error;
          logger.warn('Could not update the Antigravity conversation checkpoint.');
        }
      }
    }
    signal.throwIfAborted();
    chat.binding = next; chat.completed = start;
  }

  function confirmCheckpoint(chat, end) {
    const saved = chat.provisional;
    if (!saved || saved.turn !== end.turn) return;
    const id = chat.id, key = bindingKey(id);
    chat.provisional = undefined;
    if (owner.checkpoints.get(key) !== saved) return;
    owner.checkpoints.delete(key);
    if (['completed', 'max-tokens'].includes(end.reason?.kind)) return;
    const invalid = chat.binding = { ...saved.previous, invalid: true };
    chat.completed = saved.start;
    if (saved.expected?.officialId && invalid.officialId && runtime.writeBinding) {
      const session = chat.session;
      const pending = chat.rollback = Promise.resolve(session ? undefined : owner.closing.get(key)).then(() => {
        if (session?.rollbackBinding) return session.rollbackBinding(saved.expected, invalid);
        if (runtime.rollbackBinding) return runtime.rollbackBinding(id, saved.expected, invalid);
        return runtime.writeBinding(id, invalid);
      }).catch(error => {
        // Keep the in-memory binding invalid; cold reopen also checks the
        // native terminal reason. A failed filesystem write must not stick.
        logger.warn('Could not restore the last completed Antigravity checkpoint.', error);
      }).finally(() => {
        checkpointWrites.delete(pending);
        if (chat.rollback === pending) chat.rollback = undefined;
        if (owner.rollbacks.get(key) === pending) owner.rollbacks.delete(key);
      });
      checkpointWrites.add(pending);
      owner.rollbacks.set(key, pending);
    }
    return true;
  }

  const hasBusyChatAcrossGenerations = () => [...owner.generations].some(gen => Boolean(gen.auxiliaryBusy?.())
    || [...gen.chats.values()].some(chat => chat.running || chat.bg || chat.retiring || chat.provisional || chat.state === 'claiming'));
  const closeIdleAcrossGenerations = reason => Promise.allSettled([...owner.closing.values(), ...[...owner.generations].flatMap(gen => [...gen.chats.values()]
    .map(chat => (typeof gen.closeIdle === 'function' ? gen.closeIdle(chat, reason) : gen.retire?.(chat, reason))))]);

  async function changeLogin(signal, action) {
    const closed = await closeIdleAcrossGenerations(action);
    await Promise.all([...owner.generations].map(gen => gen.catalogFlight?.()));
    if (closed.some(row => row.status === 'rejected' || row.value instanceof Error)
      || owner.hasRetired?.() || [...owner.generations].some(gen => gen.hasPendingChildren?.())) {
      throw new LlmError('旧的 Antigravity 对话尚未完全退出，请稍后再试。', 'AGY_AUTH_NOT_DRAINED');
    }
    const remote = () => ctx.get?.('dsHarnessRemote', false) ?? root.get?.('dsHarnessRemote', false);
    await withRemoteAgyPaused(remote, signal, async () => {
      clearQuota();
      if (action === 'login') await runtime.authenticate(signal);
      else await runtime.logout(signal);
    }, logger, owner.remoteAgyExits ??= new Set());
    owner.authEpoch++;
    await closeIdleAcrossGenerations(action);
    if (action === 'logout') signedOutByUser = true;
    await probeCatalog(true, undefined, undefined, true);
    return { status, modelCount: catalog?.length ?? 0 };
  }

  async function login(requestSignal) {
    if (authBusy()) throw new LlmError('Google 登录或退出操作正在进行中，请稍候。', 'AGY_AUTH_BUSY');
    if (hasBusyChatAcrossGenerations()) {
      throw new LlmError('当前有正在进行的 Antigravity 对话，请等本轮回复完成后再登录。', 'AGY_BUSY');
    }
    if (typeof runtime.authenticate !== 'function') throw new LlmError('当前环境不支持在 DSH 内发起 Google 登录。', 'AGY_AUTH_UNSUPPORTED');
    const signal = requestSignal ? AbortSignal.any([requestSignal, pluginLifetime.signal]) : pluginLifetime.signal;
    owner.authEpoch++;
    authInFlight = changeLogin(signal, 'login').finally(() => { authInFlight = undefined; });
    try { return await authInFlight; }
    catch (error) {
      if (signal.aborted) throw new LlmError('已取消 Google 登录。', 'AGY_AUTH_CANCELLED');
      throw asLocalError(error);
    }
  }

  async function logout(requestSignal) {
    if (authBusy()) throw new LlmError('Google 登录或退出操作正在进行中，请稍候。', 'AGY_AUTH_BUSY');
    if (hasBusyChatAcrossGenerations()) {
      throw new LlmError('当前有正在进行的 Antigravity 对话，请等本轮回复完成后再退出登录。', 'AGY_BUSY');
    }
    if (typeof runtime.logout !== 'function') throw new LlmError('当前环境不支持在 DSH 内退出 Google 登录。', 'AGY_AUTH_UNSUPPORTED');
    const signal = requestSignal ? AbortSignal.any([requestSignal, pluginLifetime.signal]) : pluginLifetime.signal;
    owner.authEpoch++;
    authInFlight = changeLogin(signal, 'logout').finally(() => { authInFlight = undefined; });
    try { return await authInFlight; }
    catch (error) {
      if (signal.aborted) throw new LlmError('已取消退出登录。', 'AGY_AUTH_CANCELLED');
      throw asLocalError(error);
    }
  }

  function clearQuota() {
    quotaCache = remoteQuota = undefined;
    quotaFailed = quotaNeedsHealthCheck = quotaNeedsRead = remoteQuotaFailed = false;
    quotaRetryAt = -Infinity;
    quotaFlight?.controller.abort();
    quotaFlight = undefined;
  }

  function updateQuotaFailure(failed) {
    quotaFailed = quotaNeedsHealthCheck = failed;
    quotaRetryAt = failed ? Date.now() + QUOTA_RETRY_MS : -Infinity;
    if (quotaCache) quotaCache.failed = failed || status === 'unavailable';
  }

  function refreshQuotaInBackground(lifetime) {
    if (lifetime.aborted || pluginLifetime.signal.aborted) return;
    return backgroundQuota ??= run().finally(() => { backgroundQuota = undefined; });

    async function run() {
      const now = Date.now();
      if (authBusy() || quotaFlight || signedOutByUser) return;
      const retryHealth = status === 'unchecked'
        || status === 'ready' && (quotaNeedsHealthCheck || now - checkedAt >= READY_CATALOG_RECHECK_MS)
        || status === 'unavailable' && now - checkedAt >= UNAVAILABLE_RECHECK_MS
        // Don't keep starting ACP on an unconfigured, never-used installation.
        || (wasReady || config.executable) && (status === 'signed-out' && now - checkedAt >= SIGNED_OUT_RECHECK_MS
          || status === 'missing-cli' && now - checkedAt >= MISSING_CLI_RECHECK_MS);
      if (retryHealth) {
        quotaNeedsHealthCheck = false;
        await probeCatalog(true, undefined, lifetime);
      }
      if (lifetime.aborted || pluginLifetime.signal.aborted || status !== 'ready' || authBusy() || quotaFlight || loading) return;
      const refreshedAt = Date.now();
      if (refreshedAt < quotaRetryAt || (!quotaNeedsRead && !shouldRefreshGoogleQuota(peekGoogleQuota(quotaCache, refreshedAt), refreshedAt))) return;
      const signal = AbortSignal.any([lifetime, AbortSignal.timeout(25_000)]);
      try { await fetchQuota(signal); }
      catch {
        // When this is the last waiter, a timeout cancels the underlying query
        // before it can publish a failure. A disposed loop is not a failure.
        if (signal.aborted && !lifetime.aborted && !pluginLifetime.signal.aborted && !quotaFlight && !authBusy() && status === 'ready') {
          remoteQuotaFailed = true;
          updateQuotaFailure(true);
        }
      }
    }
  }

  function startQuotaFlight() {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, pluginLifetime.signal]);
    const flight = { controller, waiters: new Set() };
    const complete = settle => {
      if (quotaFlight === flight) quotaFlight = undefined;
      for (const finish of flight.waiters) finish(settle);
    };
    void Promise.resolve().then(() => {
      signal.throwIfAborted();
      return runtime.fetchQuota(signal);
    }).then(quota => {
      if (quotaFlight === flight && !signal.aborted) {
        const sample = normalizeGoogleQuota(quota);
        if (sample) {
          quotaNeedsRead = false;
          quotaCache = { sample, failed: false };
        }
        updateQuotaFailure(!sample);
        const remote = redactRemoteGoogleQuota(quota);
        if (remote) remoteQuota = remote;
        remoteQuotaFailed = !remote || status === 'unavailable';
      }
      complete((resolve, reject) => signal.aborted ? reject(signal.reason) : resolve(quota));
    }, error => {
      if (quotaFlight === flight && !signal.aborted) {
        updateQuotaFailure(true);
        remoteQuotaFailed = true;
      }
      complete((_, reject) => reject(error));
    });
    return flight;
  }

  async function fetchQuota(requestSignal) {
    const signal = requestSignal ? AbortSignal.any([requestSignal, pluginLifetime.signal]) : pluginLifetime.signal;
    try {
      signal.throwIfAborted();
      if (authBusy()) throw new Error('Authentication changing');
      const flight = quotaFlight ??= startQuotaFlight();
      return await new Promise((resolve, reject) => {
        const finish = settle => {
          signal.removeEventListener('abort', abort);
          flight.waiters.delete(finish);
          settle(resolve, reject);
        };
        const abort = () => {
          finish((_, reject) => reject(signal.reason));
          // Only the last departing request may cancel the shared CLI calls.
          if (!flight.waiters.size && quotaFlight === flight) {
            quotaFlight = undefined;
            flight.controller.abort();
          }
        };
        signal.addEventListener('abort', abort, { once: true });
        flight.waiters.add(finish);
      });
    } catch { throw new LlmError('暂时查不到 Google 额度，请检查官方 CLI 登录和网络代理后重试。', 'AGY_QUOTA_FAILED'); }
  }

  class LocalGoogle extends LlmAdapter {
    providerInfo() { return { id: GOOGLE, name: 'Google Antigravity' }; }
    providerRetryPolicy() { return NO_RETRY; }
    async listModels() {
      // DSH can list all providers together. A background Google probe must not
      // hold that shared listing; its models-updated event publishes the result.
      if (!backgroundCatalog) await inspect();
      return (catalog ?? []).map(row => applyDefaultEffort(row, config.defaultEfforts));
    }
    async resolveModel(provider, id) {
      if (provider !== GOOGLE || !isLocalAgyModel(id)) throw chooseOfficialModel();
      await inspect();
      return applyDefaultEffort(catalog?.find(model => model.id === id) ?? modelRow(id, id, images, fallbackReasoning(id)), config.defaultEfforts);
    }

    async prepareCall(provider, id, signal) {
      const call = await super.prepareCall(provider, id, signal);
      // The stock AgentLoop validates stored controls before it reaches stream().
      // Keep the picker exact (resolveModel), but let known stale levels reach
      // the live ACP snapshot, which decides what can actually be sent.
      const model = call.model;
      const efforts = new Map((model.reasoning?.efforts ?? []).map(row => [row.id, row]));
      for (const row of catalog ?? []) {
        for (const effort of row.reasoning?.efforts ?? []) if (!efforts.has(effort.id)) efforts.set(effort.id, effort);
      }
      for (const [index, id] of effortOrder.entries()) if (!efforts.has(id)) efforts.set(id, { id, name: effortNames[index] });
      return { ...call, model: { ...model, reasoning: { ...model.reasoning, efforts: [...efforts.values()] } } };
    }

    async *stream(request) {
      pluginLifetime.signal.throwIfAborted();
      if (authBusy()) throw new LlmError('Google 登录或退出操作正在进行中，请稍候。', 'AGY_AUTH_BUSY');
      if (request.provider !== GOOGLE || !isLocalAgyModel(request.model)) throw chooseOfficialModel();
      const id = request.sessionId;
      const registry = agents;
      const agent = id && registry?.get(id);
      if (['compaction', 'session-title'].includes(request.purpose)) {
        if (!id || (!agent && !sessions?.get(id)) || (agent && authorize.blocksAuxiliary?.(agent))) {
          throw new LlmError('Google 订阅只用于当前 DSH 会话。', 'AGY_CHAT_ONLY');
        }
        const lease = agent && authorize.auxiliarySignal?.(agent);
        const signal = AbortSignal.any([pluginLifetime.signal, ...[request.signal, lease].filter(Boolean)]);
        signal.throwIfAborted();
        if (authBusy()) throw new LlmError('Google 登录或退出操作正在进行中，请稍候。', 'AGY_AUTH_BUSY');
        const auxAuthEpoch = owner.authEpoch;
        auxiliaryInFlight++;
        let session;
        try {
          await inspect(false, true);
          signal.throwIfAborted();
          if (authBusy() || auxAuthEpoch !== owner.authEpoch) throw new LlmError('Google 登录或退出操作正在进行中，请稍候。', 'AGY_AUTH_BUSY');
          if (status !== 'ready' || !catalog?.some(model => model.id === request.model)) {
            throw catalogError ?? asLocalError({ code: status === 'ready' ? 'model-unavailable' : 'connection-failed' });
          }
          let promptBlocks;
          try { promptBlocks = auxiliaryPrompt(request); }
          catch (error) {
            if (error?.code === 'empty-prompt') throw new LlmError('缺少可用于生成的对话内容。', 'AGY_EMPTY_RESPONSE');
            throw asLocalError(error);
          }
          session = await detached(() => runtime.open(signal, { ephemeral: true }));
          signal.throwIfAborted();
          await prepareLocalModel(session, request, signal, config.defaultEfforts);
          signal.throwIfAborted();
          if (authBusy() || auxAuthEpoch !== owner.authEpoch) throw new LlmError('Google 登录或退出操作正在进行中，请稍候。', 'AGY_AUTH_BUSY');
          const chunks = [];
          let pulse = Promise.withResolvers(), finished = false, failure, outcome, answer = '';
          const task = session.runTurn(promptBlocks, {
            signal,
            beforeDispatch() {
              if (authBusy() || auxAuthEpoch !== owner.authEpoch) {
                throw new LlmError('Google 登录或退出操作正在进行中，请稍候。', 'AGY_AUTH_BUSY');
              }
            },
            onDelta: delta => { answer += delta; chunks.push(delta); pulse.resolve(); },
          }).then(value => { outcome = value; }, error => { failure = error; }).finally(() => { finished = true; pulse.resolve(); });
          const wake = () => pulse.resolve();
          signal.addEventListener('abort', wake, { once: true });
          try {
            yield { type: 'block-start', index: 0, blockType: 'text' };
            while (!finished || chunks.length) {
              signal.throwIfAborted();
              if (!chunks.length) { await pulse.promise; pulse = Promise.withResolvers(); continue; }
              yield { type: 'text-delta', index: 0, text: chunks.shift() };
            }
          } finally { signal.removeEventListener('abort', wake); }
          signal.throwIfAborted();
          if (failure) throw failure;
          if (outcome?.status === 'interrupted') throw new LlmError('Google Antigravity 中止了这轮回复。', 'AGY_INTERRUPTED');
          if (outcome?.transportStatus === 404) throw generationFailed(false, false);
          const reset = agyQuotaReset(answer, outcome?.stopReason);
          if (reset) throw quotaExhausted(reset);
          if (!answer.trim()) throw new LlmError('Google Antigravity 没有返回正文。', 'AGY_EMPTY_RESPONSE');
          yield { type: 'block-end', index: 0, block: { type: 'text', text: answer } };
          const { usage, replayState, diagnostic } = agyUsageEnvelope(outcome?.usage, outcome?.contextUsage, { maxDirectPromptTokens: DSH_CONTEXT_BUDGET });
          if (usage) yield { type: 'usage', usage };
          emitAgyDiagnostic(logger, {
            event: 'turn', origin: agent?.session?.header?.origin === 'subagent' ? 'subagent' : 'main',
            purpose: request.purpose, model: request.model, openMode: 'new',
            outcome: outcome?.stopReason ?? 'stop', ...diagnostic,
          });
          yield { type: 'finish', reason: { kind: outcome?.stopReason === 'max_tokens' ? 'max-tokens' : 'stop' },
            ...(replayState ? { replayState } : {}) };
          return;
        } catch (error) {
          if (signal.aborted) throw signal.reason;
          throw asLocalError(error);
        } finally {
          try { await session?.close().catch(() => {}); }
          finally { auxiliaryInFlight = Math.max(0, auxiliaryInFlight - 1); }
        }
      }
      const native = nativeCall.getStore();
      if (!agent || request.purpose || (!isAgentLoopRequest(request) && !(native && native.sessionId === id
        && native.provider === request.provider && native.model === request.model && native.signal === request.signal))) {
        throw new LlmError('Google 订阅只用于经认证的 DSH 会话。', 'AGY_CHAT_ONLY');
      }
      const { openTurnStartSeq: start, lastStepStartSeq: step, lastTurn: turn } = registry.turnBoundaryOf(agent.session);
      const match = message => matchesBackground(agent, message);
      const messages = start === null || step === null || step < start ? [] : localSubmissions(agent.session, step, match);
      if (!messages.length || !authorize(agent, messages, { step, turn })) {
        throw new LlmError('请从本机发起聊天；Antigravity 子代理只接受该聊天树中的原生消息。', 'AGY_CHAT_ONLY');
      }
      const scheduled = authorize.isScheduled?.(agent) === true;
      const goal = authorize.isGoal?.(agent) === true;
      const createdAt = agent.session.header?.createdAt;
      const isSubagent = agent.session.header?.origin === 'subagent';
      const parentSession = agent.session.header?.parentSession;
      const rootSessionId = resolveRootSessionId(agent);
      const activeRun = isSubagent ? activeSubagentRuns.get(id) : undefined;
      pluginLifetime.signal.throwIfAborted();
      if (authBusy()) throw new LlmError('Google 登录或退出操作正在进行中，请稍候。', 'AGY_AUTH_BUSY');
      let chat = chats.get(id);
      let reclaimedFromPark = false;
      let reclaimedIdleMs;
      if (chat) {
        if (chat.running || chat.state === 'claiming') throw new LlmError('请等本轮 Google 回复完成。', 'AGY_BUSY');
        if (chat.state === 'pendingPark') {
          void evictChat(chat, 'reclaim-before-end');
          chat = undefined;
        } else if (chat.createdAt !== createdAt) {
          void evictChat(chat, 'created-at-mismatch');
          chat = undefined;
        } else if (chat.state === 'parked') {
          const freshLocalRun = Boolean(
            activeRun && activeRun.local === true
            && typeof activeRun.runId === 'string' && activeRun.runId.length > 0
            && activeRun.runId !== chat.runId
            && activeRun.parentSessionId === parentSession,
          );
          const reclaimable = Boolean(
            freshLocalRun
            && chat.isSubagent && isSubagent
            && chat.authEpoch === owner.authEpoch && !authBusy() && !chat.dirtyRoute
            && chat.parentSession === parentSession && chat.rootSessionId === rootSessionId
            && !isArchivedSession(id) && !isArchivedSession(parentSession) && !isArchivedSession(rootSessionId)
            && chat.session?.options && !chat.closing && !chat.retiring && !chat.rollback && !chat.draining
            && (chat.bridge?.totalInFlight ?? chat.bridge?.inFlight ?? 0) === 0
            && !(chat.epoch?.approvals > 0),
          );
          if (reclaimable) {
            clearChatTimers(chat);
            reclaimedFromPark = true;
            reclaimedIdleMs = chat.parkedAt !== undefined ? Math.max(0, Date.now() - chat.parkedAt) : undefined;
            chat.state = 'claiming';
            chat.claimingInvalidated = false;
            chat.claimingAgent = agent;
            chat.claimingSession = agent.session;
            chat.agent = agent;
            chat.sessionRef = agent.session;
            chat.runId = activeRun.runId;
            chat.disposingSubjects = undefined;
            chat.parkedAt = undefined;
          } else {
            void evictChat(chat, 'park-reclaim-rejected');
            chat = undefined;
          }
        } else if (chat.state !== 'attached' || chat.agent !== agent) {
          void evictChat(chat, 'agent-replaced');
          chat = undefined;
        } else if (activeRun?.runId && !chat.runId) {
          chat.runId = activeRun.runId;
        }
      }
      if (!chat) {
        chat = {
          id,
          corr: createCorrelationId(),
          isSubagent,
          createdAt,
          parentSession,
          rootSessionId,
          runId: activeRun?.runId,
          state: 'attached',
          agent,
          sessionRef: agent.session,
          running: false,
          lastTurnCompleted: false,
        };
      }
      const inputs = messages.filter(message => !match(message));
      const admittedWave = inputs.length ? undefined : chat.bg;
      const pluginReminder = authorize.isPluginReminder?.(agent) === true || Boolean(admittedWave && chat.armedPluginReminder);
      const enabled = () => (!scheduled || config.scheduleEnabled?.() !== false) && (!goal || config.goalEnabled?.() !== false)
        && (!pluginReminder || config.pluginRemindersEnabled?.() !== false);
      if (chat.attemptedStep === step) {
        if (reclaimedFromPark && chat.state === 'claiming') {
          void evictChat(chat, 'reclaim-duplicate-step');
        }
        throw new LlmError('这条消息已交给 Antigravity，DSH 不会重复发送。', 'AGY_NO_RESEND');
      }
      clearChatTimers(chat);
      chat.running = true;
      chat.lastTurnCompleted = false;
      chat.lastAttemptedTurn = turn;
      chat.runningScheduled = scheduled;
      chat.runningGoal = goal;
      chat.runningPluginReminder = pluginReminder;
      chats.set(id, chat);
      const cancellation = new AbortController();
      const settled = Promise.withResolvers();
      chat.settled = settled.promise;
      chat.cancel = reason => cancellation.abort(reason);
      const signal = AbortSignal.any([cancellation.signal, ...(request.signal ? [request.signal] : [])]);
      const steer = new AbortController();
      const turnSignal = AbortSignal.any([signal, steer.signal]);
      const agentCtx = agent.ctx;
      const pendingSteer = message => message?.source?.kind === 'user' && typeof message.source.rpcId === 'string'
        && !isLocalCollaboration(message.source) && authorize(agent, [message], { step, turn, steer: true }) && agent.inbox.nextStep.includes(message);
      // Retain only the live ACP generation's display identities. A later
      // background wave can finish a tool begun in this step without a second
      // card, while reuse of an ID by a new ACP process cannot touch old cards.
      let previousCards = chat.toolCards;
      const createProgress = (nextIndex = 0, phase = 0) => {
        const stepNumber = agent.session.eventAt(step)?.data.step;
        let write = Number.isSafeInteger(stepNumber) && config.toolCards?.(scheduled || goal);
        return agyProgress(nextIndex, {
          previousTool: toolCallId => previousCards?.get(toolCallId)?.row,
          displayTool(toolCallId, row, continuing) {
            if (!write) return false;
            const previous = continuing ? previousCards?.get(toolCallId) : undefined;
            const id = previous?.id ?? `${step}:${phase}:${toolCallId}`;
            try {
              write(agent.session, AGY_TOOL_RECORD, { version: 1, turn, step: stepNumber, id, ...row });
              if (previousCards) rememberAgyTool(previousCards, toolCallId, { id, row }, card => card.row.status);
              return true;
            } catch {
              // Progress must not break the underlying chat on a partial host upgrade.
              write = undefined;
              return false;
            }
          },
        });
      };
      let phase = 0, progress = createProgress();
      const acpSignal = turnSignal;
      let task, finished = false, dispatched = false, failure, outcome, syncing, exposedBinding, foregroundPermission, answer = '';
      // A queued owner input can win the inbox claim ahead of our notice (or
      // be claimed alongside it). Drain only wire output, retire the old writer,
      // and send the committed owner blocks once, never the synthetic notice.
      function claim(bg) {
        bg.claimed = true;
        if (bg.sealed) bg.clearClaim();
        if (bg.sealed && chat.bg === bg) chat.bg = undefined;
        agent.inbox.remove(bg.token); // no-op if already claimed with this step
      }
      async function* preempt(bg) {
        claim(bg);
        await retireBackground(chat);
        for (const event of bg.chunks.splice(0)) yield* progress.push(event);
        yield* progress.close();
        progress = createProgress(progress.nextIndex, ++phase); // don't merge a retired generation's call IDs into the new prompt
      }
      const chunks = [];
      let pulse = Promise.withResolvers();
      const stopWaiting = () => { pulse.resolve(); syncing?.wake(); };
      const cancelDrain = () => { if (chat.draining) chat.session?.terminate?.(); };
      signal.addEventListener('abort', cancelDrain, { once: true });
      const triggerSteer = () => {
        chat.steering = true;
        steer.abort();
      };
      const stopSteer = agentCtx.on('agent/inbox/inserted', ({ agent: owner, message }) => {
        if (owner === agent && !finished && pendingSteer(message)) triggerSteer();
      });
      if (agent.inbox.nextStep.some(pendingSteer)) triggerSteer();
      acpSignal.addEventListener('abort', stopWaiting, { once: true });
      const push = (kind, value) => {
        if (!acpSignal.aborted) { chunks.push({ kind, value, summarized: kind === 'tool' }); pulse.resolve(); }
      };
      async function settleSteer() {
        // A cancel acknowledgement preserves this ACP session. On failure the
        // old child must be reaped before a later DSH step can reopen it.
        await task;
        signal.throwIfAborted();
        if (failure || outcome?.transportStatus === 404 || !chat.session?.options) {
          if (exposedBinding) chat.binding = { ...exposedBinding, invalid: true };
          await closeChat(chat, true);
          signal.throwIfAborted();
        } else if (exposedBinding && outcome?.stopReason) {
          // A valid terminal session/prompt reply acknowledges the interrupted
          // exchange. Persist it now even if HMR starts after this await.
          await checkpoint(chat, start, step, turn, signal, true);
        }
      }
      try {
        takeCheckpoint(chat, turn, start);
        await chat.retiring?.catch(error => {
          // Runtime.open rechecks the exact process and lease from this retirement.
          if (localErrorCode(error) !== ACP.CLOSE_TIMEOUT) throw error;
        });
        await chat.rollback;
        signal.throwIfAborted();
        if (!inputs.length) {
          syncing = admittedWave;
          claim(syncing);
          chat.attemptedStep = step;
          const current = () => !pluginLifetime.signal.aborted && sameOwner(chat) && (!authorize.mayWake || authorize.mayWake(agent))
            && enabled() && chat.policy?.() && !syncing.sealed && !acpSignal.aborted;
          if (!syncing.sealed && !current()) await retireBackground(chat);
          if (!syncing.sealed && chat.bridge) {
            const control = AbortSignal.any([acpSignal, syncing.signal]);
            chat.bridge.setTurn({ wave: syncing, agent, mode: executionPolicy(agent, ctx).mode, servers: allowedMcp,
              directTools: chat.epoch.directTools,
              modelSelection: agent.model.current(), allowSubagents: Boolean(agentCtx.get('subagents')),
              signal: control, canCall: current });
          }
          if (current()) {
            const control = AbortSignal.any([acpSignal, syncing.signal]);
            syncing.attach(params => current() ? agyLocalPermission(ctx, agent, params, control, chat.refs, chat.bridge) : cancelledPermission);
          }
          while (!syncing.sealed || syncing.chunks.length) {
            signal.throwIfAborted();
            if (!syncing.sealed && !current()) await retireBackground(chat);
            if (syncing.chunks.length) yield* progress.push(syncing.chunks.shift());
            else if (!syncing.sealed) await syncing.wait();
          }
          if (!progress.hasAnswer && progress.receipt()) yield* progress.push({ kind: 'text', value: progress.receipt() });
          yield* progress.close();
          await checkpoint(chat, start, step, turn, signal);
          const { usage, replayState, diagnostic } = agyUsageEnvelope(undefined, syncing.usage, { maxDirectPromptTokens: DSH_CONTEXT_BUDGET });
          if (usage) yield { type: 'usage', usage };
          emitAgyDiagnostic(logger, {
            event: 'turn', corr: chat.corr, origin: chat.isSubagent ? 'subagent' : 'main',
            purpose: 'background', turn, step, model: request.model, openMode: 'reuse', outcome: 'stop',
            ...diagnostic,
          });
          yield { type: 'finish', reason: { kind: 'stop' }, ...(replayState ? { replayState } : {}) };
          return;
        }
        if (chat.bg) yield* preempt(chat.bg);
        turnSignal.throwIfAborted();
        await inspect(false, true);
        turnSignal.throwIfAborted();
        if (status !== 'ready' || !catalog?.some(model => model.id === request.model)) {
          throw catalogError ?? asLocalError({ code: status === 'ready' ? 'model-unavailable' : 'connection-failed' });
        }
        const { cwd, mode, approvalPolicy, workspaceRoot, additionalWritableRoots } = executionPolicy(agent, ctx);
        const readOnlyRefs = new Map();
        const attachments = agentCtx.get('attachments');
        const restricted = mode === 'workspace-write' || mode === 'read-only';
        const previousAttachments = restricted ? previousLocalAttachments(agent.session, step, attachments) : undefined;
        const archivePath = runtime.historyArchivePath?.(id);
        const archiveRef = archivePath && { path: archivePath };
        const addReadOnlyRef = ref => readOnlyRefs.set(ref.path, ref);
        const readOnlyAccess = async (subject, from, read, signal) => {
          const skill = await chat.session?.skillMirrorAccess?.(subject, from, read);
          if (skill !== undefined) return skill;
          const brainMedia = await chat.session?.brainMediaAccess?.(subject, from, read);
          if (brainMedia !== undefined) return brainMedia;
          const grant = [...readOnlyRefs.values()].find(ref => isAgyReadOnlyRefPath(subject, from, ref));
          if (grant) return read && await matchesAgyReadOnlyRef(subject, from, grant);
          if (isAgyReadOnlyRefPath(subject, from, archiveRef)) return false;
          for (const [path, attachment] of previousAttachments ?? []) {
            if (!isAgyReadOnlyRefPath(subject, from, { path })) continue;
            if (!read) return false;
            try {
              const verified = await verifyLocalAttachment(attachments, attachment, signal);
              addReadOnlyRef(verified);
              return await matchesAgyReadOnlyRef(subject, from, verified);
            } catch { return false; }
          }
        };
        const preset = composedPreset(agent);
        const currentPersona = selectedPreset => resolveAgyPresetPersona(agent.ctx, { provider: GOOGLE, model: request.model })
          ?? (selectedPreset === WRITING_PRESET ? WRITING_PERSONA : undefined);
        const persona = currentPersona(preset);
        if (!isLocalAgyPath(cwd) || !(await stat(cwd).catch(() => undefined))?.isDirectory()) throw Object.assign(new Error('Invalid cwd'), { code: 'workspace-unavailable' });
        const samePolicy = () => {
          const current = executionPolicy(agent, ctx);
          return enabled() && current.mode === mode && current.approvalPolicy === approvalPolicy && current.workspaceRoot === workspaceRoot
            && JSON.stringify(current.additionalWritableRoots) === JSON.stringify(additionalWritableRoots)
            && current.cwd === cwd && composedPreset(agent) === preset && currentPersona(preset) === persona;
        };
        const undispatchedSteps = new Set(readUndispatched(id, turn, createdAt)?.steps ?? []);
        const currentInputIds = new Set(inputs.map(message => message.id).filter(value => typeof value === 'string'));
        const buildPrompt = async (throughTurn, throughStep) => {
          const carried = carriedLocalSubmissions(agent.session, {
            start, step, turn, steps: undispatchedSteps, throughTurn, throughStep, excludeIds: currentInputIds,
          });
          const pendingRefs = [];
          const promptBlocks = await localPrompt([...carried.inputs, ...inputs].flatMap(localSubmissionContent),
            attachments, turnSignal, { onReadOnlyRef: ref => pendingRefs.push(ref), logger });
          readOnlyRefs.clear();
          for (const ref of pendingRefs) addReadOnlyRef(ref);
          return { carried, blocks: promptBlocks };
        };
        let promptThroughTurn = chat.session?.options && chat.binding?.createdAt === createdAt ? chat.binding.throughTurn : 0;
        let promptThroughStep = chat.session?.options && chat.binding?.createdAt === createdAt ? chat.binding.throughStep : undefined;
        let { carried, blocks } = await buildPrompt(promptThroughTurn, promptThroughStep);
        const toolsService = agentCtx.get('tools');
        // Native tools keep their own policies; sandbox mode isn't a tool allowlist.
        const subagents = agentCtx.get('subagents');
        const useMcp = Boolean(toolsService && (allowedMcp?.length !== 0 || subagents));
        const modelSelection = { provider: GOOGLE, model: request.model, reasoningEffort: request.reasoningEffort };
        let tools = new Map();
        if (useMcp) {
          const toolSet = await captureAgyToolSet(toolsService, { agent, signal: turnSignal, modelSelection });
          try { tools = agyMcpTools(agentCtx, agent, toolSet, allowedMcp, Boolean(subagents), mode); }
          finally { toolSet.dispose?.(); }
        }
        const terminalTools = agyMcpTerminalTools(tools);
        const declarations = agyMcpDeclarations(tools, terminalTools);
        const directTools = new Map(declarations.map(({ name }) => [name, tools.get(name)]));
        let touched = false, retried = false, retryEpoch;
        const canRetryHere = () => !chat.draining && !pluginLifetime.signal.aborted && !authBusy()
          && chats.get(id) === chat && agents?.get(id) === agent && chat.agent === agent && chat.state === 'attached'
          && agent.model.current()?.provider === GOOGLE && agent.model.current()?.model === request.model
          && !agent.inbox.nextStep.some(pendingSteer) && samePolicy();
        const [workspaceFingerprint, proxyFingerprint] = await Promise.all([
          runtime.workspaceFingerprint?.(cwd, turnSignal), runtime.proxyFingerprint?.(turnSignal),
        ]);
        const compaction = agent.session.snapshotEvents().findLast(event => event.type === 'compaction/summary' && event.seq < step)?.seq ?? -1;
        // On-demand calls use the current lease. Reopen when the bridge,
        // cached declarations or restricted-mode instructions must change.
        const nativeSchedules = tools.has('schedule_create') || tools.has('schedule_edit');
        const nativeTodo = tools.has('todo_write');
        const nativeReadImage = tools.has('read_image');
        const canonicalDeclarations = canonicalizeJson(declarations);
        const buildRouteParts = (workspace, proxy) => ({
          mode,
          approvalPolicy,
          ...(mode === 'full' ? {} : { workspaceRoot, additionalWritableRoots }),
          preset,
          persona,
          workspace,
          proxy,
          compaction,
          useMcp,
          nativeTodo,
          nativeReadImage,
          nativeSchedules,
          terminalTools,
          declarations: canonicalDeclarations,
        });
        const routeKeyOf = parts => JSON.stringify(parts);
        const diffRouteFields = (prevParts, nextParts, prevCwd, nextCwd) => {
          const changed = [];
          if (prevCwd !== undefined && !sameAgyPath(prevCwd, nextCwd)) changed.push('cwd');
          if (!prevParts || !nextParts) return changed;
          for (const field of Object.keys({ ...prevParts, ...nextParts })) {
            if (JSON.stringify(prevParts[field]) !== JSON.stringify(nextParts[field])) changed.push(field);
          }
          return changed;
        };
        // A native aborted turn can start another queued turn immediately
        // after publishing turn/end. Join any older generation's rollback first.
        const disk = bindingKey(id);
        for (;;) {
          const rollback = owner.rollbacks.get(disk), closing = owner.closing.get(disk);
          if (!rollback && !closing) break;
          const [, cleanup] = await Promise.all([rollback, closing]);
          if (cleanup && ![ACP.CLOSE_TIMEOUT, 'lease-cleanup-failed'].includes(localErrorCode(cleanup))) throw cleanup;
          turnSignal.throwIfAborted();
        }
        turnSignal.throwIfAborted();
        let diskBinding = await runtime.readBinding?.(id);
        turnSignal.throwIfAborted();
        if (authBusy()) throw new LlmError('Google 登录或退出操作正在进行中，请稍候。', 'AGY_AUTH_BUSY');
        if (reclaimedFromPark) {
          const hasReader = typeof runtime.readBinding === 'function';
          const bindingMatches = !hasReader
            ? Boolean(chat.persisted && isDeepStrictEqual(chat.persisted, chat.binding))
            : Boolean(diskBinding && chat.persisted && isDeepStrictEqual(diskBinding, chat.persisted)
              && diskBinding.createdAt === createdAt && diskBinding.invalid !== true);
          if (!bindingMatches || chat.authEpoch !== owner.authEpoch || chat.claimingInvalidated) {
            await closeChat(chat, true, 'park-binding-mismatch');
            chat.binding = undefined;
            chat.persisted = undefined;
            reclaimedFromPark = false;
            chat.state = 'attached';
            chat.claimingAgent = undefined;
            chat.claimingSession = undefined;
            chat.claimingInvalidated = false;
          }
        }
        let effectiveWorkspace = workspaceFingerprint;
        if (chat.session?.options && chat.routeParts && chat.routeParts.workspace !== undefined
          && workspaceFingerprint !== undefined && chat.routeParts.workspace !== workspaceFingerprint
          && chat.session.workspaceContentFingerprint && typeof runtime.workspaceContentFingerprint === 'function') {
          const currentSnapshot = await Promise.resolve()
            .then(() => runtime.workspaceContentFingerprint(cwd, turnSignal))
            .catch(() => undefined);
          turnSignal.throwIfAborted();
          const matchedSnapshot = typeof currentSnapshot === 'string'
            ? currentSnapshot === chat.session.workspaceContentFingerprint
            : Boolean(currentSnapshot && currentSnapshot.fingerprint === workspaceFingerprint
              && currentSnapshot.contentFingerprint === chat.session.workspaceContentFingerprint);
          if (matchedSnapshot) {
            effectiveWorkspace = workspaceFingerprint;
            chat.routeParts = { ...chat.routeParts, workspace: workspaceFingerprint };
            chat.routeKey = routeKeyOf(chat.routeParts);
          }
        }
        const expectedRouteParts = buildRouteParts(effectiveWorkspace, proxyFingerprint);
        const expectedRouteKey = routeKeyOf(expectedRouteParts);
        const stored = chat.binding ?? diskBinding;
        const binding = stored?.createdAt === createdAt ? stored : undefined;
        // AgentLoop can enter a second step (steer or a native relay) as soon
        // as the previous stream closes, even if that adapter was replaced.
        const coveredStep = binding?.throughStep === undefined ? undefined : agent.session.eventAt(binding.throughStep);
        const openTurn = chat.completed === start || (binding?.throughTurn === turn && coveredStep?.type === 'step/start'
          && coveredStep.seq >= start && coveredStep.seq < step && agent.session.snapshotEvents(coveredStep.seq)
          .some(event => event.seq < step && event.type === 'step/end' && event.data.turn === turn
            && event.data.step === coveredStep.data.step));
        const lastCoveredEnd = binding?.throughStep === undefined ? undefined : agent.session.snapshotEvents(binding.throughStep)
          .find(event => event.type === 'turn/end' && event.data.turn === binding.throughTurn);
        const compactionChanged = Boolean(binding && (binding.compaction ?? -1) !== compaction);
        const freshReason = binding?.invalid === true ? 'binding-invalid'
          : compactionChanged ? 'compaction-changed'
          : binding && (binding.throughTurn >= turn && !openTurn) ? 'turn-regression'
          : binding && (binding.throughStep !== undefined && !openTurn
            && (!lastCoveredEnd || !['completed', 'max-tokens'].includes(lastCoveredEnd.data.reason?.kind))) ? 'unconfirmed-turn'
          : undefined;
        const fresh = Boolean(freshReason);
        let openMode = 'reuse';
        let resumeFallback = false;
        let changedFields;
        let turnIdleMs;
        let openLogged = false;
        const toolFlags = {
          nativeSubagents: tools.has('subagent'),
          nativeQuestions: tools.has('ask_user_question'),
          nativeTodo,
          nativeReadImage,
          nativeSchedules,
          nativeQuota: tools.has('subscription_quota_status'),
          terminalTools,
        };
        for (;;) {
          if (chat.bg) yield* preempt(chat.bg);
          if (chat.session && (fresh || chat.dirtyRoute || chat.claimingInvalidated || chat.authEpoch !== owner.authEpoch
            || !chat.session.options || chat.routeKey !== expectedRouteKey || !sameAgyPath(chat.cwd, cwd))) {
            changedFields = diffRouteFields(chat.routeParts, expectedRouteParts, chat.cwd, cwd);
            const closeReason = fresh ? freshReason
              : chat.dirtyRoute ? 'workspace-root-dirty'
              : chat.authEpoch !== owner.authEpoch ? 'auth-epoch-changed'
              : chat.claimingInvalidated ? 'claiming-invalidated'
              : !chat.session.options ? 'options-missing'
              : !sameAgyPath(chat.cwd, cwd) ? 'cwd-changed'
              : 'route-changed';
            await closeChat(chat, true, closeReason);
            reclaimedFromPark = false;
            if (chat.state === 'claiming') {
              chat.state = 'attached';
              chat.claimingAgent = undefined;
              chat.claimingSession = undefined;
              chat.claimingInvalidated = false;
            }
          }
          if (!chat.session) {
            if (authBusy()) throw new LlmError('Google 登录或退出操作正在进行中，请稍候。', 'AGY_AUTH_BUSY');
            if (useMcp) {
              const serverName = await runtime.mcpNamespace?.(id, createdAt);
              turnSignal.throwIfAborted();
              const opening = chat.openingBridge = detached(() => openAgyMcp(ctx, { waitMs: config.backgroundTiming?.waitMs, declarations, serverName }));
              const bridge = await opening;
              if (chat.openingBridge === opening) {
                chat.openingBridge = undefined;
                chat.bridge = bridge;
              }
              turnSignal.throwIfAborted();
            }
            const openAuthEpoch = owner.authEpoch;
            const open = officialId => openEpochSession(chat, turnSignal, {
              id, cwd, mode, officialId, persona, diskBinding, restricted, bridge: chat.bridge, toolFlags,
            });
            let throughTurn = 0, throughStep;
            openMode = 'new';
            resumeFallback = false;
            if (!retried && !fresh && binding?.officialId && binding.persona === persona && sameAgyPath(binding.cwd, cwd)) {
              try {
                chat.session = await open(binding.officialId);
                throughTurn = binding.throughTurn;
                throughStep = binding.throughStep;
                openMode = 'resume';
              } catch (error) {
                turnSignal.throwIfAborted();
                if (!canLoadFallback(error)) throw error;
                resumeFallback = true;
              }
            }
            if (!chat.session) {
              chat.session = await open();
              openMode = 'new';
            }
            previousCards = chat.toolCards;
            chat.cwd = cwd;
            chat.mode = mode;
            chat.dirtyRoute = false;
            chat.authEpoch = openAuthEpoch;
            const openedParts = buildRouteParts(chat.session.workspaceFingerprint ?? workspaceFingerprint, chat.session.proxyFingerprint ?? proxyFingerprint);
            chat.routeParts = openedParts;
            chat.routeKey = routeKeyOf(openedParts);
            chat.binding = { createdAt, cwd, officialId: chat.session.id, throughTurn, compaction,
              ...(throughStep === undefined ? {} : { throughStep }), ...(persona ? { persona } : {}) };
            if (chat.session.id) {
              await writeCheckpoint(chat, chat.binding);
              diskBinding = chat.binding;
            }
            turnSignal.throwIfAborted();
            if (!openLogged) {
              openLogged = true;
              emitAgyDiagnostic(logger, {
                event: 'open', corr: chat.corr, origin: chat.isSubagent ? 'subagent' : 'main',
                purpose: 'chat', turn, step, model: request.model,
                openMode, freshReason, resumeFallback, changedFields, compactionChanged,
              });
            }
          } else {
            previousCards = chat.toolCards ??= new Map();
            chat.mode = mode;
            if (!openLogged) {
              openLogged = true;
              openMode = reclaimedFromPark ? 'reuse-parked' : 'reuse';
              turnIdleMs = reclaimedFromPark
                ? reclaimedIdleMs
                : (chat.lastActivityAt !== undefined ? Math.max(0, Date.now() - chat.lastActivityAt) : undefined);
              emitAgyDiagnostic(logger, {
                event: 'open', corr: chat.corr, origin: chat.isSubagent ? 'subagent' : 'main',
                purpose: 'chat', turn, step, model: request.model,
                openMode, idleMs: turnIdleMs, compactionChanged,
              });
            }
          }
          if (chat.binding.throughTurn !== promptThroughTurn || chat.binding.throughStep !== promptThroughStep) {
            promptThroughTurn = chat.binding.throughTurn;
            promptThroughStep = chat.binding.throughStep;
            ({ carried, blocks } = await buildPrompt(promptThroughTurn, promptThroughStep));
          }
          const { model } = request;
          await prepareLocalModel(chat.session, request, turnSignal, config.defaultEfforts);
          // Read the live projection rather than forwarding DSH's deduped
          // runtime-context transcript or a stale Goal Awareness reminder.
          const goalText = currentGoalContext(readCurrentGoal(agentCtx, agent), {
            hasUpdateGoal: tools.has('update_goal'), goalEnabled: config.goalEnabled?.() !== false,
          });
          const diagnosticBlocks = await resolveSubagentDiagnostics(root, [...carried.inputs, ...inputs], turnSignal);
          const currentBlocks = [...blocks, ...diagnosticBlocks, ...(goalText ? [{ type: 'text', text: goalText }] : [])];
          const contextText = await prepareLocalHistory(agent.session, step, chat.binding.throughTurn, {
            prompt: currentBlocks, throughStep: chat.binding.throughStep, excludeSteps: carried.steps, archivePath, signal: turnSignal,
          });
          if (restricted && archivePath) {
            const ref = await agyReadOnlyRef(archivePath);
            if (ref) addReadOnlyRef(ref);
          }
          turnSignal.throwIfAborted();
          if (chat.bg) continue;
          const writeStarted = Promise.withResolvers();
          let collision = false;
          // The live request goes first even if agy applies its own text limit.
          const prompt = contextText ? [...currentBlocks, { type: 'text', text: contextText }] : currentBlocks;
          // Persist uncertainty before the CLI can accept the frame. After a
          // crash or Stop, never resume that ID until DSH confirms the turn.
          if (chat.binding.officialId) {
            diskBinding = { ...chat.binding, invalid: true };
            await writeCheckpoint(chat, diskBinding, turnSignal);
          }
          turnSignal.throwIfAborted();
          let wireOpen = false, setPromptBusy, deferred = '';
          const noteActivity = () => { touched = true; };
          const lease = new AbortController();
          const mcpTurn = { agent, servers: allowedMcp, modelSelection, allowSubagents: Boolean(subagents), mode, directTools,
            signal: AbortSignal.any([acpSignal, lease.signal]),
            onMcpCount(count) { if (count > 0) touched = true; setPromptBusy?.(count > 0); },
            canCall: () => wireOpen && sameOwner(chat) && samePolicy() };
          task = chat.session.runTurn(prompt, { signal: acpSignal, noteActivity, onDelta(value) {
            answer += value;
            // Hold only a possible leading CLI alert until the terminal frame.
            // Ordinary answers (including quotations) are not error evidence.
            if (answer.length <= 256 && /^\s*(?:⚠|$)/u.test(answer)) { deferred += value; return; }
            push('text', deferred + value); deferred = '';
          },
            beforeDispatch() {
              collision = Boolean(chat.bg);
              if (retried && (owner.authEpoch !== retryEpoch || !canRetryHere())) throw generationFailed(false, touched);
              if (authBusy()) throw new LlmError('Google 登录或退出操作正在进行中，请稍候。', 'AGY_AUTH_BUSY');
              if (!enabled()) throw new LlmError('Antigravity 自动续跑已关闭。', 'AGY_CHAT_ONLY');
              if (collision || chat.claimingInvalidated || chat.authEpoch !== owner.authEpoch || !samePolicy()) {
                throw new Error('DSH execution context changed');
              }
            },
            onIdleControl(setBusy) { setPromptBusy = setBusy; },
            onDispatch() {
              if (chat.state === 'claiming') {
                chat.state = 'attached';
                chat.claimingAgent = undefined;
                chat.claimingSession = undefined;
                chat.claimingInvalidated = false;
              }
              writeStarted.resolve();
              exposedBinding = chat.binding;
              chat.attemptedStep = step;
              chat.promptStarted = dispatched = wireOpen = true;
              consumeUndispatched(id, turn, createdAt, undispatchedSteps);
              chat.armed = !chat.draining && !goal; // Only the native goal driver wakes automatic rounds.
              chat.armedScheduled = chat.armed && scheduled;
              chat.armedPluginReminder = chat.armed && pluginReminder;
              chat.armedModel = model;
              // A background wake belongs to the last dispatched ACP prompt, not the next preparation.
              chat.epoch.directTools = directTools;
              chat.activeTools ??= new Set();
              chat.policy = samePolicy; chat.refs = readOnlyAccess;
              chat.activeAccess = { epoch: chat.epoch, refs: readOnlyAccess, policy: samePolicy, cwd, workspaceRoot, additionalWritableRoots, agent,
                noteActivity };
              foregroundPermission = chat.foregroundPermission = (params, control, bridge) => {
                touched = true;
                return samePolicy() ? agyLocalPermission(ctx, agent, params, control, readOnlyAccess, bridge) : cancelledPermission;
              };
              chat.bridge?.setTurn(mcpTurn);
            },
            onTerminal() { wireOpen = false; setPromptBusy = undefined; lease.abort(); chat.bridge?.clearTurn(mcpTurn); },
            onToolActivity: value => { touched = true; if (chat.activeTools) trackAgyTool(chat.activeTools, value); },
            onThought: value => push('thought', value), onTool: value => { touched = true; push('tool', value); },
          }).then(value => { outcome = value; }, error => { failure = error; }).finally(() => {
            if (wireOpen) {
              wireOpen = false;
              setPromptBusy = undefined;
              lease.abort();
              chat.bridge?.clearTurn(mcpTurn);
            }
            finished = true;
            pulse.resolve();
          });
          // A previous HTTP permission reply may have occupied the pipe.
          await Promise.race([writeStarted.promise, task]);
          if (collision && !dispatched) {
            await task;
            if (chat.bg) yield* preempt(chat.bg);
            finished = false; failure = undefined;
            continue;
          }
          while (!finished || chunks.length) {
            acpSignal.throwIfAborted();
            if (!chunks.length) { await pulse.promise; pulse = Promise.withResolvers(); continue; }
            yield* progress.push(chunks.shift());
          }
          acpSignal.throwIfAborted();
          if (failure) throw failure;
          if (outcome?.status === 'interrupted') throw new LlmError('Google Antigravity 中止了这轮回复。', 'AGY_INTERRUPTED');
          if (outcome?.transportStatus !== 404) {
            if (deferred) yield* progress.push({ kind: 'text', value: deferred });
            break;
          }
          touched ||= Boolean(chat.bg || chat.activeTools?.size || chat.epoch?.approvals || chat.bridge?.totalInFlight);
          // Only one confirmed no-output, no-action failure can start fresh.
          // Never retry ambiguous transport failures, partial replies or automation.
          if (retried || touched || progress.hasAnswer || !dispatched || !outcome.alertOnly
            || scheduled || goal || pluginReminder || isSubagent
            || ![...carried.inputs, ...inputs].every(m => m.source?.kind === 'user' && !isLocalCollaboration(m.source))
            || !canRetryHere() || chat.authEpoch !== owner.authEpoch) throw generationFailed(retried, touched, progress.toolSummary());
          retried = true;
          retryEpoch = owner.authEpoch;
          finished = false;
          await closeChat(chat, true, 'transport-retry');
          acpSignal.throwIfAborted();
          if (retryEpoch !== owner.authEpoch || !canRetryHere()) throw generationFailed(false, false);
          yield* progress.close();
          progress = createProgress(progress.nextIndex, ++phase);
          answer = ''; outcome = undefined; exposedBinding = undefined;
        }
        const reset = agyQuotaReset(answer, outcome?.stopReason);
        if (reset) throw quotaExhausted(reset, progress.toolSummary());
        if (!progress.hasAnswer) {
          const receipt = progress.receipt();
          if (!receipt) throw new LlmError('Google Antigravity 没有返回正文。', 'AGY_EMPTY_RESPONSE');
          yield* progress.push({ kind: 'text', value: receipt });
        }
        yield* progress.close();
        await checkpoint(chat, start, step, turn, signal);
        const { usage, replayState, diagnostic } = agyUsageEnvelope(outcome?.usage, outcome?.contextUsage, { maxDirectPromptTokens: DSH_CONTEXT_BUDGET });
        if (usage) yield { type: 'usage', usage };
        emitAgyDiagnostic(logger, {
          event: 'turn', corr: chat.corr, origin: chat.isSubagent ? 'subagent' : 'main',
          purpose: 'chat', turn, step, model: request.model,
          openMode, freshReason, resumeFallback, changedFields, idleMs: turnIdleMs,
          compactionChanged, outcome: outcome?.stopReason ?? 'stop',
          ...diagnostic,
        });
        yield { type: 'finish', reason: { kind: outcome?.stopReason === 'max_tokens' ? 'max-tokens' : 'stop' },
          ...(replayState ? { replayState } : {}) };
      } catch (error) {
        if (signal.aborted) {
          clearUndispatched(id, agent.session.header?.createdAt, turn);
          throw signal.reason;
        }
        if (!steer.signal.aborted) {
          clearUndispatched(id, agent.session.header?.createdAt, turn);
          const cleanup = await closeChat(chat, false, 'turn-error');
          const fault = asLocalError(localErrorCode(cleanup) === ACP.CLOSE_TIMEOUT ? cleanup : error);
          if (!pluginLifetime.signal.aborted && ['AGY_CONNECTION_FAILED', 'AGY_PROCESS_EXIT', 'AGY_PROCESS_IO', 'AGY_TIMEOUT', 'AGY_CLI_START_FAILED', 'AGY_PROTOCOL_ERROR']
            .includes(fault.code) && status === 'ready') {
            const fingerprint = await observeRecovery();
            if (status === 'ready' && !pluginLifetime.signal.aborted) refresh(undefined, { fault, fingerprint });
          } else if (fault.code === 'AGY_LOGIN_REQUIRED' && status !== 'signed-out' && !pluginLifetime.signal.aborted) {
            refresh(undefined, { emptyStatus: 'signed-out', fault });
          }
          throw fault;
        }
        // Finish the native DSH step normally so it can claim nextStep. An
        // abort finish would discard the running step instead of advancing it.
        try { await settleSteer(); }
        catch (error) {
          clearUndispatched(id, agent.session.header?.createdAt, turn);
          if (signal.aborted) throw signal.reason;
          throw asLocalError(error);
        }
        if (!dispatched && inputs.some(isCarryableSubmission)) {
          recordUndispatched(id, turn, agent.session.header.createdAt, step);
        }
        yield* progress.close();
        yield { type: 'finish', reason: { kind: 'stop' } };
      } finally {
        stopSteer();
        try {
          let retirementError;
          if (syncing && !syncing.sealed) await retireBackground(chat).catch(error => { retirementError = error; });
          if (!syncing && (signal.aborted || steer.signal.aborted)) {
            chat.armed = false;
            if (chat.bg) await retireBackground(chat).catch(error => { retirementError = error; });
          }
          if (chat.foregroundPermission === foregroundPermission) chat.foregroundPermission = undefined;
          if (!chat.armed && !chat.foregroundPermission) chat.activeAccess = undefined;
          signal.removeEventListener('abort', cancelDrain);
          acpSignal.removeEventListener('abort', stopWaiting);
          if (task && !finished && !steer.signal.aborted) cancellation.abort();
          await task;
          const stopped = signal.aborted;
          cancellation.abort();
          chat.bridge?.setTurn(undefined);
          if (stopped && chat.provisional) confirmCheckpoint(chat, { turn });
          if (chat.state === 'claiming') {
            await closeChat(chat, false, chat.claimingInvalidated ? 'claiming-invalidated' : 'claim-aborted');
            if (chats.get(chat.id) === chat) chats.delete(chat.id);
            chat.state = 'closing';
            chat.agent = undefined;
            chat.sessionRef = undefined;
            chat.claimingAgent = undefined;
            chat.claimingSession = undefined;
            chat.claimingInvalidated = false;
          } else if (chat.session && chat.authEpoch !== owner.authEpoch) {
            await closeChat(chat, false, 'auth-epoch-changed');
          } else if (exposedBinding && (stopped || failure || chat.binding === exposedBinding)) {
            // The dispatch path already persisted uncertainty.
            chat.binding = { ...chat.binding, invalid: true };
            await closeChat(chat, false, stopped ? 'turn-aborted' : 'turn-unconfirmed');
          } else if (!chat.session?.options && !chat.bg) await closeChat(chat, false, 'options-missing');
          if (retirementError) throw asLocalError(retirementError);
        } finally {
          if (chat.draining || pluginLifetime.signal.aborted) {
            const cleanup = await closeChat(chat, false, 'plugin-unload');
            if (cleanup) reportCloseFailure(cleanup);
          }
          chat.running = chat.promptStarted = chat.steering = false;
          chat.runningScheduled = chat.runningGoal = chat.runningPluginReminder = undefined;
          chat.cancel = chat.settled = undefined;
          chat.lastActivityAt = Date.now();
          settled.resolve();
          if (pluginLifetime.signal.aborted) finishRetired(chat);
          else armIdleRetirement(chat);
        }
      }
    }
  }

  ctx.effect(() => ctx.llm.registerAdapter([GOOGLE], new LocalGoogle()));
  function disposeChatEntry(chat, reason = 'disposed') {
    if (!chat) return Promise.resolve();
    clearChatTimers(chat);
    chat.cancel?.();
    if (chat.running) {
      chat.session?.terminate?.();
      // The stream owns the last checkpoint write; do not release its lease first.
      return chat.settled.then(() => disposeChatEntry(chat, reason));
    }
    if (chat.provisional) confirmCheckpoint(chat, { turn: chat.provisional.turn });
    return evictChat(chat, reason);
  }
  function handleDisposed(subject) {
    if (!subject?.id) return;
    clearUndispatched(subject.id, subjectCreatedAt(subject));
    evictParkedSubtree(subject.id, 'ancestor-disposed');
    const chat = chats.get(subject.id);
    if (!chat) return;
    if (chat.state === 'pendingPark') {
      if (chat.disposingSubjects?.has(subject)) return;
      return evictChat(chat, 'disposed-while-pending-park');
    }
    if (chat.state === 'parked') {
      if (chat.disposingSubjects?.has(subject)) return;
      return evictChat(chat, 'disposed-while-parked');
    }
    if (chat.state === 'claiming') {
      if (chat.claimingAgent !== subject && chat.claimingSession !== subject && chat.agent !== subject && chat.sessionRef !== subject) return;
      return disposeChatEntry(chat, 'disposed-while-claiming');
    }
    if (chat.agent !== subject && chat.sessionRef !== subject) return;
    if (canEnterPendingPark(chat)) {
      enterPendingPark(chat);
      return;
    }
    return disposeChatEntry(chat, 'disposed');
  }

  function finishRetired(chat) {
    if (chat.running || !pluginLifetime.signal.aborted || chat.provisional) return;
    clearChatTimers(chat);
    if (chats.get(chat.id) === chat) chats.delete(chat.id);
    chat.state = 'closing';
    chat.agent = undefined;
    chat.sessionRef = undefined;
    chat.claimingAgent = undefined;
    chat.claimingSession = undefined;
    chat.disposingSubjects = undefined;
    chat.parkedAt = undefined;
    void closeChat(chat, false, 'plugin-unload').then(error => { if (error) reportCloseFailure(error); });
    finishRuntimeIfIdle();
  }

  function finishRuntimeIfIdle() {
    if (!shutdown && !chats.size) void finishRuntime().catch(reportCloseFailure);
  }

  function finishRuntime() {
    return disposal ??= (async () => {
      try {
        await Promise.allSettled([stopping, authInFlight, loading, ...closingChats, ...checkpointWrites]);
        await runtime.dispose(owner.retain);
      } finally {
        released = true;
        owner.remove(generation);
        for (const off of rootListeners) off();
        authorize.dispose?.();
        activeSubagentRuns.clear();
        endedSubagentRuns.clear();
        chats.clear();
      }
    })();
  }

  function stopPlugin() {
    if (pluginLifetime.signal.aborted) return stopping;
    pluginLifetime.abort(new LlmError('Google Antigravity adapter unloaded.', 'ABORTED'));
    stopRecovery();
    clearQuota();
    return stopping = Promise.allSettled([runtime.stopGarbage?.()]);
  }

  function terminate() {
    stopPlugin();
    for (const chat of chats.values()) {
      clearChatTimers(chat);
      chat.cancel?.();
    }
    runtime.terminate?.(); // Synchronously signal each owned child, including during process 'exit'.
  }

  function hardShutdown() {
    if (released || shutdown) return shutdown;
    terminate();
    return shutdown = (async () => {
      // The caller already fenced the wire. Finish the checkpoint before
      // releasing any binding lease, even on a shutdown in mid-output.
      await Promise.allSettled([...chats.values()].map(chat => disposeChatEntry(chat, 'shutdown')));
      await finishRuntime();
    })();
  }

  function reportCloseFailure(error) { logger?.warn('Antigravity runtime cleanup failed.', error); }

  owner.add(generation);
  if (root.fiber) {
    rootListeners.push(
      root.on('session/disposed', session => { void handleDisposed(session); }, { global: true }),
      root.on('agent/disposed', ({ agent }) => { void handleDisposed(agent); }, { global: true }),
    );
  }
  rootListeners.push(
    root.on('subagent/start', ({ id, runId, parentSessionId, local } = {}) => {
      if (local === true && typeof id === 'string' && typeof runId === 'string') {
        activeSubagentRuns.set(id, { runId, parentSessionId, local: true });
        const chat = chats.get(id);
        if (chat && chat.state === 'attached' && !chat.running && !chat.runId) chat.runId = runId;
      }
    }, { global: true }),
    root.on('subagent/end', ({ id, runId, local, stopReason } = {}) => {
      if (typeof id === 'string' && typeof runId === 'string') {
        if (activeSubagentRuns.get(id)?.runId === runId) activeSubagentRuns.delete(id);
        const chat = chats.get(id);
        if (chat && chat.state === 'pendingPark' && chat.runId === runId) {
          if (local === true && stopReason === 'completed') {
            promoteToParked(chat);
          } else {
            void evictChat(chat, `park-rejected-${stopReason ?? 'unknown'}`);
          }
        } else if (chat && chat.state === 'parked') {
          if (chat.runId !== runId || stopReason !== 'completed') {
            void evictChat(chat, `subagent-end-${stopReason ?? 'unknown'}`);
          }
        } else if (chat && chat.state === 'attached' && chat.runId === runId) {
          pruneEndedSubagentRuns();
          endedSubagentRuns.set(runId, { id, local: local === true, stopReason, at: Date.now() });
        }
      }
    }, { global: true }),
    root.on('workspace/session-archived', ({ sessionId } = {}) => {
      if (!sessionId) return;
      // Runs inside workspaceRegistry's parallel write queue: synchronously
      // detach & revoke authority, then close asynchronously without blocking.
      evictParkedSubtree(sessionId, 'ancestor-archived');
      const chat = chats.get(sessionId);
      if (chat?.state === 'claiming') {
        chat.claimingInvalidated = true;
        void disposeChatEntry(chat, 'session-archived');
      } else if (chat && !chat.running) {
        void evictChat(chat, 'session-archived');
      }
    }, { global: true }),
    root.on('workspace/session-stop', ({ sessionId } = {}) => {
      if (!sessionId) return;
      evictParkedSubtree(sessionId, 'ancestor-stop');
      const chat = chats.get(sessionId);
      if (chat?.state === 'claiming') {
        chat.claimingInvalidated = true;
        void disposeChatEntry(chat, 'session-stop');
      } else if (chat && (chat.state === 'pendingPark' || chat.state === 'parked')) {
        void evictChat(chat, 'session-stop');
      }
    }, { global: true }),
  );
  function armIdleRetirement(chat) {
    clearTimeout(chat.idleTimer);
    chat.idleTimer = undefined;
    if (!chat.session || chat.bg || chat.running || pluginLifetime.signal.aborted) return;
    if (chat.state !== 'attached' && chat.state !== 'parked') return;
    const current = chat.session;
    const delayMs = chat.isSubagent ? ACP_SUBAGENT_IDLE_MS : ACP_MAIN_IDLE_MS;
    chat.idleTimer = detached(() => setTimeout(() => {
      if (chat.session !== current || chat.running || chat.bg) return;
      if (chat.state === 'parked') void evictChat(chat, 'idle-timeout-parked');
      else if (chat.state === 'attached') abandon(chat, 'idle-timeout');
    }, delayMs).unref());
  }
  function abandon(chat, reason = 'abandon') {
    void retireBackground(chat, reason).catch(() => ctx.logger.warn('Antigravity background process did not close cleanly.'));
  }
  ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    const chat = chats.get(agent.id);
    if (chat?.bg?.token === message.id && !chat.bg.claimed) abandon(chat, 'inbox-discarded');
  }, { global: true });
  ctx.on('agent/status', ({ agent, status }) => {
    const chat = chats.get(agent.id), bg = chat?.bg;
    if (status !== 'idle' || chat?.agent !== agent || !bg || bg.claimed) return;
    queueMicrotask(() => {
      // A failed/rejected preceding step may leave next-turn work undrained.
      if (agent.status === 'idle' && chat.bg === bg && !bg.claimed) abandon(chat, 'idle-undrained');
    });
  }, { global: true });
  rootListeners.push(root.on('session/event', (session, event) => {
    if (event.type === 'turn/end') clearUndispatched(session.id, session.header?.createdAt, event.data.turn);
    else if (event.type === 'model/selection' && event.data?.provider !== GOOGLE) clearUndispatched(session.id, session.header?.createdAt);
    const chat = chats.get(session.id);
    if (event.type === 'turn/end' && chat?.agent?.session === session) {
      const rolledBack = confirmCheckpoint(chat, event.data);
      const okReason = ['completed', 'max-tokens'].includes(event.data.reason?.kind);
      chat.lastTurnCompleted = Boolean(!rolledBack && okReason && event.data.turn === chat.lastAttemptedTurn);
      if (pluginLifetime.signal.aborted) finishRetired(chat);
      else if (rolledBack) abandon(chat, 'turn-rollback');
    }
  }, { global: true }), root.on('agent/status', ({ agent, status }) => {
    const chat = chats.get(agent.id);
    if (status !== 'idle' || chat?.agent !== agent || !chat.provisional) return;
    // The native driver also becomes idle when appending turn/end throws.
    confirmCheckpoint(chat, { turn: chat.provisional.turn });
    chat.lastTurnCompleted = false;
    if (pluginLifetime.signal.aborted) finishRetired(chat);
    else abandon(chat, 'idle-unconfirmed');
  }, { global: true }));
  ctx.on('session/event', (session, event) => {
    const chat = chats.get(session.id);
    if (!chat || chat.state !== 'attached' || chat.agent?.session !== session) return;
    if (event.type === 'model/selection' && chat.armed
      && (event.data.provider !== GOOGLE || event.data.model !== chat.armedModel)) {
      chat.armed = false;
      if (!chat.foregroundPermission) chat.activeAccess = undefined;
      if (chat.bg || chat.activeTools?.size) abandon(chat, 'model-changed');
    } else if (['working-directory/change', 'workspace-root/change'].includes(event.type) && !event.data.host && chat.running && !chat.bg && chat.policy) {
      // DSH's working_directory tool may change cwd mid-prompt. Do not cut
      // off its MCP reply. The old lease stops accepting calls via samePolicy;
      // no detached work can wake from this process, and the next prompt reopens.
      chat.armed = false;
      chat.dirtyRoute = true;
    } else if ((chat.running || chat.armed) && ['sandbox/mode', 'approval/policy', 'permission/preset', 'working-directory/change', 'workspace-root/change'].includes(event.type)) {
      if (event.type === 'workspace-root/change' && !chat.running && !chat.bg && !(chat.activeTools?.size > 0) && chat.mode === 'full') {
        const current = executionPolicy(chat.agent, ctx);
        if (current.mode === 'full' && typeof current.cwd === 'string' && isLocalAgyPath(current.cwd)
          && typeof chat.cwd === 'string' && sameAgyPath(current.cwd, chat.cwd)) return;
      }
      const epoch = chat.epoch;
      queueMicrotask(() => {
        if (chat.epoch === epoch && (chat.running || chat.armed) && chat.policy && !chat.policy()) abandon(chat, 'policy-change');
      });
    } else if (event.type === 'turn/end' && chat.bg && !chat.bg.claimed
      && !chat.agent.inbox.nextTurn.some(message => message.id === chat.bg.token)) {
      // Stop/pre-step rejection can occur after the inbox claim but before stream().
      abandon(chat, 'wave-unclaimed');
    }
  }, { global: true });
  ctx.effect(() => {
    const collect = () => runtime.collectGarbage?.(() => ({
      sessionQuery: ctx.get('sessionQuery'), sessionPersistence: ctx.get('sessionPersistence'),
      sessions: ctx.get('sessions'), schedule: ctx.get('schedule'), storageDomain: ctx.get('storageDomain'),
      workspaceRegistry: ctx.get('workspaceRegistry'),
    }));
    const startup = setTimeout(collect, GC_START_DELAY_MS).unref();
    const recurring = setInterval(collect, GC_INTERVAL_MS).unref();
    return () => { clearTimeout(startup); clearInterval(recurring); };
  }, 'Antigravity storage GC');
  ctx.effect(() => () => {
    if (shutdown) return;
    if (!root.fiber || root.fiber.state === CORDIS_UNLOADING || !ctx.get('agents') || !ctx.get('tools')) return hardShutdown();
    authorize.drain?.((agent, turn) => {
      const chat = chats.get(agent.id);
      return chat?.agent === agent && chat.draining && chat.provisional?.turn === turn;
    });
    stopPlugin();
    for (const chat of [...chats.values()]) {
      clearChatTimers(chat);
      chat.armed = false;
      chat.draining = true;
      if (chat.running && (chat.promptStarted || chat.steering)) {
        discardBackground(chat);
      } else {
        // Before the pipe accepts a prompt, ending the attempt is safe. Fence
        // it before removing the background wave that would block this write.
        chat.cancel?.(pluginLifetime.signal.reason);
        chat.bridge?.setTurn(undefined);
        discardBackground(chat);
        if (!chat.running || !chat.promptStarted && chat.session) {
          if (chat.running || chat.provisional) void closeChat(chat, false, 'plugin-unload').then(error => { if (error) reportCloseFailure(error); });
          else finishRetired(chat);
        }
      }
    }
    // The Host joins reclamation. This fiber must release the adapter now.
    finishRuntimeIfIdle();
  }, 'Google subscription ACP');
  return { inspect, login, logout, fetchQuota, refreshQuotaInBackground, matchesBackground, matchesScheduledBackground,
    peekQuota: now => peekGoogleQuota(quotaCache, now),
    peekHealth: () => pluginLifetime.signal.aborted ? { status: 'closed' } : authBusy() ? { status: 'auth-changing' }
      : ({ status, errorCode: catalogError?.code, ...(quotaFailed ? { quotaFailed } : {}) }),
    peekRemoteQuota: now => remoteGoogleQuotaView(remoteQuota, Boolean(quotaFlight), remoteQuotaFailed, now),
    publicRoutes: () => catalog?.map(row => row.id) ?? [],
    stopAutomation(kind) {
      for (const { chats, retire } of owner.generations) for (const chat of chats.values()) if (kind === true
        ? (chat.running ? chat.runningScheduled : chat.armed && chat.armedScheduled)
        : kind === 'goal' ? chat.runningGoal
          : kind === 'plugin-reminder' && (chat.running ? chat.runningPluginReminder : chat.armed && chat.armedPluginReminder)) {
        chat.cancel?.(new LlmError('Antigravity 自动续跑已关闭。', 'AGY_CHAT_ONLY'));
        if (chat.running) chat.session?.terminate?.();
        else retire(chat);
      }
    },
  };
}
