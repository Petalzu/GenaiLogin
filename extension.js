const vscode = require('vscode');
const transportCode = error => require('./bridge-stream').transportCode(error);

let stopActive;

class DashboardProvider {
	constructor(getState, actions, onError, onVisibility = () => {}, trace = () => {}) {
		this.trace = trace;
		this.onVisibility = onVisibility;
		this.getState = getState;
		this.actions = actions;
		this.onError = onError;
		this.view = undefined;
		this.messageSubscription = undefined;
		this.disposeSubscription = undefined;
	}

	resolveWebviewView(view) {
		const startedAt = Date.now();
		this.dispose();
		this.view = view;
		view.webview.options = { enableScripts: true };
		this.messageSubscription = view.webview.onDidReceiveMessage(message => {
			if (message?.command === 'ready') {
				this.trace(`Dashboard script ready: elapsedMs=${Date.now() - startedAt}`);
				this.refresh();
				return;
			}
			if (message?.command === 'painted') {
				this.trace(`Dashboard frame ready: elapsedMs=${Date.now() - startedAt}`);
				return;
			}
			if (message?.command === 'refresh') {
				this.refresh();
				return;
			}
			const action = this.actions[message?.command];
			if (action) Promise.resolve(action()).catch(this.onError);
		});
		view.webview.html = require('./dashboard').dashboardHtml(this.getState());
		this.trace(`Dashboard HTML assigned: elapsedMs=${Date.now() - startedAt}`);
		this.visibilitySubscription = view.onDidChangeVisibility(() => {
			if (view.visible) this.refresh();
			this.onVisibility(view.visible);
		});
		this.disposeSubscription = view.onDidDispose(() => this.dispose());
		this.onVisibility(view.visible);
	}

	refresh() {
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
		this.onVisibility(false);
		this.visibilitySubscription?.dispose();
		this.messageSubscription?.dispose();
		this.disposeSubscription?.dispose();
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
	const { waitForSignal } = require('./bridge-stream');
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

function activate(context) {
	const output = vscode.window.createOutputChannel('GENAI Login');
	context.subscriptions.push(output);
	const traceEvents = [];
	let traceSequence = 0, sharedTraceInstance, sharedTraceSequence = 0;
	const trace = message => {
		const text = `${new Date().toISOString()} ${message}`;
		output.appendLine(text);
		traceEvents.push({ id: ++traceSequence, message: text.slice(0, 1024) });
		if (traceEvents.length > 64) traceEvents.shift();
	};
	let history;
	const getHistory = () => {
		if (!history) {
			getStats();
			const { createHistory, createHistoryFiles } = require('./stats');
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
	let sharedState, sharedStateFreshness, syncInFlight, syncDisposed = false;
	const syncController = new AbortController();
	let syncTimer;
	let keepaliveInfo = { state: 'idle', lastCheckAt: null };
	let sessionPersistence, sessionPersistenceInfo = 'idle';
	const configuredPort = vscode.workspace.getConfiguration('genai-login').get('port', 58379);
	const stats = { port: Number.isInteger(configuredPort) && configuredPort >= 1024 && configuredPort <= 65535 ? configuredPort : 58379, connectedAt: null };
	const getStats = () => {
		if (!stats.models) Object.assign(stats, require('./stats').createStats(stats.port), { connectedAt: stats.connectedAt });
		return stats;
	};
	const sharedControl = require('./shared-control').createSharedControl(context.globalStorageUri?.fsPath, stats.port);
	let controlState, listenerInstance, standbyModelsBody, resumeSavedSession = false;
	let admission;
	const getAdmission = () => {
		if (!admission) {
			const { createBridgeAdmission } = require('./bridge-stream');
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
	const getUpstream = () => {
		if (!upstream) {
			const { Agent, fetch } = require('./upstream');
			upstream = { fetch, dispatcher: new Agent({
				connect: { keepAlive: true, keepAliveInitialDelay: 15000 } }) };
		}
		return upstream;
	};
	context.subscriptions.push({ dispose: () => { void upstream?.dispatcher.destroy().catch(() => {}); } });
	const status = value => {
		state = value;
		connection = value.startsWith('Connected') ? 'connected' : value === 'Authenticating' ? 'authenticating' : value === 'Connecting' ? 'connecting' : value === 'Disconnected' ? 'disconnected' : 'error';
		if (connection !== 'authenticating') loginPhase = undefined;
		dashboard?.refresh();
	};
	const localSnapshot = (includeUsage = true) => {
		const snapshot = {
			status: state,
			connection, loginPhase, active: Boolean(active), listening: listenerReady, shared: false,
			sharedControl: 1, sharedActions: 1, instance: listenerInstance,
			pendingActions: [...new Set([...pendingActions.keys(), ...(controlState?.mode === 'configuring' ? ['credentials'] : [])])],
			port: stats.port, connectedAt: stats.connectedAt,
			keepalive: { ...keepaliveInfo }, sessionPersistence: sessionPersistenceInfo,
			models: []
		};
		if (!includeUsage) return snapshot;
		getStats();
		const { modelUsageRows, DEEPSEEK_PRICING } = require('./stats');
		return { ...snapshot,
			bridge: admission?.snapshot(),
			history: context.globalStorageUri && (!history || history.state() !== 'ready') ? undefined : getHistory().snapshot(),
			historyState: history?.state() || (context.globalStorageUri ? 'loading' : 'ready'),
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
		const local = localSnapshot();
		if (active || listenerReady || !sharedState) return local;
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
		if (syncInFlight) return syncInFlight;
		const version = connectionVersion;
		const previousSnapshot = sharedState;
		const current = () => version === connectionVersion && !syncDisposed &&
			!syncController.signal.aborted && sharedState === previousSnapshot;
		syncInFlight = (async () => {
			let next, inconclusive = false;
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
				const payload = await require('./shared-control').requestSharedState(stats.port, 'status', {
					headers: { ...(!dashboard?.view?.visible ? { 'x-genai-status': 'brief' } : {}),
						'x-genai-trace-instance': sharedTraceInstance || '', 'x-genai-trace-after': String(sharedTraceSequence) },
					signal: AbortSignal.any([syncController.signal, AbortSignal.timeout(sharedStatusTimeoutMs)])
				});
				if (!current() || revision !== controlState.revision) return;
				if (payload?.service === 'genai-login' && payload.version === 1 &&
					payload.state?.port === stats.port && typeof payload.state.status === 'string' &&
					Array.isArray(payload.state.models) && payload.state.keepalive) {
					next = payload.state;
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
			sharedStateFreshness = next ? { revision: controlState.revision, expiresAt: Date.now() + sharedStatusGraceMs } : undefined;
			dashboard?.refresh();
		})().finally(() => { syncInFlight = undefined; });
		return syncInFlight;
	};
	const setSyncVisible = visible => {
		if (!visible || syncDisposed) return;
		const refreshHistory = () => { if (!syncDisposed) dashboard?.refresh(); };
		void getHistory().reload(refreshHistory).then(refreshHistory);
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
		if (active) returnToStandby();
		await sessionPersistence?.flush();
		dashboard?.refresh();
		return next.revision;
	};
	const sendError = (response, code, message, headers = {}) => { response.writeHead(code, { 'content-type': 'application/json', ...headers }); response.end(JSON.stringify({ error: { message } })); };
	const duoReconnectMessage = 'Could not reach Duo MFA. Restore network access, reconnect in GENAI Login, and wait for Duo to return to GENAI.';
	const sendLoginRequired = response => sendError(response, 401, keepaliveInfo.reason === 'duo-unavailable' ? duoReconnectMessage :
		'GENAI verification did not complete; reconnect explicitly before retrying.');
	const gatewayUnavailable = status => status === 502 || status === 503 || status === 504;
	const temporaryTransportFailure = code => [
		'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EPIPE',
		'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'
	].includes(code);
	const transientUpstreamFailure = code => code === 'TimeoutError' || temporaryTransportFailure(code);
	const temporaryAuthenticationFailure = error => error.retryAuthentication !== false &&
		(error.code === 'SESSION_UNAVAILABLE' && (error.status === 429 || gatewayUnavailable(error.status)) ||
			error.code === 'SESSION_CHECK_TIMEOUT' ||
			error.retryAuthentication === true && error.name === 'TimeoutError' ||
			temporaryTransportFailure(transportCode(error)) ||
			['ERR_CONNECTION_RESET', 'ERR_CONNECTION_CLOSED', 'ERR_NETWORK_CHANGED', 'ERR_CONNECTION_TIMED_OUT',
				'BROWSER_SESSION_TRANSPORT'].includes(transportCode(error)));
	const nextLoginAt = () => Math.max(automaticRetryAt, sessionCooldown.until);
	const automaticRetryHeaders = () => nextLoginAt() > Date.now() ?
		{ 'retry-after': String(Math.max(1, Math.ceil((nextLoginAt() - Date.now()) / 1000))) } : {};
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
					if (rejected) { trace(`Local request rejected: ${rejected}`); return sendError(response, 403, `Local authenticated clients only: ${rejected}`); }
					if (!listenerReady) await listenerStartPromise;
					if (!listenerReady || server !== candidate || response.destroyed) return response.destroy();
					const requestOwner = listenerController;
					const requestInstance = listenerInstance;
					if (request.method === 'GET' && request.url === '/internal/status') {
						const after = request.headers['x-genai-trace-instance'] === requestInstance ? Number(request.headers['x-genai-trace-after']) || 0 : 0;
						response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
						return response.end(JSON.stringify({ service: 'genai-login', version: 1, state: localSnapshot(request.headers['x-genai-status'] !== 'brief'),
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
					const supported = request.method === 'POST' && ['/v1/chat/completions', '/v1/images/generations'].includes(request.url) || request.method === 'GET' && request.url === '/v1/models';
					if (!supported) return sendError(response, 404, 'Not found');
					if (configurationInProgress()) return sendError(response, 503, 'GENAI configuration is changing; retry after it completes.', { 'retry-after': '1' });
					if (automaticLoginBlocked) return sendLoginRequired(response);
					if (!requestHandler && request.method === 'GET' && request.url === '/v1/models') {
						standbyModelsBody ??= Buffer.from(JSON.stringify({ object: 'list', data: require('./genai-models.json').models.map(model => ({
							id: model.id, object: 'model', created: 0, owned_by: 'genai'
						})) }));
						response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
						return response.end(standbyModelsBody);
					}
					if (!requestHandler && nextLoginAt() > Date.now()) return sendError(response, 503,
						'GENAI connection is cooling down. Retry after the indicated delay.', automaticRetryHeaders());
					const { MAX_JSON_REQUEST_BODY } = require('./stats');
					const { createRequestLifetime, waitForSignal } = require('./bridge-stream');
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
								if (automaticLoginBlocked && error.code === 'DUO_UNAVAILABLE') return sendLoginRequired(response);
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
							await requestHandler(request, response, permit);
						} catch (error) {
							trace(`Proxy failed: code=${transportCode(error)}`);
							if (response.destroyed) return;
							if (!response.headersSent) sendError(response, 502, 'Upstream request failed. Retry when network is available.');
							else response.destroy();
						}
					} catch (error) {
						if (queuedLifetime.signal.aborted || response.destroyed) return;
						if (['BRIDGE_BUSY', 'BRIDGE_QUEUE_TIMEOUT'].includes(error.code)) {
							trace(`Local bridge admission rejected: code=${error.code}`);
							return sendError(response, 503, error.message, { 'retry-after': '1' });
						}
						throw error;
					} finally {
						permit?.release();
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
		diagnosticActive = false;
		reconnectActive = undefined;
		connectPromise = undefined;
		requestHandler = undefined;
		automaticLoginBlocked = false;
		pendingActions.delete('connect');
		clearTimeout(keepaliveTimer); keepaliveTimer = undefined; keepaliveOwner = undefined;
		keepaliveInfo = { state: 'idle', lastCheckAt: null };
		sessionPersistenceInfo = 'idle';
		if (closeListener) {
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
		if (!listenerReady) { stop(); return; }
		const previous = listenerController;
		listenerController = new AbortController();
		listenerInstance = require('node:crypto').randomUUID();
		automaticRetryAt = 0; automaticFailures = 0;
		stop(false);
		previous?.abort();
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
		if (!stored && resuming) {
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
		const { Session, createKeepaliveSchedule, createSessionPersistence, retryAfterMilliseconds, ORIGIN } = require('./auth');
		keepaliveOwner = controller;
		let keepaliveInFlight;
		const account = JSON.parse(stored);
		let session, savedSession;
		try { savedSession = await context.secrets.get('session'); session = new Session(savedSession, trace); } catch { savedSession = undefined; trace('Saved cookie jar unavailable; starting fresh'); session = new Session(undefined, trace); }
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
		// A successful health check alone must not re-arm automatic MFA after Duo failed.
		let duoLoginFailed = false, requireFreshLogin = false;
		let authenticationRetryAt = 0, recoveryLoginAllowed = false, sessionVersion = 0;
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
		let gatewayOutage, previousProbeUnavailable = false;
		const releaseGatewayWaiters = () => {
			previousProbeUnavailable = false;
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
			if (!reauthenticationBlocked) return sendError(response, 503, 'GENAI authentication is recovering; retry after the cooldown.', retryHeaders());
			if (duoLoginFailed && authenticationRetryAt) return sendError(response, 503,
				'Could not reach Duo MFA. GENAI Login is rechecking the saved session. Retry after the cooldown.', retryHeaders());
			return sendLoginRequired(response);
		};
		const blockReauthentication = (retrySavedSession = false) => {
			reauthenticationBlocked = true;
			releaseGatewayWaiters(); // Wake pending requests to report the authentication decision.
			authenticationRetryAt = 0;
			if (retrySavedSession) {
				keepaliveSchedule.failed(0, true);
				authenticationRetryAt = keepaliveSchedule.snapshot().nextCheckAt;
				trace('Duo navigation failed; checking the saved GENAI session without repeating MFA');
			}
			keepaliveInfo = { state: 'needs-login', ...(duoLoginFailed ? { reason: 'duo-unavailable' } : {}), lastCheckAt: Date.now(), nextCheckAt: null };
			status('Authentication required; reconnect');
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
				loginPhase = 'checking-session';
				status('Authenticating');
				authentication = (async () => {
					await retainedBrowser?.(); retainedBrowser = undefined;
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
						const { browserLogin: login } = require('./browser-auth');
						// Stage reauthentication so an in-flight request cannot overwrite a newly verified jar.
						const loginSession = force ? new Session(requireFreshLogin ? undefined : session.jar.toJSON(), trace) : session;
						retainedBrowser = await login(loginSession, account, controller.signal, loginTrace, undefined, diagnostic, !diagnostic,
							{ force: true });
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
					duoLoginFailed = false;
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
						if (!requireFreshLogin && temporaryAuthenticationFailure(error)) {
							if (!authenticationRetryAt) recoveryLoginAllowed = true;
							keepaliveSchedule.failed(0, true);
							authenticationRetryAt = keepaliveSchedule.snapshot().nextCheckAt;
							keepaliveInfo = { state: 'retrying', reason: 'auth-retry-probe', lastCheckAt: Date.now() };
							trace(`Authentication: temporary failure code=${transportCode(error)} status=${error.status || 'unknown'}; saved-session check scheduled`);
							status('Connection interrupted; retrying');
						} else {
							duoLoginFailed = error.code === 'DUO_UNAVAILABLE';
							blockReauthentication(duoLoginFailed && !requireFreshLogin);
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
			if (keepaliveInFlight) return keepaliveInFlight;
			const duoProbe = reauthenticationBlocked && duoLoginFailed;
			if (reauthenticationBlocked && (!duoProbe || !authenticationRetryAt && !explicit)) return;
			if (serverCooldown()) { scheduleKeepalive(); return; }
			clearTimeout(keepaliveTimer);
			const activityVersion = keepaliveSchedule.activityVersion();
			const checkedSessionVersion = sessionVersion;
			lastProbeAt = Date.now();
			const stillCurrent = () => isCurrentConnection() && checkedSessionVersion === sessionVersion &&
				!authentication && reauthenticationBlocked === duoProbe;
			const recentSuccess = () => activityVersion !== keepaliveSchedule.activityVersion();
			const recoveryProbe = duoProbe || Boolean(authenticationRetryAt);
			// Keep the last health result visible while a probe is in progress.
			const check = async () => {
				let valid;
				try {
					const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
					valid = await session.valid(signal, (url, options) => {
						const { fetch, dispatcher } = getUpstream();
						return fetch(url, { ...options, dispatcher });
					});
				} catch (error) {
					if (!stillCurrent()) return;
					const retryAfterMs = error.retryAfterMs || (error.status === 429 ? 30000 : 0);
					if (recentSuccess() && upstreamRecovery) { keepaliveSchedule.defer(retryAfterMs); return; }
					const live = recentSuccess();
					const fastProbe = (upstreamRecovery || recoveryProbe) &&
						(gatewayUnavailable(error.status) || transientUpstreamFailure(transportCode(error)));
					const probeUnavailable = upstreamRecovery && fastProbe && !live;
					// One failed check can race a quick recovery. Keep the first short model retry eligible.
					if (probeUnavailable && previousProbeUnavailable) gatewayOutage ??= new AbortController();
					previousProbeUnavailable = probeUnavailable;
					if (live && !retryAfterMs && !serverCooldown()) keepaliveSchedule.checked();
					else keepaliveSchedule.failed(retryAfterMs, fastProbe);
					if (recoveryProbe) {
						authenticationRetryAt = keepaliveSchedule.snapshot().nextCheckAt;
						keepaliveInfo = duoProbe ? { ...keepaliveInfo, state: 'needs-login' } :
							{ state: 'retrying', reason: 'auth-retry-probe', lastCheckAt: lastProbeAt };
					} else {
						keepaliveInfo = { state: live ? 'healthy' : 'error', lastCheckAt: lastProbeAt,
							...(upstreamRecovery ? { reason: 'upstream-unavailable' } : {}) };
					}
					trace(`Keepalive: temporary failure code=${transportCode(error)} status=${Number.isInteger(error.status) ? error.status : 'unknown'} recentSuccess=${live}; no reauthentication`);
					return;
				}
				if (!stillCurrent() || (recentSuccess() && upstreamRecovery)) return;
				if (serverCooldown()) {
					keepaliveInfo = { ...keepaliveInfo, state: duoProbe ? 'needs-login' : recoveryProbe || upstreamRecovery ? 'retrying' : 'healthy' };
					return;
				}
				if (valid || recentSuccess()) {
					stats.connectedAt ??= Date.now();
					if (recoveryProbe) {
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
					trace(valid ? 'Keepalive: session valid' : 'Keepalive: stale check ignored after newer successful upstream activity');
					return;
				}
				if (!explicit && (duoLoginFailed || recoveryProbe && !recoveryLoginAllowed)) {
					blockReauthentication();
					trace('Keepalive: saved session still rejected after login failed; waiting for explicit reconnect');
					return;
				}
				trace('Keepalive: authentication endpoint rejected the session; reauthenticating');
				if (duoProbe) {
					reauthenticationBlocked = false;
					duoLoginFailed = false;
				}
				recoveryLoginAllowed = false;
				try {
					await authenticate(true);
					if (isCurrentConnection()) trace('Keepalive: reauthenticated');
				} catch (error) {
					if (isCurrentConnection() && reauthenticationBlocked) void reportError(error);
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
			// A terminal MFA rejection still needs an explicit login. Other clicks share the probe or its result.
			if (!reauthenticationBlocked || authenticationRetryAt) {
				if (keepaliveInFlight) return keepaliveInFlight;
				const retryAt = keepaliveSchedule.retryAt();
				if (upstreamRecovery && retryAt === undefined) return; // The session already passed its recovery check.
				if (Date.now() < Math.max(lastProbeAt + recoveryProbeSpacingMs, retryAt ?? 0)) return;
			}
			trace('Manual recovery requested; preserving listener and active streams');
			if (duoLoginFailed && !requireFreshLogin) {
				if (reauthenticationBlocked && keepaliveInFlight) {
					await keepaliveInFlight;
					if (!reauthenticationBlocked) return authentication;
				}
				return runKeepalive(true);
			}
			if (!reauthenticationBlocked) return runKeepalive(true);
			reauthenticationBlocked = false;
			authenticationRetryAt = 0;
			recoveryLoginAllowed = false;
			try { await authenticate(true); } catch (error) { await reportError(error); }
		};
		const recoverUpstream = (reason, retryAfterMs = 0) => {
			if (!isCurrentConnection()) return;
			keepaliveSchedule.defer(retryAfterMs);
			if (authentication || reauthenticationBlocked) return;
			if (!upstreamRecovery && !authenticationRetryAt) {
				upstreamRecovery = true;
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
				if (generation) duoLoginFailed = false;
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
					if (remaining > 3000) trace(`Generation recovery: waiting ${remaining}ms before forwarding an unsent request`);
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
					trace('Generation recovery: waiting for the existing session check before forwarding');
					recoverySignal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(gatewayDeadline - now)]);
				}
				try {
					if (login) await require('./bridge-stream').waitForSignal(login, recoverySignal);
					else await require('node:events').once(outage.signal, 'abort', { signal: recoverySignal });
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
			const image = await session.request(target.href, { signal: lifetime.signal, ...getUpstream(), checkSession: true });
			lifetime.touch();
			if (!image.ok || !image.body) { await image.body?.cancel(); throw new Error(`Image file download failed with HTTP ${image.status}`); }
			return readImageResponseBody(image, lifetime, limit);
		};
		const settleRequest = requestStats => {
			if (!requestStats) return;
			getHistory().finish(requestStats);
			if (active !== controller || controller.signal.aborted) return;
			if (require('./stats').commitRequest(stats, requestStats)) dashboard?.refresh();
		};
		const handle = async (request, response, permit) => {
			const route = request.method === 'POST' && request.url === '/v1/chat/completions' ? '/api/v1/chat/completions'
				: request.method === 'POST' && request.url === '/v1/images/generations' ? '/api/v1/images/generations'
					: request.method === 'GET' && request.url === '/v1/models' ? '/api/v1/models' : null;
			if (!route) return sendError(response, 404, 'Not found');
			const { createRequestLifetime, waitForSignal, forwardBody, proxyResponseHeaders } = require('./bridge-stream');
			const { MAX_JSON_REQUEST_BODY, parseRequestBody, recordRequest, createUsageParser } = require('./stats');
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
			const chunks = []; let size = 0;
			for await (const chunk of request) {
				lifetime.signal.throwIfAborted(); size += chunk.length;
				if (size > MAX_JSON_REQUEST_BODY || request.method === 'POST' && size > bodyBudget) return sendError(response, 413, 'Request too large');
				if (request.method === 'POST') chunks.push(chunk);
			}
			lifetime.signal.throwIfAborted();
			const idleSeconds = vscode.workspace.getConfiguration('genai-login').get('idleTimeoutSeconds', 0);
			const idleMs = Number.isInteger(idleSeconds) && idleSeconds >= 0 && idleSeconds <= 86400 ? idleSeconds * 1000 : 0;
			lifetime.setIdleTimeout(idleMs);
			const options = { method: request.method, body: request.method === 'POST' ? chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size) : undefined, headers: { 'content-type': 'application/json', Accept: 'application/json' }, signal: lifetime.signal };
			chunks.length = 0;
			permit?.shrink(options.body?.length || 0);
			let requestPayload = request.method === 'POST' ? parseRequestBody(options.body) : undefined;
			if (request.method === 'POST') {
				requestStats = recordRequest(getStats(), options.body, startedAt, requestPayload);
				getHistory().start();
				dashboard?.refresh();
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
					trace(`Generation cooldown: ${reason} retryInMs=${entry.retryAt - now}`);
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
							const transport = getUpstream();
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
				await result.body?.cancel();
				if (reauthenticationBlocked) { sendAuthenticationError(response); return undefined; }
				if (!authentication && version === sessionVersion && (authenticationRetryAt || serverCooldown())) {
					sendAuthenticationError(response);
					return undefined;
				}
				if (!authentication && version === sessionVersion && duoLoginFailed) {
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
				await retried.body?.cancel();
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
					const imageResult = await forwardUpstream('/api/v1/images/generations', { method: 'POST', body: Buffer.from(JSON.stringify(imagePayload)), headers: { 'content-type': 'application/json', Accept: 'application/json' }, signal: lifetime.signal });
					if (!imageResult) return;
					lifetime.touch();
					void persist();
					if (!imageResult.ok) {
						response.writeHead(imageResult.status, headersFor(imageResult));
						const body = imageResult.readable ?? imageResult.body;
						if (!body) return response.end();
						await forwardBody(body, response, lifetime, chunk => { bytes += chunk.length; });
						trace(`Proxy completed: status=${imageResult.status} elapsedMs=${Date.now() - startedAt} bytes=${bytes} image=chat`);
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
					if (requestPayload.stream) {
						const { Readable } = require('node:stream');
						response.writeHead(200, proxyResponseHeaders(imageResult.headers, 'text/event-stream'));
						const chunk = (delta, finishReason = null) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: requestPayload.model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
						function* events() {
							yield Buffer.from(chunk({ role: 'assistant', content: '' }));
							for (let offset = 0; offset < content.length; offset += 65536) yield Buffer.from(chunk({ content: content.slice(offset, offset + 65536) }));
							yield Buffer.from(chunk({}, 'stop'));
							if (requestPayload.stream_options?.include_usage) yield Buffer.from(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: requestPayload.model, choices: [], usage })}\n\n`);
							yield Buffer.from('data: [DONE]\n\n');
						}
						await forwardBody(Readable.toWeb(Readable.from(events(), { objectMode: false })), response, lifetime, chunk => { bytes += chunk.length; });
						trace(`Proxy completed: status=200 elapsedMs=${Date.now() - startedAt} bytes=${bytes} image=chat stream=true`);
						return;
					}
					const body = Buffer.from(JSON.stringify({ id, object: 'chat.completion', created, model: requestPayload.model, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage }));
					response.writeHead(200, proxyResponseHeaders(imageResult.headers, 'application/json'));
					trace(`Proxy completed: status=200 elapsedMs=${Date.now() - startedAt} bytes=${body.length} image=chat`);
					return response.end(body);
				}
			}
			requestPayload = undefined;
			const result = await forwardUpstream(route, options);
			if (!result) return;
			upstreamStatus = result.status;
			lifetime.touch();
			void persist();
			const contentType = result.headers.get('content-type') || 'application/json';
			const sessionAccepted = result.ok && /application\/json|text\/event-stream/i.test(contentType);
			if (sessionAccepted && upstreamSessionVersion === sessionVersion && !authentication) {
				noteActivity(true, request.method === 'POST');
				if (isCurrentConnection() && !reauthenticationBlocked && !authenticationRetryAt) status(`Connected :${stats.port}`);
			}
			if (route === '/api/v1/images/generations' && result.ok) {
				let payload;
				const platformBody = await readImageResponseBody(result, lifetime, 1024 * 1024);
				try { payload = JSON.parse(platformBody.toString('utf8')); } catch { payload = undefined; }
				const data = await convertImageResponse(payload, (url, limit) => downloadPlatformImage(url, lifetime, limit));
				if (!data.length) return sendError(response, 502, 'Image generation did not return a downloadable image');
				const body = Buffer.from(JSON.stringify({ created: Math.floor(Date.now() / 1000), data }));
				response.writeHead(200, proxyResponseHeaders(result.headers, 'application/json'));
				trace(`Proxy completed: status=200 elapsedMs=${Date.now() - startedAt} bytes=${body.length} images=${data.length}`);
				return response.end(body);
			}
			const writeHead = () => response.writeHead(result.status, headersFor(result, contentType));
			const normalizeStream = result.status === 200 && contentType.toLowerCase().includes('text/event-stream');
			const body = result.readable ?? result.body;
			if (!normalizeStream || !body) writeHead();
			if (!body) return response.end(); // The finally block settles every request.
			usageParser = createUsageParser(contentType, requestStats);
			await forwardBody(body, response, lifetime, chunk => {
				bytes += chunk.length;
				if (!normalizeStream) usageParser.consume(chunk);
				if (sessionAccepted && Date.now() - keepaliveSchedule.lastActivityAt() >= 15000) noteActivity(false);
			}, normalizeStream, usageParser.consumeEvent, normalizeStream ? { writeHead, heartbeatMs: 15000 } : undefined);
			if (sessionAccepted) noteActivity(false);
			trace(`Proxy completed: status=${result.status} elapsedMs=${Date.now() - startedAt} bytes=${bytes}`);
			} catch (error) {
				const idleTimeout = lifetime.signal.reason?.name === 'TimeoutError';
				const code = transportCode(idleTimeout ? lifetime.signal.reason : error);
				trace(`Proxy failed: code=${code} elapsedMs=${Date.now() - startedAt} bytes=${bytes} cancelled=${lifetime.signal.aborted} upstreamStatus=${upstreamStatus ?? 'unknown'} headersSent=${response.headersSent}`);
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
				if (usageParser) trace(`Proxy formatting: ${JSON.stringify(usageParser.formatting)}`);
				settleRequest(requestStats);
			}
		};
			try { await authenticate(); }
			catch (error) {
				if (error.code !== 'DUO_UNAVAILABLE' || !savedSession || !isCurrentConnection()) throw error;
				duoLoginFailed = true;
				keepaliveSchedule.defer(error.retryAfterMs);
				blockReauthentication(true);
			}
			if (!isCurrentConnection()) return;
			automaticRetryAt = 0; automaticFailures = 0;
			requestHandler = handle;
			scheduleKeepalive();
			if (context.globalStorageUri && history?.state() !== 'ready') {
				const refreshHistory = () => { if (!syncDisposed) dashboard?.refresh(); };
				void getHistory().reload(refreshHistory).then(refreshHistory);
			}
		} catch (error) {
			if (controller.signal.aborted) return;
			trace(`Connection failed: code=${transportCode(error)}; inspect preceding stage (no credentials logged)`); output.show(true);
			if (active === controller) stop(false);
			if (resuming && temporaryAuthenticationFailure(error)) resumeSavedSession = true;
			if (error.code === 'DUO_UNAVAILABLE') {
				automaticLoginBlocked = true;
				keepaliveInfo = { state: 'needs-login', reason: 'duo-unavailable', lastCheckAt: Date.now() };
				status('Authentication required; reconnect');
			} else if (automatic && (error.retryAuthentication === false ||
				error.name === 'TimeoutError' && error.retryAuthentication !== true || error.code === 'CREDENTIALS_REJECTED')) {
				automaticLoginBlocked = true;
				keepaliveInfo = { state: 'needs-login', lastCheckAt: Date.now() };
				status('Authentication required; reconnect');
			} else if (error.code === 'SESSION_CHECK_TIMEOUT') {
				keepaliveInfo = { state: 'error', reason: 'session-check-timeout', lastCheckAt: Date.now() };
				status('Session check timed out; retry available');
				trace('Initial session check timed out; automatic connection remains available for the next request');
			}
			if (!automaticLoginBlocked && (automatic && temporaryAuthenticationFailure(error) || sessionCooldown.until > Date.now())) {
				const localDelay = automatic ? Math.min(30000 * 2 ** Math.min(automaticFailures++, 4), 300000) : 0;
				const milliseconds = Math.max(localDelay, sessionCooldown.until - Date.now());
				automaticRetryAt = Date.now() + milliseconds;
				keepaliveInfo = { state: 'error', reason: error.code === 'SESSION_CHECK_TIMEOUT' ? 'session-check-timeout' : 'connection-unavailable',
					lastCheckAt: Date.now(), nextCheckAt: automaticRetryAt };
				status(error.code === 'SESSION_CHECK_TIMEOUT' ? 'Session check timed out; retry after cooldown' : 'Connection temporarily unavailable; retry after cooldown');
				trace(`Automatic connection: temporary failure code=${transportCode(error)}; retry available in ${milliseconds}ms`);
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
		if (!automatic) resumeSavedSession = false;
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
		try { await require('./copilot-config').configureModels(stats.port); }
		finally { configuringModels = false; }
	};
	const port = async () => {
		try {
			const configuration = vscode.workspace.getConfiguration('genai-login');
			const value = await vscode.window.showInputBox({
				title: '设置 GENAI Login 端口',
				value: String(configuration.get('port', 58379)),
				prompt: `当前窗口使用 ${stats.port}；输入 1024–65535，留空恢复默认 58379。重载后生效。`,
				ignoreFocusOut: true,
				validateInput: input => !input.trim() || (/^\d+$/.test(input.trim()) && Number(input) >= 1024 && Number(input) <= 65535) ? undefined : '请输入 1024–65535 的整数端口。'
			});
			if (value === undefined) return;
			const next = value.trim() ? Number(value) : 58379;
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
		const result = await require('./shared-control').requestSharedState(stats.port, command, {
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
	dashboard = new DashboardProvider(stateSnapshot, actions, reportError, setSyncVisible, trace);
	context.subscriptions.push({ dispose: () => { syncDisposed = true; clearInterval(syncTimer); syncController.abort(); } });
	context.subscriptions.push(vscode.window.registerWebviewViewProvider('genai-login.session', dashboard, { webviewOptions: { retainContextWhenHidden: false } }), { dispose: () => dashboard.dispose() }, { dispose: stop });
	syncTimer = setInterval(() => syncSharedState().catch(error => trace(`Shared connection sync failed: code=${transportCode(error)}`)), sharedStatusPollMs);
	syncTimer.unref?.();
	return startListener().catch(error => {
		trace(`Local bridge listener unavailable: code=${transportCode(error)}`);
		void reportError(error);
	});
}
function deactivate() { return stopActive?.(); }
module.exports = { activate, deactivate };
