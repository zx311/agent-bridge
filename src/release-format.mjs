import {createPublicKey, verify} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {validVersion} from '../launcher.mjs';

export const repository = 'zx311/local-agent-bridge';
export const bundleName = 'local-agent-bridge-update.json.gz';
export const signatureName = 'local-agent-bridge-update.sig';
export const publicKey = createPublicKey({
  key: Buffer.from('MCowBQYDK2VwAyEAm9Wzmb1Y8S8NIZAkrfusKep874rRzqV2U4h+/DZzKLI=', 'base64'),
  format: 'der',
  type: 'spki'
});
export const downloadLimit = 16 * 1024 * 1024;
const unpackLimit = 32 * 1024 * 1024;

export const rootFiles = ['.agents/agents/sub-codex.md', 'LICENSE', 'README.md', 'antigravity-mcp.ts',
  'config.example.json', 'dashboard.mjs', 'install-plugin.mjs', 'launcher.mjs', 'package.json', 'setup.mjs'];
const required = [...rootFiles, 'src/dashboard-ui.html', 'src/dashboard-worker.js', 'src/setup-cli.ts', 'src/dashboard-cli.ts'];

export function runtimeFile(name) {
  if (typeof name !== 'string' || name.length > 180) return false;
  if (rootFiles.includes(name)) return true;
  if (!/^(src|public)\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+$/.test(name)) return false;
  return name.split('/').every(part => !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part));
}

export function openBundle(raw, signature, expectedVersion, key = publicKey) {
  if (raw.length > downloadLimit || signature.length !== 64 || !verify(null, raw, key, signature)) {
    throw Error('invalid_release_signature');
  }
  const release = JSON.parse(gunzipSync(raw, {maxOutputLength: unpackLimit}).toString('utf8'));
  if (release.format !== 1 || !validVersion(release.version) || release.version !== expectedVersion ||
      !Array.isArray(release.files) || release.files.length > 2048) throw Error('invalid_release_bundle');
  const files = new Map();
  const names = new Set();
  for (const [name, encoded] of release.files) {
    if (!runtimeFile(name) || names.has(name.toLowerCase()) || typeof encoded !== 'string') throw Error('invalid_release_file');
    const contents = Buffer.from(encoded, 'base64');
    if (contents.toString('base64') !== encoded) throw Error('invalid_release_file');
    names.add(name.toLowerCase());
    files.set(name, contents);
  }
  if (!required.every(name => files.has(name)) ||
      JSON.parse(files.get('package.json').toString('utf8')).version !== expectedVersion) throw Error('incomplete_release');
  return {version: release.version, files};
}
