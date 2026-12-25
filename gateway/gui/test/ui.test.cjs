const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('../../auth/node_modules/playwright-core');
const path = require('node:path');

test('Desktop UI: keyboard, feedback and narrow layouts', async t => {
    const browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : 'chrome' });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: async value => { window.copied = value; } } });
    });
    const dist = path.resolve(__dirname, '../dist');
    await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin !== 'http://127.0.0.1') return route.abort();
        return route.fulfill({ path: path.join(dist, url.pathname === '/' ? 'index.html' : url.pathname) });
    });
    await page.addInitScript(() => {
        let calls = 0;
        let port = 41234;
        let autoConnect = false;
        let autostart = false;
        let silentStartup = false;
        let idleMinutes;
        window.idleUpdates = [];
        window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
            if (command === 'configured_port') return port;
            if (command === 'set_auto_connect') autoConnect = args.enabled;
            if (command === 'set_silent_startup') {
                if (window.rejectSettings) throw Error('denied');
                silentStartup = args.enabled;
            }
            if (command === 'set_idle_minutes') {
                window.idleUpdates.push(args.minutes);
                if (window.rejectSettings) throw Error('denied');
                idleMinutes = args.minutes;
            }
            if (command === 'set_port') {
                if (args.port === 41235) throw '端口 41235 已占用';
                port = args.port;
            }
            if (command === 'window_control') window.lastAction = args.action;
            if (command === 'gateway_status') {
                window.includeUsage = args.includeUsage;
                if (!calls++) throw Error('starting');
                if (window.offline) throw Error('offline');
                return { port, autoConnect, autostart, silentStartup, idleMinutes,
                    connection: window.failure ? 'error' : window.connected ? 'connected' : 'standby',
                    auth: {last_error: window.failure}, usage: args.includeUsage ? window.sampleUsage ?? { requests: 3 } : undefined };
            }
            if (command === 'set_autostart') {
                if (window.rejectSettings) throw Error('denied');
                autostart = args.enabled;
            }
        } };
    });
    // A cold hosted runner can take longer to load the first document.
    // Keep the shorter timeout for subsequent UI interactions.
    await page.goto('http://127.0.0.1/', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.getByText('待命', { exact: true }).waitFor();
    for (const width of [240, 360, 1200]) {
        await page.setViewportSize({ width, height: 740 });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'overflow ' + width);
    }
    await page.setViewportSize({ width: 980, height: 680 });
    if (process.env.GENAI_PREVIEW) await page.screenshot({ path: process.env.GENAI_PREVIEW });
    for (const action of ['minimize', 'maximize', 'close']) {
        await page.click('[data-window=' + action + ']');
        assert.equal(await page.evaluate(() => window.lastAction), action);
    }
    await page.fill('#filter', 'deepseek');
    assert.equal(await page.locator('.model').count(), 1);
    await page.click('.model button');
    assert.match(await page.evaluate(() => window.copied), /^DeepSeek/);
    assert.equal(await page.evaluate(() => window.includeUsage), false);
    await page.click('[data-page=usage]');
    await page.waitForFunction(() => document.querySelector('#requests')?.textContent === '3');
    assert.equal(await page.evaluate(() => window.includeUsage), true);
    assert.equal(await page.textContent('#requests'), '3');
    await page.evaluate(() => {
        const end = Math.floor(Date.now() / 3600000) * 3600;
        const names = ['DeepSeek-V4.1-Flash-1214', 'GLM-5.3-Flash', 'Qwen4-35B-A3B-FP8'];
        const counts = n => ({ requests: n, succeeded: n - Math.floor(n/12), failed: Math.floor(n/12),
            cancelled: 0, tokens_in: n*1800, tokens_out: n*400, cached_tokens: n*750,
            cache_reports: n, usage_reports: n, duration_ms: n*1350 });
        const values = [3,2,0,0,1,3,8,10,17,8,7,4,3,6,12,15,18,6,3,2,10,16,9,5];
        const total = values.reduce((a,b) => a+b);
        const hourly = values.map((n,i) => ({timestamp:end-(23-i)*3600, ...counts(n),
            cached_tokens: n * (600 + i % 5 * 200)}));
        Object.assign(hourly[21], {cache_reports:0, cached_tokens:0});
        Object.assign(hourly[22], {cache_reports:1, cache_input_tokens:1000, cache_hit_tokens:0, cached_tokens:0});
        Object.assign(hourly[23], {cache_reports:1, cache_input_tokens:3000, cache_hit_tokens:2400, cached_tokens:2400});
        const failed = hourly.reduce((a,b) => a+b.failed,0);
        window.sampleUsage = { ...counts(total), succeeded:total-failed, failed, hourly,
            model_usage: Object.fromEntries(names.map((name,i) => [name, counts([93,51,total-144][i])])),
            recent: names.map((model,i) => ({model, kind:'chat', stream:true, outcome:i===2?'failed':'success',
                timestamp:end-i*1220, status:i===2?503:200, duration_ms:1200+i*120, first_byte_ms:280+i*16,
                tokens_in:i===2?null:1800, tokens_out:i===2?null:400, cached_tokens:i===2?null:750 })) };
    });
    await page.click('#refresh');
    await page.waitForSelector('#usage-log tbody tr');
    assert.equal(await page.locator('#usage-pie button').count(), 3);
    const trend = page.locator('#usage-trend svg');
    await trend.press('End');
    assert.match(await page.textContent('.u-detail'), /总 Token 11,000 · 缓存命中率 80.0%/);
    if (process.env.GENAI_USAGE) await page.screenshot({ path: process.env.GENAI_USAGE });
    await trend.press('ArrowLeft');
    assert.match(await page.textContent('.u-detail'), /命中率 0\.0%/);
    await trend.press('ArrowLeft');
    assert.match(await page.textContent('.u-detail'), /命中率 —/);
    await page.selectOption('#usage-metric','out');
    await trend.press('End');
    assert.match(await page.textContent('.u-detail'), /输出 Token 2,000 · 缓存命中率 80.0%/);
    await page.selectOption('#usage-period','168');
    await trend.press('End');
    // Last six hours: 3*1200 + 2*1400 + 10*600 + 0 + 0 + 2400 out of 31,000.
    assert.match(await page.textContent('.u-detail'), /命中率 47\.7%/);
    await page.selectOption('#usage-mode','tokens');
    await page.selectOption('#usage-metric','tokens');
    await page.locator('#usage-trend svg').press('Home');
    assert.equal(await page.getAttribute('#usage-trend svg','aria-valuenow'), '0');
    await page.selectOption('#usage-outcome','failed');
    assert.equal(await page.locator('#usage-log tbody tr').count(), 1);
    assert.match(await page.textContent('#usage-log'), /503/);
    await page.click('#refresh');
    assert.equal(await page.inputValue('#usage-period'), '168');
    for (const width of [240, 360, 1200]) {
        await page.setViewportSize({ width, height: 740 });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'usage overflow ' + width);
    }
    await page.setViewportSize({ width: 980, height: 680 });
    await page.click('[data-page=gateway]');
    await page.click('#copy');
    assert.equal(await page.evaluate(() => window.copied), 'http://127.0.0.1:41234/v1');
    await page.click('#connect');
    assert.ok(await page.locator('#username').evaluate(el => el === document.activeElement));
    assert.equal(await page.inputValue('#idle-minutes'), '30');
    assert.equal(await page.isChecked('#silent-startup'), false);
    for (const width of [240, 360, 1200]) {
        await page.setViewportSize({ width, height: 740 });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
            document.querySelector('.content').scrollWidth <= document.querySelector('.content').clientWidth), 'settings overflow ' + width);
    }
    await page.setViewportSize({ width: 980, height: 680 });
    for (const invalid of ['0', '1441', '2.5', '']) {
        await page.fill('#idle-minutes', invalid);
        await page.click('#apply-idle');
        await page.getByText(/请输入 1 至 1440/).waitFor();
    }
    assert.deepEqual(await page.evaluate(() => window.idleUpdates), []);
    await page.evaluate(() => { window.rejectSettings = true; });
    await page.fill('#idle-minutes', '15');
    await page.click('#refresh');
    assert.equal(await page.inputValue('#idle-minutes'), '15');
    await page.click('#apply-idle');
    await page.getByText(/无法更改待命时间/).waitFor();
    assert.equal(await page.inputValue('#idle-minutes'), '15');
    await page.click('#silent-startup');
    await page.getByText(/无法保存静默启动/).waitFor();
    assert.equal(await page.isChecked('#silent-startup'), false);
    await page.click('#autostart');
    await page.getByText(/无法更改自启/).waitFor();
    assert.equal(await page.isChecked('#autostart'), false);
    await page.evaluate(() => { window.rejectSettings = false; window.connected = true; });
    await page.click('#apply-idle');
    await page.waitForFunction(() => document.querySelector('#health').textContent.includes('空闲 15 分钟'));
    for (const value of ['1', '1440']) {
        await page.fill('#idle-minutes', value);
        await page.press('#idle-minutes', 'Enter');
        await page.waitForFunction(v => document.querySelector('#health').textContent.includes('空闲 ' + v + ' 分钟'), value);
    }
    await page.click('#default-idle');
    await page.click('#apply-idle');
    await page.waitForFunction(() => document.querySelector('#health').textContent.includes('空闲 30 分钟'));
    assert.deepEqual(await page.evaluate(() => window.idleUpdates), [15, 15, 1, 1440, 30]);
    await page.evaluate(() => { window.connected = false; });
    await page.click('#autostart');
    await page.click('#refresh');
    assert.equal(await page.isChecked('#autostart'), true);
    assert.equal(await page.isChecked('#silent-startup'), false);
    await page.click('#silent-startup');
    await page.click('#refresh');
    assert.equal(await page.isChecked('#silent-startup'), true);
    assert.equal(await page.isChecked('#autostart'), true);
    assert.equal(await page.isChecked('#auto-connect'), false);
    await page.click('#autostart');
    await page.click('#auto-connect');
    await page.getByText(/下次启动时将自动连接/).waitFor();
    await page.click('#refresh');
    assert.equal(await page.isChecked('#auto-connect'), true);
    assert.equal(await page.isChecked('#autostart'), false);
    assert.equal(await page.isChecked('#silent-startup'), true);
    await page.click('[data-page=gateway]');
    await page.click('#edit-port');
    assert.equal(await page.inputValue('#port'), '41234');
    await page.fill('#port', '80');
    await page.click('#apply-port');
    await page.getByText(/请输入 1024/).waitFor();
    await page.fill('#port', '41235');
    await page.click('#apply-port');
    await page.getByText(/41235 已占用/).waitFor();
    assert.match(await page.textContent('#address'), /41234/);
    await page.evaluate(() => { window.offline = true; });
    await page.click('#refresh');
    await page.waitForFunction(() => document.querySelector('#copy').disabled);
    await page.evaluate(() => { window.offline = false; window.failure = 'MFA_TIMEOUT'; });
    await page.fill('#port', '41236');
    await page.click('#apply-port');
    await page.waitForFunction(() => document.querySelector('#address').textContent.includes('41236'));
    await page.getByText(/Duo 验证超时/).filter({ visible: true }).first().waitFor();
    await page.click('#default-port');
    assert.equal(await page.inputValue('#port'), '58379');
    if (process.env.GENAI_SETTINGS) await page.screenshot({ path: process.env.GENAI_SETTINGS });
    await page.click('[data-page=gateway]');
    await page.click('#copy');
    assert.equal(await page.evaluate(() => window.copied), 'http://127.0.0.1:41236/v1');
    assert.deepEqual(errors, []);
});
