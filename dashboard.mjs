import {spawn} from 'node:child_process';
import {realpathSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 14)) {
  console.error(`Local Agent Bridge requires Node.js >= 22.14.0 (current: ${process.versions.node}). Switch with your version manager or run using a Node >= 22.14.0 executable.`);
  process.exit(1);
}

let nodeExe = process.execPath;
try { nodeExe = realpathSync.native(process.execPath); }
catch {
  try { nodeExe = realpathSync(process.execPath); } catch {}
}

const root = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(root, 'src', 'dashboard-cli.ts');
const child = spawn(nodeExe, ['--experimental-strip-types', entry, ...process.argv.slice(2)], {
  stdio: 'inherit'
});
child.once('exit', code => process.exit(code ?? 1));
