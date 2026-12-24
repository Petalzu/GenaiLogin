let vscode;
function bindVscode(shim) { vscode = shim; }
const transportCode = error => require('./bridge-stream.cjs').transportCode(error);
const { isDeepSeekModel } = require('./deepseek-model.cjs');

let stopActive;

class DashboardProvider {
	constructor(getState, actions, onError, onVisibility) {
		this.onVisibility = onVisibility;
		this.getState = getState;
		this.actions = actions;
		this.onError = onError;
		this.view = undefined;
		this.revision = 0;
		this.messageSubscription = undefined;
		this.disposeSubscription = undefined;
	}

	resolveWebviewView(view) {
		this.dispose();
		this.view = view;
		view.webview.options = { enableScripts: true };
		this.messageSubscription = view.webview.onDidReceiveMessage(message => {
			if (message?.command === 'ready' || message?.command === 'refresh') {
				this.refresh();
				return;
			}
			const action = this.actions[message?.command];
			if (action) Promise.resolve(action()).catch(this.onError);
		});
		view.webview.html = require('./dashboard.cjs').dashboardHtml(this.getState());
		this.visibilitySubscription = view.onDidChangeVisibility(() => {
			if (view.visible) this.refresh();
			this.onVisibility(view.visible);
		});
		this.disposeSubscription = view.onDidDispose(() => this.dispose());
		this.onVisibility(view.visible);
	}

	refreshUsage() {
		this.revision++;
		if (!this.view?.visible || this.usageTimer || this.refreshView) return;
		this.usageTimer = setTimeout(() => this.refresh(), 32);
		this.usageTimer.unref?.();
	}

	refresh() {
		this.revision++;
		clearTimeout(this.usageTimer);
		this.usageTimer = undefined;
		const view = this.view;
		if (!view?.visible || this.refreshView === view) return;
		this.refreshView = view;
		queueMicrotask(() => {
			if (this.refreshView !== view) return;
			this.refreshView = undefined;
			if (this.view === view && view.visible) view.webview.postMessage({ type: 'state', data: this.getState() });
		});
	}

	dispose() {
		clearTimeout(this.usageTimer);
		this.usageTimer = undefined;
		this.onVisibility(false);
		this.visibilitySubscription?.dispose();
		this.messageSubscription?.dispose();
		this.disposeSubscription?.dispose();
		this.visibilitySubscription = this.messageSubscription = this.disposeSubscription = undefined;
		this.refreshView = undefined;
		this.view = undefined;
	}
}

// The platform answers image generation with its internal file descriptors
// ([{ id, url, name, content_type }]); OpenAI Images clients expect the decoded
// bytes inline, so the proxy downloads each platform file and re-wraps it as
// data[].b64_json, or a Markdown data URL for image chat.
async function convertImageResponse(payload, downloadImage, format = bytes => ({ b64_json: bytes.toString('base64') })) {
	const entries = Array.isArray(payload) ? payload : [];
	if (entries.length > 6) throw new Error('Too many generated images');
	const data = [];
	let remaining = 20 * 1024 * 1024;
	for (const entry of entries) {
		if (!entry || typeof entry.url !== 'string' || !entry.url.trim()) throw new Error('Invalid image file reference');
		const bytes = await downloadImage(entry.url, remaining);
		const mime = detectImageMimeType(bytes);
		if (!mime) throw new Error('Unsupported image file format');
		remaining -= bytes.length;
		data.push(format(bytes, mime));
	}
	return data;
}

async function readImageResponseBody(response, lifetime, limit) {
	const { waitForSignal } = require('./bridge-stream.cjs');
	lifetime.signal.throwIfAborted();
	if (!response.body) throw new Error('Empty image response');
	const reader = response.body.getReader();
	const chunks = [];
	let size = 0, complete = false;
	try {
		if (Number(response.headers.get('content-length')) > limit) throw new Error('Image response too large');
		while (true) {
			const { done, value } = await waitForSignal(reader.read(), lifetime.signal);
			if (done) { complete = true; break; }
			size += value.byteLength;
			if (size > limit) throw new Error('Image response too large');
			lifetime.touch();
			chunks.push(value);
		}
		return Buffer.concat(chunks, size);
	} finally {
		if (!complete) await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

const imageChatModelPattern = /^qwen-image(?:-[\w.]+)*$/i;

function isImageChatModel(model) {
	return typeof model === 'string' && imageChatModelPattern.test(model.trim());
}

// Image chats arrive as regular chat completions; only the last user message is
// the prompt, while system prompts and tool priming are ignored.
function extractImagePrompt(messages) {
	if (!Array.isArray(messages)) return '';
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (!message || message.role !== 'user') continue;
		if (typeof message.content === 'string') return message.content.trim();
		if (Array.isArray(message.content)) {
			const text = message.content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n').trim();
			return text;
		}
		return '';
	}
	return '';
}

function detectImageMimeType(bytes) {
	if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
	if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
	if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'image/gif';
	return undefined;
}

async function activate(context) {
	const output = vscode.window.createOutputChannel('GENAI Login');
	context.subscriptions.push(output);
	const traceEvents = [];
	const lastLogged = new Map();
	let traceSequence = 0, sharedTraceInstance, sharedTraceSequence = 0;
	const trace = (message, repeatKey) => {
		const now = Date.now();
		if (repeatKey) {
			const previous = lastLogged.get(repeatKey);
			if (previous !== undefined && now >= previous && now - previous < 60000) return;
			lastLogged.delete(repeatKey);
			lastLogged.set(repeatKey, now);
			if (lastLogged.size > 64) lastLogged.delete(lastLogged.keys().next().value);
		}
		const text = `${new Date(now).toISOString()} ${message}`;
		output.appendLine(text);
		traceEvents.push({ id: ++traceSequence, message: text.slice(0, 1024) });
		if (traceEvents.length > 64) traceEvents.shift();
	};
	let history;
	const getHistory = () => {
		if (!history) {
			getStats();
			const { createHistory, createHistoryFiles } = require('./stats.cjs');
			const files = context.globalStorageUri ? createHistoryFiles(vscode.workspace.fs,
				vscode.Uri.joinPath(context.globalStorageUri, 'usage-history'), vscode.Uri.joinPath,
				() => trace('An unreadable history record was preserved and skipped; other totals remain available.')) : undefined;
			history = createHistory(context.globalState, () => trace('History storage unavailable; totals may be incomplete or fail to survive reload.'), files);
		}
		return history;
	};
	let server, listenerController, listenerReady = false, listenerStartPromise, requestHandler, connectPromise;
	let connectionVersion = 0, automaticLoginBlocked = false;
	let automaticRetryAt = 0, automaticFailures = 0;
	const idleStandbyMs = 30 * 60 * 1000;
	let idleStandbyAt, requiresExplicitReconnect;
	// A server-requested pause belongs to the listener, including transitions back to standby.
	const sessionCooldown = { until: 0 };
	let active, authentication, keepaliveTimer, keepaliveOwner, reconnectActive, diagnosticActive = false;
	let state = 'Disconnected';
	let connection = 'disconnected', loginPhase;
	const pendingActions = new Map();
	let dashboard;
	const sharedStatusPollMs = 2000;
	const sharedStatusTimeoutMs = 1500;
	const sharedStatusGraceMs = 5000; // Covers one missed poll plus its response deadline.
	const sharedFullStatusMs = 30000; // Recheck history sources without change notifications.
	let sharedState, sharedStateFreshness, syncInFlight, syncDisposed = false;
	let lastStatusKey, statusSequence = 0;
	const syncController = new AbortController();
	let syncTimer;
	let keepaliveInfo = { state: 'idle', lastCheckAt: null };
	let sessionPersistence, sessionPersistenceInfo = 'idle';
	const configuredPort = vscode.workspace.getConfiguration('genai-login').get('port', 58380);
	const stats = { port: Number.isInteger(configuredPort) && configuredPort >= 1024 && configuredPort <= 65535 ? configuredPort : 58380, connectedAt: null };
	const getStats = () => {
		if (!stats.models) Object.assign(stats, require('./stats.cjs').createStats(stats.port), { connectedAt: stats.connectedAt });
		return stats;
	};
	const sharedControl = require('./shared-control.cjs').createSharedControl(context.globalStorageUri?.fsPath, stats.port);
	let controlState, listenerInstance, standbyModelsBody, resumeSavedSession = false;
	let admission;
	const getAdmission = () => {
		if (!admission) {
			const { createBridgeAdmission } = require('./bridge-stream.cjs');
			const configuration = vscode.workspace.getConfiguration('genai-login');
			const bounded = (name, fallback, minimum, maximum) => {
				const value = configuration.get(name, fallback);
				return Number.isInteger(value) && value >= minimum && value <= maximum ? value : fallback;
			};
			admission = createBridgeAdmission({ maxActive: bounded('maxConcurrentRequests', 32, 1, 256),
				maxQueued: bounded('maxQueuedRequests', 64, 0, 1024),
				maxBytes: bounded('maxBufferedRequestMiB', 128, 40, 2048) * 1024 * 1024,
				queueTimeoutMs: bounded('queueTimeoutSeconds', 60, 1, 600) * 1000 });
		}
		return admission;
	};
	let upstream;
	const getUpstream = signal => {
		signal.throwIfAborted();
		if (!upstream) {
			const { Agent, fetch } = require('./upstream.cjs');
			upstream = { fetch, dispatcher: new Agent({
				connect: { keepAlive: true, keepAliveInitialDelay: 15000 } }) };
		}
		return upstream;
	};
	const status = value => {
		state = value;
		connection = value.startsWith('Connected') ? 'connected' : value === 'Authenticating' ? 'authenticating' : value === 'Connecting' ? 'connecting' : value === 'Disconnected' ? 'disconnected' : 'error';
		if (connection !== 'authenticating') loginPhase = undefined;
		dashboard?.refresh();
	};
	const historySnapshot = () => ({
		history: context.globalStorageUri && (!history || history.state() !== 'ready') ? undefined : getHistory().snapshot(),
		historyState: history?.state() || (context.globalStorageUri ? 'loading' : 'ready')
	});
	const localSnapshot = (includeUsage = true) => {
		const bridge = admission?.snapshot();
		const snapshot = {
			status: state,
			connection, loginPhase, active: Boolean(active), listening: listenerReady, shared: false,
			sharedControl: 1, sharedActions: 1, instance: listenerInstance,
			pendingActions: [...new Set([...pendingActions.keys(), ...(controlState?.mode === 'configuring' ? ['credentials'] : [])])],
			port: stats.port, connectedAt: stats.connectedAt,
			idleStandbyAt: bridge?.active || bridge?.queued ? undefined : idleStandbyAt,
			keepalive: { ...keepaliveInfo }, sessionPersistence: sessionPersistenceInfo,
			models: []
		};
		if (!includeUsage) return snapshot;
		getStats();
		const { modelUsageRows, DEEPSEEK_PRICING } = require('./stats.cjs');
		return { ...snapshot,
			bridge,
			...historySnapshot(),
			requests: stats.requests,
			tokensIn: stats.tokensIn,
			tokensOut: stats.tokensOut,
			usageReports: stats.usageReports,
			usageMissing: stats.usageMissing,
			inputUsageReports: stats.inputUsageReports,
			outputUsageReports: stats.outputUsageReports,
			modelUsage: modelUsageRows(stats.modelUsage),
			pricing: DEEPSEEK_PRICING,
			models: [...stats.models].map(([name, requests]) => ({ name, requests })).concat(stats.otherModels ? [{ name: '其他模型', requests: stats.otherModels }] : [])
		};
	};
	const stateSnapshot = () => {
		if (active || listenerReady || !sharedState) return localSnapshot();
		const local = historySnapshot();
		const remoteHistory = sharedState.history;
		const useRemoteHistory = remoteHistory && sharedState.historyState !== 'loading' && sharedState.historyState !== 'error' &&
			(!local.history || ['requests', 'tokensIn', 'tokensOut'].every(field => Number(remoteHistory[field] || 0) >= Number(local.history[field] || 0)) &&
				['requests', 'tokensIn', 'tokensOut'].some(field => Number(remoteHistory[field] || 0) > Number(local.history[field] || 0)));
		return { ...sharedState, shared: true, pendingActions: [...new Set([...(sharedState.pendingActions || []), ...pendingActions.keys()])],
			history: useRemoteHistory ? remoteHistory : local.history,
			historyState: useRemoteHistory ? 'ready' : local.historyState };
	};
	const syncSharedState = (allowTakeover = true) => {
		if (syncDisposed) return Promise.resolve();
		// The regular window poll also covers long Retry-After delays and in-flight probes.
		const standby = standbyIfIdle();
		if (standby) return standby;
		if (syncInFlight) return syncInFlight;
		const version = connectionVersion;
		const previousSnapshot = sharedState;
		const current = () => version === connectionVersion && !syncDisposed &&
			!syncController.signal.aborted && sharedState === previousSnapshot;
		syncInFlight = (async () => {
			let next, token, inconclusive = false;
			try {
				const previous = controlState;
				const observed = await sharedControl.read();
				if (!current() || controlState !== previous) return;
				controlState = observed;
				if (controlState.mode === 'configuring') {
					if (controlState.expiresAt <= Date.now()) {
						const cleared = await sharedControl.update('disconnected', observed.revision) || await sharedControl.read();
						if (!current() || controlState !== observed) return;
						controlState = cleared;
					} else if (previous?.revision !== controlState.revision && active) { returnToStandby(); return; }
				}
				if (controlState.mode === 'disconnected' && previous?.revision !== controlState.revision && (active || listenerReady)) {
					returnToStandby();
					await startListener();
					return;
				}
				if (active || listenerReady) {
					return;
				}
				const revision = controlState.revision;
				const brief = !dashboard?.view?.visible;
				const known = !brief && previousSnapshot && sharedStateFreshness?.revision === revision &&
					Date.now() < sharedStateFreshness.refreshAt && sharedStateFreshness.token;
				const payload = await require('./shared-control.cjs').requestSharedState(stats.port, 'status', {
					headers: { ...(brief ? { 'x-genai-status': 'brief' } : {}),
						...(known ? { 'x-genai-known-state': known } : {}),
						'x-genai-trace-instance': sharedTraceInstance || '', 'x-genai-trace-after': String(sharedTraceSequence) },
					signal: AbortSignal.any([syncController.signal, AbortSignal.timeout(sharedStatusTimeoutMs)])
				});
				if (!current() || revision !== controlState.revision) return;
				if (known && payload?.service === 'genai-login' && payload.version === 1 && payload.unchanged === known) {
					sharedStateFreshness.expiresAt = Date.now() + sharedStatusGraceMs;
					return;
				}
				if (payload?.service === 'genai-login' && payload.version === 1 &&
					payload.state?.port === stats.port && typeof payload.state.status === 'string' &&
					Array.isArray(payload.state.models) && payload.state.keepalive) {
					next = payload.state;
					if (!brief && typeof payload.token === 'string' && /^[a-f0-9-]{36}\.\d{1,16}$/.test(payload.token)) token = payload.token;
					if (payload.trace?.instance === next.instance && Array.isArray(payload.trace.events)) {
						if (sharedTraceInstance !== next.instance) { sharedTraceInstance = next.instance; sharedTraceSequence = 0; }
						for (const event of payload.trace.events.slice(-64)) {
							if (!Number.isSafeInteger(event?.id) || event.id <= sharedTraceSequence || typeof event.message !== 'string' || event.message.length > 1024) continue;
							output.appendLine(event.message);
							sharedTraceSequence = event.id;
						}
					}
				}
			} catch (error) {
				const refused = error?.cause?.code === 'ECONNREFUSED' || error?.code === 'ECONNREFUSED';
				inconclusive = !refused && error?.name !== 'SyntaxError' &&
					(!Number.isInteger(error?.status) || error.status >= 500);
				if (allowTakeover && refused && current() && controlState) {
					try {
						if (await startListener() && resumeSavedSession && !syncDisposed) await connect(false, true);
					} catch (failure) { trace(`Shared connection handover failed: code=${transportCode(failure)}`); }
				}
			}
			if (!current() || active || listenerReady) return;
			// Keep the last verified snapshot briefly if the poll could not establish a new state.
			if (!next && inconclusive && sharedState && sharedStateFreshness &&
				sharedStateFreshness.revision === controlState?.revision && Date.now() < sharedStateFreshness.expiresAt) return;
			sharedState = next;
			sharedStateFreshness = next ? { revision: controlState.revision, token,
				refreshAt: Date.now() + sharedFullStatusMs, expiresAt: Date.now() + sharedStatusGraceMs } : undefined;
			dashboard?.refresh();
		})().finally(() => { syncInFlight = undefined; });
		return syncInFlight;
	};
	const reloadHistory = () => {
		const refreshHistory = (changed = true) => { if (changed && !syncDisposed) dashboard?.refresh(); };
		void getHistory().reload(refreshHistory).then(refreshHistory);
	};
	const setSyncVisible = visible => {
		if (!visible || syncDisposed) return;
		reloadHistory();
		void syncSharedState();
	};
	const configurationInProgress = () => controlState?.mode === 'configuring' && controlState.expiresAt > Date.now();
	const beginConfiguration = async (revision, instance) => {
		if (instance !== listenerInstance || syncDisposed) throw Object.assign(new Error('Shared connection changed'), { code: 'SHARED_CONTROL_FAILED' });
		const current = await sharedControl.read();
		if (current.mode === 'configuring' && current.expiresAt > Date.now()) throw Object.assign(new Error('GENAI configuration is changing'), { code: 'SHARED_CONTROL_FAILED' });
		const next = await sharedControl.update('configuring', revision);
		if (!next) throw Object.assign(new Error('Shared connection changed'), { code: 'SHARED_CONTROL_FAILED' });
		controlState = next;
		if (active || automaticRetryAt) returnToStandby();
		await sessionPersistence?.flush();
		dashboard?.refresh();
		return next.revision;
	};
	const sendError = (response, code, message, headers = {}) => { response.writeHead(code, { 'content-type': 'application/json', ...headers }); response.end(JSON.stringify({ error: { message } })); };
	const loginRequiredReason = code => {
		if (code === 'DUO_UNAVAILABLE') return 'duo-unavailable';
		if (code === 'MFA_TIMEOUT') return 'mfa-timeout';
	};
	const sendLoginRequired = response => {
		let message = 'GENAI verification did not complete; reconnect explicitly before retrying.';
		if (keepaliveInfo.reason === 'duo-unavailable') {
			message = 'Could not reach Duo MFA. Restore network access, reconnect in GENAI Login, and wait for Duo to return to GENAI.';
		} else if (keepaliveInfo.reason === 'mfa-timeout') {
			message = 'GENAI verification timed out. Reconnect in GENAI Login and complete any verification required by Duo.';
		}
		return sendError(response, 401, message);
	};
	const gatewayUnavailable = status => status === 502 || status === 503 || status === 504;
	const temporaryTransportFailure = code => [
		'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE',
		'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'
	].includes(code);
	const transientUpstreamFailure = code => code === 'TimeoutError' || temporaryTransportFailure(code);
	const temporaryAuthenticationFailure = error => error.retryAuthentication !== false &&
		(error.code === 'SESSION_UNAVAILABLE' && (error.status === 429 || gatewayUnavailable(error.status)) ||
			error.code === 'SESSION_CHECK_TIMEOUT' ||
			error.retryAuthentication === true && error.name === 'TimeoutError' ||
			temporaryTransportFailure(transportCode(error)) ||
			['ERR_CONNECTION_RESET', 'ERR_CONNECTION_CLOSED', 'ERR_NETWORK_CHANGED', 'ERR_CONNECTION_TIMED_OUT',
				'ERR_NAME_NOT_RESOLVED', 'BROWSER_SESSION_TRANSPORT'].includes(transportCode(error)));
	const nextLoginAt = () => Math.max(automaticRetryAt, sessionCooldown.until);
	const automaticRetryHeaders = () => nextLoginAt() > Date.now() ?
		{ 'retry-after': String(Math.max(1, Math.ceil((nextLoginAt() - Date.now()) / 1000))) } : {};
	const scheduleConnectionRetry = () => {
		const version = connectionVersion;
		clearTimeout(keepaliveTimer);
		keepaliveTimer = setTimeout(() => {
			if (version !== connectionVersion || syncDisposed || !listenerReady || active || automaticLoginBlocked) return;
			const standby = standbyIfIdle();
			if (standby) return standby;
			if (nextLoginAt() > Date.now()) { scheduleConnectionRetry(); return; }
			return connect(false, true).catch(error => trace(`Background connection retry failed: code=${transportCode(error)}`, 'background-connect'));
		}, Math.min(Math.max(0, nextLoginAt() - Date.now()), 0x7fffffff));
		keepaliveTimer.unref?.();
	};
	const rejectLocalRequest = request => {
		const fetchSite = request.headers['sec-fetch-site'];
		return request.headers.host !== `127.0.0.1:${stats.port}` ? 'host mismatch' : request.headers.origin ? 'Origin present' : fetchSite !== undefined && fetchSite !== 'none' ? `Fetch Metadata rejected (${['same-origin', 'same-site', 'cross-site'].includes(fetchSite) ? fetchSite : 'unrecognized'})` : request.headers.authorization !== 'Bearer local-browser-session' ? (request.headers.authorization ? 'Authorization mismatch' : 'Authorization missing') : '';
	};
	const startListener = async () => {
		if (listenerReady) return true;
		if (listenerStartPromise) return listenerStartPromise;
		const http = require('node:http');
		const operation = (async () => {
			const owner = new AbortController();
			listenerController = owner;
			const instance = require('node:crypto').randomUUID();
			const candidate = http.createServer((request, response) => {
				void (async () => {
					const rejected = rejectLocalRequest(request);
					if (rejected) { trace(`Local request rejected: ${rejected}`, `local-reject:${rejected}`); return sendError(response, 403, `Local authenticated clients only: ${rejected}`); }
					if (!listenerReady) await listenerStartPromise;
					if (!listenerReady || server !== candidate || response.destroyed) return response.destroy();
					const requestOwner = listenerController;
					const requestInstance = listenerInstance;
					if (request.method === 'GET' && request.url === '/internal/status') {
						const after = request.headers['x-genai-trace-instance'] === requestInstance ? Number(request.headers['x-genai-trace-after']) || 0 : 0;
						response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
						const brief = request.headers['x-genai-status'] === 'brief';
						let token;
						if (!brief) {
							// Include live fields that can change between dashboard notifications.
							const key = JSON.stringify([dashboard.revision, localSnapshot(false), admission?.snapshot()]);
							if (lastStatusKey !== key) { lastStatusKey = key; statusSequence++; }
							token = requestInstance + '.' + statusSequence;
							if (after === traceSequence && request.headers['x-genai-known-state'] === token) {
								return response.end(JSON.stringify({ service: 'genai-login', version: 1, unchanged: token }));
							}
						}
						return response.end(JSON.stringify({ service: 'genai-login', version: 1, token, state: localSnapshot(!brief),
							trace: { instance: requestInstance, events: traceEvents.filter(event => event.id > after) } }));
					}
					if (request.method === 'POST' && ['/internal/connect', '/internal/disconnect', '/internal/diagnose', '/internal/configure', '/internal/configured'].includes(request.url)) {
						if (request.headers['x-genai-instance'] !== requestInstance) return sendError(response, 409, 'Shared connection changed; refresh and retry.');
						if (request.url === '/internal/configure' || request.url === '/internal/configured') {
							const revision = request.headers['x-genai-control-revision'];
							if (typeof revision !== 'string') return sendError(response, 409, 'Shared control revision required.');
							let configuredRevision;
							try {
								if (request.url === '/internal/configure') configuredRevision = await beginConfiguration(revision, requestInstance);
								else {
									const current = await sharedControl.read();
									if (current.mode !== 'configuring') return sendError(response, 409, 'No shared configuration is pending.');
									const next = await sharedControl.update('disconnected', revision);
									if (!next) return sendError(response, 409, 'Shared configuration changed; refresh and retry.');
									controlState = next;
									configuredRevision = next.revision;
									dashboard?.refresh();
								}
							} catch { return sendError(response, 409, 'Shared connection changed; refresh and retry.'); }
							response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
							return response.end(JSON.stringify({ service: 'genai-login', version: 1, accepted: true,
								revision: configuredRevision, instance: listenerInstance }));
						}
						if (configurationInProgress()) return sendError(response, 409, 'GENAI configuration is changing; retry after it completes.');
						if (request.url === '/internal/disconnect') {
							const revision = request.headers['x-genai-control-revision'];
							if (typeof revision !== 'string' || !revision) return sendError(response, 409, 'Shared control revision required.');
							const next = await sharedControl.update('disconnected', revision);
							if (!next || syncDisposed || server !== candidate || listenerInstance !== requestInstance) return sendError(response, 409, 'Shared connection changed; refresh and retry.');
							controlState = next;
							response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
							response.end(JSON.stringify({ service: 'genai-login', version: 1, disconnected: true }), () => {
								if (server !== candidate || listenerInstance !== requestInstance) return;
								returnToStandby();
								void startListener().catch(reportError);
							});
							return;
						}
						void (request.url === '/internal/diagnose' ? actions.diagnose() : actions.connect()).catch(reportError);
						response.writeHead(202, { 'content-type': 'application/json', 'cache-control': 'no-store' });
						return response.end(JSON.stringify({ service: 'genai-login', version: 1, accepted: true }));
					}
					const supported = request.method === 'POST' && request.url === '/v1/chat/completions' || request.method === 'GET' && request.url === '/v1/models';
					if (!supported) return sendError(response, 404, 'Not found');
					if (configurationInProgress()) return sendError(response, 503, 'GENAI configuration is changing; retry after it completes.', { 'retry-after': '1' });
					if (request.method === 'GET' && request.url === '/v1/models') {
						standbyModelsBody ??= Buffer.from(JSON.stringify({ object: 'list', data: require('./genai-models.json').models.map(model => ({
							id: model.id, object: 'model', created: 0, owned_by: 'genai'
						})) }));
						response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
						return response.end(standbyModelsBody);
					}
					if (automaticLoginBlocked) return sendLoginRequired(response);
					if (!requestHandler && nextLoginAt() > Date.now()) return sendError(response, 503,
						'GENAI connection is cooling down. Retry after the indicated delay.', automaticRetryHeaders());
					const { MAX_JSON_REQUEST_BODY } = require('./stats.cjs');
					const { createRequestLifetime, waitForSignal } = require('./bridge-stream.cjs');
					const contentLength = request.headers['content-length'];
					const declaredBytes = typeof contentLength === 'string' && /^\d+$/.test(contentLength) ? Number(contentLength) : undefined;
					if (declaredBytes > MAX_JSON_REQUEST_BODY) return sendError(response, 413, 'Request too large');
					const bodyBudget = Number.isSafeInteger(declaredBytes) ? declaredBytes : request.method === 'GET' && !request.headers['transfer-encoding'] ? 0 : MAX_JSON_REQUEST_BODY;
					const queuedLifetime = createRequestLifetime(response, requestOwner.signal);
					const cancelQueued = () => request.destroy();
					queuedLifetime.signal.addEventListener('abort', cancelQueued, { once: true });
					let permit;
					try {
						permit = await getAdmission().acquire(bodyBudget * 2, queuedLifetime.signal);
						queuedLifetime.signal.throwIfAborted();
						if (automaticLoginBlocked) return sendLoginRequired(response);
						if (!requestHandler && nextLoginAt() > Date.now()) return sendError(response, 503,
							'GENAI connection is cooling down. Retry after the indicated delay.', automaticRetryHeaders());
						if (!requestHandler) {
							try {
								await waitForSignal(connect(false, true), queuedLifetime.signal);
								queuedLifetime.signal.throwIfAborted();
							} catch (error) {
								if (queuedLifetime.signal.aborted) return;
								if (automaticLoginBlocked && loginRequiredReason(error.code)) return sendLoginRequired(response);
								if (!response.destroyed && !response.headersSent) sendError(response, 503, error.code === 'SESSION_CHECK_TIMEOUT' && !automaticLoginBlocked ?
									'GENAI session check timed out; retry the request. Automatic connection remains enabled.' :
									`GENAI automatic connection failed (${transportCode(error)}); retry after the cooldown.`, automaticRetryHeaders());
								return;
							}
						}
						if (!requestHandler) return sendError(response, 503, 'GENAI is not connected; retry after saving credentials.');
						queuedLifetime.signal.removeEventListener('abort', cancelQueued);
						queuedLifetime.dispose();
						try {
							await requestHandler(request, response, permit, declaredBytes);
						} catch {
							if (response.destroyed) return;
							if (!response.headersSent) sendError(response, 502, 'Upstream request failed. Retry when network is available.');
							else response.destroy();
						}
					} catch (error) {
						if (queuedLifetime.signal.aborted || response.destroyed) return;
						if (['BRIDGE_BUSY', 'BRIDGE_QUEUE_TIMEOUT'].includes(error.code)) {
							trace(`Local bridge admission rejected: code=${error.code}`, error.code);
							return sendError(response, 503, error.message, { 'retry-after': '1' });
						}
						throw error;
					} finally {
						permit?.release();
						if (permit && requestOwner === listenerController && (requestHandler || automaticRetryAt)) {
							idleStandbyAt = Date.now() + idleStandbyMs;
						}
						queuedLifetime.signal.removeEventListener('abort', cancelQueued);
						queuedLifetime.dispose();
					}
				})().catch(error => {
					trace(`Local request failed: code=${transportCode(error)}`);
					if (!response.destroyed && !response.headersSent) sendError(response, 502, 'GENAI request failed.');
				});
			});
			server = candidate;
			try {
				await new Promise((resolve, reject) => { candidate.once('error', reject); candidate.listen(stats.port, '127.0.0.1', resolve); });
				// The old owner could have started MFA after our last poll. Read its final intent under port ownership.
				const intent = await sharedControl.read();
				if (owner.signal.aborted || server !== candidate || syncDisposed) { candidate.close(); return false; }
				controlState = intent;
				resumeSavedSession = intent.mode === 'connected' && sharedState?.active === true;
				if (resumeSavedSession && Number.isSafeInteger(sharedState.idleStandbyAt)) {
					const now = Date.now();
					resumeSavedSession = sharedState.idleStandbyAt > now;
					if (resumeSavedSession) idleStandbyAt = Math.min(sharedState.idleStandbyAt, now + idleStandbyMs);
				}
				listenerReady = true;
				listenerInstance = instance;
				sharedState = undefined;
				if (intent.mode === 'connecting') {
					automaticLoginBlocked = true;
					keepaliveInfo = { state: 'needs-login', lastCheckAt: Date.now() };
					status('Authentication required; reconnect');
				}
				trace(`Local bridge listener ready on 127.0.0.1:${stats.port}`);
				dashboard?.refresh();
				return true;
			} catch (error) {
				if (server === candidate) server = undefined;
				candidate.closeAllConnections?.(); candidate.close?.();
				if (owner.signal.aborted || syncDisposed) return false;
				if (error.code === 'EADDRINUSE') {
					if (!syncInFlight) await syncSharedState(false);
					if (sharedState || syncInFlight) return false;
				}
				throw error;
			}
		})();
		listenerStartPromise = operation;
		try { return await operation; } finally { if (listenerStartPromise === operation) listenerStartPromise = undefined; }
	};
	const stop = (closeListener = true) => {
		connectionVersion++;
		active?.abort(); active = undefined; authentication = undefined;
		const previousUpstream = upstream;
		upstream = undefined;
		void previousUpstream?.dispatcher.destroy().catch(() => {});
		diagnosticActive = false;
		reconnectActive = undefined;
		requiresExplicitReconnect = undefined;
		connectPromise = undefined;
		requestHandler = undefined;
		automaticLoginBlocked = false;
		pendingActions.delete('connect');
		clearTimeout(keepaliveTimer); keepaliveTimer = undefined; keepaliveOwner = undefined;
		keepaliveInfo = { state: 'idle', lastCheckAt: null };
		sessionPersistenceInfo = 'idle';
		if (closeListener) {
			idleStandbyAt = undefined;
			automaticRetryAt = 0; automaticFailures = 0;
			listenerController?.abort(); listenerController = undefined; listenerStartPromise = undefined;
			server?.closeAllConnections(); server?.close(); server = undefined; listenerReady = false;
			listenerInstance = undefined;
		}
		stats.connectedAt = null;
		if (stats.models) {
			stats.requests = 0; stats.tokensIn = 0; stats.tokensOut = 0; stats.usageReports = 0; stats.usageMissing = 0; stats.models.clear(); stats.otherModels = 0;
			stats.inputUsageReports = 0; stats.outputUsageReports = 0;
			stats.modelUsage.clear();
		}
		status('Disconnected');
	};
	const returnToStandby = () => {
		resumeSavedSession = false;
		idleStandbyAt = undefined;
		if (!listenerReady) { stop(); return; }
		const previous = listenerController;
		listenerController = new AbortController();
		listenerInstance = require('node:crypto').randomUUID();
		automaticRetryAt = 0; automaticFailures = 0;
		stop(false);
		previous?.abort();
	};
	const standbyIfIdle = () => {
		if (idleStandbyAt === undefined || Date.now() < idleStandbyAt || !listenerReady ||
			(!requestHandler && !automaticRetryAt) || authentication || connectPromise) return;
		const bridge = admission?.snapshot();
		if (bridge?.active || bridge?.queued) return;
		const revision = controlState.revision;
		const blocked = automaticLoginBlocked || requiresExplicitReconnect?.();
		const previousHealth = keepaliveInfo;
		// Detach synchronously so a new arrival cannot join a connection about to be stopped.
		returnToStandby();
		trace('No client requests for 30 minutes; stopped background checks and returned to standby');
		if (blocked) {
			// An incomplete MFA flow still requires an explicit reconnect, including on handover.
			automaticLoginBlocked = true;
			keepaliveInfo = { state: 'needs-login', lastCheckAt: previousHealth.lastCheckAt,
				reason: previousHealth.state === 'needs-login' ? previousHealth.reason : undefined };
			return Promise.resolve();
		}
		const version = connectionVersion;
		// A session publication may already be queued. Read its final revision before
		// marking standby, without replacing a new connect, disconnect or configuration.
		return sharedControl.read().then(async current => {
			if (version !== connectionVersion || connectPromise || active ||
				(current.mode !== 'connected' && !(current.mode === 'connecting' && current.revision === revision))) return;
			const next = await sharedControl.update('standby', current.revision);
			if (next && version === connectionVersion) controlState = next;
		}).catch(error => trace(`Shared standby update failed: code=${transportCode(error)}`));
	};
	stopActive = () => {
		syncDisposed = true; clearInterval(syncTimer); syncController.abort(); stop();
		return history?.flush();
	};
	const credentials = async () => {
		const target = await configurationTarget();
		const version = connectionVersion;
		const username = await vscode.window.showInputBox({ title: 'UMPASS account', prompt: 'Full UMPASS login name', ignoreFocusOut: true });
		if (!username) return false;
		const password = await vscode.window.showInputBox({ title: 'UMPASS password', password: true, ignoreFocusOut: true });
		if (!password) return false;
		if (version !== connectionVersion || syncDisposed) return false;
		return changeConfiguration(target, async () => {
			await context.secrets.store('credentials', JSON.stringify({ username, password }));
			await context.secrets.delete('session');
		});
	};
	const connectNow = async (diagnostic = false, automatic = false) => {
		if (active) return;
		clearTimeout(keepaliveTimer); keepaliveTimer = undefined;
		const retrying = automatic && Boolean(automaticRetryAt);
		if (!automatic) { automaticLoginBlocked = false; automaticRetryAt = 0; automaticFailures = 0; }
		const version = connectionVersion;
		let intent = await sharedControl.read();
		if (version !== connectionVersion || syncDisposed) return;
		if (intent.mode === 'configuring' && intent.expiresAt > Date.now()) throw Object.assign(new Error('GENAI configuration is changing'), { code: 'SHARED_CONTROL_FAILED' });
		if (!automatic) {
			if (intent.mode !== 'connecting') intent = await sharedControl.update('connecting', intent.revision);
			if (!intent || version !== connectionVersion || syncDisposed) return;
			controlState = intent;
		}
		if (!await startListener() || version !== connectionVersion || syncDisposed) return;
		if (active || sharedState || version !== connectionVersion || syncDisposed) return;
		const resuming = resumeSavedSession;
		resumeSavedSession = false;
		if (diagnostic) output.show(true);
		trace(diagnostic ? 'Visible diagnostic connection requested' : automatic ? 'Automatic connection requested' : 'Manual connection requested');
		let stored = await context.secrets.get('credentials');
		if (version !== connectionVersion || syncDisposed) return;
		if (!stored && (resuming || retrying)) {
			automaticLoginBlocked = true;
			keepaliveInfo = { state: 'needs-login', lastCheckAt: Date.now() };
			status('Authentication required; reconnect');
			return;
		}
		if (!stored) {
			const configured = await credentials();
			if (!configured || version !== connectionVersion || syncDisposed) return;
			intent = configured;
			if (!automatic) intent = await sharedControl.update('connecting', intent.revision);
			if (!intent) return;
			stored = await context.secrets.get('credentials');
		}
		if (active || version !== connectionVersion || syncDisposed) return;
		const controller = new AbortController(); active = controller;
		diagnosticActive = diagnostic;
		try {
		controlState = await sharedControl.read();
		if (controlState.revision !== intent.revision && (!resuming || controlState.mode !== 'connected')) { stop(); return; }
		if (automatic && !resuming) controlState = await sharedControl.update('connecting', controlState.revision);
		if (!controlState || controller.signal.aborted || syncDisposed) { if (active === controller) stop(); return; }
		let intentRevision = controlState.revision;
		status('Connecting');
		const { Session, discardResponse, createKeepaliveSchedule, createSessionPersistence, retryAfterMilliseconds, ORIGIN } = require('./auth.cjs');
		keepaliveOwner = controller;
		let keepaliveInFlight;
		const account = JSON.parse(stored);
		let session, savedSession;
		try { savedSession = await context.secrets.get('session'); session = new Session(savedSession); } catch { savedSession = undefined; trace('Saved cookie jar unavailable; starting fresh'); session = new Session(); }
		if (controller.signal.aborted) return;
		const isCurrentConnection = () => keepaliveOwner === controller && active === controller && !controller.signal.aborted;
		const keepaliveSchedule = createKeepaliveSchedule(session, Date.now, sessionCooldown);
		sessionPersistenceInfo = 'idle';
		const persistence = createSessionPersistence(session, context.secrets, isCurrentConnection, value => {
			if (value === 'error' && sessionPersistenceInfo !== 'error') trace('Session persistence failed; live requests continue, but reload may require login.');
			sessionPersistenceInfo = value; dashboard?.refresh();
		}, Boolean(savedSession));
		sessionPersistence = persistence;
		const persist = () => persistence.save();
		let retainedBrowser, reauthenticationBlocked = false;
		// A successful saved-session check must not re-arm MFA after an incomplete identity flow.
		let verificationFailureReason, requireFreshLogin = false;
		let authenticationRetryAt = 0, recoveryLoginAllowed = false, sessionVersion = 0;
		let pendingBrowserSession;
		requiresExplicitReconnect = () => reauthenticationBlocked || Boolean(pendingBrowserSession);
		let upstreamRecovery = false, lastProbeAt = -Infinity;
		const recoveryProbeSpacingMs = 30000;
		const generationBackoff = new Map();
		const extendGenerationDeadline = (entry, retryAt, cause) => {
			if (retryAt > entry.retryAt || (retryAt === entry.retryAt && cause === 'HTTP 429')) {
				entry.retryAt = retryAt;
				entry.cause = cause;
			}
		};
		const maxModelWaitMs = 30000;
		const maxGatewayWaitMs = 300000;
		let gatewayOutage, consecutiveUnavailableProbes = 0;
		const confirmGatewayOutage = () => {
			if (upstreamRecovery && consecutiveUnavailableProbes >= 2) gatewayOutage ??= new AbortController();
		};
		const releaseGatewayWaiters = () => {
			consecutiveUnavailableProbes = 0;
			gatewayOutage?.abort();
			gatewayOutage = undefined;
		};
		const publishSession = () => {
			const revision = intentRevision;
			void persist().then(async saved => {
				if (!saved || !isCurrentConnection() || intentRevision !== revision) return;
				const next = await sharedControl.update('connected', revision);
				if (next && isCurrentConnection() && intentRevision === revision) { controlState = next; intentRevision = next.revision; }
			}).catch(error => trace(`Shared session readiness unavailable: code=${transportCode(error)}`));
		};
		const serverCooldown = () => keepaliveSchedule.cooldownAt() > Date.now();
		const retryHeaders = () => ({ 'retry-after': String(Math.max(1,
			Math.ceil((Math.max(authenticationRetryAt, keepaliveSchedule.cooldownAt()) - Date.now()) / 1000))) });
		const sendAuthenticationError = response => {
			if (reauthenticationBlocked && authenticationRetryAt) {
				const reason = verificationFailureReason === 'duo-unavailable' ? 'Could not reach Duo MFA.' : 'GENAI verification timed out.';
				return sendError(response, 503, `${reason} GENAI Login is rechecking the saved session. Retry after the cooldown.`, retryHeaders());
			}
			if (!reauthenticationBlocked) return sendError(response, 503, 'GENAI authentication is recovering; retry after the cooldown.', retryHeaders());
			return sendLoginRequired(response);
		};
		const blockReauthentication = (retrySavedSession = false) => {
			reauthenticationBlocked = true;
			pendingBrowserSession = undefined;
			releaseGatewayWaiters(); // Wake pending requests to report the authentication decision.
			authenticationRetryAt = 0;
			const reason = verificationFailureReason;
			if (retrySavedSession) {
				keepaliveSchedule.failed(0, reason === 'duo-unavailable');
				authenticationRetryAt = keepaliveSchedule.snapshot().nextCheckAt;
				trace(`Authentication: ${reason}; saved GENAI session check scheduled`);
			}
			keepaliveInfo = { state: 'needs-login', ...(reason ? { reason } : {}), lastCheckAt: Date.now(), nextCheckAt: authenticationRetryAt || null };
			status(retrySavedSession ? 'Authentication incomplete; checking saved session' : 'Authentication required; reconnect');
		};
		const scheduleAuthenticationCheck = error => {
			if (pendingBrowserSession) recoveryLoginAllowed = false;
			else if (!authenticationRetryAt) recoveryLoginAllowed = true;
			keepaliveSchedule.failed(0, true);
			authenticationRetryAt = keepaliveSchedule.snapshot().nextCheckAt;
			keepaliveInfo = { state: 'retrying', reason: 'auth-retry-probe', lastCheckAt: Date.now(), nextCheckAt: authenticationRetryAt };
			const check = pendingBrowserSession ? 'new browser session' : 'saved session';
			trace(`Authentication: temporary failure code=${transportCode(error)} status=${error.status || 'unknown'}; ${check} check scheduled`);
			status('Connection interrupted; retrying');
		};
		const loginTrace = message => {
			trace(message);
			if (!isCurrentConnection()) return;
			const phase = message === 'Checking saved session' ? 'checking-session' : message.startsWith('Starting temporary') ? 'opening-browser' :
				message === 'Opening GENAI home page' || message === 'Waiting for GENAI sign-in page' || message.startsWith('GENAI login page returned') ? 'webui-entry' :
				message === 'Filling verified UMPASS login form' ? 'credentials' : message.startsWith('Waiting for Duo') || message.startsWith('Credentials submitted') ? 'mfa' :
				message.startsWith('Waiting for UMPASS') ? 'umpass' : message === 'Checking GENAI callback' ? 'callback' : message === 'Waiting for identity redirect' ? 'redirect' : undefined;
			if (phase && loginPhase !== phase) { loginPhase = phase; dashboard?.refresh(); }
		};
		const authenticate = (force = false) => {
			if (!authentication) {
				pendingBrowserSession = undefined;
				loginPhase = 'checking-session';
				status('Authenticating');
				authentication = (async () => {
					await retainedBrowser?.(); retainedBrowser = undefined;
					controller.signal.throwIfAborted();
					const visible = diagnostic && !force;
					diagnosticActive = visible;
					if (force) {
						const current = await sharedControl.read();
						const next = current.mode !== 'disconnected' && await sharedControl.update('connecting', current.revision);
						if (!next || !isCurrentConnection()) { if (active === controller) stop(); controller.signal.throwIfAborted(); return; }
						controlState = next;
						intentRevision = next.revision;
					}
					if (resuming && !force) {
						if (!savedSession || !await session.valid(AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]))) {
							throw Object.assign(new Error('Shared session needs explicit verification'), { code: 'SESSION_RESUME_REQUIRED', retryAuthentication: false });
						}
					} else {
						const { browserLogin: login } = require('./browser-auth.cjs');
						// Stage reauthentication so an in-flight request cannot overwrite a newly verified jar.
						const loginSession = force ? new Session(requireFreshLogin ? undefined : session.jar.toJSON()) : session;
						const onVerificationDeferred = !visible ? () => {
							if (isCurrentConnection()) pendingBrowserSession = loginSession;
						} : undefined;
						retainedBrowser = await login(loginSession, account, controller.signal, loginTrace, undefined, visible, !visible,
							{ force: true, onVerificationDeferred });
						controller.signal.throwIfAborted();
						if (!isCurrentConnection()) return;
						session.jar = loginSession.jar;
					}
					controller.signal.throwIfAborted();
					if (!isCurrentConnection()) return;
					automaticLoginBlocked = false;
					sessionVersion++;
					lastProbeAt = -Infinity;
					authenticationRetryAt = 0;
					recoveryLoginAllowed = false;
					verificationFailureReason = undefined;
					requireFreshLogin = false;
					upstreamRecovery = false;
					releaseGatewayWaiters();
					publishSession();
					if (!isCurrentConnection()) return;
					keepaliveSchedule.checked();
					keepaliveInfo = { state: 'healthy', lastCheckAt: Date.now() };
					stats.connectedAt ??= Date.now(); trace('Authenticated; session persistence scheduled'); status(`Connected :${stats.port}`);
				})().catch(error => {
					if (isCurrentConnection()) keepaliveSchedule.defer(error.retryAfterMs || (error.status === 429 ? 30000 : 0));
					if (force && isCurrentConnection()) {
						const temporary = temporaryAuthenticationFailure(error);
						if (pendingBrowserSession || temporary && !requireFreshLogin && !verificationFailureReason) {
							scheduleAuthenticationCheck(error);
						} else {
							if (!temporary) verificationFailureReason = loginRequiredReason(error.code);
							blockReauthentication(Boolean(verificationFailureReason) && !requireFreshLogin);
						}
					}
					throw error;
				}).finally(() => { if (active === controller) { authentication = undefined; if (!keepaliveInFlight) scheduleKeepalive(); } });
			}
			return authentication;
		};
		const scheduleKeepalive = () => {
			if (!isCurrentConnection()) return;
			clearTimeout(keepaliveTimer);
			keepaliveTimer = undefined;
			if (keepaliveInFlight || authentication || reauthenticationBlocked && !authenticationRetryAt) return;
			const plan = keepaliveSchedule.snapshot();
			const milliseconds = Math.max(0, plan.nextCheckAt - Date.now());
			keepaliveInfo = { ...keepaliveInfo, nextCheckAt: plan.nextCheckAt, expiresAt: plan.expiresAt, expiring: plan.expiring };
			// Long server deadlines can exceed the native timer range. The callback rechecks the deadline.
			keepaliveTimer = setTimeout(runKeepalive, Math.min(milliseconds, 0x7fffffff));
			keepaliveTimer.unref?.();
		};
		const runKeepalive = (explicit = false) => {
			if (!isCurrentConnection() || authentication) return;
			const standby = !explicit && standbyIfIdle();
			if (standby) return standby;
			if (keepaliveInFlight) return keepaliveInFlight;
			const savedSessionProbe = reauthenticationBlocked && Boolean(verificationFailureReason) && !requireFreshLogin;
			if (reauthenticationBlocked && (!savedSessionProbe || !authenticationRetryAt && !explicit)) return;
			if (serverCooldown()) { scheduleKeepalive(); return; }
			clearTimeout(keepaliveTimer);
			const activityVersion = keepaliveSchedule.activityVersion();
			const checkedSessionVersion = sessionVersion;
			lastProbeAt = Date.now();
			const stillCurrent = () => isCurrentConnection() && checkedSessionVersion === sessionVersion &&
				!authentication && reauthenticationBlocked === savedSessionProbe;
			const recentSuccess = () => activityVersion !== keepaliveSchedule.activityVersion();
			const recoveryProbe = savedSessionProbe || Boolean(authenticationRetryAt);
			const checkingBrowserSession = Boolean(pendingBrowserSession);
			const checkedSession = pendingBrowserSession || session;
			// Keep the last health result visible while a probe is in progress.
			const check = async () => {
				let valid;
				try {
					const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
					valid = await checkedSession.valid(signal, (url, options) => {
						const { fetch, dispatcher } = getUpstream(signal);
						return fetch(url, { ...options, dispatcher });
					});
				} catch (error) {
					if (!stillCurrent()) return;
					const retryAfterMs = error.retryAfterMs || (error.status === 429 ? 30000 : 0);
					if (recentSuccess() && upstreamRecovery) { keepaliveSchedule.defer(retryAfterMs); return; }
					const live = recentSuccess();
					const unavailable = gatewayUnavailable(error.status) || transientUpstreamFailure(transportCode(error));
					const fastProbe = (upstreamRecovery || recoveryProbe) && unavailable;
					consecutiveUnavailableProbes = unavailable && !live ? consecutiveUnavailableProbes + 1 : 0;
					confirmGatewayOutage();
					if (live && !retryAfterMs && !serverCooldown()) keepaliveSchedule.checked();
					else keepaliveSchedule.failed(retryAfterMs, fastProbe);
					if (recoveryProbe) {
						authenticationRetryAt = keepaliveSchedule.snapshot().nextCheckAt;
						keepaliveInfo = savedSessionProbe ? { ...keepaliveInfo, lastCheckAt: lastProbeAt } :
							{ state: 'retrying', reason: 'auth-retry-probe', lastCheckAt: lastProbeAt };
					} else {
						keepaliveInfo = { state: live ? 'healthy' : 'error', lastCheckAt: lastProbeAt,
							...(upstreamRecovery ? { reason: 'upstream-unavailable' } : {}) };
					}
					const cause = `code=${transportCode(error)} status=${Number.isInteger(error.status) ? error.status : 'unknown'}`;
					trace(`Keepalive: temporary failure ${cause} recentSuccess=${live}; no reauthentication`, `keepalive:${cause}`);
					return;
				}
				if (!stillCurrent() || (recentSuccess() && upstreamRecovery)) return;
				if (serverCooldown()) {
					keepaliveInfo = { ...keepaliveInfo, state: savedSessionProbe ? 'needs-login' : recoveryProbe || upstreamRecovery ? 'retrying' : 'healthy' };
					return;
				}
				if (valid || !checkingBrowserSession && recentSuccess()) {
					stats.connectedAt ??= Date.now();
					if (recoveryProbe) {
						if (checkingBrowserSession) {
							session.jar = checkedSession.jar;
							pendingBrowserSession = undefined;
							verificationFailureReason = undefined;
							requireFreshLogin = false;
						}
						reauthenticationBlocked = false;
						authenticationRetryAt = 0;
						recoveryLoginAllowed = false;
						sessionVersion++;
						publishSession();
					} else void persist();
					keepaliveSchedule.checked(valid);
					releaseGatewayWaiters();
					// A valid session does not prove the generation endpoint has recovered.
					keepaliveInfo = upstreamRecovery ? { state: 'error', reason: 'upstream-session-valid', lastCheckAt: lastProbeAt } :
						{ state: 'healthy', lastCheckAt: lastProbeAt };
					status(`Connected :${stats.port}`);
					trace(checkingBrowserSession ? 'Keepalive: new browser session verified' :
						savedSessionProbe ? 'Keepalive: saved session verified; background connection restored' :
						valid ? 'Keepalive: session valid' : 'Keepalive: stale check ignored after newer successful upstream activity');
					return;
				}
				if (savedSessionProbe && !explicit) {
					// Check again with backoff and keep the identity flow paused.
					keepaliveSchedule.failed();
					authenticationRetryAt = keepaliveSchedule.snapshot().nextCheckAt;
					keepaliveInfo = { ...keepaliveInfo, lastCheckAt: lastProbeAt, nextCheckAt: authenticationRetryAt };
					trace('Keepalive: saved session still rejected; background verification remains scheduled', 'saved-session-rejected');
					return;
				}
				if (checkingBrowserSession || !explicit && (verificationFailureReason || recoveryProbe && !recoveryLoginAllowed)) {
					const retrySavedSession = Boolean(verificationFailureReason) && !requireFreshLogin && !checkingBrowserSession;
					blockReauthentication(retrySavedSession);
					if (!retrySavedSession) trace(checkingBrowserSession ? 'Keepalive: new browser session rejected; waiting for explicit reconnect' :
						'Keepalive: saved session still rejected after login failed; waiting for explicit reconnect');
					return;
				}
				trace('Keepalive: authentication endpoint rejected the session; reauthenticating');
				if (savedSessionProbe) reauthenticationBlocked = false;
				recoveryLoginAllowed = false;
				try {
					await authenticate(true);
					if (isCurrentConnection()) trace('Keepalive: reauthenticated');
				} catch (error) {
					if (explicit && isCurrentConnection() && reauthenticationBlocked) throw error;
				}
			};
			keepaliveInFlight = check().finally(() => {
				keepaliveInFlight = undefined;
				if (isCurrentConnection()) { scheduleKeepalive(); dashboard?.refresh(); }
			});
			return keepaliveInFlight;
		};
		reconnectActive = async () => {
			if (!isCurrentConnection() || authentication) return authentication;
			if (serverCooldown()) return;
			if (keepaliveInFlight) return keepaliveInFlight;
			if (!reauthenticationBlocked) {
				const retryAt = keepaliveSchedule.retryAt();
				if (upstreamRecovery && retryAt === undefined) return; // The session already passed its recovery check.
				if (Date.now() < Math.max(lastProbeAt + recoveryProbeSpacingMs, retryAt ?? 0)) return;
			}
			trace('Manual recovery requested; preserving listener and active streams');
			if (!reauthenticationBlocked || verificationFailureReason && !requireFreshLogin) return runKeepalive(true);
			reauthenticationBlocked = false;
			authenticationRetryAt = 0;
			recoveryLoginAllowed = false;
			return authenticate(true);
		};
		const recoverUpstream = (reason, retryAfterMs = 0) => {
			if (!isCurrentConnection()) return;
			keepaliveSchedule.defer(retryAfterMs);
			if (authentication || reauthenticationBlocked) return;
			if (!upstreamRecovery && !authenticationRetryAt) {
				upstreamRecovery = true;
				// A generation failure can corroborate earlier health-check failures.
				confirmGatewayOutage();
				if (keepaliveSchedule.expedite(lastProbeAt + recoveryProbeSpacingMs)) {
					keepaliveInfo = { ...keepaliveInfo, state: 'retrying', reason: 'upstream-unavailable' };
					trace(`Upstream recovery: checking the existing session after ${reason}`);
				} else {
					keepaliveInfo = { ...keepaliveInfo, state: 'error', reason: 'upstream-session-valid' };
				}
			} else if (!retryAfterMs) return;
			scheduleKeepalive();
			dashboard?.refresh();
		};
		const noteActivity = (authenticated = true, generation = false) => {
			if (!isCurrentConnection()) return;
			if (authenticationRetryAt || reauthenticationBlocked) authenticated = false;
			keepaliveSchedule.activity(authenticated);
			if (authenticated) {
				releaseGatewayWaiters();
				upstreamRecovery = false;
				authenticationRetryAt = 0;
				recoveryLoginAllowed = false;
				if (generation) verificationFailureReason = undefined;
			}
			if (!keepaliveInFlight && !reauthenticationBlocked && !authenticationRetryAt && !upstreamRecovery) {
				keepaliveInfo = { state: 'healthy', lastCheckAt: keepaliveInfo.lastCheckAt };
			}
			scheduleKeepalive();
		};
		// Only the unsent owner of a model retry waits here. Other callers have a short join budget.
		const waitForGenerationWindow = async (entry, lifetime) => {
			const started = Date.now();
			const modelDeadline = started + maxModelWaitMs;
			const gatewayDeadline = started + maxGatewayWaitMs;
			let recoverySignal;
			for (;;) {
				lifetime.signal.throwIfAborted();
				const now = Date.now();
				const remaining = entry.retryAt - now;
				if (remaining > 0) {
					if (entry.retryAt > modelDeadline) return false;
					lifetime.setIdleTimeout(0);
					await require('node:timers/promises').setTimeout(remaining, undefined, { signal: lifetime.signal, ref: false });
					continue; // A concurrent upstream response can extend the provider deadline.
				}
				const outage = entry.cause !== 'HTTP 429' && gatewayOutage;
				const login = authentication;
				if (reauthenticationBlocked || (!outage && !login)) return true;
				// Session health is a hint. After a bounded wait let one eligible request try its own model.
				if (now >= gatewayDeadline || recoverySignal?.aborted) return true;
				lifetime.setIdleTimeout(0);
				if (!recoverySignal) {
					recoverySignal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(gatewayDeadline - now)]);
				}
				try {
					if (outage) await require('node:events').once(outage.signal, 'abort', { signal: recoverySignal });
					else await require('./bridge-stream.cjs').waitForSignal(login, recoverySignal);
				} catch {
					lifetime.signal.throwIfAborted();
					// The caller rechecks authentication; an expired wait must still respect the model deadline.
					return entry.retryAt <= Date.now();
				}
			}
		};
		const downloadPlatformImage = async (url, lifetime, limit) => {
			const target = new URL(url, ORIGIN);
			if (target.origin !== ORIGIN || target.username || target.password || !/^\/api\/v1\/files\/[^/]+\/content$/.test(target.pathname)) throw new Error('Untrusted image file reference');
			const image = await session.request(target.href, { signal: lifetime.signal, ...getUpstream(lifetime.signal), checkSession: true });
			lifetime.touch();
			if (!image.ok || !(image.readable ?? image.body)) { await discardResponse(image); throw new Error(`Image file download failed with HTTP ${image.status}`); }
			return readImageResponseBody(image, lifetime, limit);
		};
		const settleRequest = requestStats => {
			if (!requestStats) return;
			getHistory().finish(requestStats);
			if (active !== controller || controller.signal.aborted) return;
			if (require('./stats.cjs').commitRequest(stats, requestStats)) dashboard?.refreshUsage();
		};
		const handle = async (request, response, permit, declaredBytes) => {
			const route = request.method === 'POST' && request.url === '/v1/chat/completions' ? '/api/v1/chat/completions'
				: request.method === 'POST' && request.url === '/v1/images/generations' ? '/api/v1/images/generations'
					: request.method === 'GET' && request.url === '/v1/models' ? '/api/v1/models' : null;
			if (!route) return sendError(response, 404, 'Not found');
			const { createRequestLifetime, waitForSignal, forwardBody, proxyResponseHeaders } = require('./bridge-stream.cjs');
			const { MAX_JSON_REQUEST_BODY, parseRequestBody, recordRequest, createUsageParser } = require('./stats.cjs');
			const lifetime = createRequestLifetime(response, controller.signal);
			const cancelRequest = () => request.destroy();
			lifetime.signal.addEventListener('abort', cancelRequest, { once: true });
			const startedAt = Date.now();
			const bodyBudget = permit ? permit.bytes / 2 : MAX_JSON_REQUEST_BODY;
			let bytes = 0;
			let requestStats, usageParser, upstreamSessionVersion, upstreamStatus, modelRetryAfter;
			try {
			if (authenticationRetryAt && authenticationRetryAt <= Date.now()) {
				await waitForSignal(runKeepalive(), lifetime.signal);
			}
			if (reauthenticationBlocked) return sendAuthenticationError(response);
			const pendingLogin = authentication;
			if (pendingLogin) {
				try { await waitForSignal(pendingLogin, lifetime.signal); } catch (error) {
					if (lifetime.signal.aborted) throw error;
					return sendAuthenticationError(response);
				}
			}
			lifetime.signal.throwIfAborted();
			if (reauthenticationBlocked || authenticationRetryAt) return sendAuthenticationError(response);
			const options = { method: request.method, headers: { 'content-type': 'application/json', Accept: 'application/json' }, signal: lifetime.signal };
			let chunks, size = 0;
			for await (const chunk of request) {
				lifetime.signal.throwIfAborted();
				size += chunk.length;
				if (size > MAX_JSON_REQUEST_BODY || request.method === 'POST' && size > bodyBudget) return sendError(response, 413, 'Request too large');
				if (request.method !== 'POST' || !chunk.length) continue;
				if (declaredBytes === undefined) (chunks ??= []).push(chunk);
				else if (!options.body && size === declaredBytes) options.body = chunk;
				else {
					// Copy each fragment directly into its final location and release it before reading the next.
					options.body ??= Buffer.allocUnsafe(declaredBytes);
					options.body.set(chunk, size - chunk.length);
				}
			}
			lifetime.signal.throwIfAborted();
			if (request.method === 'POST') {
				if (declaredBytes !== undefined && size !== declaredBytes) return sendError(response, 400, 'Incomplete request body');
				options.body ??= chunks?.length === 1 ? chunks[0] : Buffer.concat(chunks || [], size);
				chunks = undefined;
			}
			const idleSeconds = vscode.workspace.getConfiguration('genai-login').get('idleTimeoutSeconds', 0);
			const idleMs = Number.isInteger(idleSeconds) && idleSeconds >= 0 && idleSeconds <= 86400 ? idleSeconds * 1000 : 0;
			lifetime.setIdleTimeout(idleMs);
			permit?.shrink(options.body?.length || 0);
			let requestPayload = request.method === 'POST' ? parseRequestBody(options.body) : undefined;
			if (request.method === 'POST') {
				if (!isDeepSeekModel(requestPayload?.model)) return sendError(response, 400, 'Only DeepSeek models are supported by this bridge.');
				requestStats = recordRequest(getStats(), options.body, startedAt, requestPayload);
				getHistory().start();
				dashboard?.refreshUsage();
			}
			const model = requestPayload?.model;
			const modelKey = typeof model === 'string' && model.length <= 256 ? model.trim() : '';
			const headersFor = (result, type) => {
				const headers = proxyResponseHeaders(result.headers, type);
				if (modelRetryAfter) headers['retry-after'] = modelRetryAfter;
				return headers;
			};
			const remainingSeconds = entry => String(Math.max(1, Math.ceil((entry.retryAt - Date.now()) / 1000)));
			const sendCooldown = entry => {
				const limited = entry.cause === 'HTTP 429';
				const seconds = remainingSeconds(entry);
				const problem = limited ? 'provider rate limit' : 'temporary gateway failure';
				return sendError(response, limited ? 429 : 502,
					`GENAI ${problem} (${entry.cause}). Retry this model in ${seconds}s.`, { 'retry-after': seconds });
			};
			const forwardUpstream = async (routePath, requestOptions) => {
				const key = requestOptions.method === 'POST' ? `${routePath}:${modelKey}` : undefined;
				const deferGeneration = (previous, retryAfter, cause) => {
					if (!key) return;
					const current = generationBackoff.get(key);
					if (current && current !== previous) {
						if (retryAfter) extendGenerationDeadline(current, Date.now() + retryAfter, cause);
						return current;
					}
					const failures = Math.min((previous?.failures || 0) + 1, 5);
					const delay = retryAfter || Math.min(2000 * 2 ** (failures - 1), maxModelWaitMs);
					if (!current && generationBackoff.size >= 64) {
						for (const [oldKey, entry] of generationBackoff) {
							if (!entry.attempt) generationBackoff.delete(oldKey);
							if (generationBackoff.size < 64) break;
						}
					}
					const now = Date.now();
					// An earlier in-flight call may have advertised a longer limit after this attempt was sent.
					const entry = { failures, cause, retryAt: now + delay };
					if (current) extendGenerationDeadline(entry, current.retryAt, current.cause);
					generationBackoff.set(key, entry);
					const reason = cause.startsWith('HTTP ') ? `status=${cause.slice(5)}` : `code=${cause}`;
					trace(`Generation cooldown: ${reason} retryInMs=${entry.retryAt - now}`, `generation:${reason}`);
					return entry;
				};
				const requestUpstream = async () => {
					let backoff = key && generationBackoff.get(key);
					const waitSignal = backoff?.attempt && AbortSignal.any([lifetime.signal, AbortSignal.timeout(3000)]);
					while (backoff?.attempt) {
						const waitingFor = backoff;
						let handedOff;
						lifetime.setIdleTimeout(0);
						try {
							handedOff = await waitForSignal(backoff.attempt, waitSignal);
						} catch {
							lifetime.signal.throwIfAborted();
							return sendCooldown(generationBackoff.get(key) || backoff);
						}
						backoff = generationBackoff.get(key);
						if (backoff && (!handedOff || backoff !== waitingFor)) return sendCooldown(backoff);
					}
					const attempt = backoff ? Promise.withResolvers() : undefined;
					if (attempt) backoff.attempt = attempt.promise;
					let sent = false;
					try {
						if (backoff) {
							const ready = await waitForGenerationWindow(backoff, lifetime);
							lifetime.signal.throwIfAborted();
							if (!ready || backoff.retryAt > Date.now()) return sendCooldown(backoff);
						}
						if (authentication || reauthenticationBlocked || authenticationRetryAt) return sendAuthenticationError(response);
						lifetime.setIdleTimeout(idleMs);
						upstreamSessionVersion = sessionVersion;
						let result;
						try {
							const transport = getUpstream(lifetime.signal);
							sent = true;
							result = await session.request(ORIGIN + routePath, { ...requestOptions, ...transport });
						}
						catch (error) {
							const idleTimeout = lifetime.signal.reason?.name === 'TimeoutError';
							const code = transportCode(idleTimeout ? lifetime.signal.reason : error);
							if (upstreamSessionVersion === sessionVersion && (!lifetime.signal.aborted || idleTimeout) && transientUpstreamFailure(code)) {
								const entry = deferGeneration(backoff, 0, code);
								if (entry) modelRetryAfter = remainingSeconds(entry);
							}
							throw error;
						}
						if (upstreamSessionVersion !== sessionVersion) return result;
						if (!result.ok && result.status !== 401 && !(key && (gatewayUnavailable(result.status) || result.status === 429))) {
							trace(`Upstream request rejected: status=${result.status}`, `upstream-status:${result.status}`);
						}
						if (gatewayUnavailable(result.status) || result.status === 429) {
							const retryAfter = retryAfterMilliseconds(result.headers, Date.now()) || (result.status === 429 ? 30000 : 0);
							if (gatewayUnavailable(result.status)) recoverUpstream(`HTTP ${result.status}`, retryAfter);
							else { keepaliveSchedule.defer(retryAfter); scheduleKeepalive(); }
							const entry = deferGeneration(backoff, retryAfter, `HTTP ${result.status}`);
							if (entry) modelRetryAfter = remainingSeconds(entry);
						} else if (result.ok && backoff && backoff === generationBackoff.get(key) && backoff.retryAt <= Date.now()) {
							generationBackoff.delete(key);
						}
						return result;
					} finally {
						if (attempt) {
							backoff.attempt = undefined;
							attempt.resolve(!sent && lifetime.signal.aborted);
						}
					}
				};
				const result = await requestUpstream();
				if (result?.status !== 401) return result;
				const version = upstreamSessionVersion;
				await discardResponse(result);
				if (reauthenticationBlocked) { sendAuthenticationError(response); return undefined; }
				if (!authentication && version === sessionVersion && (authenticationRetryAt || serverCooldown())) {
					sendAuthenticationError(response);
					return undefined;
				}
				if (!authentication && version === sessionVersion && verificationFailureReason) {
					requireFreshLogin = true;
					blockReauthentication();
					scheduleKeepalive();
					sendAuthenticationError(response);
					return undefined;
				}
				trace(version === sessionVersion ? 'Proxy: authentication rejected with HTTP 401; attempting one login before forwarding' : 'Proxy: stale HTTP 401 from previous session; retrying with the refreshed session');
				lifetime.setIdleTimeout(0);
				try { if (authentication || version === sessionVersion) await waitForSignal(authentication || authenticate(true), lifetime.signal); } catch (error) {
					if (lifetime.signal.aborted) throw error;
					sendAuthenticationError(response);
					return undefined;
				}
				lifetime.signal.throwIfAborted();
				lifetime.setIdleTimeout(idleMs);
				const retried = await requestUpstream();
				if (retried?.status !== 401) return retried;
				await discardResponse(retried);
				if (upstreamSessionVersion === sessionVersion && !authentication) {
					requireFreshLogin = true;
					blockReauthentication();
					scheduleKeepalive();
				}
				sendAuthenticationError(response);
				return undefined;
			};
			if (route === '/api/v1/chat/completions') {
				if (requestPayload && isImageChatModel(requestPayload.model)) {
					const prompt = extractImagePrompt(requestPayload.messages);
					if (!prompt) return sendError(response, 400, 'The image model requires a text prompt in the last user message');
					const imagePayload = { prompt, n: Number.isInteger(requestPayload.n) && requestPayload.n >= 1 && requestPayload.n <= 6 ? requestPayload.n : 1 };
					if (typeof requestPayload.size === 'string' && /^\d{1,5}x\d{1,5}$/.test(requestPayload.size)) imagePayload.size = requestPayload.size;
					const { model: imageModel, stream } = requestPayload;
					const includeUsage = requestPayload.stream_options?.include_usage;
					requestPayload = undefined;
					options.body = undefined;
					const imageResult = await forwardUpstream('/api/v1/images/generations', { method: 'POST', body: Buffer.from(JSON.stringify(imagePayload)), headers: { 'content-type': 'application/json', Accept: 'application/json' }, signal: lifetime.signal });
					if (!imageResult) return;
					lifetime.touch();
					void persist();
					if (!imageResult.ok) {
						response.writeHead(imageResult.status, headersFor(imageResult));
						const body = imageResult.readable ?? imageResult.body;
						if (!body) return response.end();
						await forwardBody(body, response, lifetime, chunk => { bytes += chunk.length; });
						return;
					}
					if (upstreamSessionVersion === sessionVersion && !authentication) noteActivity(true, true);
					let platformPayload;
					const platformBody = await readImageResponseBody(imageResult, lifetime, 1024 * 1024);
					try { platformPayload = JSON.parse(platformBody.toString('utf8')); } catch { platformPayload = undefined; }
					const generated = await convertImageResponse(platformPayload, (url, limit) => downloadPlatformImage(url, lifetime, limit),
						(bytes, mime) => `![Qwen-Image](data:${mime};base64,${bytes.toString('base64')})`);
					if (!generated.length) return sendError(response, 502, 'Image generation did not return a downloadable image');
					const content = generated.join('\n\n');
					const created = Math.floor(Date.now() / 1000);
					const id = `chatcmpl-image-${created}`;
					const usage = null;
					if (stream) {
						const { Readable } = require('node:stream');
						response.writeHead(200, proxyResponseHeaders(imageResult.headers, 'text/event-stream'));
						const chunk = (delta, finishReason = null) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: imageModel, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
						function* events() {
							yield Buffer.from(chunk({ role: 'assistant', content: '' }));
							for (let offset = 0; offset < content.length; offset += 65536) yield Buffer.from(chunk({ content: content.slice(offset, offset + 65536) }));
							yield Buffer.from(chunk({}, 'stop'));
							if (includeUsage) yield Buffer.from(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: imageModel, choices: [], usage })}\n\n`);
							yield Buffer.from('data: [DONE]\n\n');
						}
						await forwardBody(Readable.from(events(), { objectMode: false }), response, lifetime, chunk => { bytes += chunk.length; });
						return;
					}
					const body = Buffer.from(JSON.stringify({ id, object: 'chat.completion', created, model: imageModel, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage }));
					response.writeHead(200, proxyResponseHeaders(imageResult.headers, 'application/json'));
					return response.end(body);
				}
			}
			requestPayload = undefined;
			const result = await forwardUpstream(route, options);
			options.body = undefined; // The last upload and any authentication retry have been dispatched.
			if (!result) return;
			upstreamStatus = result.status;
			lifetime.touch();
			void persist();
			const contentType = result.headers.get('content-type') || 'application/json';
			const sessionAccepted = result.ok && /application\/json|text\/event-stream/i.test(contentType);
			if (sessionAccepted && upstreamSessionVersion === sessionVersion && !authentication) {
				noteActivity(true, request.method === 'POST');
				if (isCurrentConnection() && connection !== 'connected' && !reauthenticationBlocked && !authenticationRetryAt) status(`Connected :${stats.port}`);
			}
			if (route === '/api/v1/images/generations' && result.ok) {
				let payload;
				const platformBody = await readImageResponseBody(result, lifetime, 1024 * 1024);
				try { payload = JSON.parse(platformBody.toString('utf8')); } catch { payload = undefined; }
				const data = await convertImageResponse(payload, (url, limit) => downloadPlatformImage(url, lifetime, limit));
				if (!data.length) return sendError(response, 502, 'Image generation did not return a downloadable image');
				const body = Buffer.from(JSON.stringify({ created: Math.floor(Date.now() / 1000), data }));
				response.writeHead(200, proxyResponseHeaders(result.headers, 'application/json'));
				return response.end(body);
			}
			const writeHead = () => response.writeHead(result.status, headersFor(result, contentType));
			const normalizeStream = result.status === 200 && contentType.toLowerCase().includes('text/event-stream');
			const body = result.readable ?? result.body;
			if (!normalizeStream || !body) writeHead();
			if (!body) return response.end(); // The finally block settles every request.
			usageParser = createUsageParser(contentType, requestStats, { formatting: diagnostic });
			await forwardBody(body, response, lifetime, chunk => {
				bytes += chunk.length;
				if (!normalizeStream) usageParser.consume(chunk);
				if (sessionAccepted && Date.now() - keepaliveSchedule.lastActivityAt() >= 15000) noteActivity(false);
			}, normalizeStream, usageParser.consumeEvent, normalizeStream ? { writeHead, heartbeatMs: 15000 } : undefined);
			if (sessionAccepted) noteActivity(false);
			} catch (error) {
				const idleTimeout = lifetime.signal.reason?.name === 'TimeoutError';
				const code = transportCode(idleTimeout ? lifetime.signal.reason : error);
				if (!lifetime.signal.aborted || idleTimeout) {
					trace(`Proxy failed: code=${code} elapsedMs=${Date.now() - startedAt} bytes=${bytes} cancelled=${lifetime.signal.aborted} upstreamStatus=${upstreamStatus ?? 'unknown'} headersSent=${response.headersSent}`,
						`proxy:${code}:${upstreamStatus}:${response.headersSent}`);
				}
				const transient = (!lifetime.signal.aborted || idleTimeout) && transientUpstreamFailure(code);
				if (upstreamSessionVersion === sessionVersion && transient) recoverUpstream(code);
				if (transient && !response.destroyed && !response.headersSent) {
					return sendError(response, code === 'TimeoutError' ? 504 : 502,
						upstreamStatus === 200 ? 'GENAI response was interrupted before it could be delivered. Retry once the service is available.' :
							'Upstream request failed. Retry when network is available.',
						modelRetryAfter ? { 'retry-after': modelRetryAfter } : {});
				}
				throw error;
			} finally {
				lifetime.signal.removeEventListener('abort', cancelRequest);
				lifetime.dispose();
				usageParser?.finish();
				if (usageParser?.formatting) trace(`Proxy formatting: ${JSON.stringify(usageParser.formatting)}`);
				settleRequest(requestStats);
			}
		};
			try { await authenticate(); }
			catch (error) {
				if (!isCurrentConnection() || diagnostic) throw error;
				if (pendingBrowserSession) scheduleAuthenticationCheck(error);
				else {
					verificationFailureReason = loginRequiredReason(error.code);
					if (!verificationFailureReason || !savedSession) throw error;
					blockReauthentication(true);
				}
			}
			if (!isCurrentConnection()) return;
			automaticRetryAt = 0; automaticFailures = 0;
			requestHandler = handle;
			idleStandbyAt ??= Date.now() + idleStandbyMs;
			scheduleKeepalive();
			if (context.globalStorageUri && history?.state() !== 'ready') reloadHistory();
		} catch (error) {
			if (controller.signal.aborted) return;
			trace(`Connection failed: code=${transportCode(error)}; inspect preceding stage (no credentials logged)`);
			if (active === controller) stop(false);
			if (resuming && temporaryAuthenticationFailure(error)) resumeSavedSession = true;
			const reason = loginRequiredReason(error.code);
			if (reason || !diagnostic && (error.retryAuthentication === false ||
				error.name === 'TimeoutError' && error.retryAuthentication !== true || error.code === 'CREDENTIALS_REJECTED')) {
				automaticLoginBlocked = true;
				keepaliveInfo = { state: 'needs-login', ...(reason ? { reason } : {}), lastCheckAt: Date.now() };
				status('Authentication required; reconnect');
			} else if (error.code === 'SESSION_CHECK_TIMEOUT') {
				keepaliveInfo = { state: 'error', reason: 'session-check-timeout', lastCheckAt: Date.now() };
				status('Session check timed out; retry available');
				trace('Initial session check timed out; automatic connection remains available for the next request');
			}
			const autoRetry = !diagnostic && !automaticLoginBlocked && temporaryAuthenticationFailure(error);
			if (!automaticLoginBlocked && (autoRetry || sessionCooldown.until > Date.now())) {
				const localDelay = autoRetry ? Math.min(30000 * 2 ** Math.min(automaticFailures++, 4), 300000) : 0;
				const milliseconds = Math.max(localDelay, sessionCooldown.until - Date.now());
				automaticRetryAt = Date.now() + milliseconds;
				idleStandbyAt ??= Date.now() + idleStandbyMs;
				keepaliveInfo = { state: 'error', reason: error.code === 'SESSION_CHECK_TIMEOUT' ? 'session-check-timeout' : 'connection-unavailable',
					lastCheckAt: Date.now(), nextCheckAt: automaticRetryAt };
				status(error.code === 'SESSION_CHECK_TIMEOUT' ? 'Session check timed out; retry after cooldown' : 'Connection temporarily unavailable; retry after cooldown');
				trace(`Connection: temporary failure code=${transportCode(error)}; retry ${autoRetry ? 'scheduled' : 'available'} in ${milliseconds}ms`);
				if (autoRetry) scheduleConnectionRetry();
			}
			if (error.code === 'EADDRINUSE') { await syncSharedState(); if (sharedState) return; }
			throw error;
		}
	};
	const connect = async (diagnostic = false, automatic = false) => {
		if (configurationInProgress()) throw Object.assign(new Error('GENAI configuration is changing'), { code: 'SHARED_CONTROL_FAILED' });
		if (connectPromise) return connectPromise;
		if (!automatic && !diagnostic && !active && !listenerReady) {
			await syncSharedState();
			if (sharedState) { await controlSharedConnection('connect'); return; }
		}
		if (!active && sessionCooldown.until > Date.now()) return;
		if (!automatic) {
			resumeSavedSession = false;
			idleStandbyAt = active ? Date.now() + idleStandbyMs : undefined;
		}
		if (active) return !automatic && !diagnostic && (['error', 'retrying', 'needs-login'].includes(keepaliveInfo.state) ||
			keepaliveInfo.reason === 'duo-unavailable') ? reconnectActive?.() : undefined;
		if (automatic && ['credentials', 'clear', 'diagnose'].some(name => pendingActions.has(name))) throw new Error('GENAI configuration is changing; retry after it completes.');
		const pending = automatic ? {} : undefined;
		if (pending) { pendingActions.set('connect', pending); dashboard?.refresh(); }
		const operation = connectNow(diagnostic, automatic);
		connectPromise = operation;
		try { return await operation; } finally {
			if (connectPromise === operation) connectPromise = undefined;
			if (pending && pendingActions.get('connect') === pending) { pendingActions.delete('connect'); dashboard?.refresh(); }
		}
	};
	let configuringModels = false;
	const models = async () => {
		if (configuringModels) return;
		configuringModels = true;
		try { await require('./copilot-config.cjs').configureModels(stats.port); }
		finally { configuringModels = false; }
	};
	const port = async () => {
		try {
			const configuration = vscode.workspace.getConfiguration('genai-login');
			const value = await vscode.window.showInputBox({
				title: '设置 GENAI Login 端口',
				value: String(configuration.get('port', 58380)),
				prompt: `当前窗口使用 ${stats.port}；输入 1024–65535，留空恢复默认 58380。重载后生效。`,
				ignoreFocusOut: true,
				validateInput: input => !input.trim() || (/^\d+$/.test(input.trim()) && Number(input) >= 1024 && Number(input) <= 65535) ? undefined : '请输入 1024–65535 的整数端口。'
			});
			if (value === undefined) return;
			const next = value.trim() ? Number(value) : 58380;
			if (!Number.isInteger(next) || next < 1024 || next > 65535) return;
			await configuration.update('port', value.trim() ? next : undefined, vscode.ConfigurationTarget.Global);
			await vscode.window.showInformationMessage(`端口已设为 ${next}。当前连接不变；请在任务结束后重载相关窗口，并将 Copilot 模型 URL 更新为 http://127.0.0.1:${next}/v1/chat/completions。`);
		} catch (error) { await vscode.window.showErrorMessage(`端口设置失败：${error.message}`); }
	};
	const diagnose = async () => {
		if (configurationInProgress()) throw Object.assign(new Error('GENAI configuration is changing'), { code: 'SHARED_CONTROL_FAILED' });
		if (!active && !listenerReady) await syncSharedState();
		if (!active && !listenerReady && sharedState) {
			await controlSharedConnection('diagnose');
			return;
		}
		output.show(true);
		if (sessionCooldown.until > Date.now()) { trace('GENAI requested a cooldown; diagnostic login deferred'); return; }
		if (active && diagnosticActive) return;
		if (active) returnToStandby();
		await connect(true);
	};
	const controlSharedConnection = async (command, revision = controlState?.revision) => {
		const peer = sharedState;
		if (peer?.sharedControl !== 1 || typeof peer.instance !== 'string') throw Object.assign(new Error('Update all GENAI windows before shared control'), { code: 'SHARED_CONTROL_UNAVAILABLE' });
		if (['diagnose', 'configure', 'configured'].includes(command) && peer.sharedActions !== 1) throw Object.assign(new Error('Update all GENAI windows before shared actions'), { code: 'SHARED_CONTROL_UNAVAILABLE' });
		if (command === 'diagnose') output.show(true);
		const result = await require('./shared-control.cjs').requestSharedState(stats.port, command, {
			headers: { 'x-genai-instance': peer.instance,
				...(['disconnect', 'configure', 'configured'].includes(command) ? { 'x-genai-control-revision': revision } : {}) },
			signal: AbortSignal.any([syncController.signal, AbortSignal.timeout(3000)])
		});
		if (result.service !== 'genai-login' || result.version !== 1 || !(result.disconnected || result.accepted)) throw new Error('Invalid shared connection acknowledgement');
		if (command === 'disconnect') sharedState = undefined;
		else if (command !== 'configure') await syncSharedState();
		return result;
	};
	const configurationTarget = async () => {
		if (!active && !listenerReady) await syncSharedState();
		const current = await sharedControl.read();
		if (current.mode === 'configuring' && current.expiresAt > Date.now()) throw Object.assign(new Error('GENAI configuration is changing'), { code: 'SHARED_CONTROL_FAILED' });
		return { revision: current.revision, instance: listenerReady ? listenerInstance : sharedState?.instance,
			shared: !listenerReady && Boolean(sharedState) };
	};
	const changeConfiguration = async (target, change) => {
		if (syncDisposed) return;
		let revision, completed;
		if (target.shared) {
			if (sharedState?.instance !== target.instance) throw Object.assign(new Error('Shared connection changed'), { code: 'SHARED_CONTROL_FAILED' });
			const result = await controlSharedConnection('configure', target.revision);
			revision = result.revision;
			if (typeof revision !== 'string' || !revision || typeof result.instance !== 'string') throw new Error('Invalid shared configuration acknowledgement');
			sharedState = { ...sharedState, instance: result.instance };
		} else revision = await beginConfiguration(target.revision, target.instance);
		try {
			const current = await sharedControl.read();
			if (syncDisposed || current.mode !== 'configuring' || current.revision !== revision) throw Object.assign(new Error('Shared configuration changed'), { code: 'SHARED_CONTROL_FAILED' });
			await change();
		} finally {
			if (target.shared) {
				const result = await controlSharedConnection('configured', revision);
				completed = { mode: 'disconnected', revision: result.revision };
			} else {
				controlState = await sharedControl.update('disconnected', revision) || await sharedControl.read();
				completed = controlState;
				dashboard?.refresh();
			}
		}
		return completed;
	};
	const disconnect = async () => {
		if (configurationInProgress()) throw Object.assign(new Error('GENAI configuration is changing'), { code: 'SHARED_CONTROL_FAILED' });
		if (!active && !listenerReady && !sharedState && !syncInFlight) await syncSharedState(false);
		const remote = !active && !listenerReady && sharedState;
		if (remote && remote.sharedControl !== 1) await controlSharedConnection('disconnect');
		const next = await sharedControl.update('disconnected');
		if (!next) throw Object.assign(new Error('GENAI configuration is changing'), { code: 'SHARED_CONTROL_FAILED' });
		controlState = next;
		returnToStandby();
		if (remote) {
			try { await controlSharedConnection('disconnect'); }
			catch (error) {
				if (error.cause?.code !== 'ECONNREFUSED' && error.code !== 'ECONNREFUSED') {
					trace(`Shared disconnect acknowledgement unavailable: code=${transportCode(error)}`);
				}
			}
		}
		sharedState = undefined;
		await startListener();
	};
	const actions = { connect, diagnose, credentials, models, port, disconnect, clear: async () => {
		const target = await configurationTarget();
		const version = connectionVersion;
		const answer = await vscode.window.showWarningMessage('清除保存的账号和 Cookie？', { modal: true, detail: '当前连接将断开，账号和 Cookie 将删除。历史用量保留；此操作不会撤销服务器端会话。' }, '清除凭据');
		if (answer !== '清除凭据' || version !== connectionVersion || syncDisposed) return;
		await changeConfiguration(target, async () => { await context.secrets.delete('credentials'); await context.secrets.delete('session'); });
	} };
	const reportError = async error => {
		if (error?.name === 'AbortError') return;
		const message = error?.code === 'SHARED_CONTROL_UNAVAILABLE' ? '请先重载所有 GENAI 窗口，使它们使用同一个支持共享控制的版本。' :
			error?.code === 'SHARED_CONTROL_FAILED' ? '共享连接已变化或暂时无法响应，请等待状态同步后重试。' :
			error?.code === 'SESSION_RESUME_REQUIRED' ? '共享会话已失效，请点击连接完成验证；不会自动重复 MFA。' :
			error?.code === 'EADDRINUSE' ? `端口 ${stats.port} 已占用。请关闭其他桥接，或设置另一个端口后重载。` :
			error?.code === 'SESSION_CHECK_TIMEOUT' ? (error.retryAuthentication === false ?
				'GENAI 登录后的会话验证网络超时。为避免重复 MFA，请稍后重新连接；无需清除账号。' :
				'GENAI 会话检查网络超时，自动连接未禁用。请稍后重试请求或重新连接；无需清除账号。') :
			error?.code === 'SESSION_UNAVAILABLE' ? 'GENAI 暂时不可用或请求受限。现有凭据未清除，请稍后重试。' :
			error?.code === 'DUO_UNAVAILABLE' ? '无法连接 Duo。请在网络恢复后重新连接，等待 Duo 验证并返回 GENAI。' :
			error?.code === 'MFA_TIMEOUT' ? 'UMPASS / Duo 验证超时。如 Duo 要求确认，请完成验证后重试。' :
			/msedge|executable.*exist|browser.*not found/i.test(error?.message || '') ? '无法启动 Microsoft Edge。请确认 Edge 已安装，再重试连接。' :
			error?.code === 'CREDENTIALS_REJECTED' ? 'UMPASS 未接受登录。请检查账号和密码，再重试。' :
			error?.name === 'TimeoutError' ? '登录等待超时。请检查 Duo 是否可访问，或使用可见诊断查看验证停在哪一步。' :
			/ERR_|UND_ERR|ECONN|ENOTFOUND|BROWSER_SESSION_TRANSPORT/.test(transportCode(error)) ? '登录网络连接失败。请检查网络后重试，保存的凭据未清除。' :
			'GENAI 登录未完成。请查看日志中的失败阶段，或使用可见诊断。';
		const choice = await vscode.window.showErrorMessage(message, '查看日志', '可见诊断');
		if (choice === '查看日志') output.show(true);
		if (choice === '可见诊断') { try { await actions.diagnose(); } catch { output.show(true); } }
	};
	for (const [name, action] of Object.entries(actions)) {
		actions[name] = async () => {
			const exclusive = ['connect', 'diagnose', 'credentials', 'clear'];
			if (pendingActions.has(name) || (exclusive.includes(name) && exclusive.some(value => pendingActions.has(value)))) return;
			const operation = {};
			pendingActions.set(name, operation); dashboard?.refresh();
			try { return await action(); } finally { if (pendingActions.get(name) === operation) pendingActions.delete(name); dashboard?.refresh(); }
		};
		context.subscriptions.push(vscode.commands.registerCommand(`genai-login.${name}`, async () => {
			try { await actions[name](); } catch (error) { await reportError(error); }
		}));
	}
	dashboard = new DashboardProvider(stateSnapshot, actions, reportError, setSyncVisible);
	context.subscriptions.push({ dispose: () => { syncDisposed = true; clearInterval(syncTimer); syncController.abort(); } });
	context.subscriptions.push(vscode.window.registerWebviewViewProvider('genai-login.session', dashboard, { webviewOptions: { retainContextWhenHidden: false } }), { dispose: () => dashboard.dispose() }, { dispose: stop });
	syncTimer = setInterval(() => syncSharedState().catch(error => trace(`Shared connection sync failed: code=${transportCode(error)}`, 'shared-status-sync')), sharedStatusPollMs);
	syncTimer.unref?.();
	await startListener().catch(error => {
		trace(`Local bridge listener unavailable: code=${transportCode(error)}`);
		void reportError(error);
	});
	return { actions, stateSnapshot, output, stop, traceEvents, reloadHistory };
}
function deactivate() {
	const stop = stopActive;
	stopActive = undefined;
	return stop?.();
}
module.exports = { activate, deactivate, bindVscode };
