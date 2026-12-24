const { test } = require('node:test');
const assert = require('node:assert/strict');
const { browserLogin } = require(process.env.GENAI_BROWSER_MODULE || '../browser-auth');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Session, ORIGIN } = require(process.env.GENAI_AUTH_MODULE || '../auth');

function isolatedHarness(mode, abortSignal = AbortSignal) {
    const children = [];
    const modulePath = process.env.GENAI_BROWSER_MODULE || require.resolve('../browser-auth');
    const moduleDirectory = path.dirname(modulePath);
    const authPath = path.join(moduleDirectory, 'auth.js');
    const source = fs.readFileSync(modulePath, 'utf8');
    const setup = `
        const Module = require('node:module');
        const load = Module._load;
        const mode = ${JSON.stringify(mode)};
        const { Session, ORIGIN } = require(${JSON.stringify(authPath)});
        Session.prototype.valid = async function () {
            const hasToken = (await this.jar.getCookieString(ORIGIN)).includes('worker-token');
            if (mode === 'deferred' && hasToken) {
                throw Object.assign(new Error('verification transport failure'), { code: 'BROWSER_SESSION_TRANSPORT' });
            }
            return hasToken;
        };
        Module._load = function (name, parent, isMain) {
            if (name !== 'playwright-core') return load.call(this, name, parent, isMain);
            const { chromium } = load.call(this, name, parent, isMain);
            return { chromium: { launch: async options => {
                const browser = await chromium.launch(options);
                process.on('message', message => {
                    if (message.type === 'test-close-browser') void browser.close();
                    if (message.type === 'test-return-to-umpass') {
                        void browser.contexts()[0].pages()[0].goto('https://websso.um.edu.mo/mfa-wait').catch(() => {});
                    }
                });
                if (mode === 'deferred') {
                    const closeBrowser = browser.close.bind(browser);
                    const closure = Promise.withResolvers();
                    process.on('message', message => {
                        if (message.type === 'test-release-closure') closure.resolve();
                    });
                    browser.close = async () => { await closeBrowser(); await closure.promise; };
                }
                const newContext = browser.newContext.bind(browser);
                browser.newContext = async () => {
                    const context = await newContext();
                    await context.route('**/*', route => {
                        if (mode === 'mfa-stalled') {
                            const url = new URL(route.request().url());
                            const umpass = 'https://websso.um.edu.mo';
                            const duo = 'https://api-1234abcd.duosecurity.com';
                            const html = body => route.fulfill({ contentType: 'text/html', body });
                            if (url.origin === ORIGIN) return html('<form action="' + umpass + '"><button>Continue with UMPASS</button></form>');
                            if (url.origin === umpass && route.request().method() === 'POST') {
                                return html('<script>location.href=' + JSON.stringify(duo) + ';</script>');
                            }
                            if (url.origin === umpass && url.pathname === '/') {
                                return html('<form method="post"><input name="UserName"><input name="Password" type="password"><button id="submitButton">Sign in</button></form>');
                            }
                            return html('<p>Waiting for verification</p>');
                        }
                        if (mode === 'failure') return route.abort('failed');
                        if (mode === 'unavailable') return route.fulfill({ status: 503, contentType: 'text/plain', headers: { 'retry-after': '60' }, body: 'unavailable' });
                        return route.fulfill({ contentType: 'text/html; charset=utf-8',
                            headers: { 'set-cookie': 'token=worker-token; Path=/; Secure; HttpOnly; SameSite=Lax' }, body: '<p>Verified</p>' });
                    });
                    return context;
                };
                return browser;
            } } };
        };
        process.argv[1] = ${JSON.stringify(modulePath)};
        Module.runMain();
    `;
    const launchChild = (filename, args, options) => {
        const { spawn } = require('node:child_process');
        const child = spawn(process.execPath, ['-e', setup], options);
        children.push(child);
        return child;
    };
    const sandbox = { module: { exports: {} }, __filename: modulePath, AbortController, AbortSignal: abortSignal, URL, Buffer,
        process,
        require: name => name === 'node:child_process' ? { fork: launchChild } :
            require(name.startsWith('./') ? path.resolve(moduleDirectory, name) : name) };
    vm.runInNewContext(source, sandbox);
    return { login: sandbox.module.exports.browserLogin, children };
}

test('authentication process startup failure rejects without waiting for an exit event', async () => {
    const { EventEmitter } = require('node:events');
    const source = fs.readFileSync(require.resolve('../browser-auth'), 'utf8');
    const sandbox = { module: { exports: {} }, __filename: require.resolve('../browser-auth'), AbortController, AbortSignal, URL, Buffer, process,
        require: name => name === 'node:child_process' ? { fork: () => {
            const child = Object.assign(new EventEmitter(), { send() {}, connected: false });
            queueMicrotask(() => {
                child.emit('error', Object.assign(new Error('spawn failed'), { code: 'EAGAIN' }));
                child.emit('close', -1);
            });
            return child;
        } } : require(name.startsWith('./') ? '../' + name.slice(2) : name) };
    vm.runInNewContext(source, sandbox);
    const session = new Session();
    session.valid = async () => false;
    await assert.rejects(sandbox.module.exports.browserLogin(session, {}), { code: 'EAGAIN' });
});

test('isolated Edge login returns cookies and releases the Playwright process after ordinary login', { timeout: 20000 }, async () => {
    const harness = isolatedHarness('success');
    const session = new Session();
    session.valid = async () => false;
    const traces = [];
    try {
        await harness.login(session, { username: 'test', password: 'dummy' }, AbortSignal.timeout(15000), message => traces.push(message));
        assert.ok((await session.jar.getCookieString(ORIGIN)).includes('worker-token'));
        assert.equal(harness.children[0].exitCode, 0);
        assert.ok(traces.includes('Browser session verified'));
        assert.ok(traces.includes('Temporary Edge closed'));
        assert.ok(!Object.keys(require.cache).some(path => path.includes('playwright-core')));
    } finally { for (const child of harness.children) if (child.exitCode === null) child.kill(); }
});

test('isolated Edge hands off the new session for verification before browser cleanup finishes', { timeout: 20000 }, async () => {
    const harness = isolatedHarness('deferred');
    const session = new Session();
    const traces = [];
    let deferred = 0;
    try {
        await assert.rejects(harness.login(session, {}, AbortSignal.timeout(15000), message => traces.push(message), undefined, false, true,
            { force: true, onVerificationDeferred: () => { deferred++; } }), { code: 'BROWSER_SESSION_TRANSPORT' });
        const child = harness.children[0];
        assert.equal(deferred, 1);
        assert.equal(await session.jar.getCookieString(ORIGIN), 'token=worker-token');
        assert.equal(child.exitCode, null);
        assert.ok(!traces.includes('Browser session verified'));
        const exited = new Promise(resolve => child.once('close', resolve));
        child.send({ type: 'test-release-closure' });
        assert.equal(await exited, 0);
        assert.ok(traces.includes('Temporary Edge closed'));
    } finally { for (const child of harness.children) if (child.exitCode === null) child.kill(); }
});

test('browser verification defers only a changed token with a temporary failure', async () => {
    for (const [token, status, expected] of [['new', 503, true], ['saved', 503, false], ['new', 403, false]]) {
        const session = new Session();
        await session.jar.setCookie('token=saved; Secure; Path=/', ORIGIN);
        session.valid = async () => { throw Object.assign(new Error('verification unavailable'), {
            code: 'SESSION_UNAVAILABLE', status, retryAfterMs: 30000
        }); };
        const page = { on() {}, goto: async () => {}, url: () => `${ORIGIN}/`, locator: () => ({}) };
        const context = { addCookies: async () => {}, newPage: async () => page,
            cookies: async () => [{ name: 'token', value: token, domain: 'chat.genai.um.edu.mo', path: '/', sameSite: 'Lax', expires: -1 }] };
        const launcher = { launch: async () => ({ newContext: async () => context, close: async () => {} }) };
        let deferred = false;
        await assert.rejects(browserLogin(session, {}, AbortSignal.timeout(2000), () => {}, launcher, false, true,
            { force: true, onVerificationDeferred: () => { deferred = true; } }), { code: 'SESSION_UNAVAILABLE', status });
        assert.equal(deferred, expected);
    }
});

test('isolated diagnostic browser and process are released by idempotent close', { timeout: 20000 }, async () => {
    const harness = isolatedHarness('success');
    const session = new Session();
    const controller = new AbortController();
    try {
        const close = await harness.login(session, {}, controller.signal, () => {}, undefined, true, true);
        assert.equal(harness.children[0].exitCode, null);
        await close(); await close(); controller.abort();
        assert.equal(harness.children[0].exitCode, 0);
        assert.ok((await session.jar.getCookieString(ORIGIN)).includes('worker-token'));
    } finally { controller.abort(); for (const child of harness.children) if (child.exitCode === null) child.kill(); }
});

test('manually closing diagnostic Edge releases its process without requiring disconnect', { timeout: 20000 }, async () => {
    const harness = isolatedHarness('success');
    const controller = new AbortController();
    try {
        const close = await harness.login(new Session(), {}, controller.signal, () => {}, undefined, true, true);
        const child = harness.children[0];
        const exited = new Promise(resolve => child.once('exit', resolve));
        child.send({ type: 'test-close-browser' });
        await exited;
        assert.equal(child.exitCode, 0);
        await close();
    } finally { controller.abort(); for (const child of harness.children) if (child.exitCode === null) child.kill(); }
});

test('isolated login cancellation and navigation failures terminate processes without publishing cookies', { timeout: 45000 }, async () => {
    for (const cancelled of [true, false]) {
        const harness = isolatedHarness('failure');
        const session = new Session();
        session.valid = async () => false;
        const controller = new AbortController();
        try {
            const pending = harness.login(session, {}, AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]), message => {
                if (cancelled && message === 'Starting temporary headless Edge') controller.abort();
            });
            await assert.rejects(pending);
            assert.equal(harness.children[0].exitCode, 0);
            assert.equal(await session.jar.getCookieString(ORIGIN), '');
        } finally { controller.abort(); for (const child of harness.children) if (child.exitCode === null) child.kill(); }
    }
});

test('isolated MFA deadline survives worker cleanup and differs from caller cancellation', { timeout: 35000 }, async context => {
    for (const source of ['login deadline', 'caller cancellation']) await context.test(source, { timeout: 15000 }, async subtest => {
        const deadline = new AbortController();
        const caller = new AbortController();
        const reason = new DOMException('Cancelled by caller', 'AbortError');
        const harness = isolatedHarness('mfa-stalled', {
            any: signals => AbortSignal.any(signals),
            timeout: milliseconds => milliseconds === 180000 ? deadline.signal : AbortSignal.timeout(milliseconds)
        });
        const traces = [];
        let visitedDuo = false;
        const session = new Session();
        try {
            const signal = AbortSignal.any([caller.signal, subtest.signal]);
            const login = harness.login(session, { username: 'test', password: 'dummy' }, signal, message => {
                traces.push(message);
                if (message.startsWith('Waiting for Duo')) {
                    visitedDuo = true;
                    harness.children[0].send({ type: 'test-return-to-umpass' });
                } else if (visitedDuo && message === 'Waiting for UMPASS / MFA') {
                    if (source === 'login deadline') deadline.abort(new DOMException('Login deadline', 'TimeoutError'));
                    else caller.abort(reason);
                }
            }, undefined, false, true, { force: true });
            if (source === 'login deadline') await assert.rejects(login, { code: 'MFA_TIMEOUT', name: 'TimeoutError', retryAuthentication: false });
            else await assert.rejects(login, error => error === reason);
            const code = source === 'login deadline' ? 'MFA_TIMEOUT' : 'AbortError';
            assert.ok(traces.includes('Browser login failed: phase=mfa code=' + code));
            assert.equal(traces.filter(message => message.startsWith('Submitting credentials once')).length, 1);
            assert.ok(traces.includes('Temporary Edge closed'));
            assert.equal(harness.children[0].exitCode, 0);
            assert.equal(await session.jar.getCookieString(ORIGIN), '');
        } catch (error) {
            subtest.diagnostic(traces.join('\n'));
            throw error;
        } finally {
            caller.abort();
            for (const child of harness.children) if (child.exitCode === null && child.signalCode === null) child.kill();
        }
    });
});

test('isolated authentication errors preserve recovery safety, status and Retry-After', { timeout: 20000 }, async context => {
    const harness = isolatedHarness('unavailable');
    const session = new Session();
    session.valid = async () => false;
    const traces = [];
    try {
        await assert.rejects(harness.login(session, {}, AbortSignal.timeout(15000), message => traces.push(message)), {
            code: 'SESSION_UNAVAILABLE', status: 503, retryAfterMs: 60000, retryAuthentication: true
        });
        assert.equal(harness.children[0].exitCode, 0);
        assert.equal(await session.jar.getCookieString(ORIGIN), '');
    } catch (error) {
        context.diagnostic(`Authentication stages: ${JSON.stringify(traces)}`);
        error.message += `; stages=${JSON.stringify(traces)}`;
        throw error;
    } finally { for (const child of harness.children) if (child.exitCode === null) child.kill(); }
});

test('visible diagnostic login retains Edge until disconnect', async () => {
    let closed = false;
    let launchOptions;
    const traces = [];
    const controller = new AbortController();
    const page = { on: () => {}, goto: async () => {}, url: () => 'https://chat.genai.um.edu.mo/', locator: () => ({}) };
    const browser = { close: async () => { closed = true; }, newContext: async () => ({ newPage: async () => page, cookies: async () => [{ name: 'token', value: 'test', domain: 'chat.genai.um.edu.mo', path: '/', sameSite: 'Lax', expires: -1 }] }) };
    await browserLogin({ valid: async () => true, jar: { setCookie: async () => {} } }, {}, controller.signal, message => traces.push(message), { launch: async options => { launchOptions = options; return browser; } }, true, false);
    assert.equal(launchOptions.headless, false);
    assert.ok(traces.includes('Starting temporary visible Edge (diagnostic)'));
    assert.equal(closed, false);
    controller.abort();
    assert.equal(closed, true);
});
test('valid saved session does not even load Playwright', () => {
    const { spawnSync } = require('node:child_process');
    const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(require.resolve('../browser-auth'))}).browserLogin({valid: async () => true}, {}).then(() => { if (Object.keys(require.cache).some(file => file.includes('playwright-core'))) process.exitCode = 1; });`]);
    assert.equal(result.status, 0, result.stderr?.toString());
});
test('transient session check failure does not start a new login', async () => {
    await assert.rejects(browserLogin({ valid: async () => { throw Object.assign(new Error('unavailable'), { code: 'SESSION_UNAVAILABLE' }); } }, {}, undefined, () => {}, { launch: () => assert.fail('unexpected launch') }), { code: 'SESSION_UNAVAILABLE' });
});
test('session-check deadline expiry is retryable without replacing the outer login deadline', async () => {
    const timeouts = [];
    const sandbox = { module: { exports: {} }, __filename: require.resolve('../browser-auth'), AbortController, URL, Buffer, process,
        AbortSignal: { any: signals => AbortSignal.any(signals), timeout: milliseconds => {
            const controller = new AbortController();
            timeouts.push({ milliseconds, controller });
            return controller.signal;
        } },
        require: name => require(name.startsWith('./') ? '../' + name.slice(2) : name) };
    vm.runInNewContext(fs.readFileSync(process.env.GENAI_BROWSER_MODULE || require.resolve('../browser-auth'), 'utf8'), sandbox);
    let checks = 0;
    await assert.rejects(sandbox.module.exports.browserLogin({ valid: async signal => {
        checks++;
        assert.equal(timeouts.at(-1).milliseconds, 30000);
        timeouts.at(-1).controller.abort(new DOMException('Check deadline', 'TimeoutError'));
        signal.throwIfAborted();
    } }, {}, undefined, () => {}, { launch: () => assert.fail('unexpected launch') }), {
        name: 'Error', code: 'SESSION_CHECK_TIMEOUT'
    });
    assert.equal(checks, 2);
    assert.deepEqual(timeouts.map(item => item.milliseconds), [180000, 30000, 30000]);
    assert.equal(timeouts[0].controller.signal.aborted, false);
});
test('parent cancellation and login deadlines never become retryable session-check timeouts', async () => {
    for (const name of ['AbortError', 'TimeoutError']) {
        const controller = new AbortController();
        const reason = new DOMException('Outer signal stopped', name);
        let checks = 0;
        await assert.rejects(browserLogin({ valid: async () => {
            checks++;
            controller.abort(reason);
            throw new DOMException('Check timed out too', 'TimeoutError');
        } }, {}, controller.signal, () => {}, { launch: () => assert.fail('unexpected launch') }), error => error === reason);
        assert.equal(checks, 1);
    }
});
test('cancelling the timeout retry never opens a browser or performs another check', async () => {
    const controller = new AbortController();
    let checks = 0;
    await assert.rejects(browserLogin({ valid: async () => {
        checks++;
        throw new DOMException('Check timed out', 'TimeoutError');
    } }, {}, controller.signal, message => {
        if (message === 'Saved session check timed out; retry 1/1 in 1000ms') controller.abort();
    }, { launch: () => assert.fail('unexpected launch') }, false, true, { recoverSession: true }), { name: 'AbortError' });
    assert.equal(checks, 1);
});
test('explicit reconnect can recover a timed-out check without forcing repeated MFA', async () => {
    let checks = 0, launches = 0, closed = 0;
    const page = { on() {}, goto: async () => {}, url: () => ORIGIN + '/', locator: () => ({}) };
    await browserLogin({ valid: async () => {
        if (++checks <= 2) throw new DOMException('Check timed out', 'TimeoutError');
        return true;
    }, jar: { setCookie: async () => {} } }, {}, undefined, () => {}, { launch: async () => {
        launches++;
        return { close: async () => { closed++; }, newContext: async () => ({ newPage: async () => page,
            cookies: async () => [{ name: 'token', value: 'fresh', domain: 'chat.genai.um.edu.mo', path: '/', sameSite: 'Lax', expires: -1 }] }) };
    } }, false, true, { recoverSession: true });
    assert.equal(checks, 3);
    assert.equal(launches, 1);
    assert.equal(closed, 1);
});
test('saved session check retries gateway and transport failures without opening a browser', async () => {
    let checks = 0;
    await browserLogin({ valid: async () => {
        checks++;
        if (checks === 1) throw Object.assign(new Error('unavailable'), { code: 'SESSION_UNAVAILABLE', status: 503 });
        if (checks === 2) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
        return true;
    } }, {}, AbortSignal.timeout(10000), () => {}, { launch: () => assert.fail('unexpected launch') });
    assert.equal(checks, 3);
});
test('a session rejected after a timed-out check starts exactly one browser login', async () => {
    let checks = 0, launches = 0, closed = 0;
    const page = { on() {}, goto: async () => {}, url: () => ORIGIN + '/', locator: () => ({}) };
    await browserLogin({ valid: async () => {
        checks++;
        if (checks === 1) throw new DOMException('Check timed out', 'TimeoutError');
        return checks > 2;
    }, jar: { setCookie: async () => {} } }, {}, undefined, () => {}, { launch: async () => {
        launches++;
        return { close: async () => { closed++; }, newContext: async () => ({ newPage: async () => page,
            cookies: async () => [{ name: 'token', value: 'fresh', domain: 'chat.genai.um.edu.mo', path: '/', sameSite: 'Lax', expires: -1 }] }) };
    } });
    assert.equal(checks, 3);
    assert.equal(launches, 1);
    assert.equal(closed, 1);
});
test('explicit reconnect can open the home page after bounded saved-session failures', async () => {
    let checks = 0;
    let closed = 0;
    const visits = [];
    const page = { on() {}, goto: async url => { visits.push(url); }, url: () => ORIGIN + '/', locator: () => ({}) };
    const browser = { close: async () => { closed++; }, newContext: async () => ({ newPage: async () => page,
        cookies: async () => [{ name: 'token', value: 'fresh', domain: 'chat.genai.um.edu.mo', path: '/', sameSite: 'Lax', expires: -1 }] }) };
    await browserLogin({ valid: async () => {
        if (++checks <= 3) throw Object.assign(new Error('unavailable'), { code: 'SESSION_UNAVAILABLE', status: 503 });
        return true;
    }, jar: { setCookie: async () => {} } }, {}, AbortSignal.timeout(10000), () => {}, { launch: async () => browser }, false, true, { recoverSession: true });
    assert.equal(checks, 4);
    assert.deepEqual(visits, [ORIGIN + '/']);
    assert.equal(closed, 1);
});
test('automatic transport recovery opens GENAI home once after consecutive connection resets', async () => {
    let checks = 0, launches = 0, closed = 0;
    const visits = [];
    const page = { on() {}, goto: async url => { visits.push(url); }, url: () => ORIGIN + '/', locator: () => ({}) };
    await browserLogin({ valid: async () => {
        if (++checks <= 3) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
        return true;
    }, jar: { setCookie: async () => {} } }, {}, AbortSignal.timeout(10000), () => {}, { launch: async () => {
        launches++;
        return { close: async () => { closed++; }, newContext: async () => ({ newPage: async () => page,
            cookies: async () => [{ name: 'token', value: 'fresh', domain: 'chat.genai.um.edu.mo', path: '/', sameSite: 'Lax', expires: -1 }] }) };
    } }, false, true, { recoverSession: true });
    assert.equal(checks, 4);
    assert.equal(launches, 1);
    assert.equal(closed, 1);
    assert.deepEqual(visits, [ORIGIN + '/']);
});
test('saved-session failure without recovery remains bounded without launching MFA', async () => {
    let checks = 0;
    await assert.rejects(browserLogin({ valid: async () => {
        checks++;
        throw Object.assign(new Error('unavailable'), { code: 'SESSION_UNAVAILABLE', status: 503 });
    } }, {}, AbortSignal.timeout(10000), () => {}, { launch: () => assert.fail('unexpected launch') }), { code: 'SESSION_UNAVAILABLE', status: 503 });
    assert.equal(checks, 3);
});
test('saved-session recovery respects rate limits, forbidden responses and cancellation', async () => {
    for (const failure of [{ status: 403 }, { status: 429 }, { status: 503, retryAfterMs: 60000 }]) {
        let checks = 0;
        await assert.rejects(browserLogin({ valid: async () => {
            checks++;
            throw Object.assign(new Error('unavailable'), { code: 'SESSION_UNAVAILABLE', ...failure });
        } }, {}, undefined, () => {}, { launch: () => assert.fail('unexpected launch') }, false, true, { recoverSession: true }), { code: 'SESSION_UNAVAILABLE', ...failure });
        assert.equal(checks, 1);
    }
    const controller = new AbortController();
    let checks = 0;
    await assert.rejects(browserLogin({ valid: async () => {
        checks++;
        throw Object.assign(new Error('unavailable'), { code: 'SESSION_UNAVAILABLE', status: 503 });
    } }, {}, controller.signal, message => { if (message.includes('retry')) controller.abort(); },
    { launch: () => assert.fail('unexpected launch') }, false, true, { recoverSession: true }), { name: 'AbortError' });
    assert.equal(checks, 1);
});
test('explicit reconnect observes the final Retry-After before opening the home page', async () => {
    const controller = new AbortController();
    let checks = 0;
    let cancellation;
    try {
        await assert.rejects(browserLogin({ valid: async () => {
            checks++;
            throw Object.assign(new Error('unavailable'), { code: 'SESSION_UNAVAILABLE', status: 503, retryAfterMs: 100 });
        } }, {}, AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]), message => {
            if (message.startsWith('Saved session check unavailable')) cancellation = setTimeout(() => controller.abort(), 10);
        }, { launch: () => assert.fail('browser opened before Retry-After') }, false, true, { recoverSession: true }), { name: 'AbortError' });
        assert.equal(checks, 3);
    } finally { clearTimeout(cancellation); controller.abort(); }
});
test('forced ordinary login closes Edge after verification', async () => {
    let closed = 0;
    let checks = 0;
    const page = { on() {}, goto: async () => {}, url: () => 'https://chat.genai.um.edu.mo/', locator: () => ({}) };
    const browser = { close: async () => { closed++; }, newContext: async () => ({ newPage: async () => page,
        cookies: async () => [{ name: 'token', value: 'dummy', domain: 'chat.genai.um.edu.mo', path: '/', sameSite: 'Lax', expires: -1 }] }) };
    await browserLogin({ valid: async () => { checks++; return true; }, jar: { setCookie: async () => {} } }, {}, undefined, () => {}, { launch: async () => browser }, false, true, { force: true });
    assert.equal(checks, 1);
    assert.equal(closed, 1);
});
test('browser closes on navigation failure', async () => {
    let closed = false;
    const traces = [];
    const browser = { close: async () => { closed = true; }, newContext: async () => ({ newPage: async () => ({ on: () => {}, goto: async () => { throw new Error('navigation failed'); } }) }) };
    await assert.rejects(browserLogin({ valid: async () => false }, {}, undefined, message => traces.push(message), { launch: async () => browser }), /navigation failed/);
    assert.ok(closed);
    assert.ok(traces.includes('Browser login failed: phase=webui-entry code=Error'));
    assert.ok(!traces.some(message => message.includes('navigation failed')));
});
test('callback verification recovers a connection reset without restarting browser authentication', async () => {
    let checks = 0;
    let navigations = 0;
    let closed = 0;
    const page = { on() {}, goto: async () => { navigations++; }, url: () => ORIGIN + '/', locator: () => ({}) };
    const browser = { close: async () => { closed++; }, newContext: async () => ({ newPage: async () => page,
        cookies: async () => [{ name: 'token', value: 'fresh', domain: 'chat.genai.um.edu.mo', path: '/', sameSite: 'Lax', expires: -1 }] }) };
    await browserLogin({ jar: { setCookie: async () => {} }, valid: async () => {
        if (++checks === 1) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
        return true;
    } }, {}, AbortSignal.timeout(5000), () => {}, { launch: async () => browser }, false, true, { force: true });
    assert.equal(checks, 2);
    assert.equal(navigations, 1);
    assert.equal(closed, 1);
});
test('identity diagnostics log route categories without authentication parameters', async () => {
    const traces = [];
    const listeners = new Map();
    const secret = 'private-authentication-value';
    const url = `https://login.um.edu.mo/auth/realms/private-realm/login-actions/required-action?code=${secret}#${secret}`;
    const frame = { url: () => url };
    const request = { url: () => url, frame: () => frame, isNavigationRequest: () => true, failure: () => ({ errorText: `net::ERR_CONNECTION_RESET ${secret}` }) };
    const page = {
        on: (event, handler) => listeners.set(event, handler), mainFrame: () => frame,
        url: () => 'https://chat.genai.um.edu.mo/', locator: () => ({}),
        goto: async () => {
            listeners.get('framenavigated')(frame);
            listeners.get('response')({ request: () => request, frame: () => frame, url: () => url, status: () => 400 });
            listeners.get('requestfailed')(request);
        }
    };
    let checks = 0;
    const browser = { close: async () => {}, newContext: async () => ({ newPage: async () => page, cookies: async () => [{ name: 'token', value: secret, domain: 'chat.genai.um.edu.mo', path: '/', sameSite: 'Lax', expires: -1 }] }) };
    for (const headless of [true, false]) {
        traces.length = 0;
        checks = 0;
        await browserLogin({ valid: async () => ++checks > 1, jar: { setCookie: async () => {} } }, {}, undefined,
            message => traces.push(message), { launch: async () => browser }, false, headless);
        assert.equal(traces.includes('Authentication navigation: host=login.um.edu.mo route=required-action'), !headless);
        assert.ok(traces.includes('Authentication response: host=login.um.edu.mo route=required-action status=400'));
        assert.ok(traces.includes('Authentication navigation failed: host=login.um.edu.mo route=required-action code=ERR_CONNECTION_RESET'));
        assert.ok(!traces.some(message => message.includes(secret) || message.includes('private-realm')));
    }
});
