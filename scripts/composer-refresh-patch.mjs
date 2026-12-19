// Keep the upstream controls and translations. Replace only their refresh paths.
export function patchComposerRefresh(client, replaceOnce) {
  const replace = (from, to) => { client = replaceOnce(client, from, to); };
  function section(start, end, value) {
    const a = client.indexOf(start), b = client.indexOf(end, a + start.length);
    if (a < 0 || b < 0 || a !== client.lastIndexOf(start)) throw new Error(`Composer refresh seam changed: ${start}`);
    replace(client.slice(a, b), value);
  }
  replace('const remoteQuotaClient = installRemoteQuotaClient(ctx, connection);', `const remoteQuotaClient = installRemoteQuotaClient(ctx, connection);
	const composer = installComposerRefresh(ctx, connection, remoteQuotaClient);`);
  replace('loadSpeed: createSpeedLoader(connection, models, sessionId),\n\t\t\tsetSpeed: createSpeedSetter(connection, sessionId, models)', `sessionId, composer, remoteQuotaClient,
			hooks: { speedModel: composer.directory(sessionId) }`);
  replace('}, SpeedSelect));', '}, ComposerSpeed));');
  replace('\tconst models = () => ctx.get("modelDirectories");\n', '');
  section('/**\n* The `currentModel` half of the inject face:', '/**\n* Compact time-remaining label', '');
  section('/** How often the badge re-reads the session', '/** Distance between the trigger', '');
  replace('\tconst [selection, setSelection] = (0, react.useState)(void 0);\n', '');
  replace('\tconst currentRef = (0, react.useRef)(currentModel);\n\tcurrentRef.current = currentModel;\n', '');
	// Cancel before the next roster read: a hidden or unmounted badge must not fan
	// out status replies to every account, even when a transport ignores abort.
  replace('const inflightRef = (0, react.useRef)(false);\n\tconst cacheSyncRequested', 'const inflightRef = react.useRef();\n\tconst cacheSyncRequested');
  replace('if (rpc === void 0) return;\n\t\tif (inflightRef.current)', 'if (!rpc || !mountedRef.current || document.visibilityState === "hidden") return;\n\t\tif (inflightRef.current)');
  replace('inflightRef.current = true;\n\t\tconst revision', 'const request = inflightRef.current = new AbortController();\n\t\tconst revision');
  replace('statusRef.current : await callSubscriptionsAuth(rpc, "status", {});\n\t\t\tif (!statusResp) return;', 'statusRef.current : await callSubscriptionsAuth(rpc, "status", {}, request.signal);\n\t\t\tif (!statusResp || request.signal.aborted || document.visibilityState === "hidden") return;');
  replace('account: account.key\n\t\t\t\t});\n\t\t\t\tif (!usage)', 'account: account.key\n\t\t\t\t}, request.signal);\n\t\t\t\tif (!usage)');
  replace('if (!mountedRef.current) return;\n\t\t\tfor (const [index, result] of results.entries())', 'if (!mountedRef.current || request.signal.aborted) return;\n\t\t\tfor (const [index, result] of results.entries())');
  replace('inflightRef.current = false;\n\t\t\tif (cacheSyncRequested.current', 'if (inflightRef.current !== request) return;\n\t\t\tinflightRef.current = undefined;\n\t\t\tif (cacheSyncRequested.current');
  section('\t\tif (displayMode === "hidden") return;\n\t\trefresh();', '\tconst pos = enhancedAnchoredPosition(', `		if (displayMode === "hidden") return;
		refresh();
		const timer = setInterval(() => refresh(), USAGE_POLL_INTERVAL_MS);
		return () => {
			clearInterval(timer);
			inflightRef.current?.abort();
			inflightRef.current = undefined;
			cacheSyncRequested.current = false;
		};
	}, [refresh, displayMode]);
	react.useEffect(() => {
		if (selection) setLastSubscription(previous => retainSubscriptionSelection(previous, selection));
	}, [selection]);
`);
  // Never put a response from a previous login / Host into the shared quota cache.
  replace('const request = payload;\n\tconst usageKey', 'const epoch = cache(rpc).epoch;\n\tconst request = payload;\n\tconst usageKey');
  replace('} catch (error) {\n\t\tif (usageKey) failUsage(rpc, usageKey);', '} catch (error) {\n\t\tif (usageKey && !signal?.aborted && epoch === cache(rpc).epoch) failUsage(rpc, usageKey);');
  replace('if (!result.ok) {\n\t\tif (usageKey)', 'if (signal?.aborted || ((usageKey || endpoint === "status") && epoch !== cache(rpc).epoch)) throw new Error("Subscription request expired");\n\tif (!result.ok) {\n\t\tif (usageKey)');
  replace('for (const key of lastKnownRef.current.keys()) failUsage(rpc, key);', 'if (!mountedRef.current || request.signal.aborted) return;\n\t\t\tfor (const key of lastKnownRef.current.keys()) failUsage(rpc, key);');
  section('/**\n* The `loadSpeed` half of the inject face:', '\t\tconst state = await callSubscriptionsAuth(connection.rpc, "speed",', `function createSpeedLoader(connection, sessionId, composer) {
	return async (signal) => {
		const { epoch } = composer.getSnapshot();
		const current = composer.selection(sessionId);
		if (!current) return { visible: false };
`);
  replace('...current?.provider === "codex" ? { model: current.model } : {}\n\t\t});', 'model: current.model\n\t\t}, signal);');
  replace('const latest = (await directory?.load())?.current ?? null;', 'const latest = composer.getSnapshot().epoch === epoch ? composer.selection(sessionId) : undefined;');
  replace('async function callSubscriptionsAuth(rpc, endpoint, payload) {', 'async function callSubscriptionsAuth(rpc, endpoint, payload, signal) {');
  replace('`${SUBSCRIPTIONS_AUTH_PREFIX}${endpoint}`, payload);', '`${SUBSCRIPTIONS_AUTH_PREFIX}${endpoint}`, payload, ...(signal ? [signal] : []));');
  section('function createSpeedSetter(connection, sessionId, models) {', '\t\t\tawait callSubscriptionsAuth(connection.rpc, "setSpeed",', `function createSpeedSetter(connection, sessionId, composer) {
	return async (tier, displayedModel) => {
		try {
			const current = composer.selection(sessionId);
			if (!current || (displayedModel !== undefined && current.model !== displayedModel)) return false;
`);
  replace('const state = await createSpeedLoader(connection, models, session.sessionId)();', 'const { epoch } = composer.getSnapshot();\n\t\t\t\t\tconst state = await createSpeedLoader(connection, session.sessionId, composer)();');
  replace('return { id, label, detail, active: id === state.tier };', 'return { id, label, detail, active: id === state.tier, model: state.model, sessionId: session.sessionId, epoch };');
  replace('await createSpeedSetter(connection, session.sessionId, models)(option.id);', `if (option.epoch !== composer.getSnapshot().epoch || option.sessionId !== session.sessionId ||
						!await composer.setter(session.sessionId)(option.id, option.model)) throw new Error(t("commandFastUnavailable"));
					composer.changed(session.sessionId);`);
  section('const TIERS = ["standard", "fast"];', 'function SpeedSelect(', 'const TIERS = ["standard", "fast"];\n');
  replace('function SpeedSelect({ loadSpeed, setSpeed, t })', 'function SpeedSelect({ sessionId, composer, model, t })');
  section('\tconst loadRef = (0, react.useRef)(loadSpeed);', '\t(0, react.useEffect)(() => {\n\t\tif (!open) return;', `	const mounted = react.useRef(false);
	const control = react.useRef();
	const refresh = () => control.current?.refresh();
	const setSpeed = composer.setter(sessionId);
	react.useEffect(() => {
		mounted.current = true;
		const handle = composer.watchSpeed(sessionId, model.current.model, setState);
		control.current = handle;
		return () => { mounted.current = false; control.current = undefined; handle.dispose(); };
	}, [sessionId, composer, model.current.model, model.groups]);
`);
  replace('if (loadSpeed === void 0 || setSpeed === void 0 || state === null || !state.visible)', 'if (!state?.visible || state.model !== model.current.model)');
  return client;
}
