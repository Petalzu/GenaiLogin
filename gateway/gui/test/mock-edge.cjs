// Preloaded only by the helper integration test. Block all live network requests.
const { createRequire } = require('node:module');
const { chromium } = createRequire(process.argv[1])('playwright-core');
global.fetch = async () => { throw new Error('Unexpected live fetch'); };
const launch = chromium.launch.bind(chromium);
chromium.launch = async options => {
    const browser = await launch(options);
    const create = browser.newContext.bind(browser);
    browser.newContext = async () => {
        const context = await create({ serviceWorkers: 'block' });
        await context.route('**/*', route => {
            const url = new URL(route.request().url());
            if (url.origin !== 'https://chat.genai.um.edu.mo') return route.abort();
            if (url.pathname === '/') return route.fulfill({
                contentType: 'text/html', body: '<p>Mock login</p>',
                headers: { 'Set-Cookie': 'token=' + 'x'.repeat(1800) + '; Secure; HttpOnly; Path=/' }
            });
            if (url.pathname === '/api/v1/auths/') return route.fulfill({ json: { ok: true } });
            return route.abort();
        });
        return context;
    };
    return browser;
};
