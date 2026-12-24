const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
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
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body style="margin:0"><div id="app"></div>' }));
    await page.goto('http://127.0.0.1/');
    for (const file of ['node_modules/react/umd/react.production.min.js', 'node_modules/react-dom/umd/react-dom.production.min.js']) {
        await page.addScriptTag({ path: path.resolve(file) });
    }
    await page.evaluate(() => {
        window.__ModuleLoader__ = { load({ factory }) {
            const ctx = {
                connection: { rpc: { call: async () => ({ ok: true, value: { listening: true, port: 41234, connection: 'disconnected' } }) } },
                slots: {
                    inject: (slot, fn) => fn(),
                    register: ({ name }, render) => {
                        if (name === 'main') ReactDOM.createRoot(document.getElementById('app')).render(render(ctx));
                    }
                }
            };
            factory(() => React).apply(ctx);
        } };
    });
    await page.addScriptTag({ path: path.resolve('client.js') });
    await page.getByText('待命', { exact: true }).first().waitFor();
    for (const width of [240, 360, 1200]) {
        await page.setViewportSize({ width, height: 740 });
        const trigger = page.locator('[data-command=models]');
        await trigger.click();
        await page.getByRole('button', { name: '复制 Base URL' }).click();
        assert.equal(await page.evaluate(() => window.copied), 'http://127.0.0.1:41234/v1');
        assert.ok(await page.locator('[role=dialog]').evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'dialog overflow ' + width);
        await page.keyboard.press('Escape');
        await page.locator('[role=dialog]').waitFor({ state: 'detached' });
        await page.waitForFunction(() => document.activeElement.dataset.command === 'models');
    }
    await page.locator('[data-command=credentials]').click();
    await page.locator('input[autocomplete=username]').press('Enter');
    assert.ok(await page.locator('input[type=password]').evaluate(el => el === document.activeElement));
    await page.keyboard.press('Escape');
    await page.locator('[data-command=port]').click();
    await page.locator('input').fill('80');
    await page.locator('input').press('Enter');
    await page.getByRole('alert').first().waitFor();
    assert.deepEqual(errors, []);
});
