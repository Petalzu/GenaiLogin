const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createVscodeShim } = require('./vscode-shim.cjs');
const { bindVscode, activate, deactivate } = require('./legacy-extension.cjs');
const { DEEPSEEK_MODEL_ID } = require('./deepseek-model.cjs');
const { DEEPSEEK_PRICING } = require('./stats.cjs');

const VERSION = require('../package.json').version;
const PROVIDER_ID = 'genai';
const BRIDGE_CREDENTIAL_REF = 'GENAI_DEEPSEEK_BRIDGE_KEY';
const BRIDGE_COMPATIBILITY_KEY = 'local-browser-session';
const ACCOUNT_KEY = 'genai-deepseek/account';
const SESSION_KEY = 'genai-deepseek/session';

const DEFAULT_SETTINGS = Object.freeze({
	port: 58380,
	idleTimeoutSeconds: 0,
	maxConcurrentRequests: 32,
	maxQueuedRequests: 64,
	maxBufferedRequestMiB: 128,
	queueTimeoutSeconds: 60,
});

function defaultDataDir() {
	const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
	return path.join(home, 'storages', 'genai-deepseek');
}

function validPort(value) {
	return Number.isInteger(value) && value >= 1024 && value <= 65535;
}

function createSettingsStore(file) {
	let values = { ...DEFAULT_SETTINGS };
	try {
		const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
		if (raw && typeof raw === 'object' && !Array.isArray(raw)) values = { ...values, ...raw };
	} catch {}
	if (!validPort(values.port)) values.port = DEFAULT_SETTINGS.port;
	let writing = Promise.resolve();
	const persist = () => {
		writing = writing.catch(() => {}).then(async () => {
			await fsp.mkdir(path.dirname(file), { recursive: true });
			const temporary = `${file}.${process.pid}.tmp`;
			await fsp.writeFile(temporary, JSON.stringify(values, null, 2), 'utf8');
			await fsp.rename(temporary, file);
		});
		return writing;
	};
	return {
		get(name, fallback) {
			const value = values[name];
			return value === undefined ? fallback : value;
		},
		all() { return { ...values }; },
		async set(name, value) {
			values[name] = value;
			await persist();
		},
		async flush() { await writing.catch(() => {}); },
	};
}

function createSecrets({ credentials, dataDir, logger }) {
	const file = path.join(dataDir, 'secrets.json');
	let memory = {};
	try {
		const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
		if (raw && typeof raw === 'object') memory = raw;
	} catch {}
	let writing = Promise.resolve();
	const persist = () => {
		writing = writing.catch(() => {}).then(async () => {
			await fsp.mkdir(path.dirname(file), { recursive: true });
			const temporary = `${file}.${process.pid}.tmp`;
			await fsp.writeFile(temporary, JSON.stringify(memory), { encoding: 'utf8', mode: 0o600 });
			await fsp.rename(temporary, file);
		});
		return writing;
	};
	const keyFor = name => name === 'credentials' ? ACCOUNT_KEY : SESSION_KEY;
	const decodeRecord = (name, record) => {
		if (!record) return undefined;
		if (record.kind === 'grant') {
			return JSON.stringify(record.payload);
		}
		return record.key;
	};
	return {
		async get(name) {
			if (credentials) {
				try {
					const record = await credentials.readRecord(keyFor(name));
					const value = decodeRecord(name, record);
					if (value !== undefined) return value;
				} catch (error) {
					logger?.warn?.(`GENAI DeepSeek: credential read failed (${error?.code || 'unknown'}); using local fallback`);
				}
			}
			return memory[name];
		},
		async store(name, value) {
			if (credentials) {
				let payload;
				try { payload = JSON.parse(value); } catch { payload = value; }
				await credentials.modifyRecord(keyFor(name), () => ({ kind: 'grant', payload }));
				return;
			}
			memory[name] = value;
			await persist();
		},
		async delete(name) {
			if (credentials) {
				await credentials.deleteRecord(keyFor(name));
				return;
			}
			delete memory[name];
			await persist();
		},
		async flush() { await writing.catch(() => {}); },
	};
}

function providerProfile(port) {
	return {
		displayName: 'GENAI DeepSeek',
		api: 'openai-completions',
		baseURL: `http://127.0.0.1:${port}/v1`,
		apiKeyEnv: BRIDGE_CREDENTIAL_REF,
		models: [{
			id: DEEPSEEK_MODEL_ID,
			name: DEEPSEEK_MODEL_ID,
			contextWindow: 917504,
			maxTokens: 131072,
			input: ['text', 'image'],
			reasoningEfforts: { off: null, low: 'low', medium: 'medium', high: 'high', max: 'max' },
		}],
		reasoning: 'max',
	};
}

async function createHost({ ctx, dataDir = defaultDataDir(), logger = console }) {
	const credentials = ctx.get?.('credentials') ?? ctx.credentials;
	const piAiProviders = ctx.get?.('piAiProviders');
	const agentDefaultModel = ctx.get?.('agentDefaultModel');
	const connection = ctx.get?.('connection');
	const settingsFile = path.join(dataDir, 'settings.json');
	fs.mkdirSync(dataDir, { recursive: true });
	const settings = createSettingsStore(settingsFile);
	const secrets = createSecrets({ credentials, dataDir, logger });
	const traceLines = [];
	const trace = line => {
		traceLines.push(line);
		if (traceLines.length > 300) traceLines.shift();
		logger?.debug?.(line);
	};
	let current;
	let registration;
	let rpcDispose;
	let disposed = false;
	let portChanging;
	let lastInfo = undefined;
	let hasCredentials = false;

	const shimHandle = createVscodeShim({
		dataDir,
		settings,
		secrets,
		trace,
		logger,
		onPortUpdate: port => changePort(port),
	});
	bindVscode(shimHandle.shim);

	const modelInfo = () => ({
		provider: PROVIDER_ID,
		displayName: 'GENAI DeepSeek',
		id: DEEPSEEK_MODEL_ID,
		name: DEEPSEEK_MODEL_ID,
		reasoningEffort: 'max',
		contextWindow: 917504,
		maxTokens: 131072,
		input: ['text', 'image'],
	});

	const readDefaultModel = () => {
		try {
			const selection = agentDefaultModel?.currentSelection?.();
			return selection ? { provider: String(selection.provider), model: String(selection.model), ...(selection.reasoningEffort ? { reasoningEffort: String(selection.reasoningEffort) } : {}) } : undefined;
		} catch { return undefined; }
	};

	const state = () => {
		const snapshot = current?.stateSnapshot?.() || { status: 'Disconnected', connection: 'disconnected', listening: false, port: settings.get('port', 58380) };
		return {
			...snapshot,
			version: VERSION,
			provider: PROVIDER_ID,
			supportedModels: [modelInfo()],
			defaultModel: readDefaultModel(),
			error: shimHandle.state.lastError ? { message: shimHandle.state.lastError } : undefined,
			info: lastInfo,
			hasCredentials,
			logs: shimHandle.logs.slice(-120),
		};
	};

	const registerProvider = port => {
		if (!piAiProviders) return;
		const profile = providerProfile(port);
		try {
			if (registration && typeof registration.replace === 'function') registration.replace(profile);
			else registration = piAiProviders.register(PROVIDER_ID, profile);
		} catch (error) {
			logger?.warn?.(`GENAI DeepSeek: could not register the DSH model route: ${error?.message || error}`);
			trace(`Model route registration failed: ${error?.message || error}`);
		}
	};

	const ensureBridgeCredential = async () => {
		if (!credentials?.set) return;
		try {
			await credentials.set(BRIDGE_CREDENTIAL_REF, BRIDGE_COMPATIBILITY_KEY);
		} catch (error) {
			logger?.warn?.(`GENAI DeepSeek: could not store the local bridge compatibility key: ${error?.message || error}`);
		}
	};

	const ensureDefaultModel = async () => {
		if (!agentDefaultModel) return;
		try {
			const selection = agentDefaultModel.currentSelection?.();
			if (selection && (selection.provider !== PROVIDER_ID || selection.model !== DEEPSEEK_MODEL_ID)) {
				await agentDefaultModel.saveSelection({ provider: PROVIDER_ID, model: DEEPSEEK_MODEL_ID, reasoningEffort: 'max' });
			}
		} catch (error) {
			logger?.warn?.(`GENAI DeepSeek: could not ensure the DSH default model: ${error?.message || error}`);
		}
	};

	async function restartLegacy() {
		try { await deactivate(); } catch {}
		const next = await activate(shimHandle.context);
		current = next;
		await next.reloadHistory?.();
		return next;
	}

	async function changePort(value) {
		const next = Number(value);
		if (!validPort(next)) throw Object.assign(new Error('端口必须是 1024–65535 的整数。'), { code: 'INVALID_PORT' });
		if (portChanging) return portChanging;
		portChanging = (async () => {
			const previous = settings.get('port', DEFAULT_SETTINGS.port);
			if (next === previous) return { port: next };
			await settings.set('port', next);
			await restartLegacy();
			const snapshot = current?.stateSnapshot?.();
			if (!snapshot?.listening) {
				await settings.set('port', previous);
				await restartLegacy();
				throw Object.assign(new Error(`端口 ${next} 无法监听，已恢复端口 ${previous}。`), { code: 'PORT_UNAVAILABLE' });
			}
			registerProvider(next);
			trace(`Bridge port changed to ${next}`);
			return { port: next };
		})();
		try { return await portChanging; } finally { portChanging = undefined; }
	}

	const actions = {
		state: () => state(),
		async connect() {
			const stored = await secrets.get('credentials');
			const snapshot = current?.stateSnapshot?.();
			if (!stored && !snapshot?.active) return { ok: false, code: 'NEED_CREDENTIALS', message: '请先保存账号和密码，再连接 GENAI。' };
			void current.actions.connect().catch(error => trace(`Connection action failed: ${error?.code || error?.message || 'unknown'}`));
			return { ok: true, started: true };
		},
		async disconnect() {
			await current.actions.disconnect();
			return { ok: true };
		},
		async diagnose() {
			const stored = await secrets.get('credentials');
			const snapshot = current?.stateSnapshot?.();
			if (!stored && !snapshot?.active) return { ok: false, code: 'NEED_CREDENTIALS', message: '请先保存账号和密码，再使用可见诊断。' };
			void current.actions.diagnose().catch(error => trace(`Visible diagnostic failed: ${error?.code || error?.message || 'unknown'}`));
			return { ok: true, started: true };
		},
		async saveCredentials(payload) {
			const username = typeof payload?.username === 'string' ? payload.username.trim() : '';
			const password = typeof payload?.password === 'string' ? payload.password : '';
			if (!username || !password) return { ok: false, code: 'INVALID_CREDENTIALS', message: '请输入 UMPASS 账号和密码。' };
			shimHandle.clearInputQueue();
			shimHandle.queueInput(username);
			shimHandle.queueInput(password);
			try {
				const changed = await current.actions.credentials();
				if (changed === false) return { ok: false, code: 'CREDENTIALS_NOT_SAVED', message: '账号和密码未保存，请重试。' };
				hasCredentials = true;
				trace('UMPASS credentials saved; previous session cookie cleared');
				return { ok: true, saved: true };
			} finally {
				shimHandle.clearInputQueue();
			}
		},
		async clear() {
			shimHandle.confirmNextClear();
			try {
				await current.actions.clear();
				hasCredentials = false;
				trace('Saved credentials and session cleared; usage history retained');
				return { ok: true, cleared: true };
			} finally {
				shimHandle.state.confirmClear = false;
			}
		},
		async port(payload) {
			const next = Number(payload?.port);
			if (!validPort(next)) return { ok: false, code: 'INVALID_PORT', message: '端口必须是 1024–65535 的整数。' };
			shimHandle.clearInputQueue();
			shimHandle.queueInput(String(next));
			try {
				await current.actions.port();
				const error = shimHandle.takeError();
				if (error) return { ok: false, code: 'PORT_CHANGE_FAILED', message: error };
				return { ok: true, port: settings.get('port', DEFAULT_SETTINGS.port) };
			} finally {
				shimHandle.clearInputQueue();
			}
		},
		async models() {
			return { ok: true, ...modelInfo(), defaultModel: readDefaultModel() };
		},
		async setDefaultModel() {
			if (!agentDefaultModel) return { ok: false, code: 'NO_DEFAULT_MODEL', message: '当前 DSH 没有可用的默认模型设置服务。' };
			try {
				await agentDefaultModel.saveSelection({ provider: PROVIDER_ID, model: DEEPSEEK_MODEL_ID, reasoningEffort: 'max' });
				return { ok: true, defaultModel: readDefaultModel() };
			} catch (error) {
				return { ok: false, code: 'DEFAULT_MODEL_FAILED', message: `无法保存 DSH 默认模型：${error?.message || error}` };
			}
		},
		async refresh() {
			if (shimHandle.state.lastError) shimHandle.takeError();
			return { ok: true };
		},
	};

	const call = async (endpoint, payload) => {
		if (endpoint === 'state') return actions.state();
		const action = actions[endpoint];
		if (!action) throw Object.assign(new Error('未知操作'), { code: 'UNKNOWN_ACTION' });
		const result = await action(payload);
		if (result && result.ok === false) return result;
		return result ?? { ok: true };
	};

	await restartLegacy();
	hasCredentials = Boolean(await secrets.get('credentials'));
	shimHandle.context.subscriptions.push({
		dispose: () => { void current?.stop?.(); },
	});
	await ensureBridgeCredential();
	registerProvider(settings.get('port', DEFAULT_SETTINGS.port));
	await ensureDefaultModel();
	if (connection) {
		rpcDispose = connection.rpc.handle('/genai-deepseek', async (endpoint, payload) => {
			try {
				return { ok: true, value: await call(endpoint, payload) };
			} catch (error) {
				return { ok: false, error: { code: error?.code || 'internal', message: error?.message || String(error), details: {} } };
			}
		});
	}

	return {
		state,
		async start() { return state(); },
		async dispose() {
			if (disposed) return;
			disposed = true;
			try { await deactivate(); } catch {}
			try { await rpcDispose?.(); } catch {}
			try { registration?.(); } catch {}
			await settings.flush();
			await secrets.flush();
		},
	};
}

module.exports = { createHost, providerProfile, defaultDataDir };
