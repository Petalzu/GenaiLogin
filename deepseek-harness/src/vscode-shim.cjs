const fsp = require('node:fs/promises');
const path = require('node:path');

/**
 * A deliberately small VS Code-compatible host surface for the shared GENAI
 * connection core. It maps the original extension's storage, settings, prompts and
 * output channel onto DSH's own data directory, settings file and credentials.
 */
function createVscodeShim({ dataDir, settings, secrets, trace = () => {}, onPortUpdate, logger }) {
	const state = { inputQueue: [], confirmClear: false, lastError: undefined, lastInfo: undefined };
	const logs = [];
	const append = line => {
		const text = String(line);
		logs.push(text);
		if (logs.length > 300) logs.shift();
		trace(text);
	};
	const uri = fsPath => ({ fsPath, toString: () => fsPath });
	const joinPath = (base, ...parts) => uri(path.join(base?.fsPath ?? base, ...parts));
	const fileSystem = {
		async stat(target) {
			const info = await fsp.stat(target?.fsPath ?? target);
			return { mtime: info.mtimeMs, ctime: info.ctimeMs, size: info.size };
		},
		async readFile(target) {
			return new Uint8Array(await fsp.readFile(target?.fsPath ?? target));
		},
		async writeFile(target, bytes) {
			const filename = target?.fsPath ?? target;
			await fsp.mkdir(path.dirname(filename), { recursive: true });
			await fsp.writeFile(filename, bytes);
		},
		async readDirectory(target) {
			const entries = await fsp.readdir(target?.fsPath ?? target, { withFileTypes: true });
			return entries.map(entry => [entry.name, entry.isDirectory() ? 2 : 1]);
		},
		async createDirectory(target) {
			await fsp.mkdir(target?.fsPath ?? target, { recursive: true });
		},
		async rename(from, to) {
			const source = from?.fsPath ?? from;
			const destination = to?.fsPath ?? to;
			await fsp.mkdir(path.dirname(destination), { recursive: true });
			await fsp.rename(source, destination);
		},
		async delete(target) {
			await fsp.rm(target?.fsPath ?? target, { recursive: true, force: true });
		},
	};
	const memoryState = new Map();
	const context = {
		subscriptions: [],
		secrets: {
			async get(key) { return secrets.get(key); },
			async store(key, value) { return secrets.store(key, value); },
			async delete(key) { return secrets.delete(key); },
		},
		globalStorageUri: uri(dataDir),
		globalState: {
			get(key) { return memoryState.get(key); },
			keys() { return [...memoryState.keys()]; },
			async update(key, value) { if (value === undefined) memoryState.delete(key); else memoryState.set(key, value); },
		},
	};
	const configuration = section => ({
		get(name, fallback) {
			if (name === 'port') return settings.get('port', fallback);
			if (name === 'idleTimeoutSeconds') return settings.get('idleTimeoutSeconds', fallback);
			if (name === 'maxConcurrentRequests') return settings.get('maxConcurrentRequests', fallback);
			if (name === 'maxQueuedRequests') return settings.get('maxQueuedRequests', fallback);
			if (name === 'maxBufferedRequestMiB') return settings.get('maxBufferedRequestMiB', fallback);
			if (name === 'queueTimeoutSeconds') return settings.get('queueTimeoutSeconds', fallback);
			return settings.get(name, fallback);
		},
		async update(name, value) {
			if (name === 'port' && onPortUpdate) return onPortUpdate(value);
			settings.set(name, value);
		},
	});
	const shim = {
		window: {
			createOutputChannel() {
				return {
					appendLine: append,
					show() {},
					dispose() {},
				};
			},
			async showInputBox(options) {
				const next = state.inputQueue.shift();
				if (next === undefined) return undefined;
				if (next && typeof next === 'object' && 'value' in next) return next.value;
				return next;
			},
			async showWarningMessage() {
				return state.confirmClear ? '清除凭据' : undefined;
			},
			async showErrorMessage(message) {
				state.lastError = String(message);
				logger?.warn?.(`GENAI DeepSeek: ${message}`);
				return undefined;
			},
			async showInformationMessage(message) {
				state.lastInfo = String(message);
				return undefined;
			},
			registerWebviewViewProvider() { return { dispose() {} }; },
		},
		workspace: {
			fs: fileSystem,
			getConfiguration: configuration,
		},
		commands: {
			registerCommand() { return { dispose() {} }; },
		},
		Uri: { joinPath },
		ConfigurationTarget: { Global: 1 },
	};
	return {
		shim,
		context,
		logs,
		state,
		queueInput(value) { state.inputQueue.push(value); },
		clearInputQueue() { state.inputQueue.length = 0; },
		confirmNextClear() { state.confirmClear = true; },
		takeError() { const error = state.lastError; state.lastError = undefined; return error; },
		takeInfo() { const info = state.lastInfo; state.lastInfo = undefined; return info; },
	};
}

module.exports = { createVscodeShim };
