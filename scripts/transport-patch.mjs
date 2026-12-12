// Keep protocol completion separate from HTTP EOF. The consumer may close the
// generator as soon as it receives finish, so cleanup belongs to the SSE reader.
export function patchTransport(host, replace) {
  host = replace(host, `* @returns events in arrival order.
*/
async function* parseSse(stream, onActivity) {`, `* @param translator - identifies a terminal event even if the consumer exits at finish.
* @returns events in arrival order.
*/
async function* parseSse(stream, onActivity, translator) {`);
  for (const protocol of ['Responses', 'Anthropic', 'ChatCompletions']) {
    const loop = `const translator = new ${protocol}StreamTranslator();
	for await (const sseEvent of parseSse(stream, onActivity))`;
    host = replace(host, loop, loop.replace('parseSse(stream, onActivity)', 'parseSse(stream, onActivity, translator)'));
  }
  host = replace(host, `		try {
			await reader.cancel();
		} catch {}
		reader.releaseLock();`, `		reader.releaseLock();
		try {
			// A terminal event can precede the HTTP trailer. Give the pool a short
			// chance to reclaim the socket; a stalled tail is cancelled by pipeTo.
			if (translator.terminated) await stream.pipeTo(new WritableStream(), { signal: AbortSignal.timeout(250) });
			else await stream.cancel();
		} catch {
			// A transport error during cleanup cannot change the original result.
		}`);

  // Match the official CLI's zstd encoding only on the Codex Responses POST.
  host = 'import { promisify } from "node:util";\nimport { zstdCompress } from "node:zlib";\n' + host;
  const endpoint = 'const CODEX_API_URL = "https://chatgpt.com/backend-api/codex/responses";';
  host = replace(host, endpoint, `${endpoint}\nconst compressCodexBody = promisify(zstdCompress);`);
  const wire = `"session-id": deterministicSessionId(options.sessionId),
				"accept": "text/event-stream",
				"content-type": "application/json",
				...attributionHeaders()
			},
			body: JSON.stringify(body),`;
  return replace(host, wire, wire
    .replace('...attributionHeaders()', '"content-encoding": "zstd",\n\t\t\t\t...attributionHeaders()')
    .replace('JSON.stringify(body)', 'await compressCodexBody(JSON.stringify(body))'));
}
