import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assets, bundleConfig, checksums, checkVersions, targets } from './desktop.mjs';

const names = Object.keys(targets).flatMap(assets);
test('desktop versions and all native package layouts agree', () => {
  checkVersions();
  assert.equal(new Set(names).size, 7);
  for (const id of Object.keys(targets)) {
    const { bundle } = bundleConfig(id);
    const paths = Object.values(bundle.resources);
    const suffix = id === 'windows-x64' ? '.exe' : '';
    for (const file of ['genai-login-gateway' + suffix, 'auth/runtime/node' + suffix, 'auth/runtime/LICENSE.node',
      'auth/auth-helper.cjs', 'auth/package.json', 'auth/node_modules/']) {
      assert.ok(paths.includes(file), id + ' missing ' + file);
    }
    assert.ok(!paths.some(path => !suffix && path.endsWith('.exe')));
  }
});

test('only a complete set of native packages gets a checksum manifest', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-files-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = name => join(dir, name);
  for (const name of names.slice(1)) writeFileSync(file(name), 'abc');
  await assert.rejects(checksums(dir), /Release files/);
  writeFileSync(file(names[0]), '');
  await assert.rejects(checksums(dir), /empty package/);
  writeFileSync(file(names[0]), 'abc');
  writeFileSync(file('unexpected.txt'), 'extra');
  await assert.rejects(checksums(dir), /Release files/);
  rmSync(file('unexpected.txt'));
  await checksums(dir);
  const sha = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  assert.equal(readFileSync(file('SHA256SUMS.txt'), 'utf8'), [...names].sort().map(n => sha + '  ' + n + '\n').join(''));
});
