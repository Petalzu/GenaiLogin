// Offline comparison of built modules. Timings are diagnostic, never CI thresholds.
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { setImmediate: nextTurn, setTimeout: delay } = require('node:timers/promises');
const { chromium } = require('playwright-core');
const dist = resolve(process.env.GENAI_BENCH_DIST || resolve(__dirname, '../dist'));
const { createHistory, createHistoryFiles } = require(resolve(dist, 'stats'));
const { dashboardHtml } = require(resolve(dist, 'dashboard'));

const rows = Array.from({ length: 32 }, (_, i) => ({ name: 'model-' + i, requests: 1, tokensIn: 250,
    tokensOut: 50, inputUsageReports: 1, outputUsageReports: 1, cachedTokens: 150, cacheInputTokens: 250,
    cacheReports: 1, pricedReports: 1, costMin: 0.0002, costMax: 0.0002 }));

async function storageWork() {
    const files = new Map();
    const record = Buffer.from(JSON.stringify({ requests: 8, tokensIn: 2000, tokensOut: 400, modelUsage: rows.slice(0, 8) }));
    for (let i = 0; i < 128; i++) files.set('usageHistory.window.v3.' + i + '.json', record);
    let active = 0, peak = 0, version = 0, reads = 0, writes = 0, stats = 0, bytes = 0, cacheWrites = 0;
    const versions = new Map();
    const adapter = {
        createDirectory: async () => {},
        readDirectory: async () => [...files.keys()].map(name => [name, 1]),
        async stat(name) {
            stats++;
            peak = Math.max(peak, ++active);
            await Promise.resolve();
            active--;
            return { mtime: versions.get(name) || 1, ctime: 1, size: files.get(name).length };
        },
        async readFile(name) { reads++; return files.get(name); },
        async writeFile(name, value) {
            writes++;
            if (name.startsWith('usageHistory.total.')) cacheWrites++;
            bytes += value.length;
            files.set(name, value);
        },
        async rename(from, to) { files.set(to, files.get(from)); files.delete(from); versions.set(to, ++version); }
    };
    const store = () => createHistory({ get() {}, keys: () => [] }, assert.fail,
        createHistoryFiles(adapter, '', (_, name) => name, assert.fail));
    const history = store();
    await history.reload();
    console.log('Cold load of 128 windows, peak concurrent stats', peak);
    let requests = 0;
    async function exercise(count, paced) {
        reads = writes = stats = bytes = cacheWrites = 0;
        for (let i = 0; i < count; i++) {
            history.start();
            await (paced ? delay(150) : nextTurn());
            history.finish({ model: rows[i % 8].name, hasInput: true, tokensIn: 25, hasOutput: true, tokensOut: 10 });
            await (paced ? delay(1000) : nextTurn());
        }
        await history.flush();
        console.log(count, paced ? 'spaced requests' : 'burst requests', 'simulated file operations',
            { reads, writes, cacheWrites, stats, bytes });
        requests += count;
        const restored = store();
        await restored.reload();
        assert.equal(restored.snapshot().requests, 1024 + requests);
        assert.equal(restored.snapshot().tokensIn, 256000 + 25 * requests);
        assert.equal(restored.snapshot().tokensOut, 51200 + 10 * requests);
        assert.deepEqual(restored.snapshot().modelUsage, history.snapshot().modelUsage);
    }
    await exercise(64, false);
    if (process.argv.includes('--paced')) await exercise(8, true);
}

async function sidebarWork() {
    const browser = await chromium.launch({ channel: 'msedge', headless: true });
    try {
        const page = await browser.newPage({ viewport: { width: 360, height: 900 } });
        await page.addInitScript(() => { globalThis.acquireVsCodeApi = () => ({ postMessage() {} }); });
        await page.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: dashboardHtml() }));
        await page.goto('http://genai-dashboard.test/');
        const result = await page.evaluate(usage => {
            const frames = Array.from({ length: 50 }, (_, i) => {
                const list = usage.map((row, index) => index ? row : { ...row, tokensOut: 100 + i, requests: i + 1 });
                return { connection: 'connected', active: true, port: 54321, models: list.map(({ name, requests }) => ({ name, requests })),
                    modelUsage: list, requests: 32 + i, usageReports: 32, tokensIn: 8000, tokensOut: 1650 + i,
                    history: { modelUsage: list, requests: 32 + i, outputUsageReports: 32, tokensOut: 1650 + i } };
            });
            const send = data => globalThis.dispatchEvent(new MessageEvent('message', { data: { type: 'state', data } }));
            send(frames[0]);
            const observer = new globalThis.MutationObserver(() => {});
            observer.observe(globalThis.document.querySelector('main'), { subtree: true, childList: true });
            send(frames[1]);
            const added = observer.takeRecords().reduce((n, change) => n + [...change.addedNodes].filter(
                node => node.matches?.('.usage-row, .model-row')).length, 0);
            observer.disconnect();
            const sample = change => {
                const times = [];
                for (let run = 0; run < 8; run++) {
                    const start = performance.now();
                    for (const frame of frames) send(change ? frame : frames[0]);
                    if (run) times.push(performance.now() - start);
                }
                return times.sort((a, b) => a - b)[3];
            };
            return { added, unchangedMs: sample(false), changingMs: sample(true),
                count: globalThis.document.querySelector('#model-list .model-count').textContent };
        }, rows);
        assert.equal(result.count, '50 次');
        console.log('32 models, rows added for one change and median script time per 50 updates (ms)', result);
    } finally { await browser.close(); }
}

storageWork().then(sidebarWork).catch(error => { console.error(error); process.exitCode = 1; });
