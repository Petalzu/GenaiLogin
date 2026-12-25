import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const gui = resolve(import.meta.dirname, '..');
const tauri = join(gui, 'src-tauri');
const json = file => JSON.parse(readFileSync(join(gui, file), 'utf8'));
const config = json('src-tauri/tauri.conf.json');

export const targets = {
  'windows-x64': { runner: 'windows-2025', bundles: ['nsis', 'msi'], files: ['-setup.exe', '.msi', '.zip'] },
  'macos-arm64': { runner: 'macos-15', bundles: ['dmg'], files: ['.dmg'] },
  'macos-x64': { runner: 'macos-15-intel', bundles: ['dmg'], files: ['.dmg'] },
  'linux-x64': { runner: 'ubuntu-24.04', bundles: ['deb', 'appimage'], files: ['.deb', '.AppImage'] },
};
export const platform = ({ win32: 'windows', darwin: 'macos', linux: 'linux' })[process.platform] + '-' + process.arch;
export const version = config.version;
export const product = config.productName;
export const prefix = 'GENAI-Login-' + version + '-';
export const bundleDir = join(tauri, 'target/release/bundle');

export function checkVersions() {
  assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, 'Expected a stable desktop version');
  for (const dir of ['.', '../auth']) {
    const lock = json(dir + '/package-lock.json');
    assert.equal(json(dir + '/package.json').version, version, dir + '/package.json');
    assert.equal(lock.version, version, dir + '/package-lock.json');
    assert.equal(lock.packages[''].version, version, dir + '/package-lock.json root');
  }
  for (const [dir, name] of [['..', 'genai-login-gateway'], ['src-tauri', 'genai-login-gui']]) {
    const manifest = readFileSync(join(gui, dir, 'Cargo.toml'), 'utf8');
    assert.equal(manifest.match(/^version\s*=\s*"([^"]+)"/m)?.[1], version, dir + '/Cargo.toml');
    const lock = readFileSync(join(gui, dir, 'Cargo.lock'), 'utf8').replaceAll('\r\n', '\n');
    assert.ok(lock.includes('name = "' + name + '"\nversion = "' + version + '"'), dir + '/Cargo.lock');
  }
}

export function assets(id) {
  return targets[id].files.map(suffix => prefix + id + suffix);
}

export async function checksums(directory) {
  const expected = Object.keys(targets).flatMap(assets).sort();
  assert.deepEqual(readdirSync(directory).sort(), expected, 'Release files do not match the desktop version and architectures');
  const lines = [];
  for (const name of expected) {
    const path = join(directory, name);
    const entry = lstatSync(path);
    assert.ok(entry.isFile() && entry.size > 0, 'Missing or empty package ' + name);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    lines.push(hash.digest('hex') + '  ' + name);
  }
  writeFileSync(join(directory, 'SHA256SUMS.txt'), lines.join('\n') + '\n');
}

export function bundleConfig(id) {
  const { bundle } = json('src-tauri/bundle.windows.json');
  const exe = id.startsWith('windows-') ? '.exe' : '';
  const gateway = 'genai-login-gateway' + exe;
  delete bundle.resources['../../target/release/genai-login-gateway.exe'];
  bundle.resources['../../target/release/' + gateway] = gateway;
  bundle.resources['target/desktop/node' + exe] = 'auth/runtime/node' + exe;
  bundle.resources['target/desktop/LICENSE.node'] = 'auth/runtime/LICENSE.node';
  bundle.targets = targets[id].bundles;
  if (id.startsWith('macos-')) bundle.macOS = { minimumSystemVersion: '13.5' };
  return { bundle };
}

async function prepare() {
  checkVersions();
  assert.ok(targets[platform], 'Unsupported native architecture ' + platform);
  assert.equal(process.versions.node.split('.')[0], '24', 'Package with the official Node.js 24 distribution');
  const stage = join(tauri, 'target/desktop');
  mkdirSync(stage, { recursive: true });
  const bin = dirname(process.execPath);
  const license = [join(bin, 'LICENSE'), join(bin, '../LICENSE')].find(existsSync);
  let notice;
  if (license) {
    notice = readFileSync(license, 'utf8');
  } else {
    const res = await fetch('https://raw.githubusercontent.com/nodejs/node/' + process.version + '/LICENSE');
    assert.ok(res.ok, 'Cannot obtain Node.js license for ' + process.version);
    notice = await res.text();
  }
  assert.match(notice, /Node\.js contributors/i, 'Missing Node.js license');
  writeFileSync(join(stage, 'LICENSE.node'), notice);
  const runtime = join(stage, process.platform === 'win32' ? 'node.exe' : 'node');
  copyFileSync(process.execPath, runtime);
  if (process.platform !== 'win32') chmodSync(runtime, 0o755);
  writeFileSync(join(tauri, 'target/desktop.json'), JSON.stringify(bundleConfig(platform), null, 2));
  console.log('Building ' + prefix + platform + ' with Node.js ' + process.version);
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  if (process.argv[2] === 'prepare') {
    await prepare();
  } else if (process.argv[2] === 'checksums') {
    checkVersions();
    await checksums(resolve(gui, '../../release'));
  } else if (process.argv[2] === 'plan') {
    checkVersions();
    const include = Object.entries(targets)
      .filter(([id]) => process.env.GITHUB_EVENT_NAME !== 'pull_request' || id === 'windows-x64')
      .map(([id, { runner }]) => ({ id, runner }));
    const plan = 'version=' + version + '\nmatrix=' + JSON.stringify({ include }) + '\n';
    if (process.env.GITHUB_OUTPUT) writeFileSync(process.env.GITHUB_OUTPUT, plan, { flag: 'a' });
    else process.stdout.write(plan);
  } else {
    throw new Error('Use prepare, plan or checksums');
  }
}
