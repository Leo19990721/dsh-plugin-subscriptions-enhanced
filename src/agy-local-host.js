import { AsyncLocalStorage } from 'node:async_hooks';
import { stat } from 'node:fs/promises';
import { agyReadOnlyRef, isAgyReadOnlyRefPath, matchesAgyReadOnlyRef, withinAgyWritableRoots } from './agy-local-storage.js';
import { LlmAdapter, LlmError, createUserMessage, resolveRetryPolicy, isAgentLoopRequest } from '@deepseek-ai/dsh-llm';
import { backgroundSummary, currentGoalContext, isBackgroundNotice, prepareLocalHistory, localPrompt, localSubmissions,
  previousLocalAttachments, readCurrentGoal, verifyLocalAttachment } from './agy-local-context.js';
import { backgroundEvent, backgroundWave, trackAgyTool } from './agy-local-background.js';
import { agyMcpDeclarations, agyMcpTerminalTools, agyMcpTools, openAgyMcp } from './agy-local-mcp.js';
import { isAgyClaudeModel, isLocalAgyModel } from './agy-identity.js';
import { normalizeGoogleQuota, peekGoogleQuota } from './subscription-quota.js';
import { redactRemoteGoogleQuota, remoteGoogleQuotaView } from './remote-quota-host.js';
import { resolveAgyPresetPersona } from './agy-local-persona.js';
import { agyProgress, agyUsage } from './agy-local-progress.js';
import { AGY_TOOL_RECORD, rememberAgyTool } from './agy-local-tool-data.js';
import { AgyAcpError, AgyAcpErrorCode as ACP } from './agy-acp-client.js';
import { createLocalAgy } from './agy-local-runtime.js';
import { isLocalAgyPath, sameAgyPath } from './agy-launch.js';
import { WRITING_PRESET } from './writing-policy.js';

export const GOOGLE = 'antigravity';
const NO_RETRY = resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'Google subscription');
// DSH-side budget; the ACP model selector does not advertise context windows.
const DSH_CONTEXT_BUDGET = 1_000_000;
const CATALOG_RETRY_MS = 5_000;
const RECOVERY_CHECK_MS = 3_000;
const ACP_IDLE_MS = 10 * 60_000;
const GC_START_DELAY_MS = 30_000;
const GC_INTERVAL_MS = 60 * 60_000;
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
const modelRow = (id, name, images, reasoning) => ({ provider: GOOGLE, id, name, inputModalities: images ? ['text', 'image'] : ['text'],
  context: { contextWindow: DSH_CONTEXT_BUDGET }, ...(reasoning ? { reasoning } : {}) });
const modelRows = (options, images, reasoning) => options?.model.options.filter(({ value }) => isLocalAgyModel(value))
  .map(({ value, name }) => modelRow(value, name, images, reasoning.has(value) ? reasoning.get(value) : fallbackReasoning(value))) ?? [];
const chooseOfficialModel = () => new LlmError('请选择 Google Antigravity 官方目录中的模型。', 'AGY_MODEL_UNAVAILABLE');

async function prepareLocalModel(session, { model, reasoningEffort }, signal) {
  if (reasoningEffort !== undefined && session.options?.model.currentValue !== model) {
    // The previous model's levels do not describe the newly selected model.
    await session.prepare({ model }, signal);
  }
  const liveEfforts = reasoningOf(session.options?.thoughtLevel)?.efforts;
  await session.prepare({ model, reasoningEffort: compatibleEffort(reasoningEffort, liveEfforts) }, signal);
}
const composedPreset = (ctx, agent) => ctx.get('agentPresets')?.composedPreset(agent.ctx);
const canLoadFallback = error => ['history-unavailable', 'history-too-large', 'RPC_ERROR', 'invalid-session',
  'config-unconfirmed', 'catalog-unavailable'].includes(error?.code);
const cancelledPermission = { outcome: { outcome: 'cancelled' } };
const localErrorCode = error => error?.cause instanceof AgyAcpError ? error.cause.code : error?.code;

function asLocalError(error) {
  if (error instanceof LlmError) return error;
  const code = localErrorCode(error);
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
  return { mode, approval, approvalPolicy: policy, workspaceRoot: sandbox?.workspaceRoot, additionalWritableRoots: [...(sandbox?.additionalWritableRoots ?? [])], cwd: (agent.ctx.get('workingDirectory')
    ?? ctx.get('workingDirectory'))?.get(agent.session) ?? agent.session.header.cwd ?? sandbox?.workspaceRoot };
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
  if (restricted && toolCall.kind === 'other') {
    return selected(await bridge?.permitsAcpTool(toolCall, signal) && samePolicy() ? allow ?? deny : deny);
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

/** Install an ordinary DSH adapter; it owns the ACP process, not the chat surface. */
export function mountLocalGoogle(ctx, config = {}, runtime = createLocalAgy(config, { logger: ctx.logger }), authorize = () => true) {
  const lifetime = new AbortController();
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
  const allowedMcp = config.mcp;
  let catalog, catalogError, images = false, loading, authInFlight, quotaFlight, quotaCache;
  let remoteQuota, remoteQuotaFailed = false;
  let status = 'unchecked';
  let failedAt = -Infinity, failedProxyFingerprint, observation, recoveryTimer;

  function stopRecovery() {
    clearTimeout(recoveryTimer);
    recoveryTimer = undefined;
  }

  const proxyChanged = fingerprint => fingerprint !== undefined && fingerprint !== failedProxyFingerprint;

  function watchRecovery() {
    if (!runtime.recoveryFingerprint || recoveryTimer || loading || status !== 'unavailable' || lifetime.signal.aborted) return;
    recoveryTimer = setTimeout(async () => {
      recoveryTimer = undefined;
      try {
        const fingerprint = await observeRecovery();
        if (!loading && status === 'unavailable' && !lifetime.signal.aborted && proxyChanged(fingerprint)) {
          await probeCatalog(true, fingerprint);
        }
      } finally { watchRecovery(); }
    }, RECOVERY_CHECK_MS).unref();
  }

  function observeRecovery() {
    observation ??= Promise.resolve().then(() => runtime.recoveryFingerprint?.(lifetime.signal)).catch(() => {
      if (!lifetime.signal.aborted) ctx.logger.warn('Could not read the Antigravity local network state.');
    }).finally(() => { observation = undefined; });
    return observation;
  }

  function refresh(options, { imageSupport = false, notify = true, reasoning = new Map(), emptyStatus = 'unavailable', fault, fingerprint } = {}) {
    const next = modelRows(options, imageSupport, reasoning);
    const nextStatus = next.length ? 'ready' : emptyStatus;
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
      failedAt = Date.now();
      failedProxyFingerprint = fingerprint;
      watchRecovery();
    } else {
      failedAt = -Infinity;
      failedProxyFingerprint = undefined;
      stopRecovery();
    }
    if (notify && changed && !lifetime.signal.aborted) ctx.emit('llm/models-updated', GOOGLE);
  }

  function probeCatalog(force, fingerprint) {
    if (loading || lifetime.signal.aborted) return loading;
    stopRecovery();
    const notify = force || status !== 'unchecked';
    return loading = (async () => {
      let session;
      // Remember what was in use at the start: changes while ACP is opening
      // must still be detectable if that attempt fails.
      fingerprint ??= await observeRecovery();
      if (lifetime.signal.aborted) return;
      try {
        session = await runtime.open(lifetime.signal);
        const initial = session.options;
        const reasoning = new Map([[initial.model.currentValue, reasoningOf(initial.thoughtLevel)]]);
        const probe = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]);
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
        if (!lifetime.signal.aborted) refresh(initial, {
          imageSupport: session.capabilities?.promptCapabilities?.image === true, notify, reasoning, fingerprint,
        });
      } catch (error) {
        if (!lifetime.signal.aborted) {
          const fault = asLocalError(error);
          const emptyStatus = fault.code === 'AGY_LOGIN_REQUIRED' ? 'signed-out' : fault.code === 'AGY_CLI_UNAVAILABLE' ? 'missing-cli' : 'unavailable';
          refresh(undefined, { notify, emptyStatus, fault, fingerprint });
        }
      } finally { await session?.close().catch(() => {}); }
    })().finally(() => { loading = undefined; watchRecovery(); });
  }

  async function inspect(force = false, forSend = false) {
    const pending = loading;
    if (pending) await pending;
    if (!loading && !lifetime.signal.aborted) {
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

  function sameOwner(chat) {
    const agent = chat.agent;
    const selected = agent.model?.current?.();
    return !lifetime.signal.aborted && chats.get(agent.id) === chat && ctx.agents.get(agent.id) === agent
      && selected?.provider === GOOGLE && selected.model === chat.armedModel;
  }
  function matchesBackground(agent, message) {
    const chat = chats.get(agent.id), bg = chat?.bg;
    return Boolean(bg && !bg.claimed && chat.agent === agent && sameOwner(chat) && bg.token === message.id && isBackgroundNotice(message));
  }
  function matchesScheduledBackground(agent, message) {
    return matchesBackground(agent, message) && chats.get(agent.id)?.armedScheduled === true;
  }
  function ensureBackgroundWave(chat, epoch, event) {
    if (chat.epoch !== epoch || !chat.armed || !chat.session?.options) return;
    if (!sameOwner(chat) || !chat.policy?.()) { abandon(chat); return; }
    if (authorize.mayWake && !authorize.mayWake(chat.agent)) {
      if (chat.bg) abandon(chat);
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
        onRetire() { if (chat.epoch === epoch && (!chat.bg || chat.bg === bg)) abandon(chat); },
      });
      bg.permissionCount(epoch.approvals);
      chat.bridge?.beginWave(bg);
      if (event) bg.push(event);
      if (chat.bg !== bg || bg.sealed) return;
      try { chat.agent.followup(message); }
      catch { abandon(chat); return; }
    } else if (event) bg.push(event);
    return chat.bg === bg && !bg.sealed ? bg : undefined;
  }
  async function closeChat(chat, confirm = false) {
    clearTimeout(chat.idleTimer);
    const { session, bridge, bg } = chat;
    chat.epoch = chat.bg = chat.policy = chat.activeTools = chat.toolCards = chat.refs = chat.armedModel = undefined;
    chat.foregroundPermission = chat.armedScheduled = chat.armedPluginReminder = undefined;
    chat.armed = false;
    bg?.dispose();
    chat.session = chat.bridge = undefined;
    bridge?.setTurn(undefined);
    // Session rejects a nested durable append while publishing model/selection.
    // Revoke authority now; splice only our UUID after that publication returns.
    if (bg && !bg.claimed) queueMicrotask(() => {
      try { chat.agent.inbox.remove(bg.token); } catch { /* disposed inbox */ }
    });
    const [closed] = await Promise.allSettled([session?.close(), bridge?.close()]);
    if (closed.status === 'rejected') {
      if (confirm) throw closed.reason;
      return closed.reason;
    }
  }

  // There is no cancel acknowledgement for an unsolicited generation. Queue
  // session/cancel then reap the process before a new prompt can use the ID.
  function retireBackground(chat) {
    if (chat.retiring) return chat.retiring;
    const session = chat.session;
    chat.armed = false;
    const cancelled = Promise.resolve(session?.cancelBackground?.()).catch(() => {});
    const closed = closeChat(chat, true);
    chat.retiring = Promise.all([cancelled, closed]).finally(() => { chat.retiring = undefined; });
    return chat.retiring;
  }

  async function checkpoint(chat, start, step, turn, signal) {
    signal.throwIfAborted();
    const previous = chat.binding;
    const next = { ...previous, throughTurn: turn, throughStep: step };
    if (next.officialId && runtime.writeBinding) {
      try { await runtime.writeBinding(chat.agent.id, next, signal); }
      catch { if (!signal.aborted) ctx.logger.warn('Could not update the Antigravity conversation checkpoint.'); }
      if (signal.aborted) await runtime.writeBinding(chat.agent.id, { ...previous, invalid: true });
    }
    signal.throwIfAborted();
    if (chat.provisional?.turn !== turn) chat.provisional = { turn, previous, start: chat.completed };
    chat.binding = next; chat.completed = start;
  }

  function confirmCheckpoint(chat, end) {
    const saved = chat.provisional;
    if (saved?.turn !== end.turn) return;
    chat.provisional = undefined;
    if (['completed', 'max-tokens'].includes(end.reason?.kind)) return;
    // The official session can retain an interrupted prompt; don't resume it.
    const invalid = chat.binding = { ...saved.previous, invalid: true };
    chat.completed = saved.start;
    if (invalid.officialId && runtime.writeBinding) chat.rollback = runtime.writeBinding(chat.agent.id, invalid).catch(() => {
      ctx.logger.warn('Could not restore the last completed Antigravity checkpoint.');
    });
  }

  async function login(requestSignal) {
    if (authInFlight) throw new LlmError('Google 登录或退出操作正在进行中，请稍候。', 'AGY_AUTH_BUSY');
    if (typeof runtime.authenticate !== 'function') throw new LlmError('当前环境不支持在 DSH 内发起 Google 登录。', 'AGY_AUTH_UNSUPPORTED');
    const signal = requestSignal ? AbortSignal.any([requestSignal, lifetime.signal]) : lifetime.signal;
    authInFlight = (async () => {
      clearQuota();
      await runtime.authenticate(signal);
      return inspect(true);
    })().finally(() => { authInFlight = undefined; });
    try { return await authInFlight; }
    catch (error) {
      if (signal.aborted) throw new LlmError('已取消 Google 登录。', 'AGY_AUTH_CANCELLED');
      throw asLocalError(error);
    }
  }

  async function logout(requestSignal) {
    if (authInFlight) throw new LlmError('Google 登录或退出操作正在进行中，请稍候。', 'AGY_AUTH_BUSY');
    if ([...chats.values()].some(chat => chat.running || chat.bg || chat.retiring)) {
      throw new LlmError('当前有正在进行的 Antigravity 对话，请等本轮回复完成后再退出登录。', 'AGY_BUSY');
    }
    if (typeof runtime.logout !== 'function') throw new LlmError('当前环境不支持在 DSH 内退出 Google 登录。', 'AGY_AUTH_UNSUPPORTED');
    const signal = requestSignal ? AbortSignal.any([requestSignal, lifetime.signal]) : lifetime.signal;
    authInFlight = (async () => {
      await Promise.allSettled([...chats.values()].map(closeChat));
      chats.clear();
      clearQuota();
      await runtime.logout(signal);
      return inspect(true);
    })().finally(() => { authInFlight = undefined; });
    try { return await authInFlight; }
    catch (error) {
      if (signal.aborted) throw new LlmError('已取消退出登录。', 'AGY_AUTH_CANCELLED');
      throw asLocalError(error);
    }
  }

  function clearQuota() {
    quotaCache = remoteQuota = undefined;
    remoteQuotaFailed = false;
    quotaFlight?.controller.abort();
    quotaFlight = undefined;
  }

  function startQuotaFlight() {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, lifetime.signal]);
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
        if (sample) quotaCache = { sample, failed: false };
        else if (quotaCache) quotaCache.failed = true;
        const remote = redactRemoteGoogleQuota(quota);
        if (remote) remoteQuota = remote;
        remoteQuotaFailed = !remote;
      }
      complete((resolve, reject) => signal.aborted ? reject(signal.reason) : resolve(quota));
    }, error => {
      if (quotaFlight === flight && !signal.aborted) {
        if (quotaCache) quotaCache.failed = true;
        remoteQuotaFailed = true;
      }
      complete((_, reject) => reject(error));
    });
    return flight;
  }

  async function fetchQuota(requestSignal) {
    const signal = requestSignal ? AbortSignal.any([requestSignal, lifetime.signal]) : lifetime.signal;
    try {
      signal.throwIfAborted();
      if (authInFlight) throw new Error('Authentication changing');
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
    async listModels() { await inspect(); return catalog ?? []; }
    async resolveModel(provider, id) {
      if (provider !== GOOGLE || !isLocalAgyModel(id)) throw chooseOfficialModel();
      await inspect();
      return catalog?.find(model => model.id === id) ?? modelRow(id, id, images, fallbackReasoning(id));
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
      if (request.provider !== GOOGLE || !isLocalAgyModel(request.model)) throw chooseOfficialModel();
      const id = request.sessionId;
      const agent = id && ctx.agents.get(id);
      if (['compaction', 'session-title'].includes(request.purpose)) {
        if (!id || (!agent && !ctx.get('sessions')?.get(id)) || (agent && authorize.blocksAuxiliary?.(agent))) {
          throw new LlmError('Google 订阅只用于当前 DSH 会话。', 'AGY_CHAT_ONLY');
        }
        const lease = agent && authorize.auxiliarySignal?.(agent);
        const signal = AbortSignal.any([lifetime.signal, ...[request.signal, lease].filter(Boolean)]);
        signal.throwIfAborted();
        await inspect(false, true);
        if (status !== 'ready' || !catalog?.some(model => model.id === request.model)) {
          throw catalogError ?? asLocalError({ code: status === 'ready' ? 'model-unavailable' : 'connection-failed' });
        }
        const parts = [];
        const sys = typeof request.system === 'string' ? request.system.trim()
          : Array.isArray(request.system) ? request.system.map(b => (typeof b === 'string' ? b : b?.text ?? '')).join('\n').trim() : '';
        if (sys) parts.push(`System instructions:\n${sys}`);
        for (const msg of Array.isArray(request.messages) ? request.messages : []) {
          if (isBackgroundNotice(msg)) continue;
          const body = Array.isArray(msg?.content)
            ? msg.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim()
            : typeof msg?.content === 'string' ? msg.content.trim() : '';
          if (body) parts.push(`[${msg.role ?? 'user'}]\n${body}`);
        }
        const raw = parts.join('\n\n').trim();
        const promptText = raw.length <= 120_000 ? raw : `${raw.slice(0, 58_000)}\n\n[... truncated ...]\n\n${raw.slice(-58_000)}`;
        if (!promptText) throw new LlmError('缺少可用于生成的对话内容。', 'AGY_EMPTY_RESPONSE');
        const session = await runtime.open(signal, { ephemeral: true });
        try {
          await prepareLocalModel(session, request, signal);
          signal.throwIfAborted();
          const chunks = [];
          let pulse = Promise.withResolvers(), finished = false, failure, outcome, answer = '';
          const task = session.runTurn([{ type: 'text', text: promptText }], {
            signal,
            onDelta: delta => { answer += delta; chunks.push(delta); pulse.resolve(); },
          }).then(value => { outcome = value; }, error => { failure = error; }).finally(() => { finished = true; pulse.resolve(); });
          yield { type: 'block-start', index: 0, blockType: 'text' };
          while (!finished || chunks.length) {
            signal.throwIfAborted();
            if (!chunks.length) { await pulse.promise; pulse = Promise.withResolvers(); continue; }
            yield { type: 'text-delta', index: 0, text: chunks.shift() };
          }
          await task;
          if (failure) throw asLocalError(failure);
          yield { type: 'block-end', index: 0, block: { type: 'text', text: answer } };
          const usage = agyUsage(outcome?.usage, outcome?.contextUsage);
          if (usage) yield { type: 'usage', usage };
          yield { type: 'finish', reason: { kind: outcome?.stopReason === 'max_tokens' ? 'max-tokens' : 'stop' } };
          return;
        } finally { await session.close().catch(() => {}); }
      }
      const native = nativeCall.getStore();
      if (!agent || request.purpose || (!isAgentLoopRequest(request) && !(native && native.sessionId === id
        && native.provider === request.provider && native.model === request.model && native.signal === request.signal))) {
        throw new LlmError('Google 订阅只用于经认证的 DSH 会话。', 'AGY_CHAT_ONLY');
      }
      const { openTurnStartSeq: start, lastStepStartSeq: step, lastTurn: turn } = ctx.agents.turnBoundaryOf(agent.session);
      const match = message => matchesBackground(agent, message);
      const messages = start === null || step === null || step < start ? [] : localSubmissions(agent.session, step, match);
      if (!messages.length || !authorize(agent, messages, { step, turn })) {
        throw new LlmError('请从本机发起聊天；Antigravity 子代理只接受该聊天树中的原生消息。', 'AGY_CHAT_ONLY');
      }
      const scheduled = authorize.isScheduled?.(agent) === true;
      const goal = authorize.isGoal?.(agent) === true;
      const chat = chats.get(id) ?? { agent, running: false };
      const inputs = messages.filter(message => !match(message));
      const admittedWave = inputs.length ? undefined : chat.bg;
      const pluginReminder = authorize.isPluginReminder?.(agent) === true || Boolean(admittedWave && chat.armedPluginReminder);
      const enabled = () => (!scheduled || config.scheduleEnabled?.() !== false) && (!goal || config.goalEnabled?.() !== false)
        && (!pluginReminder || config.pluginRemindersEnabled?.() !== false);
      if (chat.running) throw new LlmError('请等本轮 Google 回复完成。', 'AGY_BUSY');
      if (chat.attemptedStep === step) throw new LlmError('这条消息已交给 Antigravity，DSH 不会重复发送。', 'AGY_NO_RESEND');
      clearTimeout(chat.idleTimer);
      chat.running = true;
      chat.runningScheduled = scheduled;
      chat.runningGoal = goal;
      chat.runningPluginReminder = pluginReminder;
      chats.set(id, chat);
      const cancellation = new AbortController();
      chat.cancel = reason => cancellation.abort(reason);
      const signal = AbortSignal.any([cancellation.signal, lifetime.signal, ...(request.signal ? [request.signal] : [])]);
      const steer = new AbortController();
      const turnSignal = AbortSignal.any([signal, steer.signal]);
      const pendingSteer = message => message?.source?.kind === 'user' && typeof message.source.rpcId === 'string'
        && authorize(agent, [message], { step, turn, steer: true }) && agent.inbox.nextStep.includes(message);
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
      let task, finished = false, failure, outcome, syncing, exposedBinding, foregroundPermission;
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
      const stopSteer = agent.ctx.on('agent/inbox/inserted', ({ agent: owner, message }) => {
        if (owner === agent && !finished && pendingSteer(message)) steer.abort();
      });
      if (agent.inbox.nextStep.some(pendingSteer)) steer.abort();
      acpSignal.addEventListener('abort', stopWaiting, { once: true });
      const push = (kind, value) => {
        if (!acpSignal.aborted) { chunks.push({ kind, value, summarized: kind === 'tool' }); pulse.resolve(); }
      };
      async function settleSteer() {
        // A cancel acknowledgement preserves this ACP session. On failure the
        // old child must be reaped before a later DSH step can reopen it.
        await task;
        signal.throwIfAborted();
        if (failure || !chat.session?.options) {
          if (task && chat.binding?.officialId) chat.resumeSteeredId = chat.binding.officialId;
          await closeChat(chat, true);
        }
      }
      try {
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
          const current = () => sameOwner(chat) && (!authorize.mayWake || authorize.mayWake(agent))
            && enabled() && chat.policy?.() && !syncing.sealed && !acpSignal.aborted;
          if (!syncing.sealed && !current()) await retireBackground(chat);
          if (!syncing.sealed && chat.bridge) {
            const control = AbortSignal.any([acpSignal, syncing.signal]);
            chat.bridge.setTurn({ wave: syncing, agent, mode: executionPolicy(agent, ctx).mode, servers: allowedMcp,
              modelSelection: agent.model.current(), allowSubagents: Boolean(agent.ctx.get('subagents') ?? ctx.get('subagents')),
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
          const usage = agyUsage(undefined, syncing.usage);
          if (usage) yield { type: 'usage', usage };
          yield { type: 'finish', reason: { kind: 'stop' } };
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
        const attachments = ctx.get('attachments');
        const restricted = mode === 'workspace-write' || mode === 'read-only';
        const previousAttachments = restricted ? previousLocalAttachments(agent.session, step, attachments) : undefined;
        const archivePath = runtime.historyArchivePath?.(id);
        const archiveRef = archivePath && { path: archivePath };
        const addReadOnlyRef = ref => readOnlyRefs.set(ref.path, ref);
        const readOnlyAccess = async (subject, from, read, signal) => {
          const skill = await chat.session?.skillMirrorAccess?.(subject, from, read);
          if (skill !== undefined) return skill;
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
        const preset = composedPreset(ctx, agent);
        const currentPersona = selectedPreset => resolveAgyPresetPersona(agent.ctx, { provider: GOOGLE, model: request.model })
          ?? (selectedPreset === WRITING_PRESET ? WRITING_PERSONA : undefined);
        const persona = currentPersona(preset);
        if (!isLocalAgyPath(cwd) || !(await stat(cwd).catch(() => undefined))?.isDirectory()) throw Object.assign(new Error('Invalid cwd'), { code: 'workspace-unavailable' });
        const samePolicy = () => {
          const current = executionPolicy(agent, ctx);
          return enabled() && current.mode === mode && current.approvalPolicy === approvalPolicy && current.workspaceRoot === workspaceRoot
            && JSON.stringify(current.additionalWritableRoots) === JSON.stringify(additionalWritableRoots)
            && current.cwd === cwd && composedPreset(ctx, agent) === preset && currentPersona(preset) === persona;
        };
        const blocks = await localPrompt(inputs.flatMap(message => message.content), attachments, turnSignal, { onReadOnlyRef: addReadOnlyRef });
        const toolsService = ctx.get('tools');
        // Native tools keep their own policies; sandbox mode isn't a tool allowlist.
        const subagents = agent.ctx.get('subagents') ?? ctx.get('subagents');
        const useMcp = Boolean(toolsService && (allowedMcp?.length !== 0 || subagents));
        const modelSelection = { provider: GOOGLE, model: request.model, reasoningEffort: request.reasoningEffort };
        let tools = new Map();
        if (useMcp) {
          const toolSet = await toolsService.resolve({ agent, signal: turnSignal, modelSelection });
          try { tools = agyMcpTools(ctx, agent, toolSet, allowedMcp, Boolean(subagents), mode); }
          finally { toolSet.dispose(); }
        }
        let dispatched = false, wireOpen = false, setPromptBusy;
        const lease = new AbortController();
        const mcpTurn = { agent, servers: allowedMcp, modelSelection, allowSubagents: Boolean(subagents), mode,
          signal: AbortSignal.any([acpSignal, lease.signal]),
          onMcpCount: count => setPromptBusy?.(count > 0),
          canCall: () => wireOpen && sameOwner(chat) && samePolicy() };
        const [workspaceFingerprint, proxyFingerprint] = await Promise.all([
          runtime.workspaceFingerprint?.(cwd, turnSignal), runtime.proxyFingerprint?.(turnSignal),
        ]);
        const compaction = agent.session.snapshotEvents().findLast(event => event.type === 'compaction/summary' && event.seq < step)?.seq ?? -1;
        // On-demand calls use the current lease. Reopen when the bridge,
        // cached declarations or restricted-mode instructions must change.
        const terminalTools = mode === 'workspace-write' || mode === 'read-only' ? agyMcpTerminalTools(tools) : undefined;
        const declarations = agyMcpDeclarations(tools, terminalTools);
        const nativeSchedules = tools.has('schedule_create') || tools.has('schedule_edit');
        const routeKey = (workspace, proxy) => JSON.stringify([mode, approvalPolicy, workspaceRoot, additionalWritableRoots,
          preset, persona, workspace, proxy, compaction, useMcp, nativeSchedules, terminalTools, declarations]);
        const createdAt = agent.session.header.createdAt;
        const stored = chat.binding ?? await runtime.readBinding?.(id);
        const binding = stored?.createdAt === createdAt ? stored : undefined;
        const openTurn = chat.completed === start;
        const lastCoveredEnd = binding?.throughStep === undefined ? undefined : agent.session.snapshotEvents(binding.throughStep)
          .find(event => event.type === 'turn/end' && event.data.turn === binding.throughTurn);
        const fresh = binding?.invalid === true || binding && ((binding.compaction ?? -1) !== compaction
          || (binding.throughTurn >= turn && !openTurn)
          || (binding.throughStep !== undefined && !openTurn
            && (!lastCoveredEnd || !['completed', 'max-tokens'].includes(lastCoveredEnd.data.reason?.kind))));
        for (;;) {
          if (chat.bg) yield* preempt(chat.bg);
          if (chat.session && (fresh || !chat.session.options || chat.routeKey !== routeKey(workspaceFingerprint, proxyFingerprint)
            || !sameAgyPath(chat.cwd, cwd))) await closeChat(chat, true);
          if (!chat.session) {
            if (useMcp) {
              const serverName = await runtime.mcpNamespace?.(id, createdAt);
              turnSignal.throwIfAborted();
              chat.bridge = await openAgyMcp(ctx, { waitMs: config.backgroundTiming?.waitMs, declarations, serverName });
            }
            chat.bridge?.setTurn(mcpTurn);
            const open = officialId => {
              const epoch = chat.epoch = { approvals: 0 };
              previousCards = chat.toolCards = new Map();
              const bridge = chat.bridge;
              return runtime.open(turnSignal, { id, cwd, mode, officialId, persona,
                ...(restricted && { async checkFileAccess(paths, read, signal) {
                  const access = chat.refs;
                  const live = () => chat.epoch === epoch && chat.refs === access && samePolicy() && (chat.foregroundPermission
                    || (chat.armed && sameOwner(chat) && (!authorize.mayWake || authorize.mayWake(agent))));
                  return Boolean(access && live() && await permitsAgyPaths(paths, { cwd, workspaceRoot, additionalWritableRoots },
                    access, read, signal) && live());
                } }),
                onBackgroundUpdate(update) {
                  const event = backgroundEvent(update, bridge?.servers[0].name);
                  if (event) ensureBackgroundWave(chat, epoch, event);
                },
                onBackgroundPermission: params => ensureBackgroundWave(chat, epoch)?.permission(params) ?? cancelledPermission,
                onDisconnect() {
                   if (chat.epoch !== epoch) return;
                   chat.armed = false;
                   chat.bg?.finish();
                   if (!chat.running && !chat.bg) abandon(chat);
                 },
                nativeSubagents: tools.has('subagent'), nativeQuestions: tools.has('ask_user_question'),
                nativeSchedules, terminalTools, mcpServers: bridge?.servers,
                async onPermission(params, control) {
                  if (chat.epoch !== epoch || !chat.foregroundPermission) return cancelledPermission;
                  epoch.approvals++;
                  try { return await chat.foregroundPermission(params, control, bridge); }
                  finally {
                    epoch.approvals--;
                    if (chat.epoch === epoch) chat.bg?.permissionCount(epoch.approvals);
                  }
                },
              });
            };
            let throughTurn = 0, throughStep;
            if (!fresh && binding?.officialId && binding.persona === persona && sameAgyPath(binding.cwd, cwd)) {
              try { chat.session = await open(binding.officialId); throughTurn = binding.throughTurn; throughStep = binding.throughStep; }
              catch (error) {
                turnSignal.throwIfAborted();
                if (chat.resumeSteeredId === binding.officialId || !canLoadFallback(error)) throw error;
              }
            }
            chat.session ??= await open();
            chat.resumeSteeredId = undefined;
            chat.cwd = cwd;
            chat.routeKey = routeKey(chat.session.workspaceFingerprint ?? workspaceFingerprint, chat.session.proxyFingerprint ?? proxyFingerprint);
            chat.binding = { createdAt, cwd, officialId: chat.session.id, throughTurn, compaction,
              ...(throughStep === undefined ? {} : { throughStep }), ...(persona ? { persona } : {}) };
            if (chat.session.id) await runtime.writeBinding?.(id, chat.binding);
          } else chat.bridge?.setTurn(mcpTurn);
          const { model } = request;
          await prepareLocalModel(chat.session, request, turnSignal);
          // Read the live projection rather than forwarding DSH's deduped
          // runtime-context transcript or a stale Goal Awareness reminder.
          const goalText = currentGoalContext(readCurrentGoal(ctx, agent), {
            hasUpdateGoal: tools.has('update_goal'), goalEnabled: config.goalEnabled?.() !== false,
          });
          const currentBlocks = goalText ? [...blocks, { type: 'text', text: goalText }] : blocks;
          const contextText = await prepareLocalHistory(agent.session, step, chat.binding.throughTurn, {
            prompt: currentBlocks, throughStep: chat.binding.throughStep, archivePath, signal: turnSignal,
          });
          if (restricted && archivePath) {
            const ref = await agyReadOnlyRef(archivePath);
            if (ref) addReadOnlyRef(ref);
          }
          turnSignal.throwIfAborted();
          if (chat.bg) continue;
          const writeStarted = Promise.withResolvers();
          let collision = false;
          chat.attemptedStep = step;
          // The live request goes first even if agy applies its own text limit.
          const prompt = contextText ? [...currentBlocks, { type: 'text', text: contextText }] : currentBlocks;
          // Persist uncertainty before the CLI can accept the frame. After a
          // crash or Stop, never resume that ID until DSH confirms the turn.
          if (chat.binding.officialId) await runtime.writeBinding?.(id, { ...chat.binding, invalid: true }, turnSignal);
          task = chat.session.runTurn(prompt, { signal: acpSignal, onDelta: value => push('text', value),
            beforeDispatch() {
              collision = Boolean(chat.bg);
              if (!enabled()) throw new LlmError('Antigravity 自动续跑已关闭。', 'AGY_CHAT_ONLY');
              if (collision || !samePolicy()) throw new Error('DSH execution context changed');
            },
            onIdleControl(setBusy) { setPromptBusy = setBusy; },
            onDispatch() {
              writeStarted.resolve();
              exposedBinding = chat.binding;
              dispatched = wireOpen = true;
              chat.armed = !goal; // Only the native goal driver wakes automatic rounds.
              chat.armedScheduled = chat.armed && scheduled;
              chat.armedPluginReminder = chat.armed && pluginReminder;
              chat.armedModel = model;
              chat.activeTools ??= new Set();
              chat.policy = samePolicy; chat.refs = readOnlyAccess;
              foregroundPermission = chat.foregroundPermission = (params, control, bridge) => samePolicy()
                ? agyLocalPermission(ctx, agent, params, control, readOnlyAccess, bridge) : cancelledPermission;
            },
            onTerminal() { wireOpen = false; setPromptBusy = undefined; lease.abort(); chat.bridge?.clearTurn(mcpTurn); },
            onToolActivity: value => { if (chat.activeTools) trackAgyTool(chat.activeTools, value); },
            onThought: value => push('thought', value), onTool: value => push('tool', value),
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
          // A previous HTTP permission reply may have occupied the pipe. Only
          // retry a rejected pre-write guard, never an attempted prompt write.
          await Promise.race([writeStarted.promise, task]);
          if (collision && !dispatched) {
            await task;
            if (chat.bg) yield* preempt(chat.bg);
            finished = false; failure = undefined;
            continue;
          }
          break;
        }
        while (!finished || chunks.length) {
          acpSignal.throwIfAborted();
          if (!chunks.length) { await pulse.promise; pulse = Promise.withResolvers(); continue; }
          yield* progress.push(chunks.shift());
        }
        acpSignal.throwIfAborted();
        if (failure) throw failure;
        if (outcome?.status === 'interrupted') throw new LlmError('Google Antigravity 中止了这轮回复。', 'AGY_INTERRUPTED');
        if (!progress.hasAnswer) {
          const receipt = progress.receipt();
          if (!receipt) throw new LlmError('Google Antigravity 没有返回正文。', 'AGY_EMPTY_RESPONSE');
          yield* progress.push({ kind: 'text', value: receipt });
        }
        yield* progress.close();
        await checkpoint(chat, start, step, turn, signal);
        const usage = agyUsage(outcome?.usage, outcome?.contextUsage);
        if (usage) yield { type: 'usage', usage };
        yield { type: 'finish', reason: { kind: outcome?.stopReason === 'max_tokens' ? 'max-tokens' : 'stop' } };
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (!steer.signal.aborted) {
          const cleanup = await closeChat(chat);
          const fault = asLocalError(localErrorCode(cleanup) === ACP.CLOSE_TIMEOUT ? cleanup : error);
          if (['AGY_CONNECTION_FAILED', 'AGY_PROCESS_EXIT', 'AGY_PROCESS_IO', 'AGY_TIMEOUT', 'AGY_CLI_START_FAILED', 'AGY_PROTOCOL_ERROR']
            .includes(fault.code) && status === 'ready') {
            const fingerprint = await observeRecovery();
            if (status === 'ready' && !lifetime.signal.aborted) refresh(undefined, { fault, fingerprint });
          } else if (fault.code === 'AGY_LOGIN_REQUIRED' && status !== 'signed-out' && !lifetime.signal.aborted) {
            refresh(undefined, { emptyStatus: 'signed-out', fault });
          }
          throw fault;
        }
        // Finish the native DSH step normally so it can claim nextStep. An
        // abort finish would discard the running step instead of advancing it.
        try { await settleSteer(); }
        catch (error) { if (signal.aborted) throw signal.reason; throw asLocalError(error); }
        yield* progress.close();
        yield { type: 'finish', reason: { kind: 'stop' } };
      } finally {
        stopSteer();
        let retirementError;
        if (syncing && !syncing.sealed) await retireBackground(chat).catch(error => { retirementError = error; });
        if (!syncing && (signal.aborted || steer.signal.aborted)) {
          chat.armed = false;
          if (chat.bg) await retireBackground(chat).catch(error => { retirementError = error; });
        }
        if (chat.foregroundPermission === foregroundPermission) chat.foregroundPermission = undefined;
        const stopped = signal.aborted;
        cancellation.abort();
        acpSignal.removeEventListener('abort', stopWaiting);
        await task;
        chat.bridge?.setTurn(undefined);
        if (exposedBinding && (stopped || !steer.signal.aborted && (failure || chat.binding === exposedBinding))) {
          const invalid = chat.binding = { ...exposedBinding, invalid: true };
          try { if (invalid.officialId) await runtime.writeBinding?.(id, invalid); }
          catch { ctx.logger.warn('Could not persist the invalid Antigravity binding.'); }
          await closeChat(chat);
        } else if (failure || (!chat.session?.options && !chat.bg)) await closeChat(chat);
        chat.running = false;
        chat.runningScheduled = chat.runningGoal = chat.runningPluginReminder = undefined;
        chat.cancel = undefined;
        armIdleRetirement(chat);
        if (retirementError) throw asLocalError(retirementError);
      }
    }
  }

  ctx.effect(() => ctx.llm.registerAdapter([GOOGLE], new LocalGoogle()));
  function disposeChat(id) {
    const chat = chats.get(id);
    if (chat) { chats.delete(id); chat.cancel?.(); return Promise.allSettled([chat.rollback, closeChat(chat)]); }
  }
  function armIdleRetirement(chat) {
    clearTimeout(chat.idleTimer);
    if (!chat.session || chat.bg || chat.running || lifetime.signal.aborted) return;
    const current = chat.session;
    chat.idleTimer = setTimeout(() => {
      if (chat.session === current && !chat.running && !chat.bg) abandon(chat);
    }, ACP_IDLE_MS).unref();
  }
  function abandon(chat) { void retireBackground(chat).catch(() => ctx.logger.warn('Antigravity background process did not close cleanly.')); }
  ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    const chat = chats.get(agent.id);
    if (chat?.bg?.token === message.id && !chat.bg.claimed) abandon(chat);
  }, { global: true });
  ctx.on('agent/status', ({ agent, status }) => {
    const chat = chats.get(agent.id), bg = chat?.bg;
    if (status !== 'idle' || chat?.agent !== agent || !bg || bg.claimed) return;
    queueMicrotask(() => {
      // A failed/rejected preceding step may leave next-turn work undrained.
      if (agent.status === 'idle' && chat.bg === bg && !bg.claimed) abandon(chat);
    });
  }, { global: true });
  ctx.on('session/event', (session, event) => {
    const chat = chats.get(session.id);
    if (!chat || chat.agent.session !== session) return;
    if (event.type === 'turn/end') confirmCheckpoint(chat, event.data);
    if (event.type === 'model/selection' && chat.armed
      && (event.data.provider !== GOOGLE || event.data.model !== chat.armedModel)) {
      chat.armed = false;
      if (chat.bg || chat.activeTools?.size) abandon(chat);
    } else if (event.type === 'working-directory/change' && chat.running && !chat.bg && chat.policy) {
      // DSH's working_directory tool may change cwd mid-prompt. Do not cut
      // off its MCP reply. The old lease stops accepting calls via samePolicy;
      // no detached work can wake from this process, and the next prompt reopens.
      chat.armed = false;
    } else if ((chat.running || chat.armed) && ['sandbox/mode', 'approval/policy', 'permission/preset', 'working-directory/change'].includes(event.type)) {
      const epoch = chat.epoch;
      queueMicrotask(() => {
        if (chat.epoch === epoch && (chat.running || chat.armed) && chat.policy && !chat.policy()) abandon(chat);
      });
    } else if (event.type === 'turn/end' && chat.bg && !chat.bg.claimed
      && !chat.agent.inbox.nextTurn.some(message => message.id === chat.bg.token)) {
      // Stop/pre-step rejection can occur after the inbox claim but before stream().
      abandon(chat);
    }
  }, { global: true });
  ctx.on('session/disposed', session => { void disposeChat(session.id); }, { global: true });
  ctx.on('agent/disposed', ({ agent }) => { void disposeChat(agent.id); }, { global: true });
  ctx.effect(() => {
    const collect = () => runtime.collectGarbage?.(() => ({
      sessionQuery: ctx.get('sessionQuery'), sessionPersistence: ctx.get('sessionPersistence'),
      sessions: ctx.get('sessions'), schedule: ctx.get('schedule'), storageDomain: ctx.get('storageDomain'),
    }));
    const startup = setTimeout(collect, GC_START_DELAY_MS).unref();
    const recurring = setInterval(collect, GC_INTERVAL_MS).unref();
    return () => { clearTimeout(startup); clearInterval(recurring); };
  }, 'Antigravity storage GC');
  ctx.effect(() => async () => {
    lifetime.abort();
    stopRecovery();
    await Promise.allSettled([...chats.values()].map(closeChat));
    await runtime.dispose();
    chats.clear();
  }, 'Google subscription ACP');
  return { inspect, login, logout, fetchQuota, matchesBackground, matchesScheduledBackground,
    peekQuota: now => peekGoogleQuota(quotaCache, now),
    peekRemoteQuota: now => remoteGoogleQuotaView(remoteQuota, Boolean(quotaFlight), remoteQuotaFailed, now),
    publicRoutes: () => catalog?.map(row => row.id) ?? [],
    stopAutomation(kind) {
      for (const chat of chats.values()) if (kind === true
        ? (chat.running ? chat.runningScheduled : chat.armed && chat.armedScheduled)
        : kind === 'goal' ? chat.runningGoal
          : kind === 'plugin-reminder' && (chat.running ? chat.runningPluginReminder : chat.armed && chat.armedPluginReminder)) {
        chat.cancel?.(new LlmError('Antigravity 自动续跑已关闭。', 'AGY_CHAT_ONLY'));
        // Reap even if the CLI acknowledges cancellation.
        abandon(chat);
      }
    },
  };
}
