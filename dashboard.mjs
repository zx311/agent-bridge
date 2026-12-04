import {spawn} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 14)) {
  console.error(`Local Agent Bridge requires Node.js >= 22.14.0 (current: ${process.versions.node}).`);
  process.exit(1);
}

const root = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(root, 'src', 'dashboard-cli.ts');
const child = spawn(process.execPath, ['--experimental-strip-types', entry, ...process.argv.slice(2)], {
  stdio: 'inherit'
});
child.once('exit', code => process.exit(code ?? 1));
