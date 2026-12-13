// Align Codex, Grok, and Copilot outbound image handling with Claude:
// downscale oversized images via CLAUDE_IMAGE_LIMIT, carry both legacy
// (`maxPixels`/`maxBytes`) and DSH 0.3.0 (`maxImageBytes`/`imageTargetBytes`)
// request target fields, trigger host image offload when inline base64 exceeds
// CLAUDE_REQUEST_IMAGE_BUDGET, and scan tool-result blocks recursively when
// computing Copilot's copilot-vision-request header.
export function patchOutboundImages(host, replace) {
  host = replace(
    host,
    `function imageRequestTarget(ref, limit) {
\tconst longEdge = Math.max(ref.width, ref.height);
\tif (!(longEdge > limit.maxEdge)) return void 0;
\tconst short = (edge) => Math.max(1, Math.floor(edge * limit.maxEdge / longEdge));
\tconst width = ref.width >= ref.height ? limit.maxEdge : short(ref.width);
\tconst height = ref.width >= ref.height ? short(ref.height) : limit.maxEdge;
\treturn {
\t\twidth,
\t\theight,
\t\tmaxPixels: width * height,
\t\tmaxBytes: limit.maxBytes
\t};
}`,
    `function imageRequestTarget(ref, limit) {
\tconst hasDims = Number.isFinite(ref?.width) && ref.width > 0 && Number.isFinite(ref?.height) && ref.height > 0;
\tconst longEdge = hasDims ? Math.max(ref.width, ref.height) : 0;
\tconst needsResize = longEdge > limit.maxEdge;
\tconst needsByteCap = Number.isFinite(ref?.bytes) && ref.bytes > limit.maxBytes;
\tif (!needsResize && !needsByteCap) return void 0;
\tlet width, height;
\tif (!hasDims) {
\t\twidth = limit.maxEdge;
\t\theight = limit.maxEdge;
\t} else if (needsResize) {
\t\tconst short = (edge) => Math.max(1, Math.round((edge / longEdge) * limit.maxEdge));
\t\twidth = ref.width >= ref.height ? limit.maxEdge : short(ref.width);
\t\theight = ref.width >= ref.height ? short(ref.height) : limit.maxEdge;
\t} else {
\t\twidth = Math.max(1, Math.floor(ref.width));
\t\theight = Math.max(1, Math.floor(ref.height));
\t}
\tconst maxImageBytes = Math.max(1, Math.floor(limit.maxBytes));
\treturn {
\t\twidth,
\t\theight,
\t\tmaxPixels: width * height,
\t\tmaxBytes: maxImageBytes,
\t\tmaxImageBytes,
\t\timageTargetBytes: maxImageBytes
\t};
}`,
  );
  host = replace(
    host,
    `\t\tif (target !== void 0) try {
\t\t\tconst version = await attachments.readImageRequest(ref, target, signal);
\t\t\treturn {
\t\t\t\tdata: version.data,
\t\t\t\tmediaType: version.mediaType,
\t\t\t\tref: version.attachment
\t\t\t};
\t\t} catch (error) {
\t\t\tif (signal?.aborted) throw error;
\t\t}`,
    `\t\tif (target !== void 0 && typeof attachments.readImageRequest === "function") try {
\t\t\tconst version = await attachments.readImageRequest(ref, target, signal);
\t\t\tif (version?.data?.byteLength) return {
\t\t\t\tdata: version.data,
\t\t\t\tmediaType: version.mediaType ?? version.attachment?.mediaType ?? version.ref?.mediaType ?? ref.mediaType,
\t\t\t\tref: version.attachment ?? version.ref ?? ref
\t\t\t};
\t\t} catch (error) {
\t\t\tif (signal?.aborted) throw error;
\t\t}`,
  );
  host = replace(
    host,
    '\t\tconst messages = await resolveImages(projectCodexMessages(options.messages), this.options.resolveAttachments?.(), signal);',
    `\t\tconst messages = await resolveImages(projectCodexMessages(options.messages), this.options.resolveAttachments?.(), signal, CLAUDE_IMAGE_LIMIT);
\t\tif (hostSupportsImageOffload()) {
\t\t\tconst offloadImages = requiredImageOffloadCount(messages, CLAUDE_REQUEST_IMAGE_BUDGET);
\t\t\tif (offloadImages > 0) throw new LlmError(\`codex request images exceed the \${CLAUDE_REQUEST_IMAGE_BUDGET}-byte base64 budget; \${offloadImages} more oldest image(s) must be offloaded\`, IMAGE_OFFLOAD_REQUIRED, { offloadImages });
\t\t}`,
  );
  host = replace(
    host,
    '\t\tconst body = grokRequestBody(options, toResponsesInput(await resolveImages(options.messages, this.options.resolveAttachments?.(), signal), options.system));',
    `\t\tconst messages = await resolveImages(options.messages, this.options.resolveAttachments?.(), signal, CLAUDE_IMAGE_LIMIT);
\t\tif (hostSupportsImageOffload()) {
\t\t\tconst offloadImages = requiredImageOffloadCount(messages, CLAUDE_REQUEST_IMAGE_BUDGET);
\t\t\tif (offloadImages > 0) throw new LlmError(\`grok request images exceed the \${CLAUDE_REQUEST_IMAGE_BUDGET}-byte base64 budget; \${offloadImages} more oldest image(s) must be offloaded\`, IMAGE_OFFLOAD_REQUIRED, { offloadImages });
\t\t}
\t\tconst body = grokRequestBody(options, toResponsesInput(messages, options.system));`,
  );
  host = replace(
    host,
    '\t\tconst messages = await resolveImages(options.messages, this.options.resolveAttachments?.(), signal);\n\t\tconst hasVision = messages.some((message) => message.content.some((block) => block.type === "image"));',
    `\t\tconst messages = await resolveImages(options.messages, this.options.resolveAttachments?.(), signal, CLAUDE_IMAGE_LIMIT);
\t\tif (hostSupportsImageOffload()) {
\t\t\tconst offloadImages = requiredImageOffloadCount(messages, CLAUDE_REQUEST_IMAGE_BUDGET);
\t\t\tif (offloadImages > 0) throw new LlmError(\`copilot request images exceed the \${CLAUDE_REQUEST_IMAGE_BUDGET}-byte base64 budget; \${offloadImages} more oldest image(s) must be offloaded\`, IMAGE_OFFLOAD_REQUIRED, { offloadImages });
\t\t}
\t\tconst hasImageBlock = (block, depth = 0) => block !== null && typeof block === "object" && ((block.type === "image" && "dataBase64" in block) || (block.type === "tool-result" && depth < 8 && Array.isArray(block.content) && block.content.some((part) => hasImageBlock(part, depth + 1))));
\t\tconst hasVision = messages.some((message) => Array.isArray(message.content) && message.content.some((block) => hasImageBlock(block, 0)));`,
  );
  return host;
}
