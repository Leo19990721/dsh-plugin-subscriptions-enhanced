// Keep Codex system prompts inside `input` as `developer` messages instead of
// top-level `instructions`. GPT-6.2+ appends top-level `instructions` after
// `input` without KV cache reuse across turns (matching pi-ai #12273). Also
// advertise `systemPromptUpdate: "in-history"` so mid-conversation system
// updates append cleanly as in-place `developer` items instead of rewriting
// `input[0]`, and clamp `prompt_cache_key` to OpenAI's 64-char limit.

const CODEX_SYSTEM_HELPERS = `function codexDeveloperMessage(text) {
	return {
		role: "developer",
		content: [{
			type: "text",
			text
		}]
	};
}
/**
* Convert Codex system prompts into in-input \`developer\` messages so GPT-6.2+
* includes them in the cached prompt prefix instead of appending an uncached
* top-level \`instructions\` block after \`input\`. Explicit \`system\` wins over
* in-history \`system\` messages; absent system falls back to
* \`DEFAULT_CODEX_INSTRUCTIONS\`.
*/
function projectCodexSystemMessages(messages, system) {
	if (system !== void 0) {
		const rest = messages.filter((message) => message.role !== "system");
		return system.length > 0 ? [codexDeveloperMessage(system), ...rest] : rest;
	}
	let sawSystem = false;
	const out = [];
	for (const message of messages) {
		if (message.role !== "system") {
			out.push(message);
			continue;
		}
		const texts = [];
		if (Array.isArray(message.content)) for (const block of message.content) {
			if (block.type === "text" && block.text.length > 0) texts.push(block.text);
		}
		if (texts.length > 0) {
			sawSystem = true;
			out.push(codexDeveloperMessage(texts.join("\\n\\n")));
		}
	}
	return sawSystem ? out : [codexDeveloperMessage(DEFAULT_CODEX_INSTRUCTIONS), ...out];
}
/** DSH rebases the baseline on removals and schema changes. Only move a
* declaration the Host actually projected, at its durable activation block.
* Never trust a schema from tool output, user text, or a stale history entry.
* https://developers.openai.com/api/docs/guides/tools-tool-search/#add-tools-at-a-specific-point-in-the-input
*/
function codexToolProjection(options, messages) {
	const eager = { tools: options.tools };
	if (!options.tools?.some(tool => tool.deferLoading) || !options.toolHistory?.updates?.length) return eager;
	const deferred = new Map(options.tools.filter(tool => tool.deferLoading).map(tool => [tool.name, tool]));
	const updates = new Map(options.toolHistory.updates.map(update => [update.messageId, new Set(update.additions.map(tool => tool.name))]));
	const groups = new Map();
	const moved = new Set();
	for (const message of messages) {
		if (message.role !== "developer") continue;
		const allowed = updates.get(message.id);
		let group;
		for (const block of message.content) {
			if (block.type !== "tool-addition") {
				group = void 0;
				continue;
			}
			const tool = deferred.get(block.toolName);
			if (!tool || !allowed?.has(tool.name) || moved.has(tool.name)) return eager;
			if (!group) groups.set(block, group = []);
			group.push(tool);
			moved.add(tool.name);
		}
	}
	if (!moved.size || moved.size === options.tools.length) return eager;
	return { tools: options.tools.filter(tool => !moved.has(tool.name)), groups };
}
function codexProjectedBody(options, messages, speedTier, eager = false) {
	const projected = projectCodexSystemMessages(messages, options.system);
	const plan = eager ? { tools: options.tools } : codexToolProjection(options, projected);
	const resolved = toResponsesInput(projected, void 0, void 0, plan.groups);
	return codexRequestBody({ ...options, tools: plan.tools }, resolved, speedTier);
}
`;

export function patchCodexCache(host, replaceOnce) {
  const replace = (old, next) => { host = replaceOnce(host, old, next); };

  // 1. Move Codex system prompts into `developer` items inside `input`, never
  //    sending top-level `instructions`, and clamp `prompt_cache_key` to 64 chars.
  replace(
    `function codexRequestBody(options, resolved, speedTier) {
\tconst wireTier = speedTier === "ultrafast" ? CODEX_ULTRAFAST_SERVICE_TIER : (speedTier === "fast" || speedTier === true) ? CODEX_FAST_SERVICE_TIER : void 0;
\treturn {
\t\tmodel: options.model,
\t\tinstructions: resolved.instructions ?? DEFAULT_CODEX_INSTRUCTIONS,
\t\tinput: reconcileResponsesToolCalls(normalizeCodexCallIds(resolved.input)),
\t\t...options.tools !== void 0 && options.tools.length > 0 ? {
\t\t\ttools: toResponsesTools(options.tools, { strict: false }),
\t\t\ttool_choice: "auto",
\t\t\tparallel_tool_calls: true
\t\t} : {},
\t\t...options.reasoningEffort !== void 0 ? { reasoning: {
\t\t\teffort: codexWireEffort(String(options.reasoningEffort)),
\t\t\tsummary: "auto"
\t\t} } : {},
\t\tstore: false,
\t\tstream: true,
\t\tinclude: ["reasoning.encrypted_content"],
\t\t...options.sessionId !== void 0 ? { prompt_cache_key: String(options.sessionId) } : {},
\t\t...wireTier === void 0 ? {} : { service_tier: wireTier }
\t};
}`,
    `${CODEX_SYSTEM_HELPERS}function codexRequestBody(options, resolved, speedTier) {
\tconst wireTier = speedTier === "ultrafast" ? CODEX_ULTRAFAST_SERVICE_TIER : (speedTier === "fast" || speedTier === true) ? CODEX_FAST_SERVICE_TIER : void 0;
\tconst baseInput = reconcileResponsesToolCalls(normalizeCodexCallIds(resolved.input));
\tconst input = typeof resolved.instructions === "string" && resolved.instructions.length > 0 ? [{
\t\ttype: "message",
\t\trole: "developer",
\t\tcontent: [{
\t\t\ttype: "input_text",
\t\t\ttext: resolved.instructions
\t\t}]
\t}, ...baseInput] : baseInput;
\tconst rawSessionId = options.sessionId !== void 0 ? String(options.sessionId) : "";
\tconst cacheKey = rawSessionId.length === 0 ? void 0 : Array.from(rawSessionId).length <= 64 ? rawSessionId : createHash("sha256").update(rawSessionId).digest("hex");
\treturn {
\t\tmodel: options.model,
\t\tinput,
\t\t...options.tools !== void 0 && options.tools.length > 0 ? {
\t\t\ttools: toResponsesTools(options.tools, { strict: false }),
\t\t\ttool_choice: "auto",
\t\t\tparallel_tool_calls: true
\t\t} : {},
\t\t...options.reasoningEffort !== void 0 ? { reasoning: {
\t\t\teffort: codexWireEffort(String(options.reasoningEffort)),
\t\t\tsummary: "auto"
\t\t} } : {},
\t\tstore: false,
\t\tstream: true,
\t\tinclude: ["reasoning.encrypted_content"],
\t\t...cacheKey !== void 0 ? { prompt_cache_key: cacheKey } : {},
\t\t...wireTier === void 0 ? {} : { service_tier: wireTier }
\t};
}`
  );

  // 2. Preserve the existing single pass, including the placement of tool images.
  // Only Codex supplies the optional identity map. Other Responses routes are untouched.
  replace('function toResponsesInput(messages, system, reasoningFor) {',
    'function toResponsesInput(messages, system, reasoningFor, codexGroups) {');
  replace(`\t\t\tcase "tool-call": {
\t\t\t\tflushMessage();
\t\t\t\tconst encrypted = reasoningFor?.(String(block.id));`,
    `\t\t\tcase "tool-addition": {
\t\t\t\tconst group = role === "developer" && codexGroups?.get(block);
\t\t\t\tif (group) {
\t\t\t\t\tflushMessage();
\t\t\t\t\tinput.push({ type: "additional_tools", role: "developer", tools: toResponsesTools(group, { strict: false }) });
\t\t\t\t}
\t\t\t\tbreak;
\t\t\t}
\t\t\tcase "tool-call": {
\t\t\t\tflushMessage();
\t\t\t\tconst encrypted = reasoningFor?.(String(block.id));`);
  replace(
    '\t\tconst body = codexRequestBody(options, toResponsesInput(messages, options.system), speedTier);\n\t\treturn proxiedFetch(CODEX_API_URL, {',
    '\t\tconst body = codexProjectedBody(options, messages, speedTier);\n\t\tconst send = async (body) => proxiedFetch(CODEX_API_URL, {'
  );
  replace(
    `\t\t\tbody: await compressCodexBody(JSON.stringify(body)),
\t\t\tsignal
\t\t});`,
    `\t\t\tbody: await compressCodexBody(JSON.stringify(body)),
\t\t\tsignal
\t\t});
\t\tlet response = await send(body);
\t\t// Downgrade only a definitive protocol rejection, never a timeout,
\t\t// streamed failure, authentication challenge or quota response.
\t\tif ((response.status === 400 || response.status === 422) && body.input.some(item => item.type === "additional_tools")) {
\t\t\tconst detail = await response.clone().text().catch(() => "");
\t\t\tif (/\\badditional_tools\\b/i.test(detail) && /unsupported|not supported|unknown|invalid (?:type|value)|not (?:allowed|permitted)/i.test(detail)) {
\t\t\t\tawait response.body?.cancel().catch(() => {});
\t\t\t\tsignal?.throwIfAborted();
\t\t\t\tresponse = await send(codexProjectedBody(options, messages, speedTier, true));
\t\t\t}
\t\t}
\t\t// Codex accepts payloads above Claude's local image budget. Only react
\t\t// to a real 413. Let the host retire images preceding the current user
\t\t// turn once; never strip the input being answered or loop on text size.
\t\tif (response.status === 413 && hostSupportsImageOffload()) {
\t\t\t// Consecutive user submissions (including a picture followed by a
\t\t\t// caption) may be claimed together, with injected context between them.
\t\t\tlet start = -1;
\t\t\tfor (let i = options.messages.length - 1; i >= 0; i--) {
\t\t\t\tconst m = options.messages[i];
\t\t\t\tif (start !== -1 && (m.role === "assistant" || m.role === "tool" || m.source?.kind === "tool")) break;
\t\t\t\tif (m.role === "user" && (!m.source || m.source.kind === "user")) start = i;
\t\t\t}
\t\t\tconst offloadImages = start > 0 ? requiredImageOffloadCount(messages.slice(0, start), 0) : 0;
\t\t\tif (offloadImages > 0) {
\t\t\t\tawait response.body?.cancel().catch(() => {});
\t\t\t\tsignal?.throwIfAborted();
\t\t\t\tthrow new LlmError("codex API rejected request size (HTTP 413); offload prior images", IMAGE_OFFLOAD_REQUIRED, { offloadImages });
\t\t\t}
\t\t}
\t\treturn response;`
  );

  // 3. Advertise in-history system updates on Codex models and unanimous pools.
  replace(
    `\t\t\tdefaultMaxTokens: configured?.maxTokens ?? CODEX_DEFAULT_MAX_TOKENS,
\t\t\t...reasoning === void 0 ? {} : { reasoning }`,
    `\t\t\tdefaultMaxTokens: configured?.maxTokens ?? CODEX_DEFAULT_MAX_TOKENS,
\t\t\tsystemPromptUpdate: "in-history",
\t\t\t...model === "gpt-6.3-astra" || model === "gpt-6.2-sol" ? { toolUpdate: "addition-only" } : {},
\t\t\t...reasoning === void 0 ? {} : { reasoning }`
  );
  replace(
    `\t\t\t\t...maxTokens.length > 0 ? { defaultMaxTokens: Math.min(...maxTokens) } : {},
\t\t\t\t...reasoning === void 0 ? {} : { reasoning },`,
    `\t\t\t\t...maxTokens.length > 0 ? { defaultMaxTokens: Math.min(...maxTokens) } : {},
\t\t\t\t...resolved.every((info) => info.systemPromptUpdate === "in-history") ? { systemPromptUpdate: "in-history" } : {},
\t\t\t\t...resolved.every((info) => info.toolUpdate === "addition-only") ? { toolUpdate: "addition-only" } : {},
\t\t\t\t...reasoning === void 0 ? {} : { reasoning },`
  );

  return host;
}
