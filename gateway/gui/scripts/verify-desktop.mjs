import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { assets, bundleDir, checkVersions, platform, prefix, product, version } from './desktop.mjs';

checkVersions();
assert.equal(platform, process.env.DESKTOP_TARGET || platform, 'Runner architecture mismatch');
const root = resolve(import.meta.dirname, '../../..');
const temp = mkdtempSync(join(bundleDir, 'verify-'));
const run = (cmd, args, env = {}) => execFileSync(cmd, args, {
  cwd: root, env: { ...process.env, ...env }, stdio: 'inherit', windowsHide: true,
});
function oneFile(dir, suffix) {
  const files = readdirSync(join(bundleDir, dir))
    .filter(name => name.endsWith(suffix) && name.includes('_' + version + '_'));
  assert.equal(files.length, 1, 'Expected one ' + suffix + ' for ' + version);
  return join(bundleDir, dir, files[0]);
}

function verify(gui, resources, testPort = false) {
  const ext = process.platform === 'win32' ? '.exe' : '';
  assert.ok(statSync(join(gui, 'genai-login-gui' + ext)).isFile(), 'Desktop executable missing');
  const gateway = join(resources, 'genai-login-gateway' + ext);
  const node = join(resources, 'auth/runtime/node' + ext);
  const helper = join(resources, 'auth/auth-helper.cjs');
  assert.ok(statSync(join(resources, 'auth/runtime/LICENSE.node')).size > 0);
  const read = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', windowsHide: true }).trim();
  assert.ok(read(gateway, ['--version']).endsWith(' ' + version), 'Unexpected gateway version');
  assert.equal(read(node, ['-p', 'process.version + "/" + process.arch']), process.version + '/' + process.arch);
  run(node, ['-e', "const load = require('node:module').createRequire(process.argv[1]); for (const m of ['./auth', './browser-auth', './auth-forms', 'playwright-core']) load(m)", helper]);
  run(process.execPath, ['--test', 'gateway/gui/test/helper.test.cjs'], {
    GENAI_TEST_HELPER: helper, GENAI_TEST_NODE: node,
  });
  if (testPort) {
    run('cargo', ['test', '--release', '--locked', '--manifest-path', 'gateway/gui/src-tauri/Cargo.toml',
      '--lib', '--', '--include-ignored'], { GENAI_TEST_GATEWAY: gateway });
  }
}

function verifyPackages() {
  if (process.platform === 'win32') {
    const zip = join(bundleDir, 'portable', prefix + platform + '.zip');
    run('tar', ['-xf', zip, '-C', temp]);
    const dir = join(temp, prefix + platform);
    verify(dir, dir, true);
    return [oneFile('nsis', '-setup.exe'), oneFile('msi', '.msi'), zip];
  }
  if (process.platform === 'darwin') {
    const dmg = oneFile('dmg', '.dmg');
    run('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', temp, dmg]);
    try {
      const contents = join(temp, product + '.app/Contents');
      verify(join(contents, 'MacOS'), join(contents, 'Resources'));
    } finally {
      run('hdiutil', ['detach', temp]);
    }
    return [dmg];
  }
  const deb = oneFile('deb', '.deb');
  const image = oneFile('appimage', '.AppImage');
  run('dpkg-deb', ['-x', deb, join(temp, 'deb')]);
  // Extract without a FUSE mount on hosted Linux runners.
  execFileSync(image, ['--appimage-extract'], { cwd: temp, stdio: ['ignore', 'ignore', 'inherit'] });
  for (const dir of ['deb', 'squashfs-root']) {
    const usr = join(temp, dir, 'usr');
    verify(join(usr, 'bin'), join(usr, 'lib', product));
  }
  return [deb, image];
}

try {
  const sources = verifyPackages();
  run(process.execPath, ['--test', 'gateway/gui/test/ui.test.cjs']);
  const names = assets(platform);
  assert.equal(sources.length, names.length);
  const output = mkdtempSync(join(bundleDir, 'verified-'));
  for (const [i, source] of sources.entries()) {
    assert.ok(statSync(source).size > 0 && source.endsWith(names[i].slice((prefix + platform).length)));
    copyFileSync(source, join(output, names[i]));
  }
  console.log('Verified desktop assets in ' + output);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'directory=' + output + '\n');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
