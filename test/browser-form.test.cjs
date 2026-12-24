const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { browserLogin } = require(process.env.GENAI_BROWSER_MODULE || '../browser-auth');
const { Session, ORIGIN } = require(process.env.GENAI_AUTH_MODULE || '../auth');
const { dashboardHtml } = require(process.env.GENAI_DASHBOARD_MODULE || '../dashboard');
test('headless connection reuses saved cookies and verifies the session through Edge instead of Node fetch', { timeout: 20000 }, async () => {
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    const session = new Session();
    await session.jar.setCookie('token=saved; Secure; HttpOnly; Path=/; SameSite=Lax', ORIGIN);
    const request = session.request.bind(session);
    session.request = (url, settings) => {
        assert.equal(typeof settings.fetch, 'function', 'session verification must use the browser network');
        return request(url, settings);
    };
    const visits = [];
    try {
        const context = await browser.newContext();
        await context.route('**/*', route => {
            const url = new URL(route.request().url());
            visits.push(url.pathname);
            assert.equal(url.origin, ORIGIN);
            assert.match(route.request().headers().cookie || '', /token=saved/);
            if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<p>Signed in</p>' });
            assert.equal(url.pathname, '/api/v1/auths/');
            return route.fulfill({ contentType: 'application/json', headers: { 'set-cookie': 'token=refreshed; Secure; HttpOnly; Path=/; SameSite=Lax' }, body: '{}' });
        });
        await browserLogin(session, {}, AbortSignal.timeout(15000), () => {}, { launch: async options => {
            assert.equal(options.headless, true);
            return { newContext: async () => context, close: () => browser.close() };
        } }, false, true, { force: true });
        assert.deepEqual(visits, ['/', '/api/v1/auths/']);
        assert.equal(await session.jar.getCookieString(ORIGIN), 'token=refreshed');
        assert.equal(browser.isConnected(), false);
    } finally { await browser.close(); }
});
describe('browser session verification', () => {
    let browser;
    before(async () => { browser = await chromium.launch({ channel: 'msedge', headless: true, timeout: 20000 }); });
    after(async () => { await browser?.close(); });
    for (const mode of ['identity navigation', 'temporary fetch failure', 'opaque redirect']) {
        test(`${mode} during browser session verification does not abort login`, { timeout: 15000 }, () => verifyNavigation(browser, mode));
    }
});

async function verifyNavigation(browser, mode) {
    const session = new Session();
    await session.jar.setCookie('token=stale; Secure; HttpOnly; Path=/', ORIGIN);
    const traces = [];
    let checks = 0;
    const context = await browser.newContext();
    try {
        const page = await context.newPage();
        await context.route('**/*', async route => {
            const url = new URL(route.request().url());
            if (url.origin === ORIGIN && url.pathname === '/') return route.fulfill({ contentType: 'text/html',
                body: '<button onclick="location.href=\'/oauth/oidc/login\'">Continue with UMPASS</button>' });
            if (url.origin === ORIGIN && url.pathname === '/oauth/oidc/login') return route.fulfill({ contentType: 'text/html',
                body: '<script>location.href="https://login.um.edu.mo/identity"</script>' });
            if (url.origin === ORIGIN && url.pathname === '/api/v1/auths/') {
                checks++;
                if (checks === 1) {
                    if (mode === 'temporary fetch failure') return route.abort('connectionreset');
                    if (mode === 'opaque redirect') return route.fulfill({ status: 302, headers: { location: '/auth' } });
                    await page.goto('https://login.um.edu.mo/identity', { waitUntil: 'domcontentloaded' }).catch(error => {
                        if (!page.isClosed()) throw error;
                    });
                    return route.abort().catch(() => {});
                }
                return route.fulfill({ contentType: 'application/json',
                    headers: { 'set-cookie': 'token=fresh; Secure; HttpOnly; Path=/' }, body: '{}' });
            }
            if (url.origin === 'https://login.um.edu.mo') return route.fulfill({ contentType: 'text/html',
                body: `<script>location.href='${ORIGIN}/oauth/oidc/callback'</script>` });
            if (url.origin === ORIGIN && url.pathname === '/oauth/oidc/callback') return route.fulfill({ contentType: 'text/html',
                headers: { 'set-cookie': 'token=fresh; Secure; HttpOnly; Path=/' }, body: '<p>Signed in</p>' });
            return route.fulfill({ status: 404 });
        });
        await browserLogin(session, {}, AbortSignal.timeout(10000), message => traces.push(message),
            { launch: async () => ({ newContext: async () => ({ addCookies: cookies => context.addCookies(cookies),
                newPage: async () => page, cookies: address => context.cookies(address) }), close: () => context.close() }) }, false, true, { force: true });
        assert.equal(checks, 2);
        assert.ok(traces.includes('Browser session verified'));
        assert.ok(!traces.some(message => message.startsWith('Filling verified')));
        assert.equal(await session.jar.getCookieString(ORIGIN), 'token=fresh');
    } finally { await context.close(); }
}
test('ADFS duplicate username fields only fill visible password form', async () => {
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    try {
        const page = await browser.newPage();
        await page.setContent('<form><input name="UserName" type="email"><input name="Password" type="password"></form><form><input name="UserName" type="hidden" value="unchanged"></form>');
        const password = page.locator('input[name="Password"][type="password"]');
        await assert.rejects(page.locator('input[name="UserName"]').fill('test'), /strict mode violation/);
        const form = page.locator('form').filter({ has: password });
        await form.locator('input[name="UserName"]:visible').fill('test');
        assert.equal(await page.locator('input[type="email"]').inputValue(), 'test');
        assert.equal(await page.locator('input[type="hidden"]').inputValue(), 'unchanged');
    } finally { await browser.close(); }
});
test('browser login starts at the WebUI home and recovers a temporarily unavailable entry', { timeout: 20000 }, async () => {
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    const jar = new Session().jar;
    const visits = [];
    const traces = [];
    let homeRequests = 0;
    let loginRequests = 0;
    let verified = 0;
    try {
        const context = await browser.newContext();
        await context.route('**/*', route => {
            const url = new URL(route.request().url());
            visits.push(url.pathname);
            if (url.origin !== ORIGIN) return route.fulfill({ status: 404 });
            if (url.pathname === '/') {
                homeRequests++;
                if (homeRequests === 1) return route.fulfill({ status: 503, contentType: 'text/plain', body: 'no healthy upstream' });
                return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<script>location.href="/auth?redirect=%2F"</script>' });
            }
            if (url.pathname === '/auth') return route.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'set-cookie': 'routing=not-a-login; Path=/; Secure' },
                body: '<button onclick="location.href=\'/oauth/oidc/login\'">Continue with UMPASS</button>' });
            if (url.pathname === '/oauth/oidc/login') {
                loginRequests++;
                if (homeRequests < 2 || loginRequests === 1) return route.fulfill({ status: 503, contentType: 'text/plain', body: 'no healthy upstream' });
                return route.fulfill({ contentType: 'text/html', headers: { 'set-cookie': 'token=fresh; Path=/; Secure; HttpOnly' },
                    body: '<script>location.href="/"</script>' });
            }
            return route.fulfill({ status: 404 });
        });
        await browserLogin({ jar, valid: async () => {
            verified++;
            assert.equal((await jar.getCookies(ORIGIN)).some(cookie => cookie.key === 'token' && cookie.value === 'fresh'), true);
            return true;
        } }, {}, AbortSignal.timeout(15000), message => traces.push(message),
        { launch: async () => ({ newContext: async () => context, close: () => browser.close() }) }, false, true, { force: true });
        assert.equal(visits[0], '/');
        assert.equal(loginRequests, 2);
        assert.equal(verified, 1);
        assert.ok(traces.includes('Browser session verified'));
        assert.ok(!traces.some(message => message.includes('no healthy upstream')));
    } finally { await browser.close(); }
});
test('unavailable home pages stop after bounded retries without validating a session or submitting credentials', { timeout: 20000 }, async () => {
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    try {
        for (const scenario of [{ status: 503, attempts: 3 }, { status: 403, attempts: 1 }, { status: 429, attempts: 1 },
            { status: 503, attempts: 1, retryAfter: '60' }, { status: 503, attempts: 1, cancel: true }]) {
            const context = await browser.newContext();
            const controller = new AbortController();
            let requests = 0;
            await context.route('**/*', route => {
                assert.equal(new URL(route.request().url()).pathname, '/');
                assert.equal(route.request().method(), 'GET');
                requests++;
                return route.fulfill({ status: scenario.status, contentType: 'text/plain', body: 'no healthy upstream',
                    headers: scenario.retryAfter ? { 'retry-after': scenario.retryAfter } : {} });
            });
            await assert.rejects(browserLogin({ jar: new Session().jar, valid: () => assert.fail('error pages are not authenticated callbacks') }, {},
                AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]), message => { if (scenario.cancel && message.includes('retry')) controller.abort(); },
                { launch: async () => ({ newContext: async () => context, close: () => context.close() }) }, false, true, { force: true }),
            scenario.cancel ? { name: 'AbortError' } : { code: 'SESSION_UNAVAILABLE', status: scenario.status });
            assert.equal(requests, scenario.attempts);
        }
    } finally { await browser.close(); }
});
for (const mode of ['button', 'Enter', 'callback unavailable', 'callback timeout', 'Duo device confirmation', 'Duo Chinese device confirmation', 'Duo Chinese link confirmation', 'Duo lookalike host', 'Duo incomplete confirmation', 'Duo automatic redirect', 'Duo HTTP 503', 'Duo connection timeout']) test(`MFA callback is not bounded by the submit action timeout (${mode})`, async () => {
    const submitButton = mode !== 'Enter';
    const duo = mode.startsWith('Duo');
    const chinese = mode.startsWith('Duo Chinese');
    const blocked = mode === 'Duo lookalike host' || mode === 'Duo incomplete confirmation';
    const duoTimeout = mode === 'Duo connection timeout';
    const duo503 = mode === 'Duo HTTP 503';
    const directRedirect = mode === 'Duo automatic redirect';
    const duoOrigin = mode === 'Duo lookalike host' ? 'https://api-46ba0059.duosecurity.com.invalid' : 'https://api-46ba0059.duosecurity.com';
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    let approve;
    const approval = new Promise(resolve => { approve = resolve; });
    let submissions = 0;
    let remembered = 0;
    const traces = [];
    const jar = new Session().jar;
    try {
        const context = await browser.newContext();
        await context.route('**/*', async route => {
            const url = new URL(route.request().url());
            if (url.origin === ORIGIN && url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<script>location.href="/auth?redirect=%2F"</script>' });
            if (url.origin === ORIGIN && url.pathname === '/auth') {
                const label = chinese ? '\u4f7f\u7528 UMPASS \u7ee7\u7eed' : 'Continue with UMPASS';
                return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<button onclick="location.href='/oauth/oidc/login'">${label}</button>` });
            }
            if (url.origin === ORIGIN && url.pathname === '/oauth/oidc/login') {
                return route.fulfill({ contentType: 'text/html', body: '<script>location.href="https://websso.um.edu.mo/adfs/ls/"</script>' });
            }
            if (url.origin === 'https://websso.um.edu.mo') {
                if (route.request().method() === 'POST') {
                    submissions++;
                    await approval;
                    const destination = duo ? `${duoOrigin}/remember` : `${ORIGIN}/oauth/oidc/callback`;
                    return route.fulfill({ contentType: 'text/html', body: `<script>location.href="${destination}"</script>` });
                }
                return route.fulfill({ contentType: 'text/html', body: `<form method="post"><input name="UserName"><input name="Password" type="password"><button${submitButton ? ' id="submitButton"' : ''} type="submit">Sign in</button></form>` });
            }
            if (url.origin === duoOrigin) {
                if (url.pathname === '/trust') {
                    remembered++;
                    return route.fulfill({ contentType: 'text/html', body: `<script>location.href="${ORIGIN}/oauth/oidc/callback"</script>` });
                }
                if (url.pathname === '/remember') {
                    if (duoTimeout) return route.abort('timedout');
                    if (duo503) return route.fulfill({ status: 503, headers: { 'retry-after': '6' }, body: 'unavailable' });
                    if (directRedirect) return route.fulfill({ contentType: 'text/html', body: `<script>location.href="${ORIGIN}/oauth/oidc/callback"</script>` });
                    const rememberText = chinese ? '\u662f\uff0c\u8fd9\u662f\u6211\u7684\u8bbe\u5907' : 'Yes, this is my device';
                    const declineText = chinese ? '\u4e0d\u662f\uff0c\u5176\u4ed6\u4eba\u4f1a\u4f7f\u7528\u6b64\u8bbe\u5907' : 'No, other people use this device';
                    const remember = `<button onclick="location.href='/trust'">${rememberText}</button>`;
                    const decline = mode === 'Duo incomplete confirmation' ? '' : mode === 'Duo Chinese link confirmation' ? `<a href="/decline">${declineText}</a>` : `<button onclick="location.href='/decline'">${declineText}</button>`;
                    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: remember + decline });
                }
                assert.fail('must not decline remembering the Duo device');
            }
            if (url.origin === ORIGIN && url.pathname === '/oauth/oidc/callback') {
                if (mode === 'callback unavailable') return route.fulfill({ status: 503, contentType: 'text/plain', body: 'unavailable' });
                return route.fulfill({ contentType: 'text/html', headers: { 'set-cookie': 'token=test; Path=/; Secure; HttpOnly; SameSite=Lax' }, body: '<p>Signed in</p>' });
            }
            return route.fulfill({ status: 404 });
        });
        const page = await context.newPage();
        page.setDefaultTimeout(1000);
        const session = { jar, valid: async () => {
            const tokenPresent = (await jar.getCookieString(ORIGIN)).includes('token=test');
            if (tokenPresent && mode === 'callback timeout') throw new DOMException('Callback check timed out', 'TimeoutError');
            return tokenPresent;
        } };
        const login = browserLogin(session, { username: 'test', password: 'test-password' }, AbortSignal.timeout(10000), message => {
            traces.push(message);
            if (message === 'Credentials submitted; waiting for MFA / redirect') approve();
        }, { launch: async () => ({ newContext: async () => ({ newPage: async () => page, cookies: url => context.cookies(url) }), close: () => browser.close() }) }).catch(error => {
            error.message += `; submissions=${submissions}; stages=${JSON.stringify(traces)}`;
            throw error;
        });
        if (mode === 'callback unavailable') await assert.rejects(login, { code: 'SESSION_UNAVAILABLE', status: 503, retryAuthentication: false });
        else if (mode === 'callback timeout') await assert.rejects(login, { name: 'Error', code: 'SESSION_CHECK_TIMEOUT', retryAuthentication: false });
        else if (duoTimeout || duo503) {
            await assert.rejects(login, { code: 'DUO_UNAVAILABLE', retryAuthentication: false,
                ...(duo503 ? { status: 503, retryAfterMs: 6000 } : {}) });
            assert.ok(traces.some(line => line.includes(duo503 ? 'route=other status=503' : 'route=other code=ERR_TIMED_OUT')));
            assert.ok(traces.includes('Browser login failed: phase=duo-navigation code=DUO_UNAVAILABLE'));
            assert.equal(browser.isConnected(), false);
        } else if (blocked) await assert.rejects(login, { name: 'AbortError' });
        else await login;
        assert.equal(submissions, 1);
        const expectsRemember = duo && !blocked && !directRedirect && !duoTimeout && !duo503;
        assert.equal(remembered, expectsRemember ? 1 : 0);
        assert.equal(traces.includes('Duo device confirmation detected; remembering this device'), expectsRemember);
        assert.equal(traces.includes('Browser session verified'), !blocked && !duoTimeout && !duo503 && !mode.startsWith('callback '));
    } finally { approve(); await browser.close(); }
});

test('Dashboard states and controls remain usable on narrow and wide views', { timeout: 20000 }, async () => {
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    try {
        const context = await browser.newContext();
        await context.addInitScript(() => {
            globalThis.dashboardCommands = [];
            globalThis.acquireVsCodeApi = () => ({ postMessage: message => globalThis.dashboardCommands.push(message.command) });
            globalThis.dashboardTimers = new Set();
            const schedule = globalThis.setInterval.bind(globalThis);
            const cancel = globalThis.clearInterval.bind(globalThis);
            globalThis.setInterval = (callback, milliseconds, ...args) => {
                const timer = schedule(callback, milliseconds, ...args);
                if (milliseconds === 1000) globalThis.dashboardTimers.add(timer);
                return timer;
            };
            globalThis.clearInterval = timer => { globalThis.dashboardTimers.delete(timer); cancel(timer); };
        });
        await context.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: dashboardHtml({
            status: 'Disconnected', connection: 'disconnected', active: false, listening: false,
            port: 58379, models: [], keepalive: { state: 'idle' }
        }) }));
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.goto('http://genai-dashboard.test/');
        await page.waitForFunction(() => globalThis.dashboardCommands.includes('ready'));
        assert.equal(await page.title(), 'GENAI Login');
        assert.match(await page.locator('h1').textContent(), /^GENAI Login/);
        const render = state => page.evaluate(data => globalThis.dispatchEvent(new MessageEvent('message', { data: { type: 'state', data } })), state);
        const base = { port: 58379, models: [], keepalive: { state: 'idle' } };
        assert.equal(await page.locator('#status-dot').getAttribute('class'), 'status-dot ');
        assert.equal(await page.locator('#history-cost').textContent(), '估算 USD --');
        assert.equal(await page.locator('[data-command="connect"]').isEnabled(), true);
        assert.equal(await page.locator('[data-command="disconnect"]').isEnabled(), false);
        assert.equal(await page.evaluate(() => globalThis.dashboardTimers.size), 0);
        const unchanged = await page.evaluate(data => {
            const ids = ['model-list', 'token-breakdown', 'cost-breakdown', 'history-breakdown'];
            const nodes = ids.map(id => document.getElementById(id).firstChild);
            globalThis.dispatchEvent(new MessageEvent('message', { data: { type: 'state', data } }));
            return ids.every((id, index) => document.getElementById(id).firstChild === nodes[index]);
        }, { ...base, connection: 'disconnected', status: 'Disconnected', active: false });
        assert.equal(unchanged, true);
        const redundantWrites = await page.evaluate(data => {
            const observer = new MutationObserver(() => {});
            observer.observe(document.querySelector('main'), { subtree: true, childList: true, attributes: true, characterData: true });
            globalThis.dispatchEvent(new MessageEvent('message', { data: { type: 'state', data } }));
            const changes = observer.takeRecords().filter(change => change.target.id !== 'sync-text');
            observer.disconnect();
            return changes.map(change => change.target.id || change.target.nodeName);
        }, { ...base, connection: 'disconnected', status: 'Disconnected', active: false });
        assert.deepEqual(redundantWrites, []);
        await render({ ...base, connection: 'disconnected', status: 'Disconnected', active: false,
            models: [{ name: 'changed-model', requests: 2 }], modelUsage: [{ name: 'changed-model', tokensIn: 10, inputUsageReports: 1 }],
            history: { requests: 2, tokensIn: 10, inputUsageReports: 1, modelUsage: [{ name: 'changed-model', tokensIn: 10, inputUsageReports: 1 }] } });
        assert.match(await page.locator('#model-list').textContent(), /changed-model/);
        for (const id of ['token-breakdown', 'cost-breakdown', 'history-breakdown']) assert.match(await page.locator('#' + id).textContent(), /changed-model/);
        assert.match(await page.locator('#history-breakdown').textContent(), /0\.000010 M tok/);
        const incremental = await page.evaluate(() => {
            const ids = ['model-list', 'token-breakdown', 'cost-breakdown', 'history-breakdown'];
            const update = rows => globalThis.dispatchEvent(new MessageEvent('message', { data: { type: 'state',
                data: { models: rows, modelUsage: rows, history: { modelUsage: rows } } } }));
            const a = { name: 'a', requests: 1, tokensIn: 10, inputUsageReports: 1, pricedReports: 1, costMin: 1 };
            const b = { ...a, name: 'b' };
            update([a, b]);
            const lists = ids.map(id => document.getElementById(id));
            const rows = lists.map(list => [...list.children]);
            const observer = new MutationObserver(() => {});
            for (const list of lists) observer.observe(list.lastChild, { subtree: true, childList: true, attributes: true });
            update([{ ...a, requests: 2, tokensIn: 11, costMin: 2 }, { ...b }]);
            const untouched = !observer.takeRecords().length;
            observer.disconnect();
            const reused = lists.every((list, i) => [...list.children].every((node, j) => rows[i][j] === node));
            const refreshed = ['2 次', '0.000011 M', '2.000000', '0.000011 M'].every((text, i) => lists[i].firstChild.textContent.includes(text));
            update([b]);
            const reordered = lists.every(list => list.children.length === 1 && list.firstChild.textContent.startsWith('b'));
            return { untouched, reused, refreshed, reordered };
        });
        assert.deepEqual(incremental, { untouched: true, reused: true, refreshed: true, reordered: true });
        const history = { requests: 5, tokensIn: 3000000000, tokensOut: 10000000, inputUsageReports: 4, outputUsageReports: 4, modelUsage: [
            { name: 'DeepSeek-V4.1-Flash', requests: 2, tokensIn: 1000000000, tokensOut: 1000000, inputUsageReports: 2, outputUsageReports: 2,
                pricedReports: 2, timedReports: 1, costMin: 10.25, costMax: 10.25 },
            { name: 'DeepSeek-V4.1-Flash-1017', requests: 1, pricedReports: 1, timedReports: 0, costMin: 2.5, costMax: 2.5 },
            { name: 'GLM-5.3-Flash', requests: 1, pricedReports: 1, timedReports: 1, costMin: 3.125, costMax: 3.125 },
            { name: 'qwen-image-2.1', requests: 1, pricedReports: 0 }
        ] };
        for (const width of [240, 360, 1200]) {
            await page.setViewportSize({ width, height: 900 });
            await render({ ...base, connection: 'disconnected', status: 'Disconnected', active: false, listening: true, historyState: 'loading' });
            assert.equal(await page.locator('#history-detail').textContent(), '正在读取历史');
            assert.equal(await page.locator('#history-tokens').textContent(), '--');
            assert.equal(await page.locator('[data-command="connect"]').isEnabled(), true);
            assert.equal(await page.locator('[data-command="credentials"]').isEnabled(), true);
            assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
            await render({ ...base, connection: 'disconnected', status: 'Disconnected', active: false, listening: true, history });
            assert.equal(await page.locator('#history-cost').textContent(), '估算 USD 15.875000');
            assert.equal(await page.locator('#history-tokens').textContent(), '3010.00 M tok');
            assert.match(await page.locator('#history-detail').textContent(), /IN 3000\.00 M · OUT 10\.00 M/);
            assert.match(await page.locator('#history-breakdown').textContent(), /IN 1000\.00 M \/ OUT 1\.00 M/);
            assert.match(await page.locator('#history-cost').getAttribute('title'), /未计价/);
            assert.doesNotMatch(await page.locator('#history-breakdown').textContent(), /~/);
            assert.equal(await page.locator('#history-cost').evaluate(element => element.scrollWidth <= element.clientWidth), true);
            assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
            if (process.env.GENAI_DASHBOARD_SCREENSHOTS) {
                const { join } = require('node:path');
                const { tmpdir } = require('node:os');
                await page.screenshot({ path: join(tmpdir(), `genai-history-${width}.png`), fullPage: true });
            }
            assert.equal(await page.locator('#status-text').textContent(), '待命');
            assert.equal(await page.locator('[data-command="disconnect"]').isEnabled(), true);
            assert.equal(await page.locator('[data-command="connect"]').isEnabled(), true);
            assert.equal(await page.locator('[data-command="credentials"]').isEnabled(), true);
            assert.equal(await page.locator('[data-command="mcp"]').count(), 0);
            assert.equal(await page.locator('#port-badge').textContent(), ':58379');
            await render({ ...base, connection: 'connecting', status: 'Connecting', active: true, listening: true });
            assert.equal(await page.locator('#status-text').textContent(), '正在连接');
            assert.equal(await page.locator('#keepalive-text').textContent(), '正在准备会话');
            assert.equal(await page.locator('[data-command="connect"]').isEnabled(), false);
            await render({ ...base, connection: 'error', status: 'Session check timed out; retry available', active: false, listening: true,
                keepalive: { state: 'error', reason: 'session-check-timeout', lastCheckAt: Date.now() } });
            assert.equal(await page.locator('#keepalive-text').textContent(), '会话检查超时，连接可重试');
            assert.equal(await page.locator('[data-command="connect"]').isEnabled(), true);
            assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
            await render({ ...base, connection: 'authenticating', status: 'Authenticating', active: true,
                listening: true, loginPhase: 'mfa', pendingActions: ['connect'] });
            assert.equal(await page.locator('#status-text').textContent(), '正在登录');
            assert.equal(await page.locator('#keepalive-text').textContent(), '等待 Duo 验证并返回 GENAI');
            assert.equal(await page.locator('[data-command="connect"]').isEnabled(), false);
            assert.equal(await page.locator('[data-command="disconnect"]').isEnabled(), true);
            assert.equal(await page.locator('#port-badge').textContent(), ':58379');
            await render({ ...base, connection: 'authenticating', status: 'Authenticating', active: true,
                listening: true, loginPhase: 'webui-entry', pendingActions: ['connect'] });
            assert.equal(await page.locator('#keepalive-text').textContent(), '正在打开 GENAI 登录页');
            await render({ ...base, connection: 'connected', status: 'Connected :58379', active: true,
                connectedAt: Date.now(), listening: true, sessionPersistence: 'error',
                keepalive: { state: 'error', lastCheckAt: Date.now(), nextCheckAt: Date.now() + 120000 } });
            assert.match(await page.locator('#keepalive-text').textContent(), /保活暂时失败.*重试/);
            assert.equal(await page.locator('[data-command="connect"]').isEnabled(), true);
            assert.equal(await page.locator('#connect-label').textContent(), '重新连接');
            assert.equal(await page.locator('#session-warning').isVisible(), true);
            assert.equal(await page.locator('#status-dot').getAttribute('class'), 'status-dot warning');
            assert.equal(await page.evaluate(() => globalThis.dashboardTimers.size), 1);
            assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
            await render({ ...base, connection: 'connected', active: true, listening: true,
                keepalive: { state: 'retrying', reason: 'upstream-unavailable', nextCheckAt: Date.now() + 1000 } });
            assert.match(await page.locator('#keepalive-text').textContent(), /上游暂不可用.*自动复查/);
            assert.equal(await page.locator('[data-command="connect"]').isEnabled(), true);
            await render({ ...base, connection: 'connected', active: true, listening: true,
                keepalive: { state: 'error', reason: 'upstream-session-valid' } });
            assert.equal(await page.locator('#keepalive-text').textContent(), '会话有效，可重试模型请求');
            assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
            await render({ ...base, connection: 'error', status: 'Connection interrupted; retrying', active: true, listening: true,
                keepalive: { state: 'retrying', nextCheckAt: Date.now() + 60000 } });
            assert.match(await page.locator('#keepalive-text').textContent(), /重登暂时失败.*自动重试/);
            assert.equal(await page.locator('[data-command="connect"]').isEnabled(), true);
            await render({ ...base, connection: 'error', status: 'Authentication required; reconnect', active: true, listening: true,
                keepalive: { state: 'needs-login' } });
            assert.equal(await page.locator('#keepalive-text').textContent(), '验证未完成，请重新连接');
            assert.equal(await page.locator('[data-command="connect"]').isEnabled(), true);
            await render({ ...base, connection: 'error', active: true, listening: true,
                keepalive: { state: 'needs-login', reason: 'mfa-timeout' } });
            assert.equal(await page.locator('#keepalive-text').textContent(), '验证超时，请重新连接并完成验证');
            await render({ ...base, connection: 'error', active: true, listening: true,
                keepalive: { state: 'needs-login', reason: 'mfa-timeout', nextCheckAt: Date.now() + 30000 } });
            assert.equal(await page.locator('#keepalive-text').textContent(), '验证超时，后台将复查会话');
            assert.match(await page.locator('#last-check').textContent(), /下次检查/);
            assert.equal(await page.locator('[data-command="connect"]').isEnabled(), true);
            assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
            await render({ ...base, connection: 'error', active: true, listening: true,
                keepalive: { state: 'needs-login', reason: 'duo-unavailable', nextCheckAt: Date.now() + 10000 } });
            assert.equal(await page.locator('#keepalive-text').textContent(), 'Duo 连接失败，将自动复查会话');
            await render({ ...base, connection: 'error', active: true, listening: true,
                keepalive: { state: 'needs-login', reason: 'duo-unavailable', nextCheckAt: null } });
            assert.equal(await page.locator('#keepalive-text').textContent(), 'Duo 连接失败，网络恢复后请重新连接');
            assert.equal(await page.locator('#connect-label').textContent(), '重新连接');
            assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
            await page.locator('[data-command="connect"]').click();
            assert.equal(await page.evaluate(() => globalThis.dashboardCommands.at(-1)), 'connect');
            await render({ ...base, connection: 'connected', status: 'Connected :58379', active: true, listening: true,
                connectedAt: Date.now(), keepalive: { state: 'healthy', expiresAt: Date.now() + 45000, nextCheckAt: Date.now() + 10000 } });
            assert.equal(await page.locator('[data-command="connect"]').isEnabled(), false);
            assert.match(await page.locator('#keepalive-text').textContent(), /会话即将或已经到期/);
            assert.match(await page.locator('#last-check').textContent(), /下次检查/);
            assert.match(await page.locator('#last-check').getAttribute('title'), /会话到期/);
            assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
            await render({ ...base, connection: 'connected', status: 'Connected :58379 (shared window)', shared: true,
                sharedControl: 1, sharedActions: 1, active: true, listening: true, connectedAt: Date.now() });
            assert.equal(await page.locator('#status-text').textContent(), '已连接');
            assert.ok(!(await page.locator('#keepalive-text').textContent()).includes('只读'));
            assert.equal(await page.locator('[data-command="connect"]').isEnabled(), false);
            for (const command of ['diagnose', 'credentials', 'clear', 'models', 'port']) {
                assert.equal(await page.locator(`[data-command="${command}"]`).isEnabled(), true);
            }
            assert.equal(await page.locator('[data-command="disconnect"]').isEnabled(), true);
            await page.locator('[data-command="disconnect"]').click();
            assert.equal(await page.evaluate(() => globalThis.dashboardCommands.at(-1)), 'disconnect');
            await render({ ...base, connection: 'disconnected', status: 'Disconnected', shared: true,
                sharedControl: 1, active: false, listening: true });
            assert.equal(await page.locator('#status-text').textContent(), '待命');
            assert.equal(await page.locator('[data-command="connect"]').isEnabled(), true);
            assert.equal(await page.locator('[data-command="disconnect"]').isEnabled(), true);
            await render({ ...base, connection: 'error', status: 'Authentication required; reconnect', shared: true,
                sharedControl: 1, active: true, listening: true, keepalive: { state: 'needs-login' } });
            assert.equal(await page.locator('[data-command="connect"]').isEnabled(), true);
            await render({ ...base, connection: 'connected', status: 'Connected :58379', shared: true,
                active: true, listening: true, connectedAt: Date.now() });
            assert.equal(await page.locator('[data-command="disconnect"]').isEnabled(), false);
            assert.equal(await page.locator('[data-command="models"]').isEnabled(), true);
            if (process.env.GENAI_DASHBOARD_SCREENSHOTS) {
                const { join } = require('node:path');
                const { tmpdir } = require('node:os');
                await page.screenshot({ path: join(tmpdir(), `genai-dashboard-${width}.png`), fullPage: true });
            }
        }
        await render({ ...base, connection: 'disconnected', status: 'Disconnected', active: false });
        assert.equal(await page.evaluate(() => globalThis.dashboardTimers.size), 0);
        await render({ ...base, connection: 'disconnected', status: 'Disconnected', active: false });
        await page.locator('[data-command="connect"]').click();
        assert.equal(await page.evaluate(() => globalThis.dashboardCommands.at(-1)), 'connect');
        assert.deepEqual(errors, []);
    } finally { await browser.close(); }
});

test('verified UMPASS rejection is reported without resubmitting credentials', { timeout: 15000 }, async () => {
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    const traces = [];
    let submissions = 0;
    try {
        const context = await browser.newContext();
        await context.route('**/*', route => {
            const url = new URL(route.request().url());
            if (url.origin === ORIGIN) return route.fulfill({ contentType: 'text/html', body: '<script>location.href="https://websso.um.edu.mo/adfs/ls/"</script>' });
            if (url.origin === 'https://websso.um.edu.mo') {
                const rejected = route.request().method() === 'POST';
                if (rejected) submissions++;
                return route.fulfill({ contentType: 'text/html', body: `<form method="post"><input name="UserName"><input name="Password" type="password"><button id="submitButton" type="submit">Sign in</button></form>${rejected ? '<p id="errorText">Private account error</p>' : ''}` });
            }
            return route.fulfill({ status: 404 });
        });
        const page = await context.newPage();
        await assert.rejects(browserLogin({ valid: async () => false }, { username: 'test', password: 'dummy' }, AbortSignal.timeout(10000), message => traces.push(message),
            { launch: async () => ({ newContext: async () => context, close: () => browser.close() }) }), { code: 'CREDENTIALS_REJECTED' });
        assert.equal(submissions, 1);
        assert.ok(!traces.some(message => message.includes('Private account error') || message.includes('dummy')));
        assert.equal(page.isClosed(), true);
    } finally { await browser.close(); }
});
