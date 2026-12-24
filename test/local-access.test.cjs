const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { EventEmitter } = require('node:events');
const { Writable } = require('node:stream');
const sharedControlModule = process.env.GENAI_SHARED_CONTROL_MODULE || '../shared-control';

const pngImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nmf0AAAAASUVORK5CYII=', 'base64');

function connectionHarness(options = {}) {
    const commands = new Map();
    const messages = [];
    const subscriptions = [];
    const timers = [];
    const intervals = new Set();
    const loginCalls = [];
    const servers = [];
    let provider;
    const notices = [];
    const loaded = [], traces = [];
    const saved = options.saved || new Map(options.credentials === false ? [] : [['credentials', '{"username":"test","password":"dummy"}']]);
    const disposable = { dispose() {} };
    const fakeVscode = {
        workspace: {
            getConfiguration: () => ({
                get: (key, fallback) => key === 'idleTimeoutSeconds' ? options.idleSeconds || 0 : key === 'port' ? options.port || fallback : options.limits?.[key] ?? fallback
            })
        },
        ConfigurationTarget: { Global: 1 },
        window: {
            createOutputChannel: () => ({ ...disposable, appendLine: message => traces.push(message), show() {} }),
            registerWebviewViewProvider: (name, value) => { provider = value; return disposable; },
            showInformationMessage: async message => { notices.push(message); }, showErrorMessage: options.showError || (async () => {}),
            showWarningMessage: options.confirm || (async () => undefined),
            showInputBox: options.input || (() => assert.fail('unexpected credential input'))
        },
        commands: { registerCommand: (name, action) => { commands.set(name, action); return disposable; } }
    };
    if (options.directory) {
        const { promises } = fs;
        const uri = path => ({ path, fsPath: path });
        fakeVscode.Uri = { ...fakeVscode.Uri, joinPath: (base, ...parts) => uri(require('node:path').join(base.fsPath, ...parts)) };
        fakeVscode.workspace.fs = options.fileSystem || {
            createDirectory: target => promises.mkdir(target.fsPath, { recursive: true }),
            readDirectory: async target => (await promises.readdir(target.fsPath)).map(name => [name, 1]),
            stat: async target => { const info = await promises.stat(target.fsPath); return { mtime: info.mtimeMs, ctime: info.ctimeMs, size: info.size }; },
            readFile: target => promises.readFile(target.fsPath),
            writeFile: (target, bytes) => promises.writeFile(target.fsPath, bytes),
            rename: (source, destination) => promises.rename(source.fsPath, destination.fsPath)
        };
    }
    const fakeHttp = { createServer: handler => {
        const server = Object.assign(new EventEmitter(), { handle: handler,
            listen: (port, host, ready) => { server.port = port; server.host = host; queueMicrotask(() => { server.listening = true; ready(); }); },
            closeAllConnections() {}, close() { server.listening = false; } });
        servers.push(server); return server;
    } };
    class Session {
        constructor(savedSession) {
            this.savedSession = savedSession;
            this.jar = { toJSON: () => ({ cookies: [{ key: 'token', value: 'dummy' }] }), setCookie: async () => {} };
        }
        valid(signal, fetch) { return options.valid ? options.valid(signal, fetch, this) : Promise.resolve(true); }
        request(url, settings) { return options.request ? options.request(url, settings, this) : Promise.resolve(new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })); }
    }
    const secrets = {
        get: options.get || (async key => saved.get(key)),
        store: options.store || (async (key, value) => { saved.set(key, value); }),
        delete: options.delete || (async key => { saved.delete(key); })
    };
    const sandbox = {
        module: { exports: {} }, AbortController, AbortSignal: options.abortSignal || AbortSignal, Buffer, URL, queueMicrotask,
        Date: options.now ? class extends Date { static now() { return options.now(); } } : Date,
        setTimeout: (callback, milliseconds) => { const timer = { callback, milliseconds, unref() {} }; timers.push(timer); return timer; },
        clearTimeout(timer) { if (timer) timer.cancelled = true; },
        setInterval: callback => { const timer = { callback, unref() {} }; intervals.add(timer); return timer; },
        clearInterval: timer => intervals.delete(timer),
        require: name => {
            loaded.push(name);
            if (name === 'vscode') return fakeVscode;
            if (name === 'node:timers/promises' && options.waitDelay) return { setTimeout: options.waitDelay };
            if (name === 'node:http') return options.realHttp ? require('node:http') : fakeHttp;
            if (name === './upstream') return options.upstream || { Agent: class { destroy() { return Promise.resolve(); } }, fetch() { assert.fail('unexpected network'); } };
            if (name === './shared-control') {
                const control = require(sharedControlModule);
                if (options.realHttp) return options.requestSharedState ? { ...control, requestSharedState: options.requestSharedState } : control;
                return { ...control, createSharedControl: (directory, port) => control.createSharedControl(options.fileSystem ? undefined : directory, port),
                    requestSharedState: async () => { throw new Error('no other owner'); } };
            }
            if (name === './stats') return require(process.env.GENAI_STATS_MODULE || '../stats');
            if (name === './dashboard') return require(process.env.GENAI_DASHBOARD_MODULE || '../dashboard');
            if (name === './auth') return { ...require(process.env.GENAI_AUTH_MODULE || '../auth'), Session };
            if (name === './browser-auth') return { browserLogin: async (...args) => { loginCalls.push(args); return options.login?.(...args); } };
            if (name === './bridge-stream') {
                const bridge = require(process.env.GENAI_BRIDGE_MODULE || '../bridge-stream');
                if (options.heartbeatMs === undefined) return bridge;
                return { ...bridge, forwardBody(body, response, lifetime, consume, normalize, onEvent, streamOptions) {
                    return bridge.forwardBody(body, response, lifetime, consume, normalize, onEvent,
                        streamOptions && { ...streamOptions, heartbeatMs: options.heartbeatMs });
                } };
            }
            return require(name.startsWith('./') ? '../' + name.slice(2) : name);
        }
    };
    vm.runInNewContext(fs.readFileSync(process.env.GENAI_EXTENSION_MODULE || require.resolve('../extension.js'), 'utf8'), sandbox);
    const globalState = options.globalState || { get() {}, keys: () => [], update: async () => {} };
    const ready = sandbox.module.exports.activate({ subscriptions, secrets, globalState,
        globalStorageUri: options.directory ? { path: options.directory, fsPath: options.directory } : undefined });
    if (!options.deferDashboard) provider.resolveWebviewView({ visible: Boolean(options.dashboardVisible), webview: { postMessage: message => messages.push(message.data), onDidReceiveMessage: () => disposable },
        onDidChangeVisibility: () => disposable, onDidDispose: () => disposable });
    return { loginCalls, timers, servers, messages, secrets, loaded, ready, commands, notices, traces,
        showDashboard: view => provider.resolveWebviewView(view),
        action: name => commands.get(`genai-login.${name}`)(),
        poll: async () => { await Promise.all([...intervals].map(timer => timer.callback())); },
        snapshot: () => provider.getState(),
        deactivate: () => sandbox.module.exports.deactivate(),
        reloadHistory: () => require(process.env.GENAI_STATS_MODULE || '../stats').createHistory(globalState).reload(),
        flushHistory: () => loaded.includes('./stats') ? require(process.env.GENAI_STATS_MODULE || '../stats').createHistory(globalState).flush() : Promise.resolve(),
        dispose: () => { for (const item of subscriptions) item.dispose(); }
    };
}

function chatExchange(url = '/v1/chat/completions', body = '{"model":"test","stream":true}') {
    const chunks = [];
    const response = new Writable({ write(chunk, encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
    response.writeHead = (status, headers) => { response.status = status; response.headers = headers; response.headersSent = true; };
    const request = { method: 'POST', url, headers: { host: '127.0.0.1:58379', authorization: 'Bearer local-browser-session' },
        destroy() { this.destroyed = true; }, async *[Symbol.asyncIterator]() { yield Buffer.from(body); } };
    return { request, response, chunks };
}

function beginRecoveryChat(harness, model = 'test') {
    const exchange = chatExchange('/v1/chat/completions', JSON.stringify({ model, stream: true }));
    const finished = new Promise(resolve => exchange.response.once('finish', resolve));
    harness.servers[0].handle(exchange.request, exchange.response);
    return { ...exchange, finished };
}

async function sharedWindows(context, mode) {
    const probe = require('node:http').createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const directory = await fs.promises.mkdtemp(require('node:path').join(require('node:os').tmpdir(), 'genai-windows-'));
    const saved = new Map([['credentials', '{"username":"test","password":"dummy"}']]);
    const control = require(sharedControlModule).createSharedControl(directory, port);
    if (mode) {
        await control.update(mode);
        saved.set('session', '{"cookies":[]}');
    }
    const windows = [];
    context.after(async () => {
        for (const window of windows) window.dispose();
        await Promise.all(windows.map(window => window.ready));
        await nextTurn();
        await Promise.all(windows.map(window => window.flushHistory()));
        await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    return {
        control,
        create(overrides = {}) {
            const window = connectionHarness({ realHttp: true, port, directory, saved, deferDashboard: true, ...overrides });
            windows.push(window);
            return window;
        },
        async waitReady() {
            const deadline = Date.now() + 2000;
            while ((await control.read()).mode !== 'connected' && Date.now() < deadline) {
                context.signal.throwIfAborted();
                await nextTurn();
            }
            assert.equal((await control.read()).mode, 'connected');
        },
        async modelsStatus() {
            const response = await fetch(`http://127.0.0.1:${port}/v1/models`, {
                headers: { Authorization: 'Bearer local-browser-session' }, signal: AbortSignal.timeout(2000)
            });
            await response.arrayBuffer();
            return response.status;
        },
        async chatStatus() {
            const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
                method: 'POST', headers: { Authorization: 'Bearer local-browser-session', 'Content-Type': 'application/json' },
                body: '{"model":"test","stream":true,"messages":[]}', signal: AbortSignal.timeout(2000)
            });
            await response.arrayBuffer();
            return response.status;
        }
    };
}

test('shared connection intent is atomic and a stale login cannot undo a global disconnect', async () => {
    const directory = await fs.promises.mkdtemp(require('node:path').join(require('node:os').tmpdir(), 'genai-control-'));
    const calls = {};
    const countedFs = new Proxy(fs.promises, { get(target, name) {
        const value = target[name];
        return typeof value !== 'function' ? value : (...args) => { calls[name] = (calls[name] || 0) + 1; return value(...args); };
    } });
    const sandbox = { module: { exports: {} }, require: name => name === 'node:fs/promises' ? countedFs : require(name) };
    vm.runInNewContext(fs.readFileSync(require.resolve(sharedControlModule), 'utf8'), sandbox);
    const { createSharedControl } = sandbox.module.exports;
    const first = createSharedControl(directory, 58480);
    const second = createSharedControl(directory, 58480);
    try {
        assert.equal((await first.read()).mode, 'standby');
        const connected = await first.update('connected');
        assert.deepEqual(await second.read(), connected);
        const disconnected = await second.update('disconnected');
        assert.equal(await first.update('connected', connected.revision), undefined);
        assert.deepEqual(await first.read(), disconnected);
        const contenders = await Promise.all([first.update('connecting', disconnected.revision), second.update('connecting', disconnected.revision)]);
        assert.equal(contenders.filter(Boolean).length, 1);
        assert.equal((await first.read()).mode, 'connecting');
        const concurrentReadsAndWrites = await Promise.allSettled([
            (async () => { for (let index = 0; index < 20; index++) await first.update(index % 2 ? 'connected' : 'connecting'); })(),
            (async () => { for (let index = 0; index < 40; index++) assert.ok((await second.read()).revision); })()
        ]);
        for (const result of concurrentReadsAndWrites) if (result.status === 'rejected') throw result.reason;
        assert.equal((await second.read()).mode, 'connected');
        const before = { ...calls };
        for (let index = 0; index < 20; index++) assert.equal((await second.read()).mode, 'connected');
        for (const name of ['mkdir', 'open', 'readFile', 'unlink', 'rename']) assert.equal(calls[name], before[name], name);
        assert.equal(calls.stat - before.stat, 20);
        const configuring = await first.update('configuring', (await first.read()).revision);
        assert.equal(configuring.expiresAt > Date.now(), true);
        assert.equal(await second.update('connecting', configuring.revision), undefined);
        assert.equal(await second.update('disconnected'), undefined);
        assert.ok(await second.update('disconnected', configuring.revision));
        let now = Date.now();
        const expiredSandbox = { module: { exports: {} }, require,
            Date: class extends Date { static now() { return now; } } };
        vm.runInNewContext(fs.readFileSync(require.resolve(sharedControlModule), 'utf8'), expiredSandbox);
        const expiring = expiredSandbox.module.exports.createSharedControl();
        const lease = await expiring.update('configuring');
        now = lease.expiresAt + 1;
        assert.ok(await expiring.update('disconnected', lease.revision));
        assert.deepEqual(await require('../shared-control').createSharedControl(directory, 58481).read(), { mode: 'standby', revision: '' });
        assert.deepEqual((await fs.promises.readdir(directory)).filter(name => /\.lock$|\.tmp$/.test(name)), []);
    } finally { await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 3 }); }
});

test('bridge preserves upstream retry hints without forwarding private or hop-by-hop headers', async () => {
    for (const route of ['/v1/chat/completions', '/v1/images/generations']) {
        const bodies = [];
        const harness = connectionHarness({ request: async (url, options) => {
            bodies.push(options.body);
            return new Response('{"error":{"message":"limited"}}', { status: 429, headers: {
                'content-type': 'application/json', 'retry-after': '7', 'retry-after-ms': '7000', 'x-request-id': 'fixture-request',
                'set-cookie': 'private=fixture', authorization: 'private', connection: 'close', 'content-length': '31'
            } });
        } });
        try {
            await harness.ready;
            await harness.action('connect');
            const body = '{ "model": "DeepSeek-V4.1-Flash-1017", "stream": false, "tools": [], "messages": [] }';
            const exchange = chatExchange(route, body);
            const completed = new Promise(resolve => exchange.response.once('finish', resolve));
            harness.servers[0].handle(exchange.request, exchange.response);
            await completed; await nextTurn();
            assert.equal(exchange.response.status, 429);
            assert.equal(exchange.response.headers['retry-after'], '7');
            assert.equal(exchange.response.headers['retry-after-ms'], '7000');
            assert.equal(exchange.response.headers['x-request-id'], 'fixture-request');
            for (const header of ['set-cookie', 'authorization', 'connection', 'content-length']) assert.equal(exchange.response.headers[header], undefined);
            assert.equal(bodies.length, 1);
            assert.deepEqual(bodies[0], Buffer.from(body));
            assert.equal(harness.snapshot().requests, 1);
        } finally { harness.dispose(); }
    }
});

test('bridge keeps continuous reasoning together without changing the request, answer, tools or usage', async () => {
    const deltas = [{ reasoning: 'Default ', signature: 'fixture-signature' }, { content: '', reasoning: '' }, { reasoning: '44/44 tests pass.' },
        { reasoning: ' Finished.', content: '**Result**\n' },
        { content: 'Unchanged.', signature: 'fixture-signature' },
        { signature: 'fixture-signature', tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: 'test', arguments: '{}' } }] }];
    const events = deltas.map(delta => ({ choices: [{ index: 0, delta, logprobs: null, finish_reason: null, stop_reason: null, token_ids: null }] }));
    events.splice(1, 0, { choices: [{ index: 0, finish_reason: null }], usage: { completion_tokens: 1 } });
    events.splice(3, 0, { choices: [{ index: 0, delta: null }] });
    events.push({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 19, completion_tokens: 7 } });
    const input = Buffer.from(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n');
    const requests = [];
    const harness = connectionHarness({ request: async (url, options) => {
        requests.push(options.body);
        let offset = 0;
        return new Response(new ReadableStream({ pull(controller) {
            if (offset === input.length) controller.close();
            else controller.enqueue(input.subarray(offset, ++offset));
        } }), { headers: { 'content-type': 'text/event-stream' } });
    } });
    try {
        await harness.ready;
        await harness.action('connect');
        const original = '{ "model": "DeepSeek-V4.1-Flash-1017", "stream": true, "messages": [], "tools": [] }';
        const exchange = chatExchange('/v1/chat/completions', original);
        const completed = new Promise(resolve => exchange.response.once('finish', resolve));
        harness.servers[0].handle(exchange.request, exchange.response);
        await completed; await nextTurn();
        assert.deepEqual(requests, [Buffer.from(original)]);
        assert.equal(exchange.response.status, 200);
        const parsed = Buffer.concat(exchange.chunks).toString().split('\n\n').filter(event => event.startsWith('data: {')).map(event => JSON.parse(event.slice(6)));
        const choices = parsed.flatMap(event => event.choices);
        const reasoning = choices.filter(choice => choice.delta.reasoning);
        assert.equal(reasoning.map(choice => choice.delta.reasoning).join(''), 'Default 44/44 tests pass. Finished.');
        assert.ok(choices.slice(0, reasoning.length).every(choice => choice.delta.reasoning));
        assert.ok(reasoning.every(choice => (choice.delta.cot_id || choice.delta.signature) === 'fixture-signature'));
        assert.ok(choices.filter(choice => !choice.delta.reasoning).every(choice => choice.delta.cot_id === undefined));
        assert.equal(choices.filter(choice => choice.delta.signature).length, 1);
        assert.equal(choices.filter(choice => choice.delta.content).map(choice => choice.delta.content).join(''), '**Result**\nUnchanged.');
        assert.deepEqual(choices.find(choice => choice.delta.tool_calls).delta.tool_calls, deltas.at(-1).tool_calls);
        assert.deepEqual(choices.at(-1), events.at(-1).choices[0]);
        assert.equal(parsed.filter(event => event.usage).length, 2);
        const state = harness.snapshot();
        assert.equal(state.requests, 1);
        assert.equal(state.tokensIn, 19);
        assert.equal(state.tokensOut, 7);
        assert.equal(state.bridge.active, 0);
        assert.equal(state.bridge.reservedBytes, 0);
    } finally { harness.dispose(); }
});

test('bridge admission queues before reading bodies, rejects overflow and skips cancelled requests', async () => {
    const releases = [];
    let forwarded = 0;
    const reads = [];
    const harness = connectionHarness({ limits: { maxConcurrentRequests: 1, maxQueuedRequests: 2 }, request: async () => {
        forwarded++;
        return new Response(new ReadableStream({ start(controller) {
            releases.push(() => { controller.enqueue(Buffer.from('data: {"usage":{"prompt_tokens":11,"completion_tokens":2}}\n\ndata: [DONE]\n\n')); controller.close(); });
        } }), { headers: { 'content-type': 'text/event-stream' } });
    } });
    const exchange = name => {
        const value = chatExchange();
        const original = value.request[Symbol.asyncIterator].bind(value.request);
        value.request[Symbol.asyncIterator] = async function* () { reads.push(name); yield* original(); };
        return value;
    };
    try {
        await harness.ready; await harness.action('connect');
        const first = exchange('first');
        harness.servers[0].handle(first.request, first.response);
        await nextTurn();
        const cancelled = exchange('cancelled'), second = exchange('second'), rejected = exchange('rejected');
        for (const value of [cancelled, second, rejected]) harness.servers[0].handle(value.request, value.response);
        await nextTurn();
        assert.deepEqual(reads, ['first']);
        assert.equal(forwarded, 1);
        assert.equal(harness.snapshot().bridge.queued, 2);
        assert.equal(rejected.response.status, 503);
        assert.equal(rejected.response.headers['retry-after'], '1');
        cancelled.response.destroy(); await nextTurn();
        assert.equal(cancelled.request.destroyed, true);
        assert.equal(harness.snapshot().bridge.queued, 1);
        releases.shift()(); await nextTurn(); await nextTurn();
        assert.deepEqual(reads, ['first', 'second']);
        assert.equal(forwarded, 2);
        releases.shift()(); await nextTurn(); await nextTurn();
        const state = harness.snapshot();
        assert.equal(state.bridge.active, 0);
        assert.equal(state.bridge.queued, 0);
        assert.equal(state.bridge.reservedBytes, 0);
        assert.equal(state.requests, 2);
        assert.equal(state.tokensIn, 22);
        assert.equal(state.tokensOut, 4);
    } finally { for (const release of releases) release(); harness.dispose(); }
});

test('queued requests respect authentication failure and cooldown changes before admission', async () => {
    for (const blocked of [true, false]) {
        let fail;
        let reads = 0;
        const harness = connectionHarness({ limits: { maxConcurrentRequests: 1 },
            login: () => new Promise((resolve, reject) => { fail = reject; }) });
        try {
            await harness.ready;
            const requests = Array.from({ length: 3 }, () => {
                const value = chatExchange();
                value.request[Symbol.asyncIterator] = async function* () { reads++; yield Buffer.from('{}'); };
                harness.servers[0].handle(value.request, value.response);
                return value;
            });
            await nextTurn();
            assert.equal(harness.loginCalls.length, 1);
            fail(blocked ? Object.assign(new Error('MFA incomplete'), { name: 'TimeoutError' }) :
                Object.assign(new Error('temporary outage'), { code: 'SESSION_UNAVAILABLE', status: 503 }));
            await nextTurn(); await nextTurn();
            assert.equal(harness.loginCalls.length, 1);
            assert.equal(reads, 0);
            assert.equal(requests[1].response.status, blocked ? 401 : 503);
            assert.equal(requests[2].response.status, blocked ? 401 : 503);
            if (!blocked) assert.ok(Number(requests[1].response.headers['retry-after']) >= 1);
            assert.equal(harness.snapshot().bridge.active, 0);
            assert.equal(harness.snapshot().bridge.queued, 0);
        } finally { harness.dispose(); }
    }
});

test('bridge byte reservations bound unknown-length uploads independently of active count and release on disconnect', async () => {
    let reads = 0;
    let releaseUpload;
    const upload = new Promise(resolve => { releaseUpload = resolve; });
    const harness = connectionHarness({ limits: { maxConcurrentRequests: 8, maxBufferedRequestMiB: 40 },
        request: () => assert.fail('incomplete upload must not reach the upstream') });
    try {
        await harness.ready; await harness.action('connect');
        const requests = Array.from({ length: 3 }, () => {
            const value = chatExchange();
            value.request[Symbol.asyncIterator] = async function* () { reads++; yield Buffer.from('{'); await upload; yield Buffer.from('}'); };
            value.response.on('error', () => {});
            harness.servers[0].handle(value.request, value.response);
            return value;
        });
        await nextTurn();
        assert.equal(reads, 1);
        assert.equal(harness.snapshot().bridge.active, 1);
        assert.equal(harness.snapshot().bridge.queued, 2);
        assert.equal(harness.snapshot().bridge.reservedBytes, 40 * 1024 * 1024);
        await harness.action('disconnect'); releaseUpload(); await nextTurn(); await nextTurn();
        assert.equal(harness.snapshot().bridge.active, 0);
        assert.equal(harness.snapshot().bridge.queued, 0);
        assert.equal(harness.snapshot().bridge.reservedBytes, 0);
        assert.equal(reads, 1);
        assert.ok(requests.every(value => value.request.destroyed));
    } finally { releaseUpload(); harness.dispose(); }
});

test('fragmented uploads preserve exact bytes and never forward unfilled or excessive declared data', async () => {
    const bodies = [];
    const harness = connectionHarness({ request: async (_, options) => {
        bodies.push(options.body);
        return new Response('{}', { headers: { 'content-type': 'application/json' } });
    } });
    try {
        await harness.ready;
        await harness.action('connect');
        const body = Buffer.from(JSON.stringify({ model: 'fixture', messages: [{ content: '内容'.repeat(12000) }] }));
        for (const [declared, status] of [[body.length, 200], [undefined, 200], [body.length + 1, 400], [body.length - 1, 413]]) {
            const exchange = chatExchange();
            if (declared !== undefined) exchange.request.headers['content-length'] = String(declared);
            exchange.request[Symbol.asyncIterator] = async function* () {
                for (let i = 0; i < body.length; i += 1021) yield body.subarray(i, i + 1021);
            };
            const finished = new Promise(resolve => exchange.response.once('finish', resolve));
            harness.servers[0].handle(exchange.request, exchange.response);
            await finished;
            await nextTurn();
            assert.equal(exchange.response.status, status);
            assert.equal(harness.snapshot().bridge.reservedBytes, 0);
        }
        assert.equal(bodies.length, 2);
        assert.ok(bodies.every(value => value.equals(body)));
        assert.equal(harness.snapshot().modelUsage[0].name, 'fixture');
        assert.equal(harness.snapshot().modelUsage[0].requests, 2);
    } finally { harness.dispose(); }
});

test('oversized declared bodies are refused before authentication or body reads', async () => {
    const harness = connectionHarness({ get: () => assert.fail('oversized requests must not read secrets') });
    try {
        await harness.ready;
        const exchange = chatExchange();
        exchange.request.headers['content-length'] = String(20 * 1024 * 1024 + 1);
        exchange.request[Symbol.asyncIterator] = () => assert.fail('oversized request body must not be read');
        harness.servers[0].handle(exchange.request, exchange.response);
        await nextTurn();
        assert.equal(exchange.response.status, 413);
        assert.equal(harness.loginCalls.length, 0);
        assert.equal(harness.snapshot().bridge, undefined);
    } finally { harness.dispose(); }
});

test('bridge queue timeout returns retryable overload without reading the queued body', { timeout: 4000 }, async () => {
    let release;
    let reads = 0;
    const harness = connectionHarness({ limits: { maxConcurrentRequests: 1, queueTimeoutSeconds: 1 },
        request: async () => new Response(new ReadableStream({ start(controller) { release = () => controller.close(); } }),
            { headers: { 'content-type': 'text/event-stream' } }) });
    try {
        await harness.ready; await harness.action('connect');
        const first = chatExchange();
        harness.servers[0].handle(first.request, first.response); await nextTurn();
        const waiting = chatExchange();
        waiting.request[Symbol.asyncIterator] = async function* () { reads++; yield Buffer.from('{}'); };
        const finished = new Promise(resolve => waiting.response.once('finish', resolve));
        harness.servers[0].handle(waiting.request, waiting.response);
        await finished;
        assert.equal(waiting.response.status, 503);
        assert.equal(waiting.response.headers['retry-after'], '1');
        assert.equal(reads, 0);
        assert.equal(harness.snapshot().bridge.queued, 0);
        assert.equal(harness.snapshot().bridge.active, 1);
        release(); release = undefined; await nextTurn(); await nextTurn();
        assert.equal(harness.snapshot().bridge.active, 0);
    } finally { release?.(); harness.dispose(); }
});

test('manifest opts the local bridge into Agents windows without requiring an editor or view', () => {
    const manifest = require('../package.json');
    assert.equal(manifest.capabilities?.agentsWindow?.supported, true);
    assert.deepEqual(manifest.extensionKind, ['ui']);
    assert.ok(manifest.activationEvents.includes('onStartupFinished'));
    assert.equal(manifest.extensionDependencies, undefined);
});

test('idle activation and brief status keep dependencies, history and credentials unloaded', async () => {
    const harness = connectionHarness({ deferDashboard: true, get: () => assert.fail('startup must not read secrets'), globalState: {
        get: () => assert.fail('idle activation must not read history'),
        keys: () => assert.fail('idle activation must not enumerate history'),
        update: () => assert.fail('idle activation must not write history')
    } });
    try {
        await harness.ready;
        assert.equal(harness.servers.length, 1);
        assert.equal(harness.servers[0].host, '127.0.0.1');
        assert.equal(harness.servers[0].port, 58379);
        assert.equal(harness.servers[0].listening, true);
        const exchange = chatExchange('/internal/status');
        exchange.request.method = 'GET';
        exchange.request.headers['x-genai-status'] = 'brief';
        const completed = new Promise(resolve => exchange.response.once('finish', resolve));
        harness.servers[0].handle(exchange.request, exchange.response);
        await completed;
        const state = JSON.parse(Buffer.concat(exchange.chunks)).state;
        assert.equal(state.sharedControl, 1);
        assert.equal(state.listening, true);
        assert.equal(state.active, false);
        assert.equal(state.connectedAt, null);
        assert.equal(state.history, undefined);
        assert.equal(state.modelUsage, undefined);
        assert.equal(harness.loginCalls.length, 0);
        assert.equal(harness.timers.length, 0);
        harness.dispose();
        for (const name of ['./stats', './bridge-stream', './upstream', './auth', './browser-auth']) {
            assert.equal(harness.loaded.includes(name), false, name);
        }
    } finally { harness.dispose(); }
});

test('dashboard HTML is assigned immediately while all history IO remains blocked', async () => {
    let release;
    const blocked = new Promise(resolve => { release = resolve; });
    const reads = [];
    const view = { visible: true, webview: { postMessage() {}, onDidReceiveMessage: () => ({ dispose() {} }) },
        onDidChangeVisibility: () => ({ dispose() {} }), onDidDispose: () => ({ dispose() {} }) };
    const harness = connectionHarness({ deferDashboard: true, directory: '/history',
        get: () => assert.fail('opening the dashboard must not read credentials'),
        globalState: { get: key => key === 'usageHistory.summary.v2' ? { requests: 10, tokensIn: 100 } : undefined, keys: () => [] },
        fileSystem: {
            createDirectory: async () => {}, readDirectory: async () => [],
            readFile: async target => { reads.push(target.fsPath); await blocked; throw new Error('no cache'); }
        } });
    try {
        await harness.ready;
        assert.equal(reads.length, 0);
        const result = harness.showDashboard(view);
        assert.equal(result, undefined);
        assert.match(view.webview.html, /data-command="connect"/);
        const initial = JSON.parse(view.webview.html.match(/const initialState = ([^\n]+);/)[1]);
        assert.equal(initial.listening, true);
        assert.equal(initial.historyState, 'loading');
        assert.equal(initial.history, undefined);
        assert.equal(harness.snapshot().history, undefined);
        assert.equal(harness.loginCalls.length, 0);
        release(); await nextTurn();
        assert.equal(harness.snapshot().history.requests, 10);
        assert.equal(harness.snapshot().historyState, 'ready');
    } finally { release(); harness.dispose(); }
});

test('first generation completes while the history scan is blocked', { timeout: 5000 }, async () => {
    const blocked = Promise.withResolvers();
    let reading = false;
    const harness = connectionHarness({ deferDashboard: true, directory: '/history', fileSystem: {
        createDirectory: async () => {}, readDirectory: async () => [],
        readFile: async () => { reading = true; await blocked.promise; throw new Error('no cache'); },
        writeFile: async () => {}, rename: async () => {}
    } });
    try {
        await harness.ready;
        const exchange = chatExchange();
        const finished = new Promise(resolve => exchange.response.once('finish', resolve));
        harness.servers[0].handle(exchange.request, exchange.response);
        await finished;
        assert.equal(exchange.response.status, 200);
        assert.equal(reading, true);
        assert.equal(harness.snapshot().historyState, 'loading');
        blocked.resolve();
        await nextTurn();
        assert.equal(harness.snapshot().history.requests, 1);
    } finally {
        blocked.resolve();
        await harness.deactivate();
        harness.dispose();
    }
});

test('cold browser connection defers the transport and concurrent forwards reuse one dispatcher', async () => {
    let created = 0;
    const dispatchers = [], destroyed = [];
    const harness = connectionHarness({ deferDashboard: true, upstream: {
        Agent: class { constructor() { created++; } async destroy() { destroyed.push(this); } }
    }, request: async (_url, options) => {
        dispatchers.push(options.dispatcher);
        return Response.json({});
    } });
    const send = async () => {
        const exchange = chatExchange();
        const finished = new Promise(resolve => exchange.response.once('finish', resolve));
        harness.servers.at(-1).handle(exchange.request, exchange.response);
        await finished;
        assert.equal(exchange.response.status, 200);
    };
    try {
        await harness.ready;
        await harness.action('connect');
        assert.equal(harness.loginCalls.length, 1);
        assert.ok(!harness.loaded.includes('./upstream'));
        assert.ok(!harness.loaded.includes('./stats'));
        assert.equal(created, 0);
        await Promise.all([send(), send()]);
        assert.equal(created, 1);
        assert.equal(dispatchers.length, 2);
        assert.ok(dispatchers[0]);
        assert.equal(dispatchers[0], dispatchers[1]);
        assert.deepEqual(destroyed, []);
        assert.ok(!harness.traces.some(line => /Proxy (?:completed|formatting)/.test(line)));
        await harness.action('disconnect');
        assert.deepEqual(destroyed, [dispatchers[0]]);
        await harness.action('connect');
        await send();
        assert.equal(created, 2);
        assert.notEqual(dispatchers[2], dispatchers[0]);
        await harness.deactivate();
        assert.deepEqual(destroyed, [dispatchers[0], dispatchers[2]]);
    } finally { harness.dispose(); }
});

test('a late keepalive probe cannot reopen the upstream pool after disconnect', { timeout: 4000 }, async () => {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let opened = 0, fetched = 0;
    const harness = connectionHarness({ upstream: {
        Agent: class { constructor() { opened++; } async destroy() {} },
        fetch: async () => { fetched++; return Response.json({}); }
    }, valid: async (signal, fetch) => {
        entered.resolve();
        await resume.promise;
        await fetch(new URL('https://chat.genai.um.edu.mo/api/v1/auths/'), { signal });
        return true;
    } });
    try {
        await harness.ready;
        await harness.action('connect');
        const checking = harness.timers.at(-1).callback();
        await entered.promise;
        await harness.action('disconnect');
        resume.resolve();
        await checking;
        assert.equal(opened, 0);
        assert.equal(fetched, 0);
    } finally { resume.resolve(); harness.dispose(); }
});

test('identical upstream errors are throttled and response details stay out of the log', async () => {
    let now = 100000, status = 403;
    const privateDetail = 'fixture-private-response';
    const harness = connectionHarness({ now: () => now, request: async () => new Response(privateDetail, { status }) });
    try {
        await harness.ready;
        for (let i = 0; i < 2; i++) await beginRecoveryChat(harness).finished;
        assert.equal(harness.traces.filter(line => line.includes('Upstream request rejected: status=403')).length, 1);
        status = 400;
        await beginRecoveryChat(harness).finished;
        assert.ok(harness.traces.some(line => line.includes('Upstream request rejected: status=400')));
        now += 60000;
        status = 403;
        await beginRecoveryChat(harness).finished;
        assert.equal(harness.traces.filter(line => line.includes('Upstream request rejected: status=403')).length, 2);
        assert.ok(!harness.traces.some(line => line.includes(privateDetail)));
    } finally { harness.dispose(); }
});

test('dashboard shows a cached full total before history directory validation completes', async () => {
    let release;
    const blocked = new Promise(resolve => { release = resolve; });
    const total = { requests: 30, tokensIn: 300, tokensOut: 3, inputUsageReports: 30, outputUsageReports: 30 };
    const cached = Buffer.from(JSON.stringify({ version: 1, total, windowTotal: total, records: [], legacy: 'null' }));
    const messages = [];
    const view = { visible: true, webview: { postMessage: message => messages.push(message.data), onDidReceiveMessage: () => ({ dispose() {} }) },
        onDidChangeVisibility: () => ({ dispose() {} }), onDidDispose: () => ({ dispose() {} }) };
    const harness = connectionHarness({ deferDashboard: true, directory: '/history',
        get: () => assert.fail('cached history must not read credentials'),
        fileSystem: {
            createDirectory: async () => {}, readFile: async () => cached,
            readDirectory: async () => { await blocked; return []; },
            stat: () => assert.fail('there are no window files to stat')
        } });
    try {
        await harness.ready;
        harness.showDashboard(view);
        assert.match(view.webview.html, /data-command="connect"/);
        await nextTurn();
        assert.equal(messages.at(-1).history.requests, 30);
        assert.equal(messages.at(-1).history.tokensIn, 300);
        assert.equal(messages.at(-1).historyState, 'ready');
        assert.equal(harness.loginCalls.length, 0);
        harness.showDashboard(view);
        const initial = JSON.parse(view.webview.html.match(/const initialState = ([^\n]+);/)[1]);
        assert.equal(initial.history.requests, 30);
        release(); await nextTurn();
    } finally { release(); harness.dispose(); }
});

test('status queries, unknown routes and rejected requests never start authentication', async () => {
    const harness = connectionHarness({ get: () => assert.fail('non-API request must not read secrets') });
    try {
        await harness.ready;
        for (const scenario of [
            { url: '/internal/status', method: 'GET', status: 200 },
            { url: '/mcp', status: 404 },
            { url: '/not-found', status: 404 },
            { url: '/v1/chat/completions', headers: { authorization: 'wrong' }, status: 403 },
            { url: '/v1/images/generations', headers: { origin: 'https://evil.example' }, status: 403 },
            { url: '/v1/models', method: 'GET', headers: { host: 'evil.example' }, status: 403 },
            { url: '/v1/images/generations', headers: { 'sec-fetch-site': 'cross-site' }, status: 403 }
        ]) {
            const exchange = chatExchange(scenario.url);
            if (scenario.method) exchange.request.method = scenario.method;
            Object.assign(exchange.request.headers, scenario.headers);
            const finished = new Promise(resolve => exchange.response.once('finish', resolve));
            harness.servers[0].handle(exchange.request, exchange.response);
            await finished;
            assert.equal(exchange.response.status, scenario.status);
            if (scenario.status === 200) {
                const state = JSON.parse(Buffer.concat(exchange.chunks).toString()).state;
                assert.equal(state.listening, true);
                assert.equal(state.active, false);
            }
        }
        assert.equal(harness.loginCalls.length, 0);
    } finally { harness.dispose(); }
});

test('first Copilot chat request connects automatically without the connect command', async () => {
    const harness = connectionHarness();
    try {
        await harness.ready;
        for (let attempt = 0; attempt < 2; attempt++) {
            const exchange = chatExchange();
            const finished = new Promise(resolve => exchange.response.once('finish', resolve));
            harness.servers[0].handle(exchange.request, exchange.response);
            await finished; await nextTurn();
            assert.equal(exchange.response.status, 200);
            assert.equal(Buffer.concat(exchange.chunks).toString(), 'data: [DONE]\n\n');
        }
        assert.equal(harness.loginCalls.length, 1);
        assert.equal(harness.loginCalls[0][5], false);
        assert.equal(harness.loginCalls[0][6], true);
        assert.equal(harness.loginCalls[0][7].force, true);
        assert.equal(harness.snapshot().requests, 2);
        assert.equal(harness.snapshot().connection, 'connected');
        assert.equal(harness.servers.length, 1);
    } finally { harness.dispose(); }
});

test('first chat after a persisted disconnect connects once without a manual command', { timeout: 10000 }, async context => {
    const group = await sharedWindows(context, 'disconnected');
    const forwarded = [];
    const options = { request: async (url, settings) => {
        forwarded.push({ url, body: settings.body });
        return Response.json({ choices: [{ message: { content: 'connected on demand' } }] });
    } };
    const first = group.create(options);
    const second = group.create(options);
    await Promise.all([first.ready, second.ready]);
    await Promise.all([first.poll(), second.poll()]);
    assert.equal([first, second].filter(window => window.snapshot().listening && !window.snapshot().shared).length, 1);
    assert.equal(first.loginCalls.length + second.loginCalls.length, 0);
    assert.equal(first.snapshot().active, false);
    assert.equal(second.snapshot().active, false);
    assert.equal((await group.control.read()).mode, 'disconnected');
    const payload = JSON.stringify({ model: 'test', messages: [{ role: 'user', content: 'first prompt after disconnect' }] });
    const port = first.snapshot().port;
    await Promise.all(Array.from({ length: 2 }, async () => {
        const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
            method: 'POST', headers: { Authorization: 'Bearer local-browser-session', 'content-type': 'application/json' },
            body: payload, signal: AbortSignal.timeout(3000)
        });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).choices[0].message.content, 'connected on demand');
    }));
    await group.waitReady();
    assert.equal(first.loginCalls.length + second.loginCalls.length, 1);
    assert.equal(forwarded.length, 2);
    assert.ok(forwarded.every(request => request.url.endsWith('/api/v1/chat/completions') && request.body.equals(Buffer.from(payload))));
});

test('model discovery stays local until a generation request or explicit connection', async () => {
    const harness = connectionHarness({ request: async url => {
        assert.equal(url, 'https://chat.genai.um.edu.mo/api/v1/models');
        return Response.json({ data: [{ id: 'test-model' }] });
    } });
    try {
        await harness.ready;
        const exchange = chatExchange('/v1/models');
        exchange.request.method = 'GET';
        const finished = new Promise(resolve => exchange.response.once('finish', resolve));
        harness.servers[0].handle(exchange.request, exchange.response);
        await finished;
        assert.equal(exchange.response.status, 200);
        const listed = JSON.parse(Buffer.concat(exchange.chunks).toString());
        assert.equal(listed.object, 'list');
        assert.deepEqual(listed.data.map(model => model.id), require('../genai-models.json').models.map(model => model.id));
        assert.ok(listed.data.every(model => model.object === 'model'));
        assert.equal(harness.loginCalls.length, 0);
        assert.ok(!harness.loaded.includes('./auth'));
        assert.equal(harness.snapshot().active, false);
        assert.equal(harness.snapshot().requests, 0);
        await harness.action('connect');
        const connected = chatExchange('/v1/models');
        connected.request.method = 'GET';
        const forwarded = new Promise(resolve => connected.response.once('finish', resolve));
        harness.servers[0].handle(connected.request, connected.response);
        await forwarded;
        assert.equal(JSON.parse(Buffer.concat(connected.chunks).toString()).data[0].id, 'test-model');
        assert.equal(harness.loginCalls.length, 1);
    } finally { harness.dispose(); }
});

test('concurrent initial API requests share one login while a cancelled caller is released', async () => {
    let finishLogin, forwarded = 0;
    const harness = connectionHarness({ login: () => new Promise(resolve => { finishLogin = resolve; }), request: async () => {
        forwarded++;
        return Response.json({ choices: [] });
    } });
    try {
        await harness.ready;
        const cancelled = chatExchange();
        const remaining = chatExchange();
        const finished = new Promise(resolve => remaining.response.once('finish', resolve));
        harness.servers[0].handle(cancelled.request, cancelled.response);
        harness.servers[0].handle(remaining.request, remaining.response);
        await nextTurn();
        assert.equal(harness.loginCalls.length, 1);
        assert.equal(forwarded, 0);
        cancelled.response.destroy(); await nextTurn();
        assert.equal(cancelled.request.destroyed, true);
        assert.equal(cancelled.response.listenerCount('close'), 0);
        assert.equal(harness.loginCalls[0][2].aborted, false);
        finishLogin();
        await finished;
        assert.equal(remaining.response.status, 200);
        assert.equal(forwarded, 1);
        assert.equal(harness.snapshot().connection, 'connected');
    } finally { finishLogin?.(); harness.dispose(); }
});

test('first request can save missing credentials and cancelled input leaves the listener idle', async () => {
    for (const cancelled of [false, true]) {
        const inputs = [];
        const harness = connectionHarness({ credentials: false, input: async options => {
            inputs.push(options);
            if (cancelled) return undefined;
            return options.password ? 'dummy' : 'test';
        } });
        try {
            await harness.ready;
            assert.equal(inputs.length, 0);
            const exchange = chatExchange();
            const finished = new Promise(resolve => exchange.response.once('finish', resolve));
            harness.servers[0].handle(exchange.request, exchange.response);
            await finished;
            assert.equal(exchange.response.status, cancelled ? 503 : 200);
            assert.equal(inputs.length, cancelled ? 1 : 2);
            if (!cancelled) assert.equal(inputs[1].password, true);
            assert.equal(harness.loginCalls.length, cancelled ? 0 : 1);
            assert.equal(harness.snapshot().listening, true);
        } finally { harness.dispose(); }
    }
});

test('initial connection failure retains the listener and a later request can retry', async () => {
    let attempts = 0;
    const harness = connectionHarness({ login: async () => {
        if (++attempts === 1) throw Object.assign(new Error('unavailable'), { code: 'SESSION_UNAVAILABLE' });
    } });
    try {
        await harness.ready;
        for (const status of [503, 200]) {
            const exchange = chatExchange();
            const finished = new Promise(resolve => exchange.response.once('finish', resolve));
            harness.servers[0].handle(exchange.request, exchange.response);
            await finished;
            assert.equal(exchange.response.status, status);
            assert.equal(harness.snapshot().listening, true);
        }
        assert.equal(harness.loginCalls.length, 2);
        assert.equal(harness.servers.length, 1);
    } finally { harness.dispose(); }
});

test('automatic and manual connections use identical headless login settings', async () => {
    const settings = [];
    for (const automatic of [false, true]) {
        const harness = connectionHarness();
        try {
            await harness.ready;
            if (automatic) {
                const exchange = chatExchange();
                const finished = new Promise(resolve => exchange.response.once('finish', resolve));
                harness.servers[0].handle(exchange.request, exchange.response); await finished;
                assert.equal(exchange.response.status, 200);
            } else await harness.action('connect');
            const call = harness.loginCalls[0];
            assert.equal(call[5], false);
            assert.equal(call[6], true);
            assert.equal(call[7].force, true);
            settings.push(JSON.parse(JSON.stringify(call.slice(5))));
        } finally { harness.dispose(); }
    }
    assert.deepEqual(settings[0], settings[1]);
});

test('initial automatic connection starts headless Edge before checking the session and forwards the original prompt', async () => {
    const { browserLogin } = require(process.env.GENAI_BROWSER_MODULE || '../browser-auth');
    for (const path of ['/', '/oauth/oidc/callback']) {
        let checks = 0, forwarded = 0, launches = 0, closed = 0;
        const page = { on() {}, goto: async () => {}, url: () => 'https://chat.genai.um.edu.mo' + path, locator: () => ({}) };
        const harness = connectionHarness({ valid: async (signal, fetch) => {
            assert.equal(launches, 1, 'Node prechecks must not block browser login');
            assert.equal(typeof fetch, 'function');
            checks++;
            return true;
        }, login: (session, credentials, signal, trace, launcher, keepOpen, headless, settings) =>
            browserLogin(session, credentials, signal, trace, { launch: async options => {
                launches++;
                assert.equal(options.headless, true);
                return { close: async () => { closed++; }, newContext: async () => ({ newPage: async () => page,
                    cookies: async () => [{ name: 'token', value: 'fresh', domain: 'chat.genai.um.edu.mo', path: '/', sameSite: 'Lax', expires: -1 }] }) };
            } }, keepOpen, headless, settings),
        request: async () => { forwarded++; return Response.json({ choices: [] }); } });
        try {
            await harness.ready;
            const exchange = chatExchange();
            const finished = new Promise(resolve => exchange.response.once('finish', resolve));
            harness.servers[0].handle(exchange.request, exchange.response); await finished;
            assert.equal(exchange.response.status, 200);
            assert.equal(harness.snapshot().listening, true);
            assert.equal(checks, 1);
            assert.equal(harness.loginCalls.length, 1);
            assert.equal(launches, 1);
            assert.equal(closed, launches);
            assert.equal(harness.servers.length, 1);
            assert.equal(harness.snapshot().connection, 'connected');
            assert.equal(forwarded, 1);
        } finally { harness.dispose(); }
    }
});

test('initial automatic failures cool down across requests and retry after the deadline', async () => {
    for (const failure of [{ cause: { code: 'ECONNRESET' } }, { code: 'SESSION_CHECK_TIMEOUT' },
        { code: 'SESSION_UNAVAILABLE', status: 503 }, { code: 'SESSION_UNAVAILABLE', status: 429, retryAfterMs: 90000 }]) {
        let now = Date.now();
        const harness = connectionHarness({ now: () => now, login: async () => {
            if (harness.loginCalls.length === 1) throw Object.assign(new Error('temporarily unavailable'), failure);
        } });
        try {
            await harness.ready;
            const retrySeconds = failure.retryAfterMs ? failure.retryAfterMs / 1000 : 30;
            for (let attempt = 0; attempt < 3; attempt++) {
                const exchange = chatExchange();
                const finished = new Promise(resolve => exchange.response.once('finish', resolve));
                harness.servers[0].handle(exchange.request, exchange.response); await finished;
                assert.equal(exchange.response.status, 503);
                assert.equal(exchange.response.headers['retry-after'], String(retrySeconds));
                assert.equal(harness.loginCalls.length, 1);
                assert.equal(harness.snapshot().active, false);
                assert.equal(harness.snapshot().keepalive.nextCheckAt, now + retrySeconds * 1000);
            }
            now += retrySeconds * 1000;
            const exchange = chatExchange();
            const finished = new Promise(resolve => exchange.response.once('finish', resolve));
            harness.servers[0].handle(exchange.request, exchange.response); await finished;
            assert.equal(exchange.response.status, 200);
            assert.equal(harness.loginCalls.length, 2);
            assert.equal(harness.servers.length, 1);
            assert.equal(harness.snapshot().connection, 'connected');
            assert.equal(harness.traces.filter(message => message.includes('Connection failed:')).length, 1);
        } finally { harness.dispose(); }
    }
});

test('initial DNS failures back off and automatically reconnect without another request', async () => {
    let now = Date.now(), available = false, forwarded = 0;
    const harness = connectionHarness({ now: () => now, login: async () => {
        if (!available) throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
    }, request: async () => { forwarded++; return Response.json({ ok: true }); } });
    try {
        await harness.ready;
        const first = beginRecoveryChat(harness);
        await first.finished;
        assert.equal(first.response.status, 503);
        assert.equal(first.response.headers['retry-after'], '30');
        for (const seconds of [30, 60, 120, 240, 300, 300]) {
            const timer = harness.timers.at(-1);
            assert.equal(timer.cancelled, undefined);
            assert.equal(timer.milliseconds, seconds * 1000);
            assert.equal(harness.snapshot().keepalive.nextCheckAt, now + seconds * 1000);
            now += seconds * 1000;
            available = harness.loginCalls.length === 6;
            await timer.callback();
        }
        assert.equal(harness.loginCalls.length, 7);
        assert.ok(harness.loginCalls.every(args => !args[5] && args[6]));
        assert.equal(harness.snapshot().connection, 'connected');
        assert.equal(forwarded, 0);
        const next = beginRecoveryChat(harness);
        await next.finished;
        assert.equal(next.response.status, 200);
        assert.equal(forwarded, 1);
    } finally { harness.dispose(); }
});

test('explicit Connect can recover during the initial transport cooldown', async () => {
    const harness = connectionHarness({ login: async () => {
        if (harness.loginCalls.length === 1) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    } });
    try {
        await harness.ready;
        const exchange = chatExchange();
        const finished = new Promise(resolve => exchange.response.once('finish', resolve));
        harness.servers[0].handle(exchange.request, exchange.response); await finished;
        assert.equal(exchange.response.status, 503);
        await harness.action('connect');
        assert.equal(harness.loginCalls.length, 2);
        assert.equal(harness.loginCalls[1][7].force, true);
        assert.equal(harness.snapshot().connection, 'connected');
    } finally { harness.dispose(); }
});

test('initial server cooldown survives Connect, Diagnostics and a transition to standby', async () => {
    for (const explicit of [false, true]) {
        let now = 100000;
        const harness = connectionHarness({ now: () => now, login: async () => {
            if (harness.loginCalls.length === 1) throw Object.assign(new Error('limited'), { code: 'SESSION_UNAVAILABLE', status: 429, retryAfterMs: 90000 });
        } });
        const chat = async () => {
            const exchange = chatExchange();
            const finished = new Promise(resolve => exchange.response.once('finish', resolve));
            harness.servers[0].handle(exchange.request, exchange.response);
            await finished;
            return exchange.response;
        };
        try {
            await harness.ready;
            if (explicit) await harness.action('connect');
            else assert.equal((await chat()).status, 503);
            assert.equal(harness.timers.at(-1).milliseconds, 90000);
            await harness.timers.at(-1).callback(); // An early wake must reschedule the same deadline.
            const scheduledRetry = harness.timers.at(-1);
            for (const action of ['connect', 'diagnose', 'disconnect', 'connect']) await harness.action(action);
            assert.equal(scheduledRetry.cancelled, true);
            now += 89000;
            const waiting = await chat();
            assert.equal(waiting.status, 503);
            assert.equal(waiting.headers['retry-after'], '1');
            assert.equal(harness.loginCalls.length, 1);
            now += 1000;
            await scheduledRetry.callback(); // Even a queued callback from before Disconnect is stale.
            assert.equal(harness.loginCalls.length, 1);
            assert.equal((await chat()).status, 200);
            assert.equal(harness.loginCalls.length, 2);
        } finally { harness.dispose(); }
    }
});

test('concurrent callers share headless verification and a cancelled request is never forwarded', async () => {
    const { browserLogin } = require(process.env.GENAI_BROWSER_MODULE || '../browser-auth');
    let checks = 0, forwarded = 0, checkStarted, verify;
    const checking = new Promise(resolve => { checkStarted = resolve; });
    const verified = new Promise(resolve => { verify = resolve; });
    const page = { on() {}, goto: async () => {}, url: () => 'https://chat.genai.um.edu.mo/', locator: () => ({}) };
    const harness = connectionHarness({ valid: async () => {
        checks++;
        checkStarted();
        await verified;
        return true;
    }, login: (session, credentials, signal, trace, launcher, keepOpen, headless, settings) =>
        browserLogin(session, credentials, signal, trace, { launch: async () => ({ close: async () => {},
            newContext: async () => ({ newPage: async () => page,
                cookies: async () => [{ name: 'token', value: 'fresh', domain: 'chat.genai.um.edu.mo', path: '/', sameSite: 'Lax', expires: -1 }] }) }) }, keepOpen, headless, settings),
    request: async () => { forwarded++; return Response.json({ choices: [] }); } });
    try {
        await harness.ready;
        const cancelled = chatExchange(), remaining = chatExchange();
        const finished = new Promise(resolve => remaining.response.once('finish', resolve));
        harness.servers[0].handle(cancelled.request, cancelled.response);
        harness.servers[0].handle(remaining.request, remaining.response);
        await checking;
        cancelled.response.destroy(); await nextTurn();
        assert.equal(harness.loginCalls[0][2].aborted, false);
        verify();
        await finished;
        assert.equal(remaining.response.status, 200);
        assert.equal(harness.loginCalls.length, 1);
        assert.equal(checks, 1);
        assert.equal(forwarded, 1);
        assert.equal(cancelled.request.destroyed, true);
    } finally { verify(); harness.dispose(); }
});

test('initial verification failure blocks repeated MFA until an explicit connection attempt', async () => {
    for (const failure of [{ name: 'TimeoutError' }, { code: 'CREDENTIALS_REJECTED' },
        { code: 'SESSION_CHECK_TIMEOUT', retryAuthentication: false },
        { code: 'SESSION_UNAVAILABLE', status: 503, retryAuthentication: false }]) {
        let attempts = 0;
        const harness = connectionHarness({ login: async () => {
            if (++attempts === 1) throw Object.assign(new Error('verification incomplete'), failure);
        } });
        try {
            await harness.ready;
            for (const status of [503, 401, 401]) {
                const exchange = chatExchange();
                const finished = new Promise(resolve => exchange.response.once('finish', resolve));
                harness.servers[0].handle(exchange.request, exchange.response);
                await finished;
                assert.equal(exchange.response.status, status);
            }
            assert.equal(harness.loginCalls.length, 1);
            assert.equal(harness.snapshot().keepalive.state, 'needs-login');
            assert.equal(harness.snapshot().listening, true);
            await harness.action('connect');
            assert.equal(harness.loginCalls.length, 2);
            assert.equal(harness.loginCalls[1][7].force, true);
            assert.equal(harness.snapshot().connection, 'connected');
        } finally { harness.dispose(); }
    }
});

test('a rejected headless Connect cannot cause another credential submission from a chat', async () => {
    const harness = connectionHarness({ login: async () => {
        throw Object.assign(new Error('Credentials rejected'), { code: 'CREDENTIALS_REJECTED', retryAuthentication: false });
    } });
    try {
        await harness.action('connect');
        assert.equal(harness.snapshot().keepalive.state, 'needs-login');
        const chat = beginRecoveryChat(harness);
        await chat.finished;
        assert.equal(chat.response.status, 401);
        assert.equal(harness.loginCalls.length, 1);
    } finally { harness.dispose(); }
});

test('disconnect cancels the pending initial headless verification without reconnecting later', async () => {
    const { browserLogin } = require(process.env.GENAI_BROWSER_MODULE || '../browser-auth');
    let checks = 0, checkStarted, finishedLogin, closed = 0;
    const checking = new Promise(resolve => { checkStarted = resolve; });
    const finished = new Promise(resolve => { finishedLogin = resolve; });
    const page = { on() {}, goto: async () => {}, url: () => 'https://chat.genai.um.edu.mo/', locator: () => ({}) };
    const harness = connectionHarness({ valid: async signal => {
        checks++;
        checkStarted();
        return new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
    }, login: (session, credentials, signal, trace, launcher, keepOpen, headless, settings) =>
        browserLogin(session, credentials, signal, trace, { launch: async () => ({ close: async () => { closed++; },
            newContext: async () => ({ newPage: async () => page,
                cookies: async () => [{ name: 'token', value: 'fresh', domain: 'chat.genai.um.edu.mo', path: '/', sameSite: 'Lax', expires: -1 }] }) }) }, keepOpen, headless, settings).finally(finishedLogin),
    request: () => assert.fail('cancelled request must not be forwarded') });
    try {
        await harness.ready;
        const exchange = chatExchange();
        harness.servers[0].handle(exchange.request, exchange.response);
        await checking;
        await harness.action('disconnect');
        await finished; await nextTurn();
        assert.equal(checks, 1);
        assert.equal(closed, 1);
        assert.equal(harness.loginCalls[0][2].aborted, true);
        assert.equal(harness.snapshot().active, false);
        assert.equal(harness.snapshot().listening, true);
        assert.equal(harness.snapshot().connection, 'disconnected');
    } finally { harness.dispose(); }
});

test('disposal during listener startup cannot leave a listening server behind', async () => {
    const harness = connectionHarness();
    harness.dispose();
    await harness.ready;
    assert.equal(harness.snapshot().listening, false);
    assert.ok(harness.servers.every(server => !server.listening));
    assert.equal(harness.loginCalls.length, 0);
});

test('disconnect while credentials are loading prevents a late automatic login', async () => {
    let release;
    const harness = connectionHarness({ get: () => new Promise(resolve => { release = resolve; }) });
    try {
        await harness.ready;
        const exchange = chatExchange();
        harness.servers[0].handle(exchange.request, exchange.response);
        await nextTurn();
        await harness.action('disconnect');
        release('{"username":"test","password":"dummy"}');
        await nextTurn();
        assert.equal(harness.loginCalls.length, 0);
        assert.equal(harness.snapshot().active, false);
        assert.equal(harness.snapshot().listening, true);
        assert.equal(exchange.request.destroyed, true);
        assert.equal(exchange.response.listenerCount('close'), 0);
    } finally { harness.dispose(); }
});

test('real loopback HTTP requests initialize once and forward both chat and image responses', { timeout: 10000 }, async () => {
    const probe = require('node:http').createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const harness = connectionHarness({ realHttp: true, port, request: async url => {
        if (url.endsWith('/api/v1/images/generations')) return Response.json([{ url: '/api/v1/files/file-1/content' }]);
        if (url.endsWith('/api/v1/files/file-1/content')) return new Response(pngImage);
        return Response.json({ choices: [{ message: { content: 'connected on demand' } }] });
    } });
    try {
        await harness.ready;
        const headers = { Authorization: 'Bearer local-browser-session', 'Content-Type': 'application/json' };
        const base = `http://127.0.0.1:${port}`;
        const state = await fetch(base + '/internal/status', { headers });
        assert.equal((await state.json()).state.active, false);
        const denied = await fetch(base + '/v1/chat/completions', { method: 'POST', body: '{}', headers: { Authorization: 'wrong' } });
        assert.equal(denied.status, 403);
        await denied.arrayBuffer();
        assert.equal(harness.loginCalls.length, 0);
        const chat = await fetch(base + '/v1/chat/completions', { method: 'POST', headers, body: '{"model":"test","messages":[]}' });
        assert.equal(chat.status, 200);
        assert.equal((await chat.json()).choices[0].message.content, 'connected on demand');
        const image = await fetch(base + '/v1/images/generations', { method: 'POST', headers, body: '{"prompt":"a red apple"}' });
        assert.equal(image.status, 200);
        assert.deepEqual(Buffer.from((await image.json()).data[0].b64_json, 'base64'), pngImage);
        assert.equal(harness.loginCalls.length, 1);
    } finally { harness.dispose(); }
});

const longSseQuietMs = process.env.GENAI_TEST_LONG_SSE === '1' ? 120000 : 0;
test('loopback SSE survives quiet periods and propagates a real socket cut after a heartbeat', { timeout: longSseQuietMs ? 240000 : 5000 }, async context => {
    const { once } = require('node:events');
    const { createServer } = require('node:http');
    const upstream = process.env.GENAI_UPSTREAM_MODULE ? require(process.env.GENAI_UPSTREAM_MODULE) : require('../upstream');
    let sending, upstreamStartedAt, requests = 0, closed;
    const firstRequest = Promise.withResolvers();
    const sendHeaders = response => {
        upstreamStartedAt = performance.now();
        response.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'quiet-fixture' });
        response.flushHeaders();
    };
    const origin = createServer((request, response) => {
        requests++;
        request.resume();
        sending = response;
        closed = once(response, 'close');
        if (requests === 1) firstRequest.resolve();
        else sendHeaders(response);
    });
    origin.listen(0, '127.0.0.1');
    await once(origin, 'listening');
    context.after(() => { origin.closeAllConnections(); return new Promise(resolve => origin.close(resolve)); });
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const harness = connectionHarness({ realHttp: true, port, upstream, deferDashboard: true,
        heartbeatMs: longSseQuietMs ? undefined : 30,
        request: (_url, options) => upstream.fetch(`http://127.0.0.1:${origin.address().port}`, options) });
    context.after(() => harness.dispose());
    await harness.ready;
    const post = signal => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST', headers: { Authorization: 'Bearer local-browser-session', 'Content-Type': 'application/json' },
        body: '{"model":"DeepSeek-V4.1-Flash-1017","stream":true}', signal: AbortSignal.any([context.signal, ...(signal ? [signal] : [])])
    });
    const openStream = async signal => {
        const response = await post(signal);
        assert.equal(response.status, 200, harness.traces.slice(-12).join('\n'));
        assert.equal(response.headers.get('x-request-id'), 'quiet-fixture');
        const reader = response.body.getReader();
        let buffered = '';
        return { reader, async frame() {
            while (!buffered.includes('\n\n')) {
                const chunk = await reader.read();
                assert.equal(chunk.done, false, 'stream ended before the next frame');
                buffered += Buffer.from(chunk.value).toString('utf8');
            }
            const end = buffered.indexOf('\n\n') + 2;
            const frame = buffered.slice(0, end);
            buffered = buffered.slice(end);
            return frame;
        } };
    };
    const heartbeat = ': keep-alive\n\n';
    let receivedHeaders = false;
    const opening = openStream().then(stream => { receivedHeaders = true; return stream; });
    await Promise.race([firstRequest.promise, opening.then(() => assert.fail('premature local response'))]);
    const waitingAt = performance.now();
    await require('node:timers/promises').setTimeout(longSseQuietMs ? 20000 : 90, undefined, { signal: context.signal });
    assert.equal(receivedHeaders, false);
    assert.equal(requests, 1);
    if (longSseQuietMs) context.diagnostic(`Upstream headers withheld for ${Math.round(performance.now() - waitingAt)} ms.`);
    sendHeaders(sending);
    const stream = await opening;
    let pulses = 0;
    do {
        assert.equal(await stream.frame(), heartbeat);
        pulses++;
    } while (performance.now() - upstreamStartedAt < longSseQuietMs);
    const quietMs = performance.now() - upstreamStartedAt;
    if (longSseQuietMs) context.diagnostic(`First upstream data withheld for ${Math.round(quietMs)} ms across ${pulses} heartbeats.`);
    // The bridge must ignore a fragmented leading BOM after sending a comment.
    sending.write(Buffer.from([0xef]));
    sending.write(Buffer.from([0xbb, 0xbf]));
    const content = 'data: {"choices":[{"delta":{"content":"fixture"}}]}\n\n';
    sending.write(content);
    assert.equal(await stream.frame(), content);
    sending.write('data: {"usa');
    assert.equal(await stream.frame(), heartbeat);
    const usage = 'data: {"usage":{"prompt_tokens":100,"completion_tokens":2}}\n\n';
    sending.end(usage.slice('data: {"usa'.length) + 'data: [DONE]\n\n');
    assert.equal(await stream.frame(), usage);
    assert.equal(await stream.frame(), 'data: [DONE]\n\n');
    assert.equal((await stream.reader.read()).done, true);
    stream.reader.releaseLock();
    assert.equal(harness.snapshot().tokensIn, 100);
    assert.equal(harness.snapshot().tokensOut, 2);

    const interrupted = await openStream();
    assert.equal(await interrupted.frame(), heartbeat);
    sending.destroy();
    await assert.rejects(interrupted.frame(), { name: 'TypeError' });
    interrupted.reader.releaseLock();
    assert.ok(harness.traces.some(line => /code=(ECONNRESET|UND_ERR_SOCKET)\b/.test(line) && line.includes('bytes=0 cancelled=false')));

    const controller = new AbortController();
    const cancelled = await openStream(controller.signal);
    assert.equal(await cancelled.frame(), heartbeat);
    controller.abort();
    await closed;
    await assert.rejects(cancelled.frame(), { name: 'AbortError' });
    cancelled.reader.releaseLock();
    assert.equal(requests, 3);
    assert.equal(harness.loginCalls.length, 1);
    assert.equal(harness.snapshot().bridge.active, 0);
});

test('deactivation releases the listener before waiting for pending usage writes', async () => {
    const gate = Promise.withResolvers();
    const writes = [];
    const harness = connectionHarness({ globalState: { get() {}, update: async (_key, value) => {
        await gate.promise; writes.push(value);
    } }, request: async () => Response.json({ usage: { completion_tokens: 7 } }) });
    try {
        await harness.ready;
        const exchange = chatExchange();
        const finished = new Promise(resolve => exchange.response.once('finish', resolve));
        harness.servers[0].handle(exchange.request, exchange.response);
        await finished;
        await nextTurn();
        let stopped = false;
        const stopping = Promise.resolve(harness.deactivate()).then(() => { stopped = true; });
        await nextTurn();
        assert.equal(harness.servers[0].listening, false);
        assert.equal(stopped, false);
        gate.resolve();
        await stopping;
        assert.equal(writes.at(-1).requests, 1);
        assert.equal(writes.at(-1).tokensOut, 7);
    } finally { gate.resolve(); harness.dispose(); }
});

test('closing all windows releases the port and reopening waits for the first chat', { timeout: 10000 }, async context => {
    const group = await sharedWindows(context, 'connected');
    const first = group.create();
    await first.ready;
    assert.equal(first.snapshot().connection, 'disconnected');
    assert.equal(first.snapshot().active, false);
    assert.ok(!first.loaded.includes('./auth'));
    await first.action('connect');
    const second = group.create();
    await second.ready;
    assert.equal(second.snapshot().connection, 'connected');
    await first.deactivate();
    await nextTurn();
    await second.poll();
    assert.equal(second.snapshot().connection, 'connected');
    const port = second.snapshot().port;
    await second.deactivate();
    await nextTurn();
    assert.equal(second.snapshot().listening, false);
    assert.equal(second.snapshot().active, false);
    assert.ok(second.timers.every(timer => timer.cancelled));
    await assert.rejects(require(sharedControlModule).requestSharedState(port, 'status'), { code: 'ECONNREFUSED' });
    const reopened = group.create();
    await reopened.ready;
    await reopened.poll();
    assert.equal(reopened.snapshot().connection, 'disconnected');
    assert.equal(reopened.snapshot().active, false);
    assert.equal(reopened.loginCalls.length, 0);
    assert.ok(!reopened.loaded.includes('./auth'));
    assert.equal(await group.modelsStatus(), 200);
    assert.equal(reopened.snapshot().active, false);
    assert.equal(reopened.loginCalls.length, 0);
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST', headers: { Authorization: 'Bearer local-browser-session', 'Content-Type': 'application/json' },
        body: '{"model":"test","stream":true,"messages":[]}'
    });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(reopened.loginCalls.length, 1);
    assert.equal(reopened.snapshot().connection, 'connected');
});

test('any window can disconnect a shared connection and the next request reconnects once', { timeout: 10000 }, async context => {
    const group = await sharedWindows(context);
    const first = group.create();
    await first.ready;
    await first.action('connect');
    const second = group.create();
    await second.ready;
    assert.equal(second.snapshot().shared, true);
    assert.equal(second.snapshot().connection, 'connected');
    assert.equal(second.loginCalls.length, 0);
    await second.action('disconnect');
    await nextTurn();
    assert.equal(first.snapshot().connection, 'disconnected');
    assert.equal(second.snapshot().connection, 'disconnected');
    assert.equal(first.snapshot().active, false);
    assert.equal(second.snapshot().active, false);
    assert.equal([first, second].filter(window => window.snapshot().listening && !window.snapshot().shared).length, 1);
    assert.equal(first.loginCalls.length, 1);
    assert.equal(second.loginCalls.length, 0);
    assert.deepEqual(second.notices, []);
    assert.equal(await group.modelsStatus(), 200);
    assert.equal(first.snapshot().active, false);
    assert.equal(await group.chatStatus(), 200);
    await group.waitReady();
    await Promise.all([first.poll(), second.poll()]);
    assert.equal(second.snapshot().connection, 'connected');
    assert.equal(first.loginCalls.length + second.loginCalls.length, 2);
    assert.equal(first.snapshot().connection, 'connected');
    await first.action('disconnect');
    await nextTurn();
    await Promise.all([first.poll(), second.poll()]);
    assert.equal(first.snapshot().connection, 'disconnected');
    assert.equal(second.snapshot().connection, 'disconnected');
    assert.equal([first, second].filter(window => window.snapshot().listening && !window.snapshot().shared).length, 1);
    await Promise.all([first.action('connect'), second.action('connect')]);
    await group.waitReady();
    await Promise.all([first.poll(), second.poll()]);
    assert.equal([first, second].filter(window => window.snapshot().active && !window.snapshot().shared).length, 1);
    assert.equal(first.loginCalls.length + second.loginCalls.length, 3);
    await first.action('disconnect');
});

test('a later window connects through the existing owner after its first login fails', { timeout: 10000 }, async context => {
    const group = await sharedWindows(context);
    let attempts = 0;
    const first = group.create({ login: async () => {
        attempts++;
        if (attempts === 1) throw new TypeError('session verification response is incompatible');
    } });
    await first.ready;
    await first.action('connect');
    assert.equal(first.loginCalls.length, 1);
    const second = group.create({ login: () => assert.fail('the later window must use the existing owner') });
    await second.ready;
    await second.action('connect');
    await group.waitReady();
    await second.poll();
    assert.equal(first.loginCalls.length, 2);
    assert.equal(second.loginCalls.length, 0);
    assert.equal(first.snapshot().connection, 'connected');
    assert.equal(second.snapshot().connection, 'connected');
    await second.action('disconnect');
});

test('any window can start visible diagnostic through the shared owner', { timeout: 10000 }, async context => {
    const group = await sharedWindows(context);
    let started;
    const diagnosticStarted = new Promise(resolve => { started = resolve; });
    const first = group.create({ login: async (...args) => { if (args[5]) started(); } });
    await first.ready;
    await first.action('connect');
    await group.waitReady();
    const second = group.create();
    await second.ready;
    await second.action('diagnose');
    await diagnosticStarted;
    await group.waitReady();
    await second.poll();
    assert.equal(first.loginCalls.length, 2);
    assert.equal(second.loginCalls.length, 0);
    assert.equal(first.loginCalls[1][5], true);
    assert.equal(first.loginCalls[1][6], false);
    assert.equal(first.snapshot().connection, 'connected');
    assert.equal(second.snapshot().connection, 'connected');
    assert.ok(second.traces.some(message => message.includes('Visible diagnostic connection requested')));
    const records = second.traces.length;
    await second.poll();
    assert.equal(second.traces.length, records);
    await first.action('disconnect');
});

test('a visible dashboard coalesces a burst of usage but disconnect refreshes immediately', async () => {
    const harness = connectionHarness({ dashboardVisible: true });
    try {
        await harness.ready;
        await harness.action('connect');
        await nextTurn();
        const count = harness.messages.length;
        for (let i = 0; i < 8; i++) await beginRecoveryChat(harness).finished;
        await nextTurn();
        const usageTimers = () => harness.timers.filter(timer => !timer.cancelled && timer.milliseconds === 32);
        assert.equal(harness.messages.length, count);
        assert.equal(usageTimers().length, 1);
        usageTimers()[0].callback();
        await nextTurn();
        assert.equal(harness.messages.length, count + 1);
        assert.equal(harness.messages.at(-1).requests, 8);
        assert.equal(harness.messages.at(-1).modelUsage[0].requests, 8);
        assert.equal(harness.messages.at(-1).bridge.active, 0);
        await beginRecoveryChat(harness).finished;
        await nextTurn();
        assert.equal(usageTimers().length, 1);
        await harness.action('disconnect');
        await nextTurn();
        assert.equal(usageTimers().length, 0);
        assert.equal(harness.messages.at(-1).connection, 'disconnected');
        assert.equal(harness.messages.at(-1).history.requests, 9);
    } finally { harness.dispose(); }
});

test('shared dashboard skips identical data and invalidates on activity, visibility, age and owner change', { timeout: 10000 }, async context => {
    const group = await sharedWindows(context);
    const owner = group.create();
    await owner.ready;
    await owner.action('connect');
    await group.waitReady();
    const { requestSharedState } = require(sharedControlModule);
    let now = Date.now(), last, visibility;
    const messages = [];
    const peer = group.create({ now: () => now, requestSharedState: async (port, command, options) => {
        const result = await requestSharedState(port, command, options);
        if (command === 'status') last = { headers: options.headers, result };
        return result;
    } });
    await peer.ready;
    const view = { visible: true, webview: { postMessage: message => messages.push(message.data), onDidReceiveMessage() {} },
        onDidChangeVisibility(callback) { visibility = callback; }, onDidDispose() {} };
    peer.showDashboard(view);
    await Promise.all([peer.poll(), peer.reloadHistory(), owner.reloadHistory()]);
    const instance = peer.snapshot().instance;
    await peer.poll();
    await peer.poll();
    assert.equal(peer.snapshot().historyState, 'ready');
    assert.ok(last.result.unchanged);
    assert.equal(last.result.unchanged, last.headers['x-genai-known-state']);
    assert.equal(last.result.state, undefined);
    const before = messages.length;
    await peer.poll();
    assert.equal(messages.length, before);
    assert.equal(await group.chatStatus(), 200);
    await peer.poll();
    assert.equal(last.result.state.requests, 1);
    assert.equal(messages.at(-1).modelUsage[0].requests, 1);
    await peer.poll();
    assert.ok(last.result.unchanged);
    now += 30000;
    await peer.poll();
    assert.equal(last.headers['x-genai-known-state'], undefined);
    assert.equal(last.result.state.requests, 1);
    view.visible = false;
    visibility();
    await peer.poll();
    assert.equal(last.headers['x-genai-status'], 'brief');
    assert.equal(last.result.state.requests, undefined);
    view.visible = true;
    visibility();
    await peer.poll();
    assert.equal(last.headers['x-genai-known-state'], undefined);
    assert.equal(messages.at(-1).requests, 1);
    await owner.action('disconnect');
    await peer.poll();
    assert.notEqual(peer.snapshot().instance, instance);
    assert.equal(messages.at(-1).connection, 'disconnected');
    assert.equal(messages.at(-1).requests, 0);
    assert.equal(await group.chatStatus(), 200);
    await group.waitReady();
    await peer.poll();
    assert.equal(messages.at(-1).connection, 'connected');
    assert.equal(messages.at(-1).requests, 1);
});

test('a shared dashboard keeps its verified connection through a brief status timeout', { timeout: 10000 }, async context => {
    const group = await sharedWindows(context);
    const owner = group.create();
    await owner.ready;
    await owner.action('connect');
    await group.waitReady();

    let now = Date.now(), failure;
    const { requestSharedState } = require(sharedControlModule);
    const observer = group.create({ now: () => now, deferDashboard: false, dashboardVisible: true,
        requestSharedState: (port, command, options) => command === 'status' && failure ? Promise.reject(failure) :
            requestSharedState(port, command, options) });
    await observer.ready;
    await observer.poll();
    await nextTurn();
    const connectedAt = observer.snapshot().connectedAt;
    assert.equal(observer.messages.at(-1).connection, 'connected');
    const beforeTimeout = observer.messages.length;

    failure = Object.assign(new Error('Shared status timed out'), { code: 'ABORT_ERR', cause: new DOMException('Timed out', 'TimeoutError') });
    now += 3500;
    await observer.poll();
    await nextTurn();
    assert.equal(observer.snapshot().connection, 'connected');
    assert.equal(observer.snapshot().connectedAt, connectedAt);
    assert.ok(observer.messages.slice(beforeTimeout).every(message => message.connection === 'connected'));

    now += 2000;
    await observer.poll();
    await nextTurn();
    assert.equal(observer.messages.at(-1).connection, 'disconnected');
    assert.equal(owner.snapshot().connection, 'connected');

    failure = undefined;
    await observer.poll();
    await nextTurn();
    assert.equal(observer.messages.at(-1).connection, 'connected');
    assert.equal(observer.snapshot().connectedAt, connectedAt);

    // A newer explicit disconnect takes precedence even if the status request times out again.
    await group.control.update('disconnected');
    failure = Object.assign(new Error('Shared socket closed'), { code: 'ECONNRESET' });
    now += 500;
    await observer.poll();
    await nextTurn();
    assert.equal(observer.messages.at(-1).connection, 'disconnected');
    assert.equal(observer.loginCalls.length, 0);
});

test('hidden windows take over a completed login and new windows stay idle after disconnect', { timeout: 10000 }, async context => {
    const group = await sharedWindows(context);
    let finish, started;
    const loginStarted = new Promise(resolve => { started = resolve; });
    const first = group.create({ login: () => { started(); return new Promise(resolve => { finish = resolve; }); } });
    try {
        await first.ready;
        const connecting = first.action('connect');
        await loginStarted;
        const second = group.create({ login: () => assert.fail('a ready handover must not start MFA') });
        await second.ready;
        assert.equal(second.snapshot().shared, true);
        finish();
        await connecting;
        await group.waitReady();
        first.dispose();
        await nextTurn();
        await second.poll();
        assert.equal(await group.modelsStatus(), 200);
        assert.equal(second.snapshot().active, true);
        assert.equal(second.snapshot().listening, true);
        assert.equal(second.snapshot().connection, 'connected');
        assert.equal(second.loginCalls.length, 0);
        assert.equal(first.loginCalls.length, 1);
        await second.action('disconnect');
        const third = group.create();
        await third.ready;
        await third.poll();
        assert.equal(third.snapshot().listening, true);
        assert.equal(third.snapshot().shared, true);
        assert.equal(third.snapshot().active, false);
        assert.equal(third.loginCalls.length, 0);
        second.dispose();
        await nextTurn();
        await third.poll();
        assert.equal(third.snapshot().listening, true);
        assert.equal(third.loginCalls.length, 0);
        assert.equal(await group.modelsStatus(), 200);
        assert.equal(third.loginCalls.length, 0);
        assert.equal(await group.chatStatus(), 200);
        await group.waitReady();
        assert.equal(third.loginCalls.length, 1);
    } finally { finish?.(); }
});

test('any window can update credentials and clear the shared session without a competing login', { timeout: 10000 }, async context => {
    const group = await sharedWindows(context);
    const first = group.create();
    await first.ready;
    await first.action('connect');
    await group.waitReady();
    let writing, finishWrite;
    const writeStarted = new Promise(resolve => { writing = resolve; });
    const writeAllowed = new Promise(resolve => { finishWrite = resolve; });
    const second = group.create({ input: async settings => settings.password ? 'new-fixture-password' : 'new-fixture-user',
        store: async (key, value) => { writing(); await writeAllowed; await first.secrets.store(key, value); },
        confirm: async () => '清除凭据' });
    await second.ready;
    let changing;
    try {
        changing = second.action('credentials');
        await writeStarted;
        assert.equal((await group.control.read()).mode, 'configuring');
        assert.equal(first.snapshot().active, false);
        assert.equal(await group.chatStatus(), 503);
        assert.equal(await group.control.update('disconnected'), undefined);
        const configuring = await group.control.read();
        assert.equal(await group.control.update('connecting', configuring.revision), undefined);
        assert.equal(await group.control.update('connected', configuring.revision), undefined);
        await first.action('connect');
        assert.equal(first.loginCalls.length, 1);
        finishWrite();
        await changing;
        assert.deepEqual(JSON.parse(await first.secrets.get('credentials')), { username: 'new-fixture-user', password: 'new-fixture-password' });
        assert.equal(await first.secrets.get('session'), undefined);
        assert.equal((await group.control.read()).mode, 'disconnected');
        assert.equal(await group.chatStatus(), 200);
        await group.waitReady();
        assert.equal(first.loginCalls[1][1].username, 'new-fixture-user');
        await second.poll();
        await second.action('clear');
        assert.equal(await first.secrets.get('credentials'), undefined);
        assert.equal(await first.secrets.get('session'), undefined);
        assert.equal(first.snapshot().active, false);
        assert.equal((await group.control.read()).mode, 'disconnected');
        assert.equal(second.loginCalls.length, 0);
    } finally { finishWrite(); await changing; }
});

test('shared control rejects browser origins, wrong tokens and stale connection instances', { timeout: 10000 }, async () => {
    const { requestSharedState } = require(sharedControlModule);
    const probe = require('node:http').createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const harness = connectionHarness({ realHttp: true, port, deferDashboard: true });
    const base = `http://127.0.0.1:${port}`;
    const authorization = { Authorization: 'Bearer local-browser-session' };
    try {
        await harness.ready;
        const initial = await (await fetch(base + '/internal/status', { headers: authorization })).json();
        assert.equal((await requestSharedState(port, 'status')).state.instance, initial.state.instance);
        const headers = { ...authorization, 'x-genai-instance': initial.state.instance };
        for (const route of ['/internal/connect', '/internal/disconnect', '/internal/diagnose', '/internal/configure', '/internal/configured']) {
            for (const extra of [{ Authorization: 'wrong' }, { Origin: 'https://evil.example' },
                { 'Sec-Fetch-Site': 'cross-site' }]) {
                const response = await fetch(base + route, { method: 'POST', headers: { ...headers, ...extra } });
                assert.equal(response.status, 403, `${route}: ${Object.keys(extra).join(', ')}`);
                await response.arrayBuffer();
            }
            await new Promise((resolve, reject) => {
                const request = require('node:http').request(base + route, {
                    method: 'POST', headers: { ...headers, Host: 'evil.example' }
                }, response => {
                    response.resume();
                    response.once('end', () => {
                        try { assert.equal(response.statusCode, 403); resolve(); } catch (error) { reject(error); }
                    });
                });
                request.once('error', reject);
                request.end();
            });
            const stale = await fetch(base + route, { method: 'POST', headers: { ...headers, 'x-genai-instance': 'stale' } });
            assert.equal(stale.status, 409);
            await stale.arrayBuffer();
            const wrongMethod = await fetch(base + route, { headers });
            assert.equal(wrongMethod.status, 404);
            await wrongMethod.arrayBuffer();
        }
        assert.equal(harness.loginCalls.length, 0);
        assert.equal(harness.snapshot().listening, true);
        await harness.action('connect');
        const staleIntent = await fetch(base + '/internal/disconnect', {
            method: 'POST', headers: { ...headers, 'x-genai-control-revision': 'older-disconnect' }
        });
        assert.equal(staleIntent.status, 409);
        await staleIntent.arrayBuffer();
        assert.equal(harness.snapshot().connection, 'connected');
        await harness.action('disconnect');
        await harness.action('connect');
        await new Promise((resolve, reject) => {
            const request = require('node:http').request(base + '/internal/disconnect', {
                method: 'POST', headers, agent: false
            }, response => {
                response.resume();
                response.once('end', () => {
                    try { assert.equal(response.statusCode, 409); resolve(); } catch (error) { reject(error); }
                });
            });
            request.once('error', reject);
            request.end();
        });
        assert.equal(harness.snapshot().connection, 'connected');
    } finally { harness.dispose(); }
    let mode = 'large';
    const server = require('node:http').createServer((request, response) => {
        assert.equal(request.headers.authorization, 'Bearer local-browser-session');
        assert.equal(request.url, '/internal/status');
        if (mode === 'large') response.end('x'.repeat(256 * 1024 + 1));
        else if (mode === 'invalid') response.end('invalid json');
        else if (mode === 'redirect') { response.writeHead(302, { location: 'https://example.com' }); response.end(); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const clientPort = server.address().port;
    try {
        await assert.rejects(requestSharedState(clientPort, 'status'), /too large/);
        mode = 'invalid';
        await assert.rejects(requestSharedState(clientPort, 'status'), { name: 'SyntaxError' });
        mode = 'redirect';
        await assert.rejects(requestSharedState(clientPort, 'status'), { code: 'SHARED_CONTROL_FAILED', status: 302 });
        mode = 'silent';
        const controller = new AbortController();
        const waiting = requestSharedState(clientPort, 'status', { signal: controller.signal });
        controller.abort();
        await assert.rejects(waiting, { name: 'AbortError' });
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('multiple hidden windows elect one replacement and an invalid saved session never repeats MFA', { timeout: 10000 }, async context => {
    const group = await sharedWindows(context);
    const initial = group.create();
    await initial.ready;
    await initial.action('connect');
    const options = { login: () => assert.fail('takeover must never repeat MFA') };
    const first = group.create(options);
    const second = group.create(options);
    await Promise.all([first.ready, second.ready]);
    initial.dispose();
    await nextTurn();
    await Promise.all([first.poll(), second.poll()]);
    assert.equal([first, second].filter(window => window.snapshot().listening && !window.snapshot().shared).length, 1);
    const owner = [first, second].find(window => window.snapshot().listening && !window.snapshot().shared);
    const peer = owner === first ? second : first;
    assert.equal(owner.snapshot().connection, 'connected');
    await peer.poll();
    assert.equal(peer.snapshot().connection, 'connected');
    owner.dispose();
    await nextTurn();
    await peer.poll();
    assert.equal(peer.snapshot().connection, 'connected', JSON.stringify({ control: await group.control.read(),
        owner: owner.traces, peer: peer.traces }));
    assert.equal(peer.snapshot().shared, false);
    assert.equal(peer.loginCalls.length, 0);
    const replacement = group.create({ ...options, valid: async () => false });
    await replacement.ready;
    peer.dispose();
    await nextTurn();
    await replacement.poll();
    assert.equal(replacement.snapshot().keepalive.state, 'needs-login');
    assert.equal(await group.modelsStatus(), 401);
    assert.equal(replacement.loginCalls.length, 0);
    await replacement.action('disconnect');
});

test('handover transport failures keep retrying only the saved session without starting MFA', { timeout: 10000 }, async context => {
    const group = await sharedWindows(context);
    const first = group.create();
    await first.ready;
    await first.action('connect');
    let now = Date.now(), checks = 0;
    const harness = group.create({ now: () => now,
        valid: async () => {
            if (++checks === 1) throw Object.assign(new Error('fixture network failure'), { code: 'ECONNRESET' });
            return true;
        }, login: () => assert.fail('a temporary takeover outage must not start MFA') });
    await harness.ready;
    first.dispose();
    await nextTurn();
    await harness.poll();
    assert.equal(harness.snapshot().keepalive.state, 'error');
    now += 300001;
    assert.equal(await group.chatStatus(), 200);
    assert.equal(checks, 2);
    assert.equal(harness.loginCalls.length, 0);
    assert.equal(harness.snapshot().connection, 'connected');
    await harness.action('disconnect');
});

test('a window closing during authentication cannot make another window repeat MFA', { timeout: 10000 }, async context => {
    const group = await sharedWindows(context);
    let started;
    const loginStarted = new Promise(resolve => { started = resolve; });
    const first = group.create({ login: async (session, account, signal) => {
        started();
        await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    } });
    await first.ready;
    const connecting = first.action('connect');
    await loginStarted;
    first.dispose();
    await connecting;
    const second = group.create({ login: () => assert.fail('incomplete MFA must remain explicit') });
    await second.ready;
    assert.equal(await group.modelsStatus(), 401);
    assert.equal(second.loginCalls.length, 0);
    await second.action('disconnect');
});

test('an existing observer takes over interrupted authentication without repeating MFA', { timeout: 10000 }, async context => {
    const group = await sharedWindows(context);
    const started = Promise.withResolvers();
    const first = group.create({ login: async (_session, _account, signal) => {
        started.resolve();
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    } });
    await first.ready;
    const peer = group.create();
    await peer.ready;
    // The peer has read standby when the old owner starts login and exits before answering its probe.
    const shared = require(sharedControlModule);
    const requestState = shared.requestSharedState;
    context.mock.method(shared, 'requestSharedState', async (...args) => {
        const connecting = first.action('connect');
        await started.promise;
        first.dispose();
        await connecting;
        return requestState(...args);
    }, { times: 1 });
    await peer.poll();
    assert.equal(peer.snapshot().listening, true);
    assert.equal(peer.snapshot().keepalive.state, 'needs-login');
    assert.equal(await group.chatStatus(), 401);
    assert.equal(peer.loginCalls.length, 0);
    await peer.action('connect');
    await group.waitReady();
    assert.equal(await group.chatStatus(), 200);
    assert.equal(peer.loginCalls.length, 1);
});

test('disconnect immediately cancels an in-progress saved-session handover', { timeout: 5000 }, async context => {
    const group = await sharedWindows(context);
    const first = group.create();
    await first.ready;
    await first.action('connect');
    let started, checkingSignal, deadline;
    const checking = new Promise(resolve => { started = resolve; });
    const harness = group.create({ valid: async signal => {
            checkingSignal = signal;
            started();
            await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        }, login: () => assert.fail('handover cancellation must not start MFA') });
    let disconnecting;
    let takingOver;
    try {
        await harness.ready;
        first.dispose();
        await nextTurn();
        takingOver = harness.poll();
        await checking;
        disconnecting = harness.action('disconnect');
        await Promise.race([disconnecting, new Promise((resolve, reject) => {
            deadline = setTimeout(() => reject(new Error('disconnect waited for session verification')), 1000);
        })]);
        await harness.ready;
        assert.equal(checkingSignal.aborted, true);
        assert.equal(harness.snapshot().listening, true);
        assert.equal(harness.snapshot().active, false);
        assert.equal((await group.control.read()).mode, 'disconnected');
    } finally {
        clearTimeout(deadline);
        harness.dispose();
        await harness.ready;
        await takingOver;
        await disconnecting;
    }
});

test('real HTTP bridge handles 64 queued streams within configured admission limits', { timeout: 10000 }, async () => {
    const { Agent, fetch: request } = require('undici');
    const probe = require('node:http').createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    const agent = new Agent({ connections: 64 });
    let active = 0, peak = 0;
    const harness = connectionHarness({ realHttp: true, port, deferDashboard: true,
        limits: { maxConcurrentRequests: 4, maxQueuedRequests: 64 }, request: async () => {
            active++; peak = Math.max(peak, active);
            let timer;
            return new Response(new ReadableStream({ start(controller) {
                timer = setTimeout(() => {
                    active--;
                    controller.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"fixture"}}]}\n\ndata: {"usage":{"prompt_tokens":100,"completion_tokens":2}}\n\ndata: [DONE]\n\n'));
                    controller.close();
                }, 5);
            }, cancel() { clearTimeout(timer); active--; } }), { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'load-fixture' } });
        } });
    try {
        await harness.ready;
        await Promise.all(Array.from({ length: 64 }, async () => {
            const response = await request(`http://127.0.0.1:${port}/v1/chat/completions`, { dispatcher: agent, method: 'POST',
                headers: { Authorization: 'Bearer local-browser-session', 'content-type': 'application/json' },
                body: '{"model":"DeepSeek-V4.1-Flash-1017","stream":true,"messages":[]}' });
            assert.equal(response.status, 200, harness.traces.slice(-12).join('\n'));
            assert.equal(response.headers.get('x-request-id'), 'load-fixture');
            assert.ok((await response.text()).endsWith('data: [DONE]\n\n'));
        }));
        await nextTurn();
        assert.ok(peak <= 4);
        assert.ok(peak > 1);
        assert.equal(harness.loginCalls.length, 1);
        const state = harness.snapshot();
        assert.equal(state.requests, 64);
        assert.equal(state.tokensIn, 6400);
        assert.equal(state.tokensOut, 128);
        assert.equal(state.bridge.active, 0);
        assert.equal(state.bridge.queued, 0);
        assert.equal(state.bridge.reservedBytes, 0);
    } finally { harness.dispose(); await agent.destroy(); }
});

test('explicit disconnect rearms the idle listener for the next chat without background login', async () => {
    const harness = connectionHarness();
    try {
        await harness.ready;
        await harness.action('disconnect');
        assert.equal(harness.snapshot().listening, true);
        assert.equal(harness.servers[0].listening, true);
        assert.equal(harness.loginCalls.length, 0);
        await harness.poll();
        assert.equal(harness.loginCalls.length, 0);
        const exchange = chatExchange();
        const finished = new Promise(resolve => exchange.response.once('finish', resolve));
        harness.servers.at(-1).handle(exchange.request, exchange.response);
        await finished;
        assert.equal(exchange.response.status, 200);
        assert.equal(harness.loginCalls.length, 1);
        assert.equal(harness.snapshot().listening, true);
        assert.equal(harness.snapshot().connection, 'connected');
        assert.equal(harness.servers.length, 1);
    } finally { harness.dispose(); }
});

test('slow or failed session storage does not block successful upstream forwarding', { timeout: 3000 }, async () => {
    for (const failure of [false, true]) {
        let release;
        const harness = connectionHarness({ store: async () => {
            if (failure) throw new Error('storage unavailable');
            await new Promise(resolve => { release = resolve; });
        } });
        try {
            await harness.action('connect');
            const { request, response, chunks } = chatExchange();
            const finished = new Promise((resolve, reject) => { response.once('finish', resolve); response.once('error', reject); });
            harness.servers.at(-1).handle(request, response);
            await finished; await nextTurn();
            assert.equal(response.status, 200);
            assert.equal(Buffer.concat(chunks).toString(), 'data: [DONE]\n\n');
            assert.match(harness.snapshot().status, /^Connected/);
            if (failure) assert.equal(harness.snapshot().sessionPersistence, 'error');
        } finally { release?.(); harness.dispose(); }
    }
});

test('image generation responses convert platform files into inline OpenAI image data', async () => {
    const requested = [];
    const harness = connectionHarness({ request: async url => {
        requested.push(url);
        if (url.endsWith('/api/v1/images/generations')) {
            return new Response(JSON.stringify([{ id: 'file-1', url: '/api/v1/files/file-1/content', name: 'generated-image.png', content_type: 'image/png' }]),
                { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(pngImage, { status: 200, headers: { 'content-type': 'image/png' } });
    } });
    try {
        await harness.action('connect');
        const { request, response, chunks } = chatExchange('/v1/images/generations', '{"model":"Qwen-Image-2.1","prompt":"a red apple"}');
        const finished = new Promise(resolve => response.once('finish', resolve));
        harness.servers.at(-1).handle(request, response);
        await finished;
        assert.equal(response.status, 200);
        const payload = JSON.parse(Buffer.concat(chunks).toString());
        assert.deepEqual(Buffer.from(payload.data[0].b64_json, 'base64'), pngImage);
        assert.ok(Number.isSafeInteger(payload.created));
        assert.deepEqual(requested, ['https://chat.genai.um.edu.mo/api/v1/images/generations', 'https://chat.genai.um.edu.mo/api/v1/files/file-1/content']);
    } finally { harness.dispose(); }
});

test('image generation failures are forwarded unchanged', async () => {
    const harness = connectionHarness({ request: async () => new Response(JSON.stringify({ detail: 'Access prohibited' }),
        { status: 403, headers: { 'content-type': 'application/json' } }) });
    try {
        await harness.action('connect');
        const { request, response, chunks } = chatExchange('/v1/images/generations', '{"prompt":"a red apple"}');
        const finished = new Promise(resolve => response.once('finish', resolve));
        harness.servers.at(-1).handle(request, response);
        await finished;
        assert.equal(response.status, 403);
        assert.equal(Buffer.concat(chunks).toString(), '{"detail":"Access prohibited"}');
    } finally { harness.dispose(); }
});

test('cross-origin image file references are refused', async () => {
    const requested = [];
    const harness = connectionHarness({ request: async url => {
        requested.push(url);
        return new Response(JSON.stringify([{ id: 'file-1', url: 'https://evil.example/steal', name: 'x.png', content_type: 'image/png' }]),
            { status: 200, headers: { 'content-type': 'application/json' } });
    } });
    try {
        await harness.action('connect');
        const { request, response } = chatExchange('/v1/images/generations', '{"prompt":"a red apple"}');
        const finished = new Promise(resolve => response.once('finish', resolve));
        harness.servers.at(-1).handle(request, response);
        await finished;
        assert.equal(response.status, 502);
        assert.deepEqual(requested, ['https://chat.genai.um.edu.mo/api/v1/images/generations']);
    } finally { harness.dispose(); }
});

test('image chat model turns the last user message into a generated image reply', async () => {
    const requested = [];
    const harness = connectionHarness({ request: async (url, settings) => {
        requested.push(url);
        if (url.endsWith('/api/v1/images/generations')) {
            assert.equal(JSON.parse(settings.body.toString()).prompt, 'a red apple');
            return new Response(JSON.stringify([{ id: 'file-1', url: '/api/v1/files/file-1/content', name: 'generated-image.png', content_type: 'image/png' }]),
                { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(pngImage, { status: 200, headers: { 'content-type': 'image/png' } });
    } });
    try {
        await harness.action('connect');
        const payload = { model: 'qwen-image-2.1', messages: [{ role: 'system', content: 'ignored' }, { role: 'user', content: 'a red apple' }] };
        const { request, response, chunks } = chatExchange('/v1/chat/completions', JSON.stringify(payload));
        const finished = new Promise(resolve => response.once('finish', resolve));
        harness.servers.at(-1).handle(request, response);
        await finished;
        assert.equal(response.status, 200);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        assert.equal(body.choices[0].message.role, 'assistant');
        assert.ok(body.choices[0].message.content.startsWith('![Qwen-Image](data:image/png;base64,'));
        assert.ok(body.choices[0].message.content.includes(pngImage.toString('base64')));
        assert.equal(body.choices[0].finish_reason, 'stop');
        assert.equal(body.usage, null);
        assert.equal(harness.snapshot().requests, 1);
        assert.equal(harness.snapshot().usageMissing, 1);
        assert.equal(harness.snapshot().usageReports, 0);
        assert.equal(harness.snapshot().tokensIn, 0);
        assert.equal(harness.snapshot().tokensOut, 0);
        assert.deepEqual(requested, ['https://chat.genai.um.edu.mo/api/v1/images/generations', 'https://chat.genai.um.edu.mo/api/v1/files/file-1/content']);
    } finally { harness.dispose(); }
});

test('image chat model streams the generated image as chat completion chunks', async () => {
    const harness = connectionHarness({ request: async url => url.endsWith('/api/v1/images/generations')
        ? new Response(JSON.stringify([{ id: 'file-1', url: '/api/v1/files/file-1/content', name: 'x.png', content_type: 'image/png' }]), { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response(pngImage, { status: 200, headers: { 'content-type': 'image/png' } }) });
    try {
        await harness.action('connect');
        const payload = { model: 'Qwen-Image-2.1', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'a red apple' }] };
        const { request, response, chunks } = chatExchange('/v1/chat/completions', JSON.stringify(payload));
        const finished = new Promise(resolve => response.once('finish', resolve));
        harness.servers.at(-1).handle(request, response);
        await finished;
        await nextTurn();
        assert.equal(response.status, 200);
        const text = Buffer.concat(chunks).toString();
        assert.ok(text.endsWith('data: [DONE]\n\n'));
        const events = text.split('\n\n').filter(Boolean).map(block => block.replace(/^data: /, '')).filter(data => data !== '[DONE]').map(data => JSON.parse(data));
        const streamed = events.filter(event => event.choices?.[0]?.delta?.content).map(event => event.choices[0].delta.content).join('');
        assert.ok(streamed.startsWith('![Qwen-Image](data:image/png;base64,'));
        assert.ok(streamed.includes(pngImage.toString('base64')));
        assert.equal(events.at(-2).choices[0].finish_reason, 'stop');
        assert.equal(events.at(-1).usage, null);
        assert.equal(harness.snapshot().usageReports, 0);
        assert.equal(harness.snapshot().usageMissing, 1);
    } finally { harness.dispose(); }
});

test('image chat model requires a text prompt and forwards upstream failures', async () => {
    const requested = [];
    const harness = connectionHarness({ request: async url => {
        requested.push(url);
        return new Response(JSON.stringify({ detail: 'Access prohibited' }),
            { status: 403, headers: { 'content-type': 'application/json' } });
    } });
    try {
        await harness.action('connect');
        for (const content of ['  ', [], [{ type: 'text', text: '  ' }], [{ type: 'image_url', image_url: { url: 'data:image/png;base64,UE5H' } }], null]) {
            const empty = chatExchange('/v1/chat/completions', JSON.stringify({ model: 'qwen-image', messages: [
                { role: 'user', content: 'an obsolete prompt' }, { role: 'user', content }
            ] }));
            const emptyDone = new Promise(resolve => empty.response.once('finish', resolve));
            harness.servers.at(-1).handle(empty.request, empty.response);
            await emptyDone;
            assert.equal(empty.response.status, 400);
        }
        assert.equal(requested.length, 0);
        const failure = chatExchange('/v1/chat/completions', JSON.stringify({ model: 'qwen-image', messages: [{ role: 'user', content: 'a red castle' }] }));
        const failureDone = new Promise(resolve => failure.response.once('finish', resolve));
        harness.servers.at(-1).handle(failure.request, failure.response);
        await failureDone;
        assert.equal(failure.response.status, 403);
        assert.equal(Buffer.concat(failure.chunks).toString(), '{"detail":"Access prohibited"}');
    } finally { harness.dispose(); }
});

test('image chat preserves text parts and image options and returns multiple detected image formats', async () => {
    const images = [Buffer.from([0xff, 0xd8, 0xff, 0xd9]), Buffer.from('RIFF0000WEBP'), Buffer.from('GIF89a')];
    const harness = connectionHarness({ request: async (url, settings) => {
        if (url.endsWith('/api/v1/images/generations')) {
            assert.deepEqual(JSON.parse(settings.body.toString()), { prompt: 'a red apple\non a blue table', n: 3, size: '1024x768' });
            return Response.json(images.map((image, index) => ({ url: `/api/v1/files/${index}/content` })));
        }
        return new Response(images[Number(url.split('/').at(-2))], { headers: { 'content-type': 'application/octet-stream' } });
    } });
    try {
        await harness.action('connect');
        const payload = { model: 'Qwen-Image-2.1', n: 3, size: '1024x768', tools: [{ type: 'function' }], messages: [
            { role: 'system', content: 'not a prompt' }, { role: 'user', content: 'obsolete' },
            { role: 'user', content: [{ type: 'text', text: 'a red apple' }, { type: 'text', text: 'on a blue table' }] },
            { role: 'assistant', content: 'also not a prompt' }
        ] };
        const { request, response, chunks } = chatExchange('/v1/chat/completions', JSON.stringify(payload));
        const finished = new Promise(resolve => response.once('finish', resolve));
        harness.servers.at(-1).handle(request, response);
        await finished;
        assert.equal(response.status, 200);
        const content = JSON.parse(Buffer.concat(chunks).toString()).choices[0].message.content;
        for (const mime of ['image/jpeg', 'image/webp', 'image/gif']) assert.ok(content.includes(`data:${mime};base64,`));
        for (const image of images) assert.ok(content.includes(image.toString('base64')));
    } finally { harness.dispose(); }
});

test('image chat retries one generation request after an unauthorized response', async () => {
    let attempts = 0;
    const harness = connectionHarness({ request: async url => {
        if (url.endsWith('/api/v1/images/generations')) {
            if (++attempts === 1) return new Response('expired', { status: 401 });
            return Response.json([{ url: '/api/v1/files/file-1/content' }]);
        }
        return new Response(pngImage);
    } });
    try {
        await harness.action('connect');
        const { request, response } = chatExchange('/v1/chat/completions', '{"model":"qwen-image-2.1","messages":[{"role":"user","content":"a red apple"}]}');
        const finished = new Promise(resolve => response.once('finish', resolve));
        harness.servers.at(-1).handle(request, response);
        await finished;
        assert.equal(response.status, 200);
        assert.equal(attempts, 2);
        assert.equal(harness.loginCalls.length, 2);
        assert.equal(harness.snapshot().requests, 1);
    } finally { harness.dispose(); }
});

test('image conversion rejects malformed references, excess files and non-image downloads', async () => {
    for (const scenario of [
        { payload: [] }, { payload: { detail: 'not an image result' } }, { payload: [null] }, { payload: [{ url: '' }] },
        { payload: [{ url: '/api/v1/auths/' }] }, { payload: [{ url: 'https://user:password@chat.genai.um.edu.mo/api/v1/files/file-1/content' }] },
        { payload: Array.from({ length: 7 }, () => ({ url: '/api/v1/files/file-1/content' })) },
        { payload: [{ url: '/api/v1/files/file-1/content' }], download: '<html>Login required</html>', downloads: 1 }
    ]) {
        let downloads = 0;
        const harness = connectionHarness({ request: async url => {
            if (url.endsWith('/api/v1/images/generations')) return Response.json(scenario.payload);
            downloads++;
            return new Response(scenario.download, { headers: { 'content-type': 'image/png' } });
        } });
        try {
            await harness.action('connect');
            const { request, response } = chatExchange('/v1/images/generations', '{"prompt":"a red apple"}');
            const finished = new Promise(resolve => response.once('finish', resolve));
            harness.servers.at(-1).handle(request, response);
            await finished;
            assert.equal(response.status, 502);
            assert.equal(downloads, scenario.downloads || 0);
        } finally { harness.dispose(); }
    }
});

test('image download limits apply to declared and streamed bytes and cancel oversized bodies', async () => {
    for (const declared of [true, false]) {
        let cancelled = false;
        const harness = connectionHarness({ request: async url => {
            if (url.endsWith('/api/v1/images/generations')) return Response.json([{ url: '/api/v1/files/file-1/content' }]);
            return new Response(new ReadableStream({
                start(controller) { if (!declared) controller.enqueue(Buffer.alloc(20 * 1024 * 1024 + 1)); },
                cancel() { cancelled = true; }
            }), { headers: declared ? { 'content-length': String(20 * 1024 * 1024 + 1) } : {} });
        } });
        try {
            await harness.action('connect');
            const { request, response } = chatExchange('/v1/images/generations', '{"prompt":"a red apple"}');
            const finished = new Promise(resolve => response.once('finish', resolve));
            harness.servers.at(-1).handle(request, response);
            await finished;
            assert.equal(response.status, 502);
            assert.equal(cancelled, true);
        } finally { harness.dispose(); }
    }
});

test('client disconnect cancels image download without disconnecting the shared session', async () => {
    let beginDownload, downloadSignal, cancelled = false;
    const downloading = new Promise(resolve => { beginDownload = resolve; });
    const harness = connectionHarness({ request: async (url, settings) => {
        if (url.endsWith('/api/v1/images/generations')) return Response.json([{ url: '/api/v1/files/file-1/content' }]);
        downloadSignal = settings.signal;
        return new Response(new ReadableStream({
            pull(controller) { controller.enqueue(pngImage); beginDownload(); return new Promise(() => {}); },
            cancel() { cancelled = true; }
        }));
    } });
    try {
        await harness.action('connect');
        const { request, response } = chatExchange('/v1/chat/completions', '{"model":"qwen-image-2.1","messages":[{"role":"user","content":"a red apple"}]}');
        harness.servers.at(-1).handle(request, response);
        await downloading;
        response.destroy();
        await nextTurn();
        assert.equal(downloadSignal.aborted, true);
        assert.equal(cancelled, true);
        assert.equal(harness.snapshot().connection, 'connected');
    } finally { harness.dispose(); }
});

test('late authentication cannot mark a replacement connection as connected', async () => {
    const completions = [];
    const harness = connectionHarness({ login: () => new Promise(resolve => completions.push(resolve)) });
    try {
        const first = harness.action('connect'); await nextTurn();
        await harness.action('disconnect');
        const replacement = harness.action('connect'); await nextTurn();
        completions.shift()(); await first;
        assert.equal(harness.snapshot().status, 'Authenticating');
        assert.equal(harness.snapshot().connectedAt, null);
        completions.shift()(); await replacement;
        assert.match(harness.snapshot().status, /^Connected/);
        assert.equal(harness.loginCalls[0][5], false);
    } finally { harness.dispose(); }
});

test('client cancellation during MFA releases request waiting without stopping shared login', async () => {
    let finishLogin;
    const harness = connectionHarness({ login: () => new Promise(resolve => { finishLogin = resolve; }) });
    try {
        const connecting = harness.action('connect'); await nextTurn();
        const { request, response } = chatExchange();
        harness.servers.at(-1).handle(request, response);
        await nextTurn();
        assert.equal(response.listenerCount('close'), 1);
        response.destroy(); await nextTurn();
        assert.equal(response.listenerCount('close'), 0);
        assert.equal(request.destroyed, true);
        assert.equal(harness.loginCalls[0][2].aborted, false);
        finishLogin(); await connecting;
        assert.match(harness.snapshot().status, /^Connected/);
    } finally { harness.dispose(); }
});

test('idle standby stops loopback probes after 30 minutes while two hours of traffic keep checks bounded', async context => {
    const { once } = require('node:events');
    const transport = require(process.env.GENAI_UPSTREAM_MODULE || '../upstream');
    const { Session } = require(process.env.GENAI_AUTH_MODULE || '../auth');
    let requests = 0;
    const server = require('node:http').createServer((request, response) => {
        assert.equal(request.method, 'GET');
        assert.equal(request.url, '/api/v1/auths/');
        requests++;
        response.writeHead(200, { 'content-type': 'application/json' }); response.end('{}');
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    context.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    const upstream = { Agent: transport.Agent, fetch: (url, options) =>
        transport.fetch(`http://127.0.0.1:${server.address().port}${url.pathname}`, options) };
    for (const busy of [false, true]) {
        let now = 0;
        const checking = new Session();
        const before = requests;
        const harness = connectionHarness({ now: () => now, upstream, valid: (signal, fetch) => checking.valid(signal, fetch) });
        try {
            await harness.ready;
            assert.equal(harness.timers.length, 0);
            await harness.action('connect');
            for (now = 60000; now <= 7200000; now += 60000) {
                if (busy) {
                    const { request, response } = chatExchange();
                    const finished = once(response, 'finish');
                    harness.servers[0].handle(request, response); await finished;
                }
                if (harness.snapshot().keepalive.nextCheckAt <= now) await harness.timers.at(-1).callback();
                await harness.poll();
            }
            assert.equal(requests - before, busy ? 24 : 14);
            assert.equal(harness.snapshot().connection, busy ? 'connected' : 'disconnected');
            assert.equal(harness.snapshot().listening, true);
            assert.equal(harness.loginCalls.length, 1);
        } finally { harness.dispose(); }
    }
});

test('idle standby follows the last client request across windows and the next chat reconnects once', { timeout: 10000 }, async context => {
    let now = Date.now(), forwarded = 0;
    const group = await sharedWindows(context);
    const owner = group.create({ now: () => now, request: async () => { forwarded++; return Response.json({}); } });
    await owner.ready;
    await owner.action('connect');
    await group.waitReady();
    const peer = group.create({ now: () => now });
    await peer.ready;
    now += 29 * 60000;
    assert.equal(await group.modelsStatus(), 200);
    assert.equal(forwarded, 1);
    now += 30 * 60000 - 1;
    await peer.poll();
    await owner.poll();
    assert.equal(owner.snapshot().connection, 'connected');
    const oldCheck = owner.timers.at(-1);
    now++;
    await owner.poll();
    assert.equal(owner.snapshot().active, false);
    assert.equal(owner.snapshot().listening, true);
    assert.equal(owner.snapshot().keepalive.state, 'idle');
    assert.equal(oldCheck.cancelled, true);
    assert.equal((await group.control.read()).mode, 'standby');
    assert.equal(await group.modelsStatus(), 200);
    assert.equal(forwarded, 1);
    // A peer that still remembers the active session must not resume it on takeover.
    owner.dispose();
    await nextTurn();
    await peer.poll();
    assert.equal(peer.snapshot().listening, true);
    assert.equal(peer.snapshot().active, false);
    assert.equal(peer.loginCalls.length, 0);
    assert.deepEqual(await Promise.all([group.chatStatus(), group.chatStatus()]), [200, 200]);
    assert.equal(peer.loginCalls.length, 1);
    await group.waitReady();
});

test('idle standby keeps the original deadline when another window takes over', { timeout: 10000 }, async context => {
    let now = Date.now();
    const group = await sharedWindows(context);
    const first = group.create({ now: () => now });
    await first.ready;
    await first.action('connect');
    await group.waitReady();
    const peer = group.create({ now: () => now });
    await peer.ready;
    now += 29 * 60000;
    await peer.poll();
    first.dispose();
    await nextTurn();
    await peer.poll();
    assert.equal(peer.snapshot().connection, 'connected');
    assert.equal(peer.loginCalls.length, 0);
    now += 60000;
    await peer.poll();
    assert.equal(peer.snapshot().connection, 'disconnected');
    assert.equal((await group.control.read()).mode, 'standby');
});

test('idle standby aborts a delayed probe and ignores its late rejection after reconnect', async () => {
    let now = 0, probeSignal;
    const probe = Promise.withResolvers();
    const harness = connectionHarness({ now: () => now, valid: signal => { probeSignal = signal; return probe.promise; } });
    try {
        await harness.action('connect');
        now = 1800000 - 1;
        const checking = harness.timers.at(-1).callback();
        now++;
        await harness.poll();
        assert.equal(probeSignal.aborted, true);
        assert.equal(harness.snapshot().active, false);
        const next = beginRecoveryChat(harness);
        await next.finished;
        probe.resolve(false);
        await checking;
        assert.equal(next.response.status, 200);
        assert.equal(harness.loginCalls.length, 2);
        assert.equal(harness.snapshot().keepalive.state, 'healthy');
        assert.equal(harness.timers.filter(timer => !timer.cancelled).length, 1);
    } finally { harness.dispose(); }
});

test('idle standby ends background login retries without extending the deadline', async () => {
    let now = 0;
    const harness = connectionHarness({ now: () => now, login: async () => {
        throw Object.assign(new Error('offline'), { code: 'ENOTFOUND' });
    } });
    try {
        await harness.ready;
        await beginRecoveryChat(harness).finished;
        now = 29 * 60000;
        await harness.timers.at(-1).callback();
        assert.equal(harness.loginCalls.length, 2);
        now += 60000;
        await harness.timers.at(-1).callback();
        assert.equal(harness.loginCalls.length, 2);
        assert.equal(harness.snapshot().connection, 'disconnected');
        assert.equal(harness.snapshot().listening, true);
    } finally { harness.dispose(); }
});

test('idle standby stops saved-session retries without rearming an incomplete MFA flow', async () => {
    let now = 0;
    const saved = new Map([['credentials', '{}'], ['session', '{"cookies":[]}']]);
    const harness = connectionHarness({ saved, now: () => now, login: async () => { throw mfaTimeout(); } });
    try {
        await harness.action('connect');
        const retry = harness.timers.at(-1);
        assert.ok(harness.snapshot().keepalive.nextCheckAt);
        now = 1800000;
        await harness.poll();
        assert.equal(retry.cancelled, true);
        assert.equal(harness.snapshot().active, false);
        assert.equal(harness.snapshot().keepalive.reason, 'mfa-timeout');
        const next = beginRecoveryChat(harness);
        await next.finished;
        assert.equal(next.response.status, 401);
        assert.equal(harness.loginCalls.length, 1);
    } finally { harness.dispose(); }
});

test('idle standby cannot turn pending browser verification into a second credential submission', async () => {
    let now = 0;
    const harness = connectionHarness({ now: () => now, login: async (...args) => {
        const error = Object.assign(new Error('verification unavailable'), { code: 'SESSION_UNAVAILABLE', status: 503, retryAuthentication: false });
        args.at(-1).onVerificationDeferred(error);
        throw error;
    } });
    try {
        await harness.action('connect');
        assert.equal(harness.snapshot().keepalive.reason, 'auth-retry-probe');
        now = 1800000;
        await harness.poll();
        const chat = beginRecoveryChat(harness);
        await chat.finished;
        assert.equal(chat.response.status, 401);
        assert.equal(harness.loginCalls.length, 1);
        assert.equal(harness.snapshot().keepalive.state, 'needs-login');
    } finally { harness.dispose(); }
});

test('idle standby waits for streaming and queued requests, then counts from final settlement', async () => {
    let now = 0, stream, calls = 0;
    const harness = connectionHarness({ now: () => now, limits: { maxConcurrentRequests: 1 }, request: async () => {
        calls++;
        return new Response(new ReadableStream({ start(controller) { stream = controller; } }),
            { headers: { 'content-type': 'text/event-stream' } });
    } });
    try {
        await harness.ready;
        await harness.action('connect');
        now += 29 * 60000;
        const first = beginRecoveryChat(harness);
        const second = beginRecoveryChat(harness);
        await nextTurn();
        assert.equal(harness.snapshot().bridge.queued, 1);
        now += 35 * 60000;
        await harness.poll();
        assert.equal(harness.snapshot().active, true);
        stream.close();
        await first.finished;
        await nextTurn();
        assert.equal(calls, 2);
        now += 31 * 60000;
        await harness.poll();
        assert.equal(harness.snapshot().active, true);
        stream.close();
        await second.finished;
        await nextTurn();
        now += 30 * 60000 - 1;
        await harness.poll();
        assert.equal(harness.snapshot().active, true);
        now++;
        await harness.poll();
        assert.equal(harness.snapshot().connection, 'disconnected');
        assert.equal(harness.snapshot().history.requests, 2);
        assert.equal(harness.snapshot().requests, 0);
    } finally { harness.dispose(); }
});

test('a background keepalive leaves the dashboard unchanged until it has a health result', async () => {
    let now = 100000, settle;
    const harness = connectionHarness({ dashboardVisible: true, now: () => now,
        valid: () => new Promise((resolve, reject) => { settle = { resolve, reject }; }) });
    try {
        await harness.action('connect');
        await nextTurn();
        const connectedAt = harness.snapshot().connectedAt;
        for (const success of [false, true]) {
            const before = harness.snapshot().keepalive;
            const messagesBeforeProbe = harness.messages.length;
            now = before.nextCheckAt;
            const checking = harness.timers.at(-1).callback();
            await nextTurn();
            assert.deepEqual(harness.snapshot().keepalive, before);
            assert.equal(harness.messages.length, messagesBeforeProbe);
            if (success) settle.resolve(true);
            else settle.reject(Object.assign(new Error('503'), { code: 'SESSION_UNAVAILABLE', status: 503 }));
            await checking;
            assert.equal(harness.messages.at(-1).keepalive.state, success ? 'healthy' : 'error');
            assert.equal(harness.messages.at(-1).keepalive.lastCheckAt, now);
            assert.equal(harness.messages.at(-1).connection, 'connected');
            assert.equal(harness.snapshot().connectedAt, connectedAt);
        }
        assert.equal(harness.loginCalls.length, 1);
    } finally { settle?.resolve(true); harness.dispose(); }
});

test('routine keepalive failures back off without launching MFA or accepting early reconnect clicks', async () => {
    let now = 100000, probes = 0;
    const harness = connectionHarness({ now: () => now, valid: async () => {
        probes++;
        throw Object.assign(new Error('503'), { code: 'SESSION_UNAVAILABLE', status: 503 });
    } });
    try {
        await harness.action('connect');
        assert.equal(harness.timers.at(-1).milliseconds, 120000);
        for (const [index, delay] of [30000, 60000, 120000, 240000, 300000].entries()) {
            const timer = harness.timers.at(-1);
            now = harness.snapshot().keepalive.nextCheckAt;
            await timer.callback();
            assert.equal(harness.timers.at(-1).milliseconds, delay);
            now += delay - 1;
            await harness.action('connect');
            assert.equal(probes, index + 1);
        }
        assert.equal(harness.loginCalls.length, 1);
        assert.equal(harness.snapshot().keepalive.state, 'error');
    } finally { harness.dispose(); }
});

test('503 health check during successful chat traffic must not mark the session expired', async () => {
    const { Session } = require('../auth');
    const checking = new Session();
    checking.request = async () => new Response('{"detail":"Service Unavailable"}', {
        status: 503, headers: { 'content-type': 'application/json' }
    });
    const harness = connectionHarness({ valid: signal => checking.valid(signal) });
    try {
        await harness.action('connect');
        for (let attempt = 0; attempt < 2; attempt++) {
            const { request, response } = chatExchange();
            const finished = new Promise(resolve => response.once('finish', resolve));
            harness.servers.at(-1).handle(request, response);
            await finished;
            if (attempt === 0) await harness.timers.at(-1).callback();
        }
        assert.equal(harness.loginCalls.length, 1);
        assert.equal(harness.snapshot().connection, 'connected');
        assert.notEqual(harness.snapshot().keepalive.state, 'reauthenticating');
        assert.equal(harness.snapshot().requests, 2);
    } finally { harness.dispose(); }
});

test('a delayed unauthorized health result cannot override newer successful upstream traffic', async () => {
    let finishCheck;
    const harness = connectionHarness({ valid: () => new Promise(resolve => { finishCheck = resolve; }) });
    try {
        await harness.action('connect');
        const checking = harness.timers.at(-1).callback();
        const { request, response } = chatExchange();
        const finished = new Promise(resolve => response.once('finish', resolve));
        harness.servers.at(-1).handle(request, response); await finished;
        finishCheck(false); await checking;
        assert.equal(harness.loginCalls.length, 1);
        assert.equal(harness.snapshot().keepalive.state, 'healthy');
        assert.equal(harness.snapshot().connection, 'connected');
    } finally { harness.dispose(); }
});

test('keepalive honors server rate limits without starting another login', async () => {
    const harness = connectionHarness({ valid: async () => { throw Object.assign(new Error('rate limit'), { code: 'SESSION_UNAVAILABLE', status: 429, retryAfterMs: 180000 }); } });
    try {
        await harness.action('connect');
        await harness.timers.at(-1).callback();
        assert.equal(harness.loginCalls.length, 1);
        assert.ok(harness.timers.at(-1).milliseconds > 179000 && harness.timers.at(-1).milliseconds <= 180000);
    } finally { harness.dispose(); }
});

test('idle standby preserves a server cooldown without waking for another probe', async () => {
    let now = 0, probes = 0;
    const harness = connectionHarness({ now: () => now, valid: async () => {
        probes++;
        throw Object.assign(new Error('limited'), { status: 429, retryAfterMs: 3600000 });
    } });
    try {
        await harness.action('connect');
        now = 120000;
        await harness.timers.at(-1).callback();
        const retry = harness.timers.at(-1);
        now = 1800000;
        await harness.poll();
        assert.equal(retry.cancelled, true);
        assert.equal(harness.snapshot().connection, 'disconnected');
        const waiting = beginRecoveryChat(harness);
        await waiting.finished;
        assert.equal(waiting.response.status, 503);
        assert.equal(waiting.response.headers['retry-after'], '1920');
        now = 3720000;
        await retry.callback();
        assert.equal(probes, 1);
        const next = beginRecoveryChat(harness);
        await next.finished;
        assert.equal(next.response.status, 200);
        assert.equal(harness.loginCalls.length, 2);
    } finally { harness.dispose(); }
});

test('during an active request a server cooldown longer than a Node timer survives early wakes and manual recovery', async () => {
    let now = 100000, probes = 0;
    const pause = 31 * 86400000;
    const pending = Promise.withResolvers();
    const harness = connectionHarness({ now: () => now, request: () => pending.promise, valid: async () => {
        if (++probes === 1) throw Object.assign(new Error('limited'), { status: 429, retryAfterMs: pause });
        return true;
    } });
    try {
        await harness.action('connect');
        now = harness.snapshot().keepalive.nextCheckAt;
        await harness.timers.at(-1).callback();
        const deadline = now + pause;
        assert.equal(harness.snapshot().keepalive.nextCheckAt, deadline);
        const timer = harness.timers.at(-1);
        assert.equal(timer.milliseconds, 0x7fffffff);
        const chat = beginRecoveryChat(harness);
        await nextTurn();
        now += timer.milliseconds;
        await timer.callback();
        await harness.action('diagnose');
        await harness.action('connect');
        assert.equal(probes, 1);
        assert.equal(harness.loginCalls.length, 1);
        assert.equal(harness.timers.at(-1).milliseconds, deadline - now);
        now = deadline;
        await harness.timers.at(-1).callback();
        assert.equal(probes, 2);
        assert.equal(harness.snapshot().keepalive.state, 'healthy');
        pending.resolve(Response.json({}));
        await chat.finished;
    } finally { harness.dispose(); }
});

test('existing stream completion cannot hide genuine authentication expiry', async () => {
    let finishCheck, finishStream;
    const harness = connectionHarness({ valid: () => new Promise(resolve => { finishCheck = resolve; }),
        request: async () => new Response(new ReadableStream({ start(controller) {
            finishStream = () => { controller.enqueue(Buffer.from('data: [DONE]\n\n')); controller.close(); };
        } }), { headers: { 'content-type': 'text/event-stream' } }) });
    try {
        await harness.action('connect');
        const { request, response } = chatExchange();
        const finished = new Promise(resolve => response.once('finish', resolve));
        harness.servers.at(-1).handle(request, response); await nextTurn();
        const checking = harness.timers.at(-1).callback();
        finishStream(); await finished;
        finishCheck(false); await checking;
        assert.equal(harness.loginCalls.length, 2);
        assert.equal(harness.snapshot().keepalive.state, 'healthy');
    } finally { harness.dispose(); }
});

test('transient automatic reauthentication failure retries after the server deadline', async () => {
    let logins = 0, now = 100000;
    const harness = connectionHarness({ now: () => now, valid: async () => false, login: async () => {
        if (++logins === 2) throw Object.assign(new Error('gateway unavailable'), {
            code: 'SESSION_UNAVAILABLE', status: 503, retryAfterMs: 60000
        });
    } });
    try {
        await harness.action('connect');
        await harness.timers.at(-1).callback();
        assert.equal(harness.loginCalls.length, 2);
        assert.equal(harness.snapshot().keepalive.state, 'retrying');
        assert.equal(harness.timers.at(-1).milliseconds, 60000);
        await harness.action('connect');
        assert.equal(harness.loginCalls.length, 2);
        now += 60000;
        await harness.timers.at(-1).callback();
        assert.equal(harness.loginCalls.length, 3);
        assert.equal(harness.snapshot().keepalive.state, 'healthy');
        assert.equal(harness.snapshot().connection, 'connected');
    } finally { harness.dispose(); }
});

test('persistent gateway failures stop browser retries after a shared recovery attempt', async () => {
    let now = 100000, logins = 0, probes = 0;
    const harness = connectionHarness({ now: () => now, valid: async () => { probes++; return false; }, login: async () => {
        if (++logins > 1) throw Object.assign(new Error('gateway unavailable'), { code: 'SESSION_UNAVAILABLE', status: 503 });
    } });
    try {
        await harness.action('connect');
        for (let i = 0; i < 3; i++) {
            const timer = harness.timers.at(-1);
            now += timer.milliseconds;
            await timer.callback();
        }
        assert.equal(probes, 3);
        assert.equal(logins, 3);
        assert.equal(harness.snapshot().keepalive.state, 'needs-login');
        assert.equal(harness.snapshot().keepalive.nextCheckAt, null);
        assert.equal(harness.servers.length, 1);
    } finally { harness.dispose(); }
});

test('failed automatic reauthentication does not create repeated MFA attempts', async () => {
    let logins = 0;
    const harness = connectionHarness({ valid: async () => false, login: async () => {
        if (++logins > 1) throw Object.assign(new Error('MFA incomplete'), { name: 'TimeoutError' });
    } });
    try {
        await harness.action('connect');
        const timer = harness.timers.at(-1);
        await timer.callback(); await timer.callback();
        assert.equal(harness.loginCalls.length, 2);
        assert.equal(harness.snapshot().keepalive.state, 'needs-login');
        assert.equal(harness.snapshot().keepalive.nextCheckAt, null);
        assert.equal(harness.snapshot().active, true);
        const { request, response } = chatExchange();
        const finished = new Promise(resolve => response.once('finish', resolve));
        harness.servers.at(-1).handle(request, response); await finished;
        assert.equal(response.status, 401);
        assert.equal(harness.loginCalls.length, 2);
    } finally { harness.dispose(); }
});

test('gateway failures coalesce into an immediate probe and a bounded retry sequence', async () => {
    let now = 100000, available = false, probes = 0, requests = 0;
    const harness = connectionHarness({ now: () => now, valid: async () => {
        probes++;
        if (!available) throw Object.assign(new Error('unavailable'), { code: 'SESSION_UNAVAILABLE', status: 503 });
        return true;
    }, request: async () => {
        requests++;
        return available ? new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }) :
            new Response('Service Unavailable', { status: 503 });
    } });
    async function send() {
        const { request, response } = chatExchange();
        const finished = new Promise(resolve => response.once('finish', resolve));
        harness.servers[0].handle(request, response);
        await finished;
        return response.status;
    }
    try {
        await harness.action('connect');
        assert.equal(harness.timers.at(-1).milliseconds, 120000);
        assert.deepEqual(await Promise.all([send(), send(), send()]), [503, 503, 503]);
        assert.equal(harness.timers.at(-1).milliseconds, 0);
        assert.equal(harness.timers.filter(timer => !timer.cancelled).length, 1);
        for (const retry of [1000, 2000, 4000, 8000, 16000, 32000, 64000]) {
            const timer = harness.timers.at(-1);
            now += timer.milliseconds;
            await timer.callback();
            assert.equal(harness.timers.at(-1).milliseconds, retry);
        }
        assert.equal(probes, 7);
        assert.equal(requests, 3);
        assert.equal(harness.loginCalls.length, 1);
        available = true;
        const waiting = send();
        await nextTurn();
        assert.equal(requests, 3);
        const recovery = harness.timers.at(-1);
        now += recovery.milliseconds;
        await recovery.callback();
        assert.equal(await waiting, 200);
        assert.equal(harness.snapshot().keepalive.state, 'healthy');
        assert.equal(harness.timers.at(-1).milliseconds, 120000);
    } finally { harness.dispose(); }
});

test('manual recovery checks immediately and a valid session leaves model requests eligible', async () => {
    let probes = 0, requests = 0, now = 100000;
    const harness = connectionHarness({ now: () => now, valid: async () => { probes++; return true; }, request: async () => {
        requests++;
        return new Response('{}', { status: requests === 1 ? 503 : 200, headers: { 'content-type': 'application/json' } });
    } });
    try {
        await harness.action('connect');
        const first = chatExchange();
        const firstFinished = new Promise(resolve => first.response.once('finish', resolve));
        harness.servers[0].handle(first.request, first.response); await firstFinished;
        await harness.action('connect');
        assert.equal(probes, 1);
        assert.equal(harness.loginCalls.length, 1);
        assert.equal(harness.snapshot().keepalive.reason, 'upstream-session-valid');
        now += 2000;
        const second = chatExchange();
        const secondFinished = new Promise(resolve => second.response.once('finish', resolve));
        harness.servers[0].handle(second.request, second.response); await secondFinished;
        assert.equal(second.response.status, 200);
        assert.equal(harness.snapshot().keepalive.state, 'healthy');
        assert.equal(requests, 2);
    } finally { harness.dispose(); }
});

test('reconnect and model discovery reuse a recent probe during a provider outage', async () => {
    const start = 100000, probes = [];
    let now = start;
    const harness = connectionHarness({ now: () => now, valid: async () => { probes.push(now - start); return true; },
        request: async url => Response.json({}, { status: url.endsWith('/models') ? 200 : 503 }) });
    const send = async method => {
        const exchange = method === 'GET' ? chatExchange('/v1/models', '') : chatExchange();
        exchange.request.method = method;
        const done = new Promise(resolve => exchange.response.once('finish', resolve));
        harness.servers[0].handle(exchange.request, exchange.response);
        await done;
        assert.equal(exchange.response.status, method === 'GET' ? 200 : 503);
    };
    try {
        await harness.action('connect');
        await send('POST');
        for (let click = 0; click < 20; click++) await harness.action('connect');
        assert.deepEqual(probes, [0]);
        for (const elapsed of [10000, 20000, 30000, 90000]) {
            now = start + elapsed;
            await send('GET');
            await send('POST');
            assert.equal(harness.snapshot().keepalive.reason, 'upstream-session-valid');
            assert.equal(harness.snapshot().keepalive.nextCheckAt, now + 120000);
            await harness.action('connect');
        }
        assert.deepEqual(probes, [0]);
        now = start + 120000;
        await send('GET');
        await send('POST');
        await harness.action('connect');
        assert.deepEqual(probes, [0, 120000]);
        assert.equal(harness.loginCalls.length, 1);
    } finally { harness.dispose(); }
});

test('a generation rate limit postpones a due health probe and preserves the active stream', async () => {
    let now = 100000, probes = 0, stream;
    const harness = connectionHarness({ now: () => now, valid: async () => { probes++; return true; }, request: async (_url, { body }) =>
        JSON.parse(body).model === 'limited' ? Response.json({}, { status: 429, headers: { 'retry-after': '300' } }) :
            new Response(new ReadableStream({ start(controller) { stream = controller; } }), { headers: { 'content-type': 'text/event-stream' } }) });
    try {
        await harness.action('connect');
        const open = chatExchange();
        const finished = new Promise(resolve => open.response.once('finish', resolve));
        harness.servers[0].handle(open.request, open.response);
        await nextTurn();
        now += 119000;
        const limited = chatExchange('/v1/chat/completions', '{"model":"limited"}');
        const rejected = new Promise(resolve => limited.response.once('finish', resolve));
        harness.servers[0].handle(limited.request, limited.response);
        await rejected;
        assert.equal(limited.response.status, 429);
        const deadline = now + 300000;
        assert.equal(harness.snapshot().keepalive.nextCheckAt, deadline);
        now += 1000;
        await harness.timers.at(-1).callback();
        await harness.action('connect');
        assert.equal(probes, 0);
        stream.enqueue(Buffer.from('data: [DONE]\n\n'));
        stream.close(); await finished;
        assert.equal(Buffer.concat(open.chunks).toString(), 'data: [DONE]\n\n');
        assert.equal(harness.snapshot().keepalive.nextCheckAt, deadline);
        now = deadline;
        await harness.timers.at(-1).callback();
        assert.equal(probes, 1);
        assert.equal(harness.loginCalls.length, 1);
    } finally { harness.dispose(); }
});

test('gateway Retry-After only defers requests for the affected model', { timeout: 5000 }, async () => {
    let now = 100000, probes = 0, requests = 0;
    const wake = Promise.withResolvers(), waits = [];
    const harness = connectionHarness({ now: () => now, valid: async () => { probes++; return true; },
        waitDelay: ms => { waits.push(ms); return wake.promise; }, request: async () => {
            requests++;
            return new Response('{}', { status: requests === 1 ? 503 : 200,
                headers: { 'content-type': 'application/json', ...(requests === 1 ? { 'retry-after': '9', 'retry-after-ms': '15000' } : {}) } });
        }
    });
    try {
        await harness.action('connect');
        const first = beginRecoveryChat(harness); await first.finished;
        assert.equal(harness.timers.at(-1).milliseconds, 15000);
        assert.equal(first.response.headers['retry-after'], '15');
        assert.equal(first.response.headers['retry-after-ms'], '15000');
        await harness.action('connect');
        assert.equal(probes, 0);
        assert.equal(harness.loginCalls.length, 1);
        const same = beginRecoveryChat(harness);
        await nextTurn();
        assert.deepEqual(waits, [15000]);
        assert.equal(requests, 1);
        const other = beginRecoveryChat(harness, 'other'); await other.finished;
        assert.equal(other.response.status, 200);
        assert.equal(same.response.status, undefined);
        assert.equal(probes, 0);
        now += 15000; wake.resolve();
        await same.finished;
        assert.equal(same.response.status, 200);
        assert.equal(requests, 3);
    } finally { wake.resolve(); harness.dispose(); }
});

test('one unsent Retry survives the recorded 30s reset and waits for an existing gateway recovery probe', { timeout: 5000 }, async () => {
    let now = 100000, sends = 0, probes = 0, reachable = false;
    const delays = [], cooldown = Promise.withResolvers();
    const harness = connectionHarness({ now: () => now,
        waitDelay: ms => { delays.push(ms); return cooldown.promise; },
        valid: async () => {
            probes++;
            if (!reachable) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
            return false; // Just like the incident: the gateway recovers with a confirmed 401.
        },
        request: async () => {
            if (++sends <= 4) return new Response('no healthy upstream', { status: 503 });
            if (sends <= 6) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
            return Response.json({ recovered: true });
        }
    });
    try {
        await harness.action('connect');
        for (const [index, elapsed] of [0, 2035, 6120, 14170, 213272, 550644].entries()) {
            now = 100000 + elapsed;
            const failed = beginRecoveryChat(harness);
            await failed.finished;
            assert.equal(failed.response.headers['retry-after'], String([2, 4, 8, 16, 30, 30][index]));
        }
        const resetAt = now;
        now += 544;
        const retry = beginRecoveryChat(harness);
        await nextTurn();
        assert.deepEqual(delays, [29456]);
        // Two scheduled probes confirm the wider outage while this new POST is still unsent.
        for (const elapsed of [1000, 2000]) {
            now = resetAt + elapsed;
            await harness.timers.at(-1).callback();
        }
        now = resetAt + 17196; // The old client had exhausted all five retries by now.
        assert.equal(retry.response.status, undefined);
        assert.equal(sends, 6);
        now = resetAt + 30000;
        cooldown.resolve();
        await nextTurn();
        assert.equal(sends, 6);
        assert.equal(probes, 2);
        now = resetAt + 274000;
        reachable = true;
        await harness.timers.at(-1).callback();
        await retry.finished;
        assert.equal(retry.response.status, 200);
        assert.deepEqual(JSON.parse(Buffer.concat(retry.chunks)), { recovered: true });
        assert.equal(sends, 7);
        assert.equal(probes, 3);
        assert.equal(harness.loginCalls.length, 2);
    } finally { cooldown.resolve(); harness.dispose(); }
});

for (const accepted of [true, false]) test(`a late outage holds an unsent chat until the new browser session is ${accepted ? 'verified' : 'rejected'}`, { timeout: 5000 }, async () => {
    const startedAt = 100000;
    let now = startedAt, phase = 'healthy', outageProbes = 0, logins = 0;
    const sentWith = [], verifiedWith = [];
    const tokenOf = session => session.jar.toJSON().cookies[0].value;
    const harness = connectionHarness({ now: () => now, idleSeconds: 1,
        valid: async (signal, fetch, session) => {
            if (phase === 'healthy') return true;
            verifiedWith.push(tokenOf(session));
            if (phase === 'outage') {
                if (++outageProbes < 3) throw Object.assign(new Error('check timed out'), { name: 'TimeoutError' });
                throw Object.assign(new Error('no healthy upstream'), { code: 'SESSION_UNAVAILABLE', status: 503 });
            }
            if (phase === 'expired') return false;
            if (phase === 'reset') throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
            return accepted;
        },
        login: async (session, credentials, signal, trace, launcher, keepOpen, headless, options) => {
            if (++logins === 1) return;
            const error = Object.assign(new Error('verification transport failure'), {
                code: 'BROWSER_SESSION_TRANSPORT', retryAuthentication: false, retryAfterMs: 45000
            });
            session.jar = { toJSON: () => ({ cookies: [{ key: 'token', value: 'callback-token' }] }) };
            options.onVerificationDeferred?.(error);
            throw error;
        },
        request: async (url, settings, session) => {
            sentWith.push(tokenOf(session));
            return phase === 'outage' ? new Response('no healthy upstream', { status: 503 }) : Response.json({ ok: true });
        }
    });
    const runProbe = async () => {
        const timer = harness.timers.at(-1);
        assert.ok(!timer.cancelled);
        now = harness.snapshot().keepalive.nextCheckAt;
        await timer.callback();
    };
    try {
        await harness.action('connect');
        for (let index = 0; index < 36; index++) {
            await runProbe();
            if (index === 11 || index === 23) {
                const chat = beginRecoveryChat(harness);
                await chat.finished;
                assert.equal(chat.response.status, 200);
            }
        }
        assert.equal(now - startedAt, 72 * 60000);
        assert.deepEqual(sentWith.splice(0), ['dummy', 'dummy']);
        now += 60000;
        const healthy = beginRecoveryChat(harness);
        await healthy.finished;
        assert.equal(healthy.response.status, 200);
        phase = 'outage';
        for (let index = 0; index < 3; index++) await runProbe();
        const firstFailure = beginRecoveryChat(harness);
        await firstFailure.finished;
        assert.equal(firstFailure.response.status, 503);

        now += 2000;
        const held = beginRecoveryChat(harness);
        await nextTurn();
        assert.deepEqual(sentWith, ['dummy', 'dummy'], 'retry must wait for the previously confirmed gateway outage');
        assert.equal(held.response.status, undefined);
        phase = 'expired';
        await runProbe();
        assert.equal(logins, 2);
        assert.equal(harness.snapshot().keepalive.nextCheckAt, now + 45000);
        assert.equal(JSON.parse(await harness.secrets.get('session')).cookies[0].value, 'dummy');
        assert.equal(held.response.status, undefined);

        phase = 'reset';
        await runProbe();
        assert.equal(verifiedWith.at(-1), 'callback-token');
        assert.equal(JSON.parse(await harness.secrets.get('session')).cookies[0].value, 'dummy');
        phase = 'restored';
        await runProbe();
        await held.finished;
        assert.equal(logins, 2);
        assert.equal(verifiedWith.at(-1), 'callback-token');
        assert.equal(held.response.status, accepted ? 200 : 401);
        assert.deepEqual(sentWith, accepted ? ['dummy', 'dummy', 'callback-token'] : ['dummy', 'dummy']);
        await nextTurn();
        assert.equal(JSON.parse(await harness.secrets.get('session')).cookies[0].value, accepted ? 'callback-token' : 'dummy');
    } finally { harness.dispose(); }
});

for (const status of [429, 503]) test(`long provider ${status} cooldown retains its cause and never sends an early POST`, async () => {
    let sends = 0;
    const harness = connectionHarness({
        request: async () => { sends++; return new Response('provider detail', { status, headers: { 'retry-after': '90' } }); }
    });
    try {
        await harness.action('connect');
        const upstream = beginRecoveryChat(harness); await upstream.finished;
        assert.equal(upstream.response.status, status);
        assert.equal(Buffer.concat(upstream.chunks).toString(), 'provider detail');
        const local = beginRecoveryChat(harness); await local.finished;
        assert.equal(local.response.status, status === 429 ? 429 : 502);
        assert.match(Buffer.concat(local.chunks).toString(), new RegExp('HTTP ' + status));
        assert.equal(local.response.headers['retry-after'], '90');
        assert.equal(sends, 1);
    } finally { harness.dispose(); }
});

test('a late provider limit extends a reserved retry without forwarding it', { timeout: 5000 }, async () => {
    let now = 100000, sends = 0;
    const late = Promise.withResolvers(), wake = Promise.withResolvers(), waits = [];
    const harness = connectionHarness({ now: () => now, waitDelay: ms => { waits.push(ms); return wake.promise; },
        request: async () => ++sends === 2 ? late.promise : new Response('no healthy upstream', { status: 503 }) });
    try {
        await harness.action('connect');
        const first = beginRecoveryChat(harness), second = beginRecoveryChat(harness);
        await first.finished;
        const reserved = beginRecoveryChat(harness);
        await nextTurn();
        assert.deepEqual(waits, [2000]);
        late.resolve(new Response('slow down', { status: 429, headers: { 'retry-after-ms': '90000' } }));
        await second.finished;
        now += 2000; wake.resolve();
        await reserved.finished;
        assert.equal(reserved.response.status, 429);
        assert.equal(reserved.response.headers['retry-after'], '88');
        assert.equal(sends, 2);
    } finally { wake.resolve(); harness.dispose(); }
});

test('concurrent gateway and rate-limit hints report the cause of the longer wait', async () => {
    for (const firstStatus of [429, 503]) {
        let sends = 0;
        const late = Promise.withResolvers();
        const harness = connectionHarness({ now: () => 100000, request: async () => ++sends === 1 ?
            new Response('first', { status: firstStatus, headers: { 'retry-after': firstStatus === 429 ? '60' : '120' } }) : late.promise });
        try {
            await harness.action('connect');
            const first = beginRecoveryChat(harness), parallel = beginRecoveryChat(harness);
            await first.finished;
            late.resolve(new Response('second', { status: firstStatus === 429 ? 503 : 429,
                headers: { 'retry-after': firstStatus === 429 ? '120' : '60' } }));
            await parallel.finished;
            const held = beginRecoveryChat(harness); await held.finished;
            assert.equal(held.response.status, 502);
            assert.equal(held.response.headers['retry-after'], '120');
            assert.match(Buffer.concat(held.chunks).toString(), /HTTP 503/);
            assert.equal(sends, 2);
        } finally { harness.dispose(); }
    }
});

for (const status of [200, 503]) test(`a ${status} recovery response respects a newer in-flight provider limit`, { timeout: 5000 }, async () => {
    let now = 100000, sends = 0;
    const late = Promise.withResolvers(), inFlight = Promise.withResolvers();
    const harness = connectionHarness({ now: () => now, request: async () => {
        sends++;
        if (sends === 1) return new Response('initial gateway failure', { status: 503 });
        if (sends === 2) return late.promise;
        if (sends === 3) return inFlight.promise;
        return Response.json({});
    } });
    try {
        await harness.action('connect');
        const first = beginRecoveryChat(harness), parallel = beginRecoveryChat(harness);
        await first.finished;
        now += 2000;
        const retry = beginRecoveryChat(harness); await nextTurn();
        assert.equal(sends, 3);
        late.resolve(new Response('slow down', { status: 429, headers: { 'retry-after': '180' } }));
        await parallel.finished;
        inFlight.resolve(new Response('provider response', { status })); await retry.finished;
        assert.equal(retry.response.status, status);
        const next = beginRecoveryChat(harness); await next.finished;
        assert.equal(next.response.status, 429);
        assert.equal(next.response.headers['retry-after'], '180');
        assert.equal(sends, 3);
    } finally { harness.dispose(); }
});

for (const cancel of [false, true]) test(`a waiting generation ${cancel ? 'cancels during' : 'tries once at the limit of'} a confirmed gateway outage`, { timeout: 5000 }, async () => {
    let now = 100000, sends = 0, probes = 0, budget;
    const timeout = new AbortController();
    class TestSignal extends AbortSignal {
        static timeout(ms) {
            if (ms === 300000) { budget = ms; return timeout.signal; }
            return AbortSignal.timeout(ms);
        }
    }
    const harness = connectionHarness({ now: () => now, abortSignal: TestSignal,
        valid: async () => { probes++; throw Object.assign(new Error('unavailable'), { code: 'SESSION_UNAVAILABLE', status: 503 }); },
        request: async () => { sends++; return new Response('no healthy upstream', { status: 503 }); } });
    try {
        await harness.action('connect');
        const first = beginRecoveryChat(harness); await first.finished;
        await harness.timers.at(-1).callback();
        now += 1000;
        await harness.timers.at(-1).callback();
        now += 1000;
        const held = beginRecoveryChat(harness); await nextTurn();
        assert.equal(budget, 300000);
        assert.equal(sends, 1);
        if (cancel) {
            held.response.destroy(); await nextTurn();
            timeout.abort(); await nextTurn();
            assert.equal(sends, 1);
        } else {
            now += budget; timeout.abort(); await held.finished;
            assert.equal(held.response.status, 503);
            assert.equal(sends, 2);
        }
        assert.equal(probes, 2);
        assert.equal(harness.loginCalls.length, 1);
    } finally { timeout.abort(); harness.dispose(); }
});

const loopbackRecoveryMs = process.env.GENAI_TEST_LONG_RECOVERY === '1' ? 30000 : 1200;
test('loopback forwards a waiting chat once after the actual cooldown with the idle timeout enabled', { timeout: loopbackRecoveryMs + 10000 }, async context => {
    const { createServer } = require('node:http');
    const { once } = require('node:events');
    const transport = require(process.env.GENAI_UPSTREAM_MODULE || '../upstream');
    const received = [], times = [];
    const origin = createServer(async (req, res) => {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        received.push(JSON.parse(Buffer.concat(chunks)).messages[0].content);
        times.push(performance.now());
        if (received.length === 1) {
            res.writeHead(503, { 'retry-after-ms': String(loopbackRecoveryMs) }); res.end('no healthy upstream');
        } else {
            res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end('data: [DONE]\n\n');
        }
    }).listen(0, '127.0.0.1');
    await once(origin, 'listening');
    context.after(() => { origin.closeAllConnections(); return new Promise(resolve => origin.close(resolve)); });
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
    const harness = connectionHarness({ port, realHttp: true, deferDashboard: true, idleSeconds: 1, upstream: transport,
        request: (_url, options) => transport.fetch(`http://127.0.0.1:${origin.address().port}`, options) });
    context.after(() => harness.dispose());
    await harness.ready;
    const chat = content => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST', headers: { Authorization: 'Bearer local-browser-session', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'fixture', stream: true, messages: [{ role: 'user', content }] }), signal: context.signal
    });
    const initial = await chat('initial'); assert.equal(initial.status, 503); assert.equal(await initial.text(), 'no healthy upstream');
    const recovered = await chat('retry'); assert.equal(recovered.status, 200); assert.equal(await recovered.text(), 'data: [DONE]\n\n');
    assert.deepEqual(received, ['initial', 'retry']);
    assert.ok(times[1] - times[0] >= loopbackRecoveryMs - 1);
});

for (const reset of [false, true]) test(`one Retry waits across ${reset ? 'a transport reset' : 'a provider 502'} and concurrent callers share recovery`, { timeout: 5000 }, async () => {
    let now = 100000, requests = 0;
    const delay = Promise.withResolvers(), attempt = Promise.withResolvers();
    const restored = Promise.withResolvers(), headers = Promise.withResolvers();
    const providerError = { code: 'upstream_provider_rate_limit', message: 'no healthy upstream' };
    const harness = connectionHarness({ now: () => now,
        waitDelay: milliseconds => { delay.resolve(milliseconds); return restored.promise; },
        request: async () => {
            if (++requests === 1) {
                if (reset) throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
                return Response.json(providerError, { status: 502 });
            }
            if (requests === 2) { attempt.resolve(); await headers.promise; }
            return Response.json({}, { status: 200 });
        }
    });
    const chat = async () => {
        const exchange = chatExchange();
        const finished = new Promise(resolve => exchange.response.once('finish', resolve));
        harness.servers[0].handle(exchange.request, exchange.response);
        await finished;
        return exchange;
    };
    try {
        await harness.action('connect');
        const failed = await chat();
        assert.equal(failed.response.status, 502);
        assert.equal(failed.response.headers['retry-after'], '2');
        if (!reset) assert.deepEqual(JSON.parse(Buffer.concat(failed.chunks)), providerError);
        assert.equal(requests, 1);
        const first = chat();
        assert.equal(await delay.promise, 2000);
        const second = chat();
        await nextTurn();
        assert.equal(requests, 1);
        now += 2000;
        restored.resolve();
        await attempt.promise;
        await nextTurn();
        assert.equal(requests, 2);
        headers.resolve();
        assert.deepEqual((await Promise.all([first, second])).map(value => value.response.status), [200, 200]);
        assert.equal(requests, 3);
        assert.equal(harness.loginCalls.length, 1);
    } finally { restored.resolve(); headers.resolve(); harness.dispose(); }
});

test('a cancelled unsent retry gives the waiting request the next upstream attempt', { timeout: 5000 }, async () => {
    let now = 100000, sent = 0;
    const coolingDown = Promise.withResolvers();
    const harness = connectionHarness({ now: () => now,
        waitDelay: (milliseconds, _value, { signal }) => {
            coolingDown.resolve(milliseconds);
            return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        },
        request: async () => Response.json({}, { status: ++sent === 1 ? 503 : 200 })
    });
    const send = () => {
        const exchange = chatExchange();
        const finished = new Promise(resolve => exchange.response.once('finish', resolve));
        harness.servers[0].handle(exchange.request, exchange.response);
        return { ...exchange, finished };
    };
    try {
        await harness.action('connect');
        const failed = send(); await failed.finished;
        assert.equal(failed.response.status, 503);
        const cancelled = send();
        assert.equal(await coolingDown.promise, 2000);
        const waiting = send();
        await nextTurn();
        assert.equal(sent, 1);
        now += 2000;
        cancelled.response.destroy();
        await waiting.finished;
        assert.equal(waiting.response.status, 200);
        assert.equal(sent, 2);
        assert.equal(harness.loginCalls.length, 1);
    } finally { harness.dispose(); }
});

test('transport errors and partial stream failures trigger recovery without replaying generation', async () => {
    for (const stage of ['before headers', 'before body', 'after body']) {
        let probes = 0, requests = 0, failStream;
        const reset = Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
        const harness = connectionHarness({ valid: async () => { probes++; return true; }, request: async () => {
            requests++;
            if (stage === 'before headers') throw reset;
            return new Response(new ReadableStream({ start(controller) {
                if (stage === 'after body') controller.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"test"}}]}\n\n'));
                failStream = () => controller.error(reset);
            } }), { headers: { 'content-type': 'text/event-stream' } });
        } });
        try {
            await harness.action('connect');
            const exchange = chatExchange();
            const closed = new Promise(resolve => exchange.response.once('close', resolve));
            harness.servers[0].handle(exchange.request, exchange.response);
            if (stage !== 'before headers') {
                await nextTurn();
                if (stage === 'after body') assert.match(Buffer.concat(exchange.chunks).toString(), /"content":"test"/);
                else assert.equal(exchange.response.headersSent, undefined);
                failStream();
            }
            await closed;
            await nextTurn();
            assert.equal(exchange.response.status, stage === 'after body' ? 200 : 502);
            assert.ok(harness.traces.some(line => line.includes('code=ECONNRESET') && line.includes('cancelled=false')));
            if (stage === 'before body') assert.match(Buffer.concat(exchange.chunks).toString(), /interrupted/);
            assert.equal(harness.timers.at(-1).milliseconds, 0);
            await harness.timers.at(-1).callback();
            assert.equal(probes, 1);
            assert.equal(requests, 1);
            assert.equal(harness.loginCalls.length, 1);
        } finally { harness.dispose(); }
    }
});

test('DNS lookup failure backs off and checks the existing session without replaying the request', async () => {
    let now = 100000, probes = 0, requests = 0;
    const harness = connectionHarness({ now: () => now, valid: async () => { probes++; return true; }, request: async () => {
        if (++requests === 1) throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
        return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    } });
    try {
        await harness.action('connect');
        const failed = beginRecoveryChat(harness);
        await failed.finished;
        assert.equal(failed.response.status, 502);
        assert.equal(failed.response.headers['retry-after'], '2');
        assert.equal(requests, 1);
        assert.equal(harness.snapshot().connection, 'connected');
        assert.equal(harness.timers.at(-1).milliseconds, 0);
        await harness.timers.at(-1).callback();
        assert.equal(probes, 1);
        assert.equal(harness.snapshot().keepalive.reason, 'upstream-session-valid');
        now += 2000;
        const retry = beginRecoveryChat(harness);
        await retry.finished;
        assert.equal(retry.response.status, 200);
        assert.equal(requests, 2);
        assert.equal(harness.loginCalls.length, 1);
    } finally { harness.dispose(); }
});

test('health recovery never bypasses rate limits or forbidden responses', async () => {
    for (const failure of [{ status: 429 }, { status: 403 }, { status: 503, retryAfterMs: 180000 }]) {
        const harness = connectionHarness({ valid: async () => {
            throw Object.assign(new Error('unavailable'), { code: 'SESSION_UNAVAILABLE', ...failure });
        } });
        try {
            await harness.action('connect');
            for (let attempt = 0; attempt < 4; attempt++) await harness.timers.at(-1).callback();
            assert.equal(harness.loginCalls.length, 1);
            assert.equal(harness.snapshot().keepalive.state, 'error');
        } finally { harness.dispose(); }
    }
});

test('request-triggered reauthentication recovers on the next request after a short cooldown', async () => {
    let logins = 0, requests = 0, now = 100000;
    const harness = connectionHarness({ now: () => now, valid: async () => false, login: async () => {
        if (++logins === 2) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } });
    }, request: async () => {
        requests++;
        return new Response(logins < 3 ? '{}' : 'data: [DONE]\n\n', {
            status: logins < 3 ? 401 : 200, headers: { 'content-type': 'text/event-stream' }
        });
    } });
    try {
        await harness.action('connect');
        for (let attempt = 0; attempt < 2; attempt++) {
            const exchange = chatExchange();
            const finished = new Promise(resolve => exchange.response.once('finish', resolve));
            harness.servers[0].handle(exchange.request, exchange.response);
            await finished;
            assert.equal(exchange.response.status, 503);
            assert.equal(exchange.response.headers['retry-after'], '1');
            assert.equal(harness.loginCalls.length, 2);
            assert.equal(requests, 1);
        }
        now += 1000;
        const exchange = chatExchange();
        const finished = new Promise(resolve => exchange.response.once('finish', resolve));
        harness.servers[0].handle(exchange.request, exchange.response);
        await finished;
        assert.equal(exchange.response.status, 200);
        assert.equal(harness.loginCalls.length, 3);
        assert.equal(harness.snapshot().connection, 'connected');
        assert.equal(requests, 2);
    } finally { harness.dispose(); }
});

test('transient browser failures back off and recover an existing session without another login', { timeout: 5000 }, async () => {
    let now = 100000, probes = 0, logins = 0, requests = 0;
    const validSession = Promise.withResolvers();
    const harness = connectionHarness({ now: () => now, valid: async () => {
        switch (++probes) {
            case 1: throw Object.assign(new Error('unavailable'), { code: 'SESSION_UNAVAILABLE', status: 503 });
            case 2: return false;
            case 3: throw Object.assign(new Error('unavailable'), { code: 'SESSION_UNAVAILABLE', status: 503, retryAfterMs: 90000 });
            default: return validSession.promise;
        }
    }, login: async () => {
        if (++logins > 1) throw Object.assign(new Error('verification transport failed'), { code: 'BROWSER_SESSION_TRANSPORT', retryAuthentication: true });
    }, request: async () => ++requests === 1 ? new Response('unavailable', { status: 503 }) :
        new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }) });
    const chat = async () => {
        const exchange = chatExchange();
        const finished = new Promise(resolve => exchange.response.once('finish', resolve));
        harness.servers[0].handle(exchange.request, exchange.response);
        await finished;
        return exchange;
    };
    const runScheduled = delay => {
        const timer = harness.timers.at(-1);
        assert.equal(timer.milliseconds, delay);
        assert.ok(!timer.cancelled);
        now += delay;
        return timer.callback();
    };
    try {
        await harness.action('connect');
        assert.equal((await chat()).response.status, 503);
        for (const delay of [0, 1000]) await runScheduled(delay);
        assert.equal(probes, 2);
        assert.equal(logins, 2);
        assert.equal(harness.snapshot().keepalive.reason, 'auth-retry-probe');
        const waiting = await chat();
        assert.equal(waiting.response.status, 503);
        assert.equal(waiting.response.headers['retry-after'], '2');
        assert.equal(requests, 1);
        await runScheduled(2000);
        assert.equal(probes, 3);
        assert.equal(harness.snapshot().keepalive.nextCheckAt, now + 90000);
        await harness.action('connect');
        assert.equal(probes, 3);
        assert.equal(logins, 2);
        const checking = runScheduled(90000);
        await nextTurn();
        assert.equal(probes, 4);
        const retry = chat();
        await nextTurn();
        assert.equal(requests, 1);
        assert.equal(logins, 2);
        validSession.resolve(true);
        await checking;
        assert.equal((await retry).response.status, 200);
        assert.equal(harness.snapshot().connection, 'connected');
        assert.equal(requests, 2);
        assert.equal(logins, 2);
    } finally { validSession.resolve(true); harness.dispose(); }
});

test('post-submission transport failures do not automatically repeat MFA', async () => {
    let logins = 0;
    const harness = connectionHarness({ valid: async () => false, login: async () => {
        if (++logins > 1) throw Object.assign(new Error('callback unavailable'), {
            code: 'SESSION_UNAVAILABLE', status: 503, retryAuthentication: false
        });
    } });
    try {
        await harness.action('connect');
        const timer = harness.timers.at(-1);
        await timer.callback(); await timer.callback();
        assert.equal(harness.loginCalls.length, 2);
        assert.equal(harness.snapshot().keepalive.state, 'needs-login');
    } finally { harness.dispose(); }
});

test('after upstream 503 and a Duo timeout, Retry shares the saved-session probe and resumes chat', { timeout: 5000 }, async () => {
    let now = 100000, logins = 0, requests = 0, probes = 0;
    const recovered = Promise.withResolvers();
    const harness = connectionHarness({ now: () => now, request: async () => {
        const status = [503, 401][requests++] || 200;
        return new Response('{}', { status, headers: { 'content-type': 'application/json' } });
    }, valid: async () => {
        if (++probes > 2) return recovered.promise;
        throw Object.assign(new Error('upstream unavailable'), { code: 'SESSION_UNAVAILABLE', status: 503,
            retryAfterMs: probes === 2 ? 60000 : 0 });
    }, login: async () => {
        if (++logins === 2) throw Object.assign(new Error('Duo unavailable'), { code: 'DUO_UNAVAILABLE', retryAuthentication: false });
    } });
    const chat = async () => {
        const exchange = chatExchange();
        const finished = new Promise(resolve => exchange.response.once('finish', resolve));
        harness.servers[0].handle(exchange.request, exchange.response);
        await finished;
        return exchange;
    };
    try {
        await harness.action('connect');
        assert.equal((await chat()).response.status, 503);
        await harness.timers.at(-1).callback();
        assert.equal(logins, 1);
        now += 2000;
        const failed = await chat();
        assert.equal(failed.response.status, 503);
        assert.match(Buffer.concat(failed.chunks).toString(), /Duo MFA/);
        assert.equal(harness.snapshot().keepalive.reason, 'duo-unavailable');
        now = harness.snapshot().keepalive.nextCheckAt;
        await harness.timers.at(-1).callback();
        assert.equal((await chat()).response.headers['retry-after'], '60');
        await harness.action('connect');
        assert.equal(probes, 2);
        assert.equal(logins, 2);
        assert.equal(requests, 2);
        now += 60000;
        const retries = Promise.all([chat(), chat()]);
        await nextTurn();
        assert.equal(probes, 3);
        recovered.resolve(true);
        assert.deepEqual((await retries).map(exchange => exchange.response.status), [200, 200]);
        assert.equal(logins, 2);
        assert.equal(harness.snapshot().connection, 'connected');
    } finally { recovered.resolve(false); harness.dispose(); }
});

for (const validSavedSession of [false, true]) test(`Duo timeout requires explicit reconnect if chat still needs MFA (session probe: ${validSavedSession})`, async () => {
    let now = 100000, logins = 0, probes = 0;
    const harness = connectionHarness({ now: () => now,
        valid: async () => { probes++; return validSavedSession; },
        request: async url => Response.json({}, { status: url.endsWith('/models') || logins === 3 ? 200 : 401 }),
        login: async () => {
            if (++logins === 2) throw Object.assign(new Error('Duo unavailable'), { code: 'DUO_UNAVAILABLE', retryAuthentication: false });
        }
    });
    const chat = async (method = 'POST') => {
        const exchange = method === 'GET' ? chatExchange('/v1/models', '') : chatExchange();
        exchange.request.method = method;
        const finished = new Promise(resolve => exchange.response.once('finish', resolve));
        harness.servers[0].handle(exchange.request, exchange.response);
        await finished;
        return exchange;
    };
    try {
        await harness.action('connect');
        assert.equal((await chat()).response.status, 503);
        now = harness.snapshot().keepalive.nextCheckAt;
        await harness.timers.at(-1).callback();
        if (validSavedSession) assert.equal((await chat('GET')).response.status, 200);
        const rejected = await chat();
        const expected = validSavedSession ? 401 : 503;
        assert.equal(rejected.response.status, expected);
        assert.match(Buffer.concat(rejected.chunks).toString(), validSavedSession ? /reconnect in GENAI Login/i : /rechecking the saved session/i);
        assert.equal((await chat()).response.status, expected);
        assert.equal(logins, 2);
        assert.equal(probes, 1);
        if (validSavedSession) assert.equal(harness.snapshot().keepalive.nextCheckAt, null);
        else assert.ok(harness.snapshot().keepalive.nextCheckAt > now);
        await harness.action('connect');
        assert.equal(probes, validSavedSession ? 1 : 2);
        assert.equal(logins, 3);
        if (validSavedSession) {
            assert.notEqual(harness.loginCalls[1][0].savedSession, undefined);
            assert.equal(harness.loginCalls[2][0].savedSession, undefined);
        }
        assert.equal((await chat()).response.status, 200);
        assert.equal(harness.servers.length, 1);
    } finally { harness.dispose(); }
});

test('initial Duo failure recovers a saved session without launching Edge again', { timeout: 5000 }, async () => {
    let now = 100000, probes = 0;
    const saved = new Map([['credentials', '{"username":"test","password":"dummy"}'], ['session', '{}']]);
    const harness = connectionHarness({ saved, now: () => now, valid: async () => { probes++; return true; },
        login: async () => { throw Object.assign(new Error('Duo temporarily unavailable'), { code: 'DUO_UNAVAILABLE', retryAuthentication: false }); }
    });
    const chat = async () => {
        const exchange = chatExchange();
        const finished = new Promise(resolve => exchange.response.once('finish', resolve));
        harness.servers[0].handle(exchange.request, exchange.response);
        await finished;
        return exchange.response;
    };
    try {
        await harness.ready;
        assert.equal((await chat()).status, 503);
        assert.equal(harness.snapshot().keepalive.reason, 'duo-unavailable');
        now = harness.snapshot().keepalive.nextCheckAt;
        assert.equal((await chat()).status, 200);
        assert.equal(probes, 1);
        assert.equal(harness.loginCalls.length, 1);
        assert.equal(harness.servers.length, 1);
        assert.equal(harness.snapshot().connectedAt, now);
    } finally { harness.dispose(); }
});

const mfaTimeout = () => Object.assign(new Error('MFA incomplete'), { name: 'TimeoutError', code: 'MFA_TIMEOUT', retryAuthentication: false });

for (const entry of ['initial', 'keepalive', 'proxy']) test(`MFA timeout during ${entry} recovers automatically after GENAI accepts the session`, async () => {
    let now = 100000, logins = 0, forwarded = 0, errorsShown = 0;
    const checks = entry === 'keepalive' ? ['rejected', 'unavailable', 'rejected', 'valid'] : ['unavailable', 'rejected', 'valid'];
    const saved = new Map([['credentials', '{"username":"test","password":"dummy"}'], ['session', '{}']]);
    const harness = connectionHarness({ saved, now: () => now,
        valid: async () => {
            const result = checks.shift();
            if (result === 'unavailable') throw Object.assign(new Error('GENAI temporarily unavailable'), {
                code: 'SESSION_UNAVAILABLE', status: 503, retryAfterMs: 90000
            });
            return result === 'valid';
        },
        login: async () => { if (++logins === (entry === 'initial' ? 1 : 2)) throw mfaTimeout(); },
        request: async () => Response.json({}, { status: ++forwarded === 1 && entry === 'proxy' ? 401 : 200 }),
        showError: async () => { errorsShown++; }
    });
    const runProbe = async () => {
        now = harness.snapshot().keepalive.nextCheckAt;
        await harness.timers.at(-1).callback();
    };
    const chatStatus = async () => {
        const chat = beginRecoveryChat(harness);
        await chat.finished;
        return chat.response.status;
    };
    try {
        await harness.ready;
        if (entry !== 'initial') await harness.action('connect');
        if (entry === 'keepalive') await runProbe();
        assert.equal(await chatStatus(), 503);
        assert.equal(harness.snapshot().keepalive.reason, 'mfa-timeout');
        assert.equal(harness.snapshot().keepalive.nextCheckAt, now + 30000);
        await runProbe(); // Temporary availability failure, with a provider-specified pause.
        assert.equal(harness.snapshot().keepalive.nextCheckAt, now + 90000);
        assert.equal(await chatStatus(), 503);
        await runProbe(); // A definitive rejection still schedules a later check, without submitting credentials.
        assert.equal(harness.snapshot().keepalive.state, 'needs-login');
        assert.ok(harness.snapshot().keepalive.nextCheckAt > now);
        assert.equal(await chatStatus(), 503);
        assert.equal(forwarded, entry === 'proxy' ? 1 : 0);
        await runProbe(); // The timer, not a user action or incoming chat, restores the connection.
        assert.equal(harness.snapshot().connection, 'connected');
        assert.equal(harness.snapshot().keepalive.state, 'healthy');
        assert.equal(await chatStatus(), 200);
        assert.equal(forwarded, entry === 'proxy' ? 2 : 1);
        assert.equal(logins, entry === 'initial' ? 1 : 2);
        assert.ok(harness.loginCalls.every(args => !args[5] && args[6]));
        assert.equal(errorsShown, 0);
        assert.equal(harness.servers.length, 1);
    } finally { harness.dispose(); }
});

test('initial browser callback cookies become usable only after a background verification', async () => {
    let now = 100000, forwarded = 0;
    const saved = new Map([['credentials', '{"username":"test","password":"dummy"}']]);
    const tokenOf = session => session.jar.toJSON().cookies[0].value;
    const harness = connectionHarness({ saved, now: () => now,
        login: async (session, account, signal, trace, launcher, keepOpen, headless, options) => {
            const error = Object.assign(new Error('callback verification unavailable'), {
                code: 'SESSION_UNAVAILABLE', status: 503, retryAuthentication: false, retryAfterMs: 90000
            });
            session.jar = { toJSON: () => ({ cookies: [{ key: 'token', value: 'verified-callback' }] }) };
            options.onVerificationDeferred(error);
            throw error;
        },
        valid: async (signal, fetch, candidate) => tokenOf(candidate) === 'verified-callback',
        request: async (url, options, session) => {
            forwarded++;
            assert.equal(tokenOf(session), 'verified-callback');
            return Response.json({ ok: true });
        }
    });
    try {
        await harness.ready;
        const first = beginRecoveryChat(harness);
        await first.finished;
        assert.equal(first.response.status, 503);
        assert.equal(first.response.headers['retry-after'], '90');
        assert.equal(saved.has('session'), false);
        assert.equal(forwarded, 0);
        now += 90000;
        await harness.timers.at(-1).callback();
        assert.equal(harness.snapshot().connection, 'connected');
        assert.equal(JSON.parse(saved.get('session')).cookies[0].value, 'verified-callback');
        const next = beginRecoveryChat(harness);
        await next.finished;
        assert.equal(next.response.status, 200);
        assert.equal(harness.loginCalls.length, 1);
        assert.equal(forwarded, 1);
    } finally { harness.dispose(); }
});

test('disconnect cancels an in-flight saved-session check after MFA timeout', async () => {
    const checked = Promise.withResolvers();
    let now = 100000, logins = 0, probes = 0, probeSignal;
    const harness = connectionHarness({ now: () => now,
        valid: signal => { probeSignal = signal; return ++probes === 1 ? Promise.resolve(false) : checked.promise; },
        login: async () => { if (++logins === 2) throw mfaTimeout(); }
    });
    try {
        await harness.action('connect');
        now = harness.snapshot().keepalive.nextCheckAt;
        await harness.timers.at(-1).callback();
        now = harness.snapshot().keepalive.nextCheckAt;
        const timer = harness.timers.at(-1);
        const checking = timer.callback();
        await nextTurn();
        assert.equal(probes, 2);
        await harness.action('disconnect');
        assert.equal(probeSignal.aborted, true);
        checked.resolve(true);
        await checking;
        await timer.callback();
        assert.equal(harness.snapshot().connection, 'disconnected');
        assert.equal(harness.snapshot().keepalive.state, 'idle');
        assert.equal(logins, 2);
    } finally { checked.resolve(false); harness.dispose(); }
});

test('initial MFA timeout without a saved session allows explicit headless reconnect', async () => {
    let logins = 0;
    const harness = connectionHarness({ login: async () => { if (++logins === 1) throw mfaTimeout(); } });
    try {
        await harness.ready;
        for (let attempt = 0; attempt < 2; attempt++) {
            const chat = beginRecoveryChat(harness);
            await chat.finished;
            assert.equal(chat.response.status, 401);
            assert.match(Buffer.concat(chat.chunks).toString(), /timed out.*Duo/i);
        }
        assert.equal(harness.loginCalls.length, 1);
        assert.equal(harness.loginCalls[0][6], true);
        assert.equal(harness.snapshot().keepalive.reason, 'mfa-timeout');
        await harness.action('connect');
        assert.equal(harness.loginCalls.length, 2);
        assert.equal(harness.loginCalls[1][5], false);
        assert.equal(harness.loginCalls[1][6], true);
        const retry = beginRecoveryChat(harness);
        await retry.finished;
        assert.equal(retry.response.status, 200);
        assert.equal(harness.servers.length, 1);
    } finally { harness.dispose(); }
});

test('a transport failure on explicit headless reconnect resumes saved-session checks after MFA timeout', async () => {
    let logins = 0, valid = false;
    const harness = connectionHarness({ valid: async () => valid, login: async () => {
        if (++logins === 2) throw mfaTimeout();
        if (logins === 3) throw Object.assign(new Error('temporary DNS failure'), { code: 'ERR_NAME_NOT_RESOLVED', retryAuthentication: true });
    } });
    try {
        await harness.action('connect');
        await harness.timers.at(-1).callback();
        await harness.action('connect');
        assert.equal(harness.loginCalls[2][6], true);
        assert.equal(harness.snapshot().keepalive.reason, 'mfa-timeout');
        await harness.timers.at(-1).callback();
        assert.equal(harness.snapshot().keepalive.state, 'needs-login');
        valid = true;
        await harness.timers.at(-1).callback();
        assert.equal(harness.snapshot().connection, 'connected');
        assert.equal(harness.loginCalls.length, 3);
    } finally { harness.dispose(); }
});

test('a failed manual reconnect releases the Connect action before opening visible diagnostics', async () => {
    let logins = 0, notices = 0;
    const harness = connectionHarness({ valid: async () => false,
        login: async () => { if ([2, 3].includes(++logins)) throw mfaTimeout(); },
        showError: async () => { notices++; return '可见诊断'; }
    });
    try {
        await harness.action('connect');
        await harness.timers.at(-1).callback();
        await harness.action('connect');
        assert.equal(notices, 1);
        assert.equal(harness.loginCalls.length, 4);
        assert.equal(harness.loginCalls[3][5], true);
        assert.equal(harness.snapshot().connection, 'connected');
    } finally { harness.dispose(); }
});

test('Connect recovers a blocked session without disconnecting existing streams or resetting usage', async () => {
    let logins = 0, finishStream;
    const harness = connectionHarness({ valid: async () => false, login: async () => {
        if (++logins === 2) throw mfaTimeout();
    }, request: async () => new Response(new ReadableStream({ start(controller) {
        finishStream = () => { controller.enqueue(Buffer.from('data: [DONE]\n\n')); controller.close(); };
    } }), { headers: { 'content-type': 'text/event-stream' } }) });
    try {
        await harness.action('connect');
        const exchange = chatExchange();
        const finished = new Promise(resolve => exchange.response.once('finish', resolve));
        harness.servers[0].handle(exchange.request, exchange.response); await nextTurn();
        await harness.timers.at(-1).callback();
        assert.equal(harness.snapshot().keepalive.state, 'needs-login');
        await harness.action('connect');
        assert.equal(harness.loginCalls.length, 3);
        assert.equal(harness.loginCalls[2][7].force, true);
        assert.equal(harness.loginCalls[1][6], true);
        assert.equal(harness.loginCalls[2][5], false);
        assert.equal(harness.loginCalls[2][6], true);
        assert.equal(harness.loginCalls[0][2].aborted, false);
        assert.equal(harness.servers.length, 1);
        assert.equal(harness.snapshot().requests, 1);
        assert.equal(exchange.response.destroyed, false);
        assert.equal(harness.snapshot().connection, 'connected');
        finishStream(); await finished;
    } finally { harness.dispose(); }
});

test('a stale parallel 401 uses the refreshed session without starting another login', async () => {
    let requests = 0, releaseStale;
    const harness = connectionHarness({ request: async () => {
        requests++;
        if (requests === 1) return new Promise(resolve => { releaseStale = () => resolve(new Response('{}', { status: 401 })); });
        return new Response(requests === 2 ? '{}' : 'data: [DONE]\n\n', {
            status: requests === 2 ? 401 : 200, headers: { 'content-type': 'text/event-stream' }
        });
    } });
    try {
        await harness.action('connect');
        const first = chatExchange();
        const firstFinished = new Promise(resolve => first.response.once('finish', resolve));
        harness.servers[0].handle(first.request, first.response); await nextTurn();
        const second = chatExchange();
        const secondFinished = new Promise(resolve => second.response.once('finish', resolve));
        harness.servers[0].handle(second.request, second.response); await secondFinished;
        assert.equal(harness.loginCalls.length, 2);
        releaseStale(); await firstFinished;
        assert.equal(harness.loginCalls.length, 2);
        assert.equal(first.response.status, 200);
        assert.equal(second.response.status, 200);
        assert.equal(requests, 4);
    } finally { harness.dispose(); }
});

test('a stale health check cannot replace a newly authenticated session after an upstream 503', async () => {
    for (const unavailable of [false, true]) {
        let finishCheck, requests = 0;
        const harness = connectionHarness({ valid: () => new Promise((resolve, reject) => {
            finishCheck = () => unavailable ? reject(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } })) : resolve(false);
        }), request: async () => new Response('{}', { status: ++requests === 1 ? 401 : 503 }) });
        try {
            await harness.action('connect');
            const checking = harness.timers.at(-1).callback();
            const exchange = chatExchange();
            const finished = new Promise(resolve => exchange.response.once('finish', resolve));
            harness.servers[0].handle(exchange.request, exchange.response); await finished;
            assert.equal(exchange.response.status, 503);
            assert.equal(harness.loginCalls.length, 2);
            finishCheck(); await checking;
            assert.equal(harness.loginCalls.length, 2);
            assert.equal(harness.snapshot().keepalive.reason, 'upstream-unavailable');
            assert.ok(harness.timers.at(-1).milliseconds <= 1000);
            assert.equal(harness.snapshot().connection, 'connected');
        } finally { harness.dispose(); }
    }
});

test('diagnostic reauthentication closes the previous retained browser first', async () => {
    let closed = 0;
    const harness = connectionHarness({ valid: async () => false, login: async () => async () => { closed++; } });
    try {
        await harness.action('diagnose');
        assert.equal(harness.loginCalls[0][5], true);
        await harness.action('diagnose');
        assert.equal(harness.loginCalls.length, 1);
        assert.equal(harness.notices.length, 0);
        await harness.timers.at(-1).callback();
        assert.equal(harness.loginCalls.length, 2);
        assert.equal(closed, 1);
        assert.equal(harness.loginCalls[1][5], false);
        assert.equal(harness.loginCalls[1][6], true);
        assert.equal(harness.loginCalls[1][7].force, true);
    } finally { harness.dispose(); }
});

test('duplicate connection actions do not launch another login', async () => {
    let finishLogin;
    const harness = connectionHarness({ login: () => new Promise(resolve => { finishLogin = resolve; }) });
    try {
        const connecting = harness.action('connect'); await nextTurn();
        await harness.action('connect'); await harness.action('diagnose');
        assert.equal(harness.loginCalls.length, 1);
        assert.deepEqual([...harness.snapshot().pendingActions], ['connect']);
        finishLogin(); await connecting;
        assert.deepEqual([...harness.snapshot().pendingActions], []);
    } finally { harness.dispose(); }
});

test('clearing credentials requires confirmation and does not delete history', async () => {
    for (const answer of [undefined, '清除凭据']) {
        const deleted = [];
        const harness = connectionHarness({ confirm: async (message, options) => {
            assert.equal(options.modal, true);
            assert.match(options.detail, /历史用量保留/);
            return answer;
        }, delete: async key => deleted.push(key) });
        try {
            await harness.action('connect');
            await harness.action('clear');
            assert.deepEqual(deleted, answer ? ['credentials', 'session'] : []);
            assert.equal(harness.snapshot().connection, answer ? 'disconnected' : 'connected');
        } finally { harness.dispose(); }
    }
});

test('clear confirmation cannot delete a newly connected session', async () => {
    let confirm;
    const deleted = [];
    const harness = connectionHarness({ confirm: () => new Promise(resolve => { confirm = resolve; }), delete: async key => deleted.push(key) });
    try {
        await harness.action('connect');
        const clearing = harness.action('clear'); await nextTurn();
        await harness.action('disconnect');
        confirm('清除凭据'); await clearing;
        assert.deepEqual(deleted, []);
    } finally { harness.dispose(); }
});

test('credentials are not written when the connection changes during input', async () => {
    let finishInput, started;
    const inputStarted = new Promise(resolve => { started = resolve; });
    const writes = [];
    const harness = connectionHarness({ input: async settings => {
        if (!settings.password) { started(); return new Promise(resolve => { finishInput = resolve; }); }
        return 'fixture-password';
    }, store: async key => writes.push(key) });
    try {
        await harness.ready;
        const changing = harness.action('credentials');
        await inputStarted;
        await harness.action('disconnect');
        finishInput('fixture-user');
        await changing;
        assert.deepEqual(writes, []);
    } finally { finishInput?.(); harness.dispose(); }
});

test('connection initialization failure clears active state and permits retry', async () => {
    const source = fs.readFileSync(require.resolve('../extension.js'), 'utf8');
    const start = source.indexOf('const connectNow = async (');
    const end = source.indexOf('let configuringModels', start);
    assert.ok(start >= 0 && end > start);
    let loads = 0;
    const sandbox = {
        AbortController, clearTimeout, keepaliveTimer: undefined,
        temporaryAuthenticationFailure: () => false,
        configurationInProgress: () => false,
        syncSharedState: async () => {},
        sharedControl: require('../shared-control').createSharedControl(undefined, 58379),
        controlState: undefined, resumeSavedSession: false, keepaliveInfo: { state: 'idle' },
        loginRequiredReason: () => undefined,
        startListener: async () => true,
        syncDisposed: false, connectionVersion: 0,
        getHistory: () => ({ reload: async () => {} }),
        output: { show() {} }, trace() {}, status() {},
        transportCode: require('../bridge-stream').transportCode,
        context: { secrets: { get: async () => '{"username":"test","password":"dummy"}' } },
        require: () => { loads++; throw new Error('dependency failed'); }
    };
    vm.runInNewContext('let active, sharedState, connectPromise, listenerReady = false, automaticLoginBlocked = false, automaticRetryAt = 0, automaticFailures = 0; const sessionCooldown = { until: 0 }; const stop = () => { active?.abort(); active = undefined; connectPromise = undefined; };' + source.slice(start, end) + 'globalThis.connect = connect; globalThis.isActive = () => Boolean(active);', sandbox);
    for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(sandbox.connect(), /dependency failed/);
        assert.equal(sandbox.isActive(), false);
    }
    assert.equal(loads, 2);
});

test('startup registration and initial snapshot do not require a message round trip', () => {
    const manifest = require('../package.json');
    assert.ok(manifest.activationEvents.includes('onStartupFinished'));
    const snapshot = { status: '</script><script>bad()</script>', port: 58379, models: [] };
    const html = require('../dashboard').dashboardHtml(snapshot);
    assert.ok(!html.includes(snapshot.status));
    const serialized = html.match(/const initialState = (.*);/)[1];
    assert.deepEqual(JSON.parse(serialized), snapshot);
    assert.ok(html.includes('if (initialState) render(initialState)'));
    assert.ok(html.includes('data-command="diagnose"'));
    assert.ok(html.includes(`<span class="version-tag" title="GENAI Login v${manifest.version}">v${manifest.version}</span>`));
    assert.ok(html.indexOf('data-command="clear"') < html.indexOf('data-command="diagnose"'));
});

test('port action validates, cancels, resets and saves only user settings', async () => {
    const source = fs.readFileSync(require.resolve('../extension.js'), 'utf8');
    const start = source.indexOf('const port = async () =>');
    const end = source.indexOf('const actions =', start);
    for (const value of [undefined, '', '58480']) {
        const updates = [];
        const notices = [];
        const vscode = {
            ConfigurationTarget: { Global: 1 },
            workspace: { getConfiguration: () => ({ get: () => 58379, update: async (...args) => updates.push(args) }) },
            window: {
                showInputBox: async options => {
                    for (const valid of ['', '1024', '65535', ' 58480 ']) assert.equal(options.validateInput(valid), undefined);
                    for (const invalid of ['1023', '65536', '12.3', '-1', 'abc']) assert.ok(options.validateInput(invalid));
                    return value;
                },
                showInformationMessage: async message => notices.push(message),
                showErrorMessage: message => assert.fail(message)
            }
        };
        await vm.runInNewContext(source.slice(start, end) + 'port()', { vscode, stats: { port: 58379 } });
        assert.equal(updates.length, value === undefined ? 0 : 1);
        if (updates.length) {
            assert.equal(updates[0][0], 'port');
            assert.equal(updates[0][1], value === '' ? undefined : 58480);
            assert.equal(updates[0][2], 1);
            assert.ok(notices[0].includes('当前连接不变'));
        }
    }
    assert.ok(require('../dashboard').dashboardHtml().includes('data-command="port"'));
});

test('an occupied port with an unreachable status endpoint cannot deadlock listener startup', { timeout: 2000 }, async () => {
    const subscriptions = [];
    const source = fs.readFileSync(process.env.GENAI_EXTENSION_MODULE || require.resolve('../extension.js'), 'utf8');
    const disposable = { dispose() {} };
    const sandbox = {
        module: { exports: {} }, AbortController, AbortSignal, setTimeout, clearTimeout,
        setInterval: () => ({ unref() {} }), clearInterval() {},
        require: name => {
            if (name === './shared-control') return { ...require(sharedControlModule),
                requestSharedState: async () => { throw Object.assign(new Error('fixture refusal'), { code: 'ECONNREFUSED' }); } };
            if (name === 'vscode') return {
                workspace: { getConfiguration: () => ({ get: (key, fallback) => fallback }) },
                window: { createOutputChannel: () => ({ ...disposable, appendLine() {}, show() {} }),
                    registerWebviewViewProvider: () => disposable, showErrorMessage: async () => undefined },
                commands: { registerCommand: () => disposable }
            };
            if (name === 'node:http') return { createServer: () => {
                const server = Object.assign(new EventEmitter(), {
                    listen() { queueMicrotask(() => server.emit('error', Object.assign(new Error('occupied'), { code: 'EADDRINUSE' }))); },
                    close() {}, closeAllConnections() {}
                });
                return server;
            } };
            return require(name.startsWith('./') ? '../' + name.slice(2) : name);
        }
    };
    vm.runInNewContext(source, sandbox);
    try {
        await sandbox.module.exports.activate({ subscriptions, globalState: { get() {}, keys: () => [] },
            secrets: { get: () => assert.fail('port conflict must not log in') } });
    } finally { for (const subscription of subscriptions) subscription.dispose(); }
});

test('shared windows synchronize while hidden without loading authentication or changing credentials', async () => {
    const source = fs.readFileSync(process.env.GENAI_EXTENSION_MODULE || require.resolve('../extension.js'), 'utf8');
    const commands = new Map();
    const messages = [];
    const subscriptions = [];
    let provider, poll, unavailable = false, notices = 0, timerCleared = false;
    let fetches = 0, visibilityChanged, viewDisposed, pending = false, pendingSignal;
    const snapshot = { status: 'Connected :58480', port: 58480, connectedAt: 100,
        requests: 12, tokensIn: 34, tokensOut: 56, usageReports: 2, usageMissing: 0,
        models: [{ name: 'test-model', requests: 12 }], keepalive: { state: 'healthy', lastCheckAt: 200 } };
    const disposable = { dispose() {} };
    const fakeVscode = {
        workspace: { getConfiguration: () => ({ get: (key, fallback) => key === 'port' ? 58480 : fallback }) },
        window: {
            createOutputChannel: () => ({ ...disposable, appendLine() {}, show() {} }),
            registerWebviewViewProvider: (name, value, options) => {
                assert.equal(options.webviewOptions.retainContextWhenHidden, false);
                provider = value; return disposable;
            },
            showInformationMessage: async () => { notices++; },
            showErrorMessage: () => assert.fail('unexpected error'),
            showInputBox: () => assert.fail('observer must not request credentials')
        },
        commands: { registerCommand: (name, action) => { commands.set(name, action); return disposable; } }
    };
    const sandbox = {
        module: { exports: {} }, AbortController, AbortSignal, queueMicrotask,
        setTimeout, clearTimeout,
        setInterval: callback => { poll = callback; return { unref() {} }; },
        clearInterval: () => { timerCleared = true; poll = undefined; },
        peerRequest: async (port, command, options) => {
            fetches++;
            if (pending) {
                pendingSignal = options.signal;
                return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
            }
            assert.equal(port, 58480);
            assert.equal(command, 'status');
            if (unavailable) throw new Error('connection refused');
            return { service: 'genai-login', version: 1, state: snapshot };
        },
        require: name => {
            assert.ok(!['undici', './upstream', './auth', './browser-auth'].includes(name), `Observer loaded heavy dependency: ${name}`);
            if (name === './shared-control') return { ...require(sharedControlModule), requestSharedState: sandbox.peerRequest };
            if (name === 'vscode') return fakeVscode;
            if (name === 'node:http') return { createServer: () => {
                const server = Object.assign(new EventEmitter(), {
                    listen() { queueMicrotask(() => server.emit('error', Object.assign(new Error('occupied'), { code: 'EADDRINUSE' }))); },
                    closeAllConnections() {}, close() {}
                });
                return server;
            } };
            return require(name.startsWith('./') ? '../' + name.slice(2) : name);
        }
    };
    vm.runInNewContext(source, sandbox);
    const localHistory = { requests: 30, tokensIn: 340, tokensOut: 560 };
    sandbox.module.exports.activate({ subscriptions, globalState: {
        keys: () => [], get: key => key === 'usageHistory.summary.v2' ? localHistory : undefined, update: async () => {}
    }, secrets: {
        get: () => assert.fail('observer must not read credentials'),
        store: () => assert.fail('observer must not write credentials'),
        delete: () => assert.fail('observer must not delete credentials')
    } });
    try {
        await nextTurn();
        assert.equal(fetches, 1);
        assert.equal(typeof poll, 'function');
        assert.ok(commands.has('genai-login.diagnose'));
        assert.ok(require('../package.json').contributes.commands.some(command => command.command === 'genai-login.diagnose'));
        const view = { visible: false, webview: { postMessage: message => messages.push(message.data),
            onDidReceiveMessage: () => disposable },
            onDidChangeVisibility: callback => { visibilityChanged = callback; return disposable; },
            onDidDispose: callback => { viewDisposed = callback; return disposable; } };
        provider.resolveWebviewView(view);
        assert.equal(fetches, 1);
        view.visible = true; visibilityChanged();
        await nextTurn();
        assert.equal(messages.at(-1).status, snapshot.status);
        assert.equal(messages.at(-1).tokensOut, 56);
        assert.equal(messages.at(-1).models[0].name, 'test-model');
        assert.equal(messages.at(-1).history.requests, 30);
        snapshot.history = { requests: 2, tokensIn: 3, tokensOut: 4 };
        poll(); await nextTurn();
        assert.equal(messages.at(-1).history.requests, 30);
        snapshot.history = { requests: 31, tokensIn: 350, tokensOut: 570 };
        poll(); await nextTurn();
        assert.equal(messages.at(-1).history.requests, 31);
        snapshot.historyState = 'loading';
        poll(); await nextTurn();
        assert.equal(messages.at(-1).history.requests, 30);
        delete snapshot.historyState;
        assert.equal(notices, 0);
        snapshot.requests = 23;
        poll(); await nextTurn();
        assert.equal(messages.at(-1).requests, 23);
        pending = true;
        poll();
        await nextTurn();
        view.visible = false; visibilityChanged();
        assert.equal(pendingSignal.aborted, false);
        assert.equal(typeof poll, 'function');
        const hiddenFetches = fetches;
        await nextTurn();
        assert.equal(fetches, hiddenFetches);
        for (const subscription of subscriptions) subscription.dispose();
        assert.equal(pendingSignal.aborted, true);
        await nextTurn();
        assert.equal(poll, undefined);
        pending = false;
        viewDisposed();
        assert.equal(poll, undefined);
    } finally {
        for (const subscription of subscriptions) subscription.dispose();
    }
    assert.equal(timerCleared, true);
});

test('local access permits none metadata but requires host and bearer without Origin', () => {
    const source = fs.readFileSync(require.resolve('../extension.js'), 'utf8');
    const start = source.indexOf('const rejectLocalRequest =');
    const end = source.indexOf('const startListener =', start);
    assert.ok(start >= 0 && end > start);
    const check = (headers, port = 58379) => vm.runInNewContext(source.slice(start, end) + 'rejectLocalRequest(request)', { request: { headers }, stats: { port } });
    const base = { host: '127.0.0.1:58379', authorization: 'Bearer local-browser-session' };
    assert.equal(check(base), '');
    assert.equal(check({ ...base, host: '127.0.0.1:58480' }, 58480), '');
    assert.notEqual(check(base, 58480), '');
    assert.equal(check({ ...base, 'sec-fetch-site': 'none' }), '');
    for (const site of ['cross-site', 'same-site', 'same-origin', 'invalid']) {
        assert.notEqual(check({ ...base, 'sec-fetch-site': site }), '');
    }
    assert.notEqual(check({ ...base, origin: 'https://example.com' }), '');
    assert.notEqual(check({ ...base, authorization: 'wrong', 'sec-fetch-site': 'none' }), '');
    assert.notEqual(check({ ...base, authorization: undefined }), '');
    assert.notEqual(check({ ...base, host: 'example.com' }), '');
});
