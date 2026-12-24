const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('../../auth/node_modules/playwright-core');
const path = require('node:path');

test('Edge: keyboard, feedback and narrow layouts', async t => {
    const browser = await chromium.launch({ channel: 'msedge' });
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
        window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
            if (command === 'window_control') window.lastAction = args.action;
            if (command === 'gateway_status') {
                if (!calls++) throw Error('starting');
                return { port: 41234, connection: 'standby', auth: {}, usage: { requests: 3 } };
            }
            if (command === 'set_autostart') throw Error('denied');
        } };
    });
    await page.goto('http://127.0.0.1/');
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
    await page.click('[data-page=usage]');
    assert.equal(await page.textContent('#requests'), '3');
    await page.click('[data-page=gateway]');
    await page.click('#copy');
    assert.equal(await page.evaluate(() => window.copied), 'http://127.0.0.1:41234/v1');
    await page.click('#connect');
    assert.ok(await page.locator('#username').evaluate(el => el === document.activeElement));
    await page.click('#autostart');
    await page.getByText(/无法更改自启/).waitFor();
    assert.equal(await page.isChecked('#autostart'), false);
    assert.deepEqual(errors, []);
});
