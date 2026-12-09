// Align Codex, Grok, and Copilot outbound image handling with Claude:
// downscale oversized images via CLAUDE_IMAGE_LIMIT, trigger host image offload
// when inline base64 exceeds CLAUDE_REQUEST_IMAGE_BUDGET, and scan tool-result
// blocks recursively when computing Copilot's copilot-vision-request header.
export function patchOutboundImages(host, replace) {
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
