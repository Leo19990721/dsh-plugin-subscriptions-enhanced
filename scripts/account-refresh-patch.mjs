// Only the login flow may add or replace an account. A refresh finishes against
// the exact session it started from, inside the same write chain as logout.
export function patchAccountRefresh(host, replace) {
  host = 'import { usableHttpPort } from "./agy-local-http.js";\n' + host;
  host = replace(host, 'if (port === 0) port = address.port;', `if (port === 0) {
					if (!usableHttpPort(address.port)) throw new Error("Browser cannot use this callback port");
					port = address.port;
				}`);
  host = replace(host, 'spec.ports.flatMap((port) => port === 0 ? [\n\t\t0,\n\t\t0,\n\t\t0\n\t] : [port])', 'spec.ports.flatMap((port) => port === 0 ? Array(8).fill(0) : [port])');
  host = replace(host, `	const base = fromSource !== void 0 && fromSource.accessToken !== session.accessToken ? fromSource : session;
	if (base.expiresAt > Date.now() + 6e4) return base;
	const next = await doRefresh(base);
	writeBackClaudeCodeCredentials(next, base.accessToken);
	return next;`, `	// An external account switch is not a token rotation. Never adopt a
	// different or unidentifiable login under the old account's grants.
	const identity = session.emailAddress?.trim().toLowerCase();
	const external = fromSource?.emailAddress?.trim().toLowerCase();
	const same = identity && external ? identity === external
		: fromSource && (fromSource.refreshToken === session.refreshToken || fromSource.accessToken === session.accessToken);
	if (!same) throw new LlmError("Claude Code login changed or is missing; explicitly import it again in Settings → Models", "INVALID_CREDENTIAL");
	const base = { ...session, ...fromSource, keychainBound: true };
	const rotate = base.expiresAt <= Date.now() + 6e4;
	const next = rotate ? { ...await doRefresh(base), keychainBound: true } : base;
	claudeWrites.set(next, { prior: fromSource, rotate });
	return next;`);
  host = replace(host, 'async function saveAccountSession(provider, account, session, path = authFilePath()) {', `const claudeWrites = new WeakMap();
function confirmClaudeWrite(session) {
	const pending = claudeWrites.get(session);
	if (!pending) return;
	const { prior, rotate } = pending;
	const current = readClaudeCodeCredentials();
	requireSameLogin(current, prior);
	if (current.emailAddress !== prior.emailAddress || (rotate && !writeBackClaudeCodeCredentials(session, prior.accessToken))) {
		throw new LlmError("Claude Code login changed or could not be updated; check the login and import it again", "INVALID_CREDENTIAL");
	}
	claudeWrites.delete(session);
}
function confirmCodexRefresh(entry, key, prior, session) {
	// A refresh is not a new login. Keep the durable key used by pool policy,
	// independent entries and existing routes, including legacy email keys.
	const user = codexUserKey(prior);
	const next = accountKeyOf("codex", session);
	if (prior.accountId !== session.accountId || (user && next !== user)
		|| (key === prior.accountId && key !== next)
		|| (!user && codexEmail(prior) !== codexEmail(session))
		|| (key !== next && Object.hasOwn(entry.accounts, next))) {
		throw new DOMException("Subscription identity changed during refresh; sign in again", "AbortError");
	}
}
async function saveAccountSession(provider, account, session, path = authFilePath(), expected, checkClaim) {`);
  host = replace(host, 'if (provider === "codex") account = reconcileCodexIdentity(entry, session) ?? accountKeyOf("codex", session);', `if (provider === "codex" && expected) confirmCodexRefresh(entry, account, expected, session);
			else if (provider === "codex") account = reconcileCodexIdentity(entry, session) ?? accountKeyOf("codex", session);`);
  // Preserve the key that owns settings on explicit login as well. A stable
  // user id can identify an existing fallback even if their email changed;
  // never merge two different stable users by a shared email.
  const reconcile = host.indexOf('/** Upgrade one unambiguous email fallback to the stable user key. */');
  const migrate = host.indexOf('function migrateCodex(entry) {', reconcile);
  if (reconcile < 0 || migrate <= reconcile || !host.slice(reconcile, migrate).includes('delete entry.accounts[emailKey]')) throw new Error('Expected Codex identity reconciliation');
  host = replace(host, host.slice(reconcile, migrate), `function reconcileCodexIdentity(entry, session) {
	const key = accountKeyOf("codex", session);
	const user = codexUserKey(session);
	if (!user) {
		if (entry.accounts[key] && codexUserKey(entry.accounts[key])) throw new LlmError("Cannot confirm Codex account identity; sign in again", "INVALID_CREDENTIAL");
		return key;
	}
	if (Object.hasOwn(entry.accounts, user)) return user;
	const matches = Object.entries(entry.accounts).filter(([, prior]) => codexUserKey(prior) === user);
	if (matches.length > 1) throw new LlmError("Ambiguous Codex account; check the logins in Settings", "INVALID_CREDENTIAL");
	if (matches.length === 1) return matches[0][0];
	const email = codexEmail(session);
	const fallback = email && JSON.stringify([session.accountId, "email", email]);
	const prior = fallback && entry.accounts[fallback];
	return prior && !codexUserKey(prior) && codexEmail(prior) === email ? fallback : user;
}
`);
  host = replace(host, 'const writeChains = /* @__PURE__ */ new Map();', 'const writeChains = globalThis[Symbol.for("dsh-subscriptions-enhanced.auth-writes")] ??= new Map();');
  host = replace(host, 'async function writeStore(store, path) {', 'async function writeStore(store, path, beforeCommit) {');
  const write = 'await writeFile(tmp, JSON.stringify(document, null, 2), { mode: 384 });\n\t\tawait chmod(tmp, 384);';
  host = replace(host, write, write + '\n\t\tbeforeCommit?.();');
  host = replace(host, '[account]: session\n\t\t\t}\n\t\t};\n\t\tawait writeStore(store, path);', `[account]: session
			}
		};
		await writeStore(store, path, () => {
			checkClaim?.();
			if (expected && provider === "claude") confirmClaudeWrite(session);
		});
		return account;`);
  host = replace(host, `	assertSessionShape(provider, account, session);
	return serialize(path, async () => {
		const store = await loadStore(path);
		const entry = store[provider];`, `	assertSessionShape(provider, account, session);
	return serialize(path, async () => {
		const store = await loadStore(path);
		const entry = store[provider];
		if (expected) requireSameLogin(entry?.accounts[resolveAccount(entry, account)], expected);`);
  host = replace(host, `async function deleteAccountSession(provider, account, path = authFilePath()) {
	return serialize(path, async () => {
		const store = await loadStore(path);
		const entry = store[provider];`, `async function deleteAccountSession(provider, account, path = authFilePath(), expected) {
	return serialize(path, async () => {
		const store = await loadStore(path);
		const entry = store[provider];
		if (expected) requireSameLogin(entry?.accounts[resolveAccount(entry, account)], expected);`);
  host = replace(host, `	/** The session whose refresh token the in-flight refresh is spending. */
	attempted;`, '');
  host = replace(host, 'var TokenManager = class {', `function requireSameLogin(current, expected) {
	if (!current || current.accessToken !== expected.accessToken || current.refreshToken !== expected.refreshToken || current.expiresAt !== expected.expiresAt)
		throw new DOMException("Subscription login changed while refreshing", "AbortError");
}
var TokenManager = class {`);
  const start = host.indexOf('\t\tthis.inflight ??= this.doRefresh(session)');
  const end = host.indexOf('\n\t}\n};', start);
  if (start < 0 || end < start || !host.slice(start, end).endsWith('await this.options.save(next);\n\t\treturn next;')) throw new Error('Expected subscription refresh transaction');
  host = replace(host, host.slice(start, end), `		const existing = this.inflight;
		if (existing) {
			requireSameLogin(session, existing.session);
		} else {
			this.inflight = { session, pending: this.doRefresh(session).finally(() => { this.inflight = void 0; }) };
		}
		try { return await this.inflight.pending; }
		catch (error) {
			if (error?.name === "AbortError" || isMissingOrInvalidCredential(error)) throw error;
			if (!forceRefresh && session.expiresAt > Date.now()) {
				requireSameLogin(await this.options.load(), session);
				return session;
			}
			throw error instanceof LlmError ? error : new LlmError(this.options.displayName + " token refresh failed", "AUTH", { cause: error });
		}
	}
	async doRefresh(session) {
		requireSameLogin(await this.options.load(), session);
		let next;
		try { next = await this.options.refresh(session); }
		catch (error) {
			if (!this.options.isPermanent(error)) throw error;
			await this.options.remove(session);
			this.options.onRemoved?.();
			throw new LlmError(this.options.displayName + " login expired or was revoked; log in again via Settings → Models", "INVALID_CREDENTIAL", { cause: error });
		}
		await this.options.save(next, session);
		return next;`);
  host = replace(host, 'save: (account, session) => saveAccountSession(provider, account, session),', 'save: (account, session, expected) => saveAccountSession(provider, account, session, void 0, expected),');
  host = replace(host, 'remove: (account) => deleteAccountSession(provider, account),', 'remove: (account, expected) => deleteAccountSession(provider, account, void 0, expected),');
  host = replace(host, `save: async (session) => {
					await io.save(boundAccount, session);`, `save: async (session, expected) => {
					await io.save(boundAccount, session, expected);`);
  host = replace(host, 'remove: () => io.remove(boundAccount),', 'remove: expected => io.remove(boundAccount, expected),');
  return patchLoginClaims(host, replace);
}

function patchLoginClaims(host, replace) {
  // Claim before the first asynchronous flow setup. A cancel, logout or HMR
  // can land before the provider has even returned a cancellable attempt.
  const start = host.indexOf('\tasync login(provider, method) {');
  const end = host.indexOf('\n\t/**\n\t* Take ownership', start);
  if (start < 0 || end < start || !host.slice(start, end).includes('this.completeDevice(provider, attempt$1);')) throw new Error('Expected login flow setup');
  host = replace(host, host.slice(start, end), `\tstarting = new Set();
	async login(provider, method) {
		if (!PROVIDER_IDS.includes(provider)) throw new BadRequest("unsupported subscription provider");
		if (this.starting.has(provider)) throw new Error("A login attempt is already starting");
		this.starting.add(provider);
		try {
			if (provider === "claude" && method !== "oauth") {
				const imported = this.readClaudeCreds();
				if (imported !== void 0) {
					const claim = this.claim(provider);
					this.flows.pending(provider)?.cancel();
					const session = { ...imported, keychainBound: true };
					await this.persist(provider, session, claim);
					this.requireClaim(provider, claim);
					this.lastError.delete(provider);
					this.onAuthChanged(provider, accountKeyOf(provider, session));
					return { authorizeUrl: "" };
				}
				if (method === "keychain") throw new Error("no Claude Code credentials found; run it and log in first, or choose the browser flow");
			}
			const device = provider === "copilot";
			const manager = device ? this.deviceFlows : this.flows;
			if (manager.pending(provider)) throw new Error("A login attempt is already in progress");
			const claim = this.claim(provider);
			const spec = device ? copilotDeviceFlow() : provider === "grok" ? await grokFlow() : provider === "codex" ? codexFlow : claudeFlow;
			this.requireClaim(provider, claim);
			const attempt = await manager.start(provider, spec);
			if (this.claims.get(provider) !== claim) {
				// No completion owns the callback yet. Observe cancellation before
				// rejecting it, including an OAuth listener still binding its port.
				(device ? attempt.waitToken() : attempt.waitCode()).catch(() => {});
				attempt.cancel();
			}
			this.requireClaim(provider, claim);
			this.beginFinalizing(provider);
			this.completions.set(provider, this.complete(provider, attempt, claim));
			return device ? { authorizeUrl: attempt.verificationUrl, userCode: attempt.userCode } : { authorizeUrl: attempt.authorizeUrl };
		} finally { this.starting.delete(provider); }
	}
	requireClaim(provider, claim) {
		if (this.claims.get(provider) !== claim) throw new DOMException("login cancelled", "AbortError");
	}`);
  host = replace(host, 'busy: this.flows.isBusy(provider)', 'busy: this.starting.has(provider) || this.flows.isBusy(provider)');
  const device = host.indexOf('\t/** Drive one device-flow attempt');
  const exchange = host.indexOf('\t/** Token exchange for one OAuth code;', device);
  if (device < 0 || exchange < device || !host.slice(device, exchange).includes('completeCopilotLogin(await attempt.waitToken())')) throw new Error('Expected device-flow completion');
  host = replace(host, host.slice(device, exchange), '');
  host = replace(host, `const code = await attempt.waitCode();
			const session = await this.exchange(provider, code, attempt);
			if (this.claims.get(provider) !== claim) return;
			await this.persist(provider, session);`, `const device = provider === "copilot";
			const code = await (device ? attempt.waitToken() : attempt.waitCode());
			this.requireClaim(provider, claim);
			const session = await (device ? completeCopilotLogin(code) : this.exchange(provider, code, attempt));
			this.requireClaim(provider, claim);
			const savedKey = await this.persist(provider, session, claim);
			this.requireClaim(provider, claim);`);
  host = replace(host, '\n\t\t\tthis.onAuthChanged(provider, accountKeyOf(provider, session));\n\t\t} catch (error) {', '\n\t\t\tthis.onAuthChanged(provider, savedKey);\n\t\t} catch (error) {');
  host = replace(host, `persist(provider, session) {
		return saveAccountSession(provider, accountKeyOf(provider, session), session);`, `persist(provider, session, claim) {
		return saveAccountSession(provider, accountKeyOf(provider, session), session, void 0, void 0, () => this.requireClaim(provider, claim));`);
  return replace(host, 'function registerAuthRpc(ctx, controller, speed, proxy = void 0, modelDefaults = void 0, providerSettings = void 0) {', `function registerAuthRpc(ctx, controller, speed, proxy = void 0, modelDefaults = void 0, providerSettings = void 0) {
	ctx.effect(() => () => { for (const provider of PROVIDER_IDS) controller.cancel(provider); });`);
}
