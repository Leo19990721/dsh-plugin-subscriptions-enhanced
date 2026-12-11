// Keep npm CLI version discovery fresh on every hourly catalog refresh,
// raise the offline Codex client version fallback floor, and allow
// provider-settings.json to hide specific models via hiddenModels without
// locking future newly released models out of a static visibleModels whitelist.
export function patchCatalogFreshness(host, replace) {
  // 1. Shorten NpmCliVersionCache success TTL from 6 hours to 1 hour.
  host = replace(
    host,
    '\t\t\tthis.expiresAt = this.now() + 360 * 6e4;',
    '\t\t\tthis.expiresAt = this.now() + 60 * 6e4;',
  );

  // 2. Raise the offline fallback Codex client version floor (dynamic npm lookup still takes precedence).
  host = replace(
    host,
    'const CODEX_CLIENT_VERSION = "0.153.4";',
    'const CODEX_CLIENT_VERSION = "0.177.3";',
  );

  // 3. Invalidate cached npm CLI versions at the start of every hourly catalog refresh.
  host = replace(
    host,
    '\tctx.effect(() => startCatalogRefresh(async (signal) => {\n\t\tawait Promise.all([...adapters].map(async ([provider, adapter]) => {',
    '\tctx.effect(() => startCatalogRefresh(async (signal) => {\n\t\tcodexVersion.invalidate();\n\t\tclaudeVersion.invalidate();\n\t\tawait Promise.all([...adapters].map(async ([provider, adapter]) => {',
  );

  // 4. Support hiddenModels blacklist in validatePreferences and ProviderSettingsStore.visible().
  host = replace(
    host,
    '\tif (raw.visibleModels !== void 0) {\n\t\tif (!Array.isArray(raw.visibleModels) || raw.visibleModels.some((id) => typeof id !== "string" || !id.trim())) throw new Error("visibleModels must be an array of model ids");\n\t\tresult.visibleModels = [...new Set(raw.visibleModels)];\n\t}',
    '\tif (raw.visibleModels !== void 0) {\n\t\tif (!Array.isArray(raw.visibleModels) || raw.visibleModels.some((id) => typeof id !== "string" || !id.trim())) throw new Error("visibleModels must be an array of model ids");\n\t\tresult.visibleModels = [...new Set(raw.visibleModels)];\n\t}\n\tif (raw.hiddenModels !== void 0) {\n\t\tif (!Array.isArray(raw.hiddenModels) || raw.hiddenModels.some((id) => typeof id !== "string" || !id.trim())) throw new Error("hiddenModels must be an array of model ids");\n\t\tresult.hiddenModels = [...new Set(raw.hiddenModels)];\n\t}',
  );
  host = replace(
    host,
    '\tvisible(provider, model) {\n\t\tconst selected = this.current.providers[provider]?.visibleModels;\n\t\treturn selected === void 0 || selected.includes(model);\n\t}',
    '\tvisible(provider, model) {\n\t\tconst hidden = this.current.providers[provider]?.hiddenModels;\n\t\tif (hidden !== void 0 && hidden.includes(model)) return false;\n\t\tconst selected = this.current.providers[provider]?.visibleModels;\n\t\treturn selected === void 0 || selected.includes(model);\n\t}',
  );

  return host;
}
