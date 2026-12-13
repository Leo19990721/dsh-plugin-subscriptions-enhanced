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

  // 2. Project system messages in place into `developer` messages for CodexAdapter only.
  replace(
    '\t\tconst body = codexRequestBody(options, toResponsesInput(messages, options.system), speedTier);',
    '\t\tconst body = codexRequestBody(options, toResponsesInput(projectCodexSystemMessages(messages, options.system), void 0), speedTier);'
  );

  // 3. Advertise in-history system updates on Codex models and unanimous pools.
  replace(
    `\t\t\tdefaultMaxTokens: configured?.maxTokens ?? CODEX_DEFAULT_MAX_TOKENS,
\t\t\t...reasoning === void 0 ? {} : { reasoning }`,
    `\t\t\tdefaultMaxTokens: configured?.maxTokens ?? CODEX_DEFAULT_MAX_TOKENS,
\t\t\tsystemPromptUpdate: "in-history",
\t\t\t...reasoning === void 0 ? {} : { reasoning }`
  );
  replace(
    `\t\t\t\t...maxTokens.length > 0 ? { defaultMaxTokens: Math.min(...maxTokens) } : {},
\t\t\t\t...reasoning === void 0 ? {} : { reasoning },`,
    `\t\t\t\t...maxTokens.length > 0 ? { defaultMaxTokens: Math.min(...maxTokens) } : {},
\t\t\t\t...resolved.every((info) => info.systemPromptUpdate === "in-history") ? { systemPromptUpdate: "in-history" } : {},
\t\t\t\t...reasoning === void 0 ? {} : { reasoning },`
  );

  return host;
}
