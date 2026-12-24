import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

for (const file of ['index.js', 'client.js', ...['src', 'scripts', 'test'].flatMap(dir =>
    readdirSync(dir).filter(name => /\.[cm]?js$/.test(name)).map(name => dir + '/' + name))]) {
    const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
    if (result.status !== 0) process.exit(result.status ?? 1);
}
