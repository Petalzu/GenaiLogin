import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const template = await readFile(path.join(root, 'src', 'client.template.js'), 'utf8');
const css = await readFile(path.join(root, 'src', 'client.css'), 'utf8');
const marker = "/*__CSS__*/ ''";
if (!template.includes(marker)) throw new Error('client template is missing its CSS placeholder');
await writeFile(path.join(root, 'client.js'), template.replaceAll('\r\n', '\n').replace(marker, () => JSON.stringify(css.replaceAll('\r\n', '\n'))), 'utf8');
console.log('Built client.js');
