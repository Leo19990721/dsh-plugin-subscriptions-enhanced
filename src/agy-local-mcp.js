import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { listenLocalHttp } from './agy-local-http.js';
import { projectToolSchema } from '@deepseek-ai/dsh-tools';
import * as pipelineApi from '@deepseek-ai/dsh-tools/pipeline';

const serverPrefix = name => {
  if (name === 'remote') return ['remote_', 'local_', 'mcp__remote__'];
  if (name === 'local') return ['local_', 'mcp__local__'];
  if (name === 'windows') return ['mcp__windows__', 'windows_desktop', 'windows_mcp_doctor'];
  return [`mcp__${name}__`];
};
const matchesPrefix = (name, prefix) => prefix.endsWith('_') ? name.startsWith(prefix) : name === prefix;
const nativeSubagentTools = new Set(['subagent', 'send_message', 'list_agents', 'wait_agent', 'list_subagent_models']);
const isSubagentTool = name => nativeSubagentTools.has(name) || name === 'subagent_fork' || name === 'interrupt_agent';
const imageGenerateTools = new Set(['image_generate', 'dsh_subscriptions_image_generate']);
const shellTools = ['bash', 'pwsh'];
const shellToolSet = new Set(shellTools);
// DSH's registry exposes scoped definitions, not a built-in/plugin origin flag.
const dshFileAndTerminalTools = new Set([
  'read', 'write', 'edit', 'apply_patch', 'str_replace_editor', 'glob', 'grep',
  'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list',
]);

/** Shell routes are derived from the same live tool set as the catalog. */
export const agyMcpTerminalTools = tools => ({
  shell: shellTools.filter(name => tools.has(name)),
  persistent: tools.has('terminal_open') && tools.has('terminal_send'),
});
const agyOverlaps = new Set([...dshFileAndTerminalTools, 'web_search', 'web_fetch']);
const isExecutorTransport = name => name === 'run_code'; // PTC's transport is not a native registry call.
// Structured values are opt-in; dynamically bridged tools keep their public
// rendered content, not private values or presentation metadata.
const publicNativeValues = new Set([
  'todo_write', 'ask_user_question', 'present', 'office_render', 'office_convert', 'office_recalculate',
  'document_render', 'document_convert', 'document_recalculate',
  'session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read',
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit', 'get_goal', 'create_goal', 'update_goal',
  'subscription_quota_status', 'read_image', 'image_generate', 'dsh_subscriptions_image_generate',
  'local_list_sessions', 'local_read_session', 'local_create_session', 'local_send_message',
  'local_wait_sessions', 'local_interrupt_session', 'local_get_operation',
]);
const MCP_VERSION = '2025-11-25';
const SUPPORTED_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', MCP_VERSION]);
const objectValue = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const CATALOG_TOOL = 'tool_catalog';
const CALL_TOOL = 'tool_call';
const CATALOG_PAGE = 16;
// Keep the direct surface deliberately small; everything else is still available
// using its full, unmodified schema through the catalog. Native panels and the
// native subagent control path keep their existing names.
const directNativeTools = new Set(['ask_user_question', 'todo_write', 'present', 'read_image', 'subscription_quota_status', 'windows_desktop']);
const directTool = name => nativeSubagentTools.has(name) || imageGenerateTools.has(name) || directNativeTools.has(name);
const gatewayName = name => name === CATALOG_TOOL || name === CALL_TOOL;
const eager = { 'antigravity/alwaysLoad': true };
const wireTool = tool => {
  const { name, description, parameters: inputSchema } = projectToolSchema(tool, false);
  return { name, description, inputSchema };
};
const gatewayTool = (name, description, properties, required = []) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false }, _meta: eager,
});
const gatewayTools = prefix => [
  gatewayTool(CATALOG_TOOL, 'Find available DeepSeek Harness tools (including Playwright, image generation and subagents). '
    + 'Use name for the exact original input schema, or search for a capability and use nextOffset to continue.', {
    name: { type: 'string', description: 'Exact DSH tool name for its full input schema' },
    search: { type: 'string', description: 'Case-insensitive text in tool names or descriptions' },
    offset: { type: 'integer', description: 'Next offset from a previous search; omit on the first page' },
  }),
  gatewayTool(CALL_TOOL, `Run one exact DSH tool. Get its input schema with ${prefix}${CATALOG_TOOL} first if needed. `
    + 'Uses the current DSH turn’s permissions and approvals.', {
    name: { type: 'string', description: 'Exact DSH tool name from the catalog (not an MCP function alias)' },
    arguments_json: { type: 'string', description: 'JSON-encoded arguments object; use {} for a tool without arguments' },
  }, ['name', 'arguments_json']),
];

/** The CLI may cache declarations on open; re-open if a direct schema changes. */
export const agyMcpDeclarations = (tools, { shell = [] } = {}) => [...tools.values()].filter(tool => directTool(tool.name) || shell.includes(tool.name))
  .sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1)
  .map(tool => ({ ...wireTool(tool), _meta: eager }));

function catalogResponse(tools, args, prefix, directNames) {
  if (!objectValue(args)) return;
  if (Object.hasOwn(args, 'name')) {
    const tool = tools.get(args.name);
    return tool ? wireTool(tool) : undefined;
  }
  const { search = '', offset = 0 } = args;
  if (typeof search !== 'string' || !Number.isSafeInteger(offset) || offset < 0) return;
  const query = search.trim().toLowerCase();
  const matches = [...tools.values()].filter(tool => tool.name.toLowerCase().includes(query) || tool.description?.toLowerCase().includes(query))
    .sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
  const page = matches.slice(offset, offset + CATALOG_PAGE).map(({ name, description }) => ({
    name, description: description?.replace(/\s+/gu, ' ').slice(0, 160),
    ...(directNames.has(name) ? { direct: `${prefix}${name}` } : {}),
  }));
  return { tools: page, ...(offset + CATALOG_PAGE < matches.length ? { nextOffset: offset + CATALOG_PAGE } : {}) };
}

const MCP_IMAGE_MAX_EDGE = 2048;
const MCP_IMAGE_MAX_BYTES = 2_500_000;
const MCP_TOTAL_IMAGE_BYTES = 8_000_000;
const validImageDim = value => Number.isFinite(value) && value > 0;
const KNOWN_MCP_IMAGE_ERROR_CODES = new Set([
  'INVALID_ATTACHMENT_REF',
  'ATTACHMENT_NOT_FOUND',
  'ATTACHMENT_READ_FAILED',
  'ATTACHMENT_WRITE_FAILED',
  'ATTACHMENT_FILES_UNSUPPORTED',
  'IMAGE_REQUEST_TOO_LARGE',
  'IMAGE_TOO_LARGE',
  'IMAGES_TOO_LARGE',
  'TOO_MANY_IMAGES',
  'UNSUPPORTED_IMAGE_TYPE',
  'ENOENT',
  'EACCES',
  'EPERM',
  'EISDIR',
]);
const safeMcpImageErrorCode = error => (
  typeof error?.code === 'string' && KNOWN_MCP_IMAGE_ERROR_CODES.has(error.code) ? error.code : 'unknown'
);

async function readMcpImage(attachments, ref, signal, targetBytes, maxFallbackBytes, logger) {
  const hasDims = validImageDim(ref?.width) && validImageDim(ref?.height);
  const longEdge = hasDims ? Math.max(ref.width, ref.height) : 0;
  const needsResize = longEdge > MCP_IMAGE_MAX_EDGE;
  const knownBytes = Number.isFinite(ref?.bytes) && ref.bytes > 0 ? ref.bytes : 0;
  const byteLimit = Math.max(1, Math.floor(targetBytes));
  if (typeof attachments.readImageRequest === 'function' && (needsResize || knownBytes > byteLimit)) {
    let width, height;
    if (!hasDims) {
      width = MCP_IMAGE_MAX_EDGE;
      height = MCP_IMAGE_MAX_EDGE;
    } else if (needsResize) {
      const short = edge => Math.max(1, Math.round((edge / longEdge) * MCP_IMAGE_MAX_EDGE));
      width = ref.width >= ref.height ? MCP_IMAGE_MAX_EDGE : short(ref.width);
      height = ref.width >= ref.height ? short(ref.height) : MCP_IMAGE_MAX_EDGE;
    } else {
      width = Math.max(1, Math.floor(ref.width));
      height = Math.max(1, Math.floor(ref.height));
    }
    try {
      const derived = await attachments.readImageRequest(ref, {
        width,
        height,
        maxPixels: width * height,
        maxBytes: byteLimit,
        maxImageBytes: byteLimit,
        imageTargetBytes: byteLimit,
      }, signal);
      if (derived?.data?.byteLength && derived.data.byteLength <= maxFallbackBytes) {
        return { data: derived.data, mimeType: derived.mediaType ?? derived.ref?.mediaType ?? derived.attachment?.mediaType ?? ref?.mediaType };
      }
      logger?.warn?.('Antigravity MCP image projection returned empty or oversized data; falling back to stored image.', {
        stage: 'mcp-image-projection',
        reason: derived?.data?.byteLength ? 'oversized' : 'empty',
        bytes: Number.isFinite(derived?.data?.byteLength) ? derived.data.byteLength : 0,
        maxFallbackBytes,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      logger?.warn?.('Antigravity MCP image projection failed; falling back to stored image.', {
        stage: 'mcp-image-projection',
        code: safeMcpImageErrorCode(error),
      });
    }
  }
  const image = await attachments.readImage(ref, signal);
  if (!image?.data?.byteLength) throw new Error('Empty image attachment');
  if (image.data.byteLength > maxFallbackBytes) {
    throw Object.assign(new Error('Image exceeds ACP frame budget'), { code: 'image-too-large' });
  }
  return { data: image.data, mimeType: image.mediaType ?? image.ref?.mediaType ?? image.attachment?.mediaType ?? ref?.mediaType };
}

export async function mcpToolResult(ctx, name, result, signal) {
  const content = [];
  const imageCount = result.content.filter(block => block?.type === 'image').length;
  const perImageTarget = Math.min(MCP_IMAGE_MAX_BYTES, Math.floor(MCP_TOTAL_IMAGE_BYTES / Math.max(1, imageCount)));
  let remainingImageBytes = MCP_TOTAL_IMAGE_BYTES;
  for (const block of result.content) {
    if (block.type === 'text' || block.type === 'reasoning') content.push({ type: 'text', text: block.text });
    else if (block.type === 'image') {
      if (remainingImageBytes <= 0) {
        content.push({ type: 'text', text: 'DSH tool image omitted (exceeds ACP frame size limit).' });
        continue;
      }
      try {
        const targetBytes = Math.min(perImageTarget, remainingImageBytes);
        const image = await readMcpImage(ctx.get('attachments'), block.attachment, signal, targetBytes, remainingImageBytes, ctx?.logger);
        remainingImageBytes -= image.data.byteLength;
        content.push({ type: 'image', mimeType: image.mimeType, data: Buffer.from(image.data).toString('base64') });
      } catch (error) {
        if (signal?.aborted) throw error;
        content.push({
          type: 'text',
          text: error?.code === 'image-too-large'
            ? 'DSH tool image omitted (exceeds ACP frame size limit).'
            : 'DSH tool image unavailable.',
        });
      }
    } else {
      // The host ContentBlock union can widen. Keep opaque data inert, rather
      // than discarding it or treating a DSH attachment ID as an external URL.
      content.push({ type: 'text', text: JSON.stringify(block) });
    }
  }
  // Only the requested native tools have reviewed public output contracts;
  // others may keep private execution-only data in value/meta. Forward a
  // wrapped MCP tool's explicitly public structured output, never its meta.
  if (!result.isError && name === 'update_goal') for (const message of result.additionalContexts ?? []) {
    // ACP continues inference after the tool result, rather than entering the
    // AgentLoop's separate tool step. Preserve the native goal wrap-up there.
    if (message.source?.kind === 'tool-goal') for (const block of message.content) {
      if (block.type === 'text') content.push({ type: 'text', text: block.text });
    }
  }
  const structured = publicNativeValues.has(name) ? result.value : name.startsWith('mcp__') ? result.value?.structuredContent : undefined;
  const structuredContent = objectValue(structured) ? structured : structured === undefined ? undefined : { value: structured };
  return { content, isError: result.isError === true, ...(!result.isError && structuredContent !== undefined ? { structuredContent } : {}) };
}

export function captureAgyToolSet(tools, options) {
  options.signal.throwIfAborted();
  return typeof tools.resolve === 'function' ? tools.resolve(options) : pipelineApi.ToolStep.capture(tools, options.agent);
}

// Expose the existing DSH registrations (and their live scope/guards), not a copy
// of their commands, credentials, Chrome profile, or endpoint configuration.
export function agyMcpTools(ctx, agent, toolSet, servers, allowSubagents = false, mode) {
  const prefixes = servers === undefined || servers.includes('*') ? undefined : servers.flatMap(serverPrefix);
  const service = ctx.tools;
  const legacy = typeof service?.definitions === 'function' && typeof service.executable === 'function';
  if (!legacy && (!service || !toolSet || toolSet.agent !== agent || typeof toolSet.declares !== 'function')) return new Map();
  // Only the selected root's direct entries are callable. Never descend into PTC bindings.
  const entries = legacy ? service.definitions(agent, toolSet) : toolSet.declarations;
  const defs = entries.filter(tool => !gatewayName(tool.name) && !isExecutorTransport(tool.name)
    && (legacy ? service.executable(tool.name, agent, toolSet) : service.get(tool.name, agent)) === tool);
  const restricted = mode === 'workspace-write' || mode === 'read-only';
  // Native DSH shells (pwsh/bash) and read_image are bridged in all modes;
  // DSH file and persistent terminal tools enforce the real sandbox in confined modes.
  return new Map(defs.filter(({ name }) => isSubagentTool(name) ? allowSubagents
    : prefixes ? prefixes.some(prefix => matchesPrefix(name, prefix))
      : !agyOverlaps.has(name) || shellToolSet.has(name) || name === 'read_image' || restricted && dshFileAndTerminalTools.has(name))
    .map(tool => [tool.name, tool]));
}

/** Private ACP MCP capability. Resolves tools and execution against the active turn's live context. */
export async function openAgyMcp(hostCtx, { waitMs = 5000, declarations = [], serverName } = {}) {
  // ACP reports the generated function name, not a server ID or its transport.
  // A private server namespace keeps an external static alias from overlapping it.
  if (serverName === undefined) serverName = `dsh${randomBytes(12).toString('hex')}`;
  else if (typeof serverName !== 'string' || !/^dsh[0-9a-f]{24}$/u.test(serverName)) throw new TypeError('Invalid MCP server name');
  const prefix = `mcp_${serverName}_`;
  // Publish a schema-only snapshot, even when the CLI refreshes while idle.
  // Never let a transiently removed registration poison its declaration cache;
  // the separate request lease still rechecks every lookup and execution.
  const published = [...gatewayTools(prefix), ...declarations];
  const declarationPayload = JSON.stringify(published);
  const namesByAlias = new Map(published.map(({ name }) => [`${prefix}${name}`, name]));
  const token = randomUUID();
  const pipelines = new WeakMap();
  const turnCtxOf = turn => turn?.agent?.ctx ?? hostCtx;
  const getPipeline = turnCtx => {
    let pipeline = pipelines.get(turnCtx);
    if (!pipeline) {
      pipeline = new pipelineApi.ToolExecutionPipeline(turnCtx);
      pipelines.set(turnCtx, pipeline);
    }
    return pipeline;
  };
  let active, wave;
  let totalInFlight = 0;
  let activeHttpRequests = 0;
  let activePermissionChecks = 0;
  const inFlight = new Map(), waiters = new Set();
  const count = (origin, delta) => {
    totalInFlight = Math.max(0, totalInFlight + delta);
    const total = Math.max(0, (inFlight.get(origin) ?? 0) + delta);
    if (total) inFlight.set(origin, total); else inFlight.delete(origin);
    if (origin === wave) origin.mcpCount(total);
    else if (origin === active) origin.onMcpCount?.(total);
  };
  const directNames = new Set(declarations.map(({ name }) => name));
  const leased = turn => Boolean(turn && turn === active && !turn.signal.aborted && turn.canCall());
  const withInitiator = (turn, fn) => {
    // The authenticated HTTP receiver must restore the native AgentLoop's
    // initiator scope; goal tools in particular require this, not just exec.agent.
    const turnCtx = turnCtxOf(turn);
    const agents = turnCtx?.get?.('agents') ?? hostCtx?.get?.('agents');
    if (agents?.get(turn.agent.id) === turn.agent && turn.agent.status === 'running' && typeof agents.withInitiator === 'function') {
      return agents.withInitiator(turn.agent, fn);
    }
    return fn();
  };
  const withTools = async (turn, signal, fn) => {
    const { agent, servers, allowSubagents, mode, modelSelection } = turn;
    const turnCtx = turnCtxOf(turn);
    // A resolved DSH tool set loses revoked tools immediately but never gains
    // tools missing at admission. Resolve afresh so lazily revealed tools are
    // usable in the same ACP prompt, with native conditions still evaluated.
    const toolSet = await captureAgyToolSet(turnCtx.tools, { agent, modelSelection, signal });
    try {
      if (!leased(turn) || signal.aborted) return;
      const tools = agyMcpTools(turnCtx, agent, toolSet, servers, allowSubagents, mode);
      // A cached direct schema only authorizes the exact definition declared for this
      // prompt. The catalog, fallback calls and ACP permission checks share this cut.
      for (const name of directNames) if (tools.get(name) !== turn.directTools?.get(name)) tools.delete(name);
      return await fn(tools, toolSet, turnCtx);
    } finally { toolSet.dispose?.(); }
  };
  const release = turn => { for (const resolve of waiters) resolve(turn); };
  function forgetWave() {
    if (!wave) return;
    wave.signal.removeEventListener('abort', forgetWave);
    if (active?.wave === wave) active = undefined;
    release(undefined);
    wave = undefined;
  }
  function waitForTurn(res) {
    return new Promise(resolve => {
      const done = value => { clearTimeout(timer); waiters.delete(done); res.off('close', disconnected); resolve(value); };
      const disconnected = () => done();
      const timer = setTimeout(disconnected, waitMs);
      waiters.add(done); res.once('close', disconnected);
    });
  }
  const server = createServer(async (req, res) => {
    const end = (status, body) => {
      if (body === undefined) res.writeHead(status).end();
      else res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    if (req.url !== '/mcp' || req.headers.authorization !== `Bearer ${token}`) return end(403);
    if (req.method !== 'POST') return end(405);
    // Pin the originating lease before reading the async body. A slow request
    // from an idle/retired generation must not borrow a later turn's tools.
    const origin = wave ?? active;
    activeHttpRequests++;
    let counted = false;
    const stopCounting = () => {
      if (counted) { counted = false; count(origin, -1); }
    };
    try {
      let rpc;
      try {
        const parts = [];
        let bytes = 0;
        for await (const part of req) {
          if ((bytes += part.length) > 1024 * 1024) return end(413);
          parts.push(part);
        }
        rpc = JSON.parse(Buffer.concat(parts));
      } catch { return end(400); }
      if (rpc?.jsonrpc !== '2.0' || typeof rpc.method !== 'string') return end(400);
      if (rpc.id === undefined) return end(202);
      const reply = result => end(200, { jsonrpc: '2.0', id: rpc.id, result });
      const fail = (code, message) => end(200, { jsonrpc: '2.0', id: rpc.id, error: { code, message } });
      if (rpc.method === 'initialize') return reply({ protocolVersion: SUPPORTED_VERSIONS.has(rpc.params?.protocolVersion)
        ? rpc.params.protocolVersion : MCP_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'dsh-tools', version: '1' } });
      if (rpc.method === 'ping') return reply({});
      try {
        if (rpc.method === 'tools/list') {
          // ACP can eagerly load all supplied declarations and silently truncate
          // them. Expose a fixed discovery surface; only core tools use direct
          // declarations. The entire exact DSH set remains available on demand.
          return reply({ tools: JSON.parse(declarationPayload) });
        }
        if (rpc.method !== 'tools/call') return fail(-32601, 'Method not found');
        if (!origin || origin !== (wave ?? active)) return fail(-32602, 'Tool unavailable in this DSH turn');
        // Only a signed, live wave opens this bounded wait. Never let an idle
        // HTTP call hitch a ride on a future ordinary prompt or another wave.
        if (origin === wave) { count(origin, 1); counted = true; }
        const turn = active ?? (wave && await waitForTurn(res));
        let { name, arguments: args = {} } = rpc.params ?? {};
        if (res.destroyed || origin !== (wave ?? active) || !leased(turn)) return fail(-32602, 'Tool unavailable in this DSH turn');
        const discovery = name === CATALOG_TOOL;
        if (name === CALL_TOOL) {
          if (!objectValue(args) || typeof args.name !== 'string' || typeof args.arguments_json !== 'string') return fail(-32602, 'Expected a tool name and JSON arguments object');
          name = args.name;
          if (gatewayName(name)) return fail(-32602, 'Tool unavailable in this DSH turn');
          try { args = JSON.parse(args.arguments_json); } catch { return fail(-32602, 'Invalid JSON arguments'); }
          if (!objectValue(args)) return fail(-32602, 'Expected a JSON arguments object');
        } else if (!discovery && !directNames.has(name)) return fail(-32602, 'Use the DSH tool catalog and exact-name invocation');
        const disconnect = new AbortController();
        res.on('close', () => { disconnect.abort(); stopCounting(); });
        const callSignal = AbortSignal.any([turn.signal, disconnect.signal]);
        if (!counted) { counted = true; count(origin, 1); }
        const result = await withInitiator(turn, () => withTools(turn, callSignal, async (tools, toolSet, turnCtx) => {
          if (discovery) {
            const found = catalogResponse(tools, args, prefix, directNames);
            return found && { content: [{ type: 'text', text: JSON.stringify(found) }], isError: false };
          }
          if (!tools.has(name)) return;
          const input = { agent: turn.agent, signal: callSignal,
            calls: [{ type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args) }] };
          const { results } = typeof turnCtx.tools.resolve === 'function'
            ? await pipelineApi.executeToolBatch({ ...input, toolSet }, getPipeline(turnCtx), () => 1)
            : await turnCtx.tools.execute({ ...input, toolStep: toolSet });
          if (!results[0]?.result) throw new Error('DSH tool did not settle');
          return mcpToolResult(turnCtx, name, results[0].result, callSignal);
        }));
        return result ? reply(result) : fail(-32602, 'Tool unavailable in this DSH turn');
      } catch { return fail(-32603, 'DSH tool execution failed'); }
    } finally {
      stopCounting();
      activeHttpRequests = Math.max(0, activeHttpRequests - 1);
    }
  });
  await listenLocalHttp(server);
  server.unref();
  return {
    servers: [{ type: 'http', name: serverName, url: `http://127.0.0.1:${server.address().port}/mcp`,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }] }],
    async permitsAcpTool(toolCall, signal) {
      const name = namesByAlias.get(toolCall.name);
      const turn = active;
      if (!name || !leased(turn) || signal.aborted) return false;
      if (name === CATALOG_TOOL) return true;
      const target = name === CALL_TOOL ? toolCall.rawInput?.name : name;
      if (typeof target !== 'string') return false;
      activePermissionChecks++;
      try {
        return Boolean(await withInitiator(turn, () => withTools(turn, AbortSignal.any([turn.signal, signal]), tools => tools.has(target)))
          .catch(() => false)) && !signal.aborted && leased(turn);
      } finally {
        activePermissionChecks = Math.max(0, activePermissionChecks - 1);
      }
    },
    beginWave(value) {
      forgetWave(); active = undefined; wave = value;
      wave.mcpCount(inFlight.get(wave) ?? 0);
      wave.signal.addEventListener('abort', forgetWave, { once: true });
    },
    get inFlight() { return inFlight.get(wave ?? active) ?? 0; },
    get totalInFlight() { return totalInFlight + activeHttpRequests + activePermissionChecks; },
    park() {
      forgetWave();
      active = undefined;
      release(undefined);
    },
    clearTurn(value) { if (active === value) active = undefined; },
    setTurn(value) {
      if (value && wave && value.wave !== wave) return;
      active = value;
      if (value) release(value);
    },
    async close() {
      forgetWave(); active = undefined;
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    },
  };
}
