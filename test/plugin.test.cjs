const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { DEEPSEEK_MODEL_ID, isDeepSeekModel } = require('../src/deepseek-model.cjs');
const { providerProfile, createHost } = require('../src/host.cjs');

test('catalog and provider agree on one DeepSeek model', () => {
    const profile = providerProfile(45123);
    assert.equal(profile.baseURL, 'http://127.0.0.1:45123/v1');
    for (const source of [profile, require('../src/genai-models.json')]) {
        assert.deepEqual(source.models.map(m => m.id), [DEEPSEEK_MODEL_ID]);
    }
    assert.ok(isDeepSeekModel(DEEPSEEK_MODEL_ID));
    for (const id of ['other', 'deepseekFake', null, 1]) assert.equal(isDeepSeekModel(id), false);
});

test('standby host serves its local catalog and rejects unauthenticated clients', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'genai-dsh-test-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const probe = net.createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const { port } = probe.address();
    await new Promise(resolve => probe.close(resolve));
    await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({ port }));
    let saves = 0, rpc;
    const ctx = { get: name => ({
        agentDefaultModel: { currentSelection: () => ({ provider: 'other', model: 'existing' }), saveSelection: () => { saves++; } },
        connection: { rpc: { handle: (_, fn) => { rpc = fn; return () => {}; } } },
    })[name] };
    const host = await createHost({ ctx, dataDir: dir });
    try {
        const state = await host.start();
        assert.equal(saves, 0, 'starting the plugin must preserve the user selection');
        assert.equal((await rpc('saveCredentials', {})).value.code, 'CREDENTIAL_STORE_UNAVAILABLE');
        assert.ok(!(await fs.readdir(dir)).includes('secrets.json'));
        assert.equal(state.port, port);
        assert.equal(state.listening, true);
        const url = providerProfile(port).baseURL + '/models';
        assert.equal((await fetch(url)).status, 403);
        const response = await fetch(url, { headers: { Authorization: 'Bearer local-browser-session' } });
        assert.equal(response.status, 200);
        assert.deepEqual((await response.json()).data.map(m => m.id), [DEEPSEEK_MODEL_ID]);
    } finally {
        await host.dispose();
    }
});
