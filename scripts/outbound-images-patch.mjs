// Codex uses the host's stored image. Keep the existing per-image projection
// for other adapters, but leave Claude's aggregate preflight to Claude alone.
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
  const seam = '/**\n* The request projection for one oversized image, or undefined when it fits.';
  host = replace(host, seam, `// The host persists the oldest N image occurrences. Only a real HTTP 413 on
// a normal request can retire history, never the current batch or a summary.
async function handleImageResponse(response, provider, options, messages, signal) {
\tif (response.status !== 413 || options.purpose !== void 0 || !hostSupportsImageOffload()) return response;
\tlet start = -1;
\tfor (let i = options.messages.length - 1; i >= 0; i--) {
\t\tconst m = options.messages[i];
\t\tif (start !== -1 && (m.role === "assistant" || m.role === "tool" || m.source?.kind === "tool")) break;
\t\tif (m.role === "user" && (!m.source || m.source.kind === "user")) start = i;
\t}
\tconst offloadImages = start > 0 ? requiredImageOffloadCount(messages.slice(0, start), 0) : 0;
\tif (!offloadImages) return response;
\tawait response.body?.cancel().catch(() => {});
\tsignal?.throwIfAborted();
\tthrow new LlmError(provider + " API rejected request size (HTTP 413); offload prior images", IMAGE_OFFLOAD_REQUIRED, { offloadImages });
}
${seam}`);
  host = replace(
    host,
    '\t\tconst body = grokRequestBody(options, toResponsesInput(await resolveImages(options.messages, this.options.resolveAttachments?.(), signal), options.system));',
    `\t\tconst messages = await resolveImages(options.messages, this.options.resolveAttachments?.(), signal, CLAUDE_IMAGE_LIMIT);
\t\tconst body = grokRequestBody(options, toResponsesInput(messages, options.system));`,
  );
  host = replace(
    host,
    '\t\tconst messages = await resolveImages(options.messages, this.options.resolveAttachments?.(), signal);\n\t\tconst hasVision = messages.some((message) => message.content.some((block) => block.type === "image"));',
    `\t\tconst messages = await resolveImages(options.messages, this.options.resolveAttachments?.(), signal, CLAUDE_IMAGE_LIMIT);
\t\tconst hasImageBlock = (block, depth = 0) => block !== null && typeof block === "object" && ((block.type === "image" && "dataBase64" in block) || (block.type === "tool-result" && depth < 8 && Array.isArray(block.content) && block.content.some((part) => hasImageBlock(part, depth + 1))));
\t\tconst hasVision = messages.some((message) => Array.isArray(message.content) && message.content.some((block) => hasImageBlock(block, 0)));`,
  );
  for (const [provider, endpoint] of [['grok', 'GROK_API_URL'], ['copilot', 'wire === "responses" ? COPILOT_RESPONSES_URL : COPILOT_API_URL']]) {
    const call = `return proxiedFetch(${endpoint}, {`;
    const end = '\n\t\t});';
    const start = host.indexOf(call);
    const stop = host.indexOf(end, start);
    if (start < 0 || stop < 0) throw new Error(`Missing ${provider} image request`);
    const send = host.slice(start, stop + end.length);
    host = replace(host, send, send.replace('return proxiedFetch', 'const response = await proxiedFetch')
      + `\n\t\treturn handleImageResponse(response, "${provider}", options, messages, signal);`);
  }
  return host;
}
