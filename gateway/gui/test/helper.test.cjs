const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('packaged helper verifies a synthetic session with browser requests intercepted', () => {
    const helper = path.resolve(process.env.GENAI_TEST_HELPER || path.join(__dirname, '../../auth/auth-helper.cjs'));
    const result = spawnSync(process.env.GENAI_TEST_NODE || process.execPath, ['--require', path.join(__dirname, 'mock-edge.cjs'), helper], {
        input: JSON.stringify({ credentials: { username: 'mock', password: 'mock' } }),
        timeout: 45000, encoding: 'utf8', windowsHide: true
    });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    const session = JSON.parse(JSON.parse(result.stdout).session);
    assert.ok(session.cookies.some(c => c.key === 'token' && c.value.length === 1800));
    assert.equal(result.stderr, '');
});
