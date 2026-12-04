import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {activeFile, installRoot, readVersion, requireStopped, validVersion, versionDir, withInstallLock} from '../launcher.mjs';
import {bundleName, downloadLimit, openBundle, repository, signatureName} from './release-format.mjs';
import {childEnv, run} from './runner.ts';

const setupRequest = JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/list'}) + '\n';
const missing = (error: NodeJS.ErrnoException) => error.code === 'ENOENT';

export async function versionOf(root: string): Promise<string> {
  const data = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  if (!validVersion(data.version)) throw Error('invalid_package_version');
  return data.version;
}

function newer(candidate: string, current: string) {
  const parts = current.split('.').map(Number);
  for (const [index, value] of candidate.split('.').map(Number).entries()) {
    if (value !== parts[index]) return value > parts[index];
  }
  return false;
}

async function download(url: string, max: number, fetcher: typeof fetch): Promise<Buffer> {
  const response = await fetcher(url, {signal: AbortSignal.timeout(30_000)});
  if (!response.ok || !response.body) throw Error(`release_download_http_${response.status}`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > max) throw Error('release_download_too_large');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, bytes);
}

export async function checkForRelease(current: string, fetcher = fetch) {
  const response = await download(`https://api.github.com/repos/${repository}/releases/latest`, 256 * 1024, fetcher);
  const metadata = JSON.parse(response.toString('utf8'));
  const tag = metadata?.tag_name;
  if (metadata.draft || metadata.prerelease || typeof tag !== 'string' ||
      !tag.startsWith('v') || !validVersion(tag.slice(1))) throw Error('invalid_latest_release');
  const version = tag.slice(1);
  if (newer(version, current) && ![bundleName, signatureName].every(name =>
    Array.isArray(metadata.assets) && metadata.assets.some(asset => asset?.name === name))) {
    throw Error('incomplete_latest_release');
  }
  return {current, latest: version, updateAvailable: newer(version, current)};
}

export async function fetchRelease(version: string, fetcher = fetch) {
  if (!validVersion(version)) throw Error('invalid_release_version');
  const base = `https://github.com/${repository}/releases/download/v${version}/`;
  return await Promise.all([download(base + bundleName, downloadLimit, fetcher), download(base + signatureName, 64, fetcher)] as const);
}

async function atomicWrite(file: string, data: string | Buffer) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temporary, data, {flag: 'wx', mode: 0o600});
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, {force: true});
  }
}

async function smoke(root: string) {
  const entry = path.join(root, 'antigravity-mcp.ts');
  for (const [tool, args] of [['ask_codex', []], ['ask_agy', ['--client=codex']]] as const) {
    const result = await run(process.execPath, ['--experimental-strip-types', entry, ...args],
      setupRequest, root, childEnv('setup'), 10_000);
    if (result.exitCode !== 0 || !JSON.parse(result.stdout)?.result?.tools?.some(item => item.name === tool)) {
      throw Error('release_startup_check_failed');
    }
  }
}

async function replaceActive(root: string, next: {current: string; previous: string | null}, home: string) {
  const plugin = path.join(home, '.gemini', 'config', 'plugins', 'local-codex-bridge');
  const registered = await fs.readFile(path.join(plugin, 'mcp_config.json'), 'utf8').then(data => {
    const args = JSON.parse(data)?.mcpServers?.codex?.args;
    return Array.isArray(args) && args.some(arg => typeof arg === 'string' &&
      path.relative(arg, path.join(root, 'launcher.mjs')) === '');
  }).catch(error => {
    if (missing(error) || error instanceof SyntaxError) return false;
    throw error;
  });
  const installedAgent = path.join(plugin, 'agents', 'sub-codex.md');
  const oldAgent = registered ? await fs.readFile(installedAgent) : undefined;
  const newAgent = registered ? await fs.readFile(path.join(versionDir(root, next.current), '.agents', 'agents', 'sub-codex.md')) : undefined;
  if (newAgent) await atomicWrite(installedAgent, newAgent);
  try {
    await atomicWrite(activeFile(root), JSON.stringify(next) + '\n');
  } catch (error) {
    if (oldAgent) await atomicWrite(installedAgent, oldAgent);
    throw error;
  }
}

export async function stageRelease(raw: Buffer, signature: Buffer, expected: string, options: {
  root?: string;
  home?: string;
  key?: Parameters<typeof openBundle>[3];
  beforeSwitch?: () => Promise<void>;
} = {}) {
  const release = openBundle(raw, signature, expected, options.key);
  const root = options.root ?? installRoot();
  const versions = path.join(root, 'versions');
  const dest = versionDir(root, release.version);
  await fs.mkdir(versions, {recursive: true});
  const staged = await fs.mkdtemp(path.join(versions, '.stage-'));
  try {
    for (const [name, contents] of release.files) {
      const file = path.join(staged, name);
      await fs.mkdir(path.dirname(file), {recursive: true});
      await fs.writeFile(file, contents, {flag: 'wx'});
    }
    await smoke(staged);
    await withInstallLock(root, async () => {
      await requireStopped(root);
      const active = await readVersion(root).catch(error => {
        if (missing(error)) return null;
        throw error;
      });
      if (active && active.current !== release.version && !newer(release.version, active.current)) {
        throw Error('release_downgrade_use_rollback');
      }
      const existing = await fs.lstat(dest).catch(error => {
        if (missing(error)) return null;
        throw error;
      });
      if (existing) {
        if (!existing.isDirectory() || existing.isSymbolicLink()) throw Error('release_directory_conflict');
        for (const [name, contents] of release.files) {
          if (!(await fs.readFile(path.join(dest, name))).equals(contents)) throw Error('release_directory_conflict');
        }
      } else {
        await fs.rename(staged, dest);
      }
      await options.beforeSwitch?.();
      const launcher = path.join(root, 'launcher.mjs');
      if (!active) await atomicWrite(launcher, release.files.get('launcher.mjs'));
      if (active?.current !== release.version) {
        await replaceActive(root, {current: release.version, previous: active?.current ?? null}, options.home ?? os.homedir());
      }
    });
  } finally {
    await fs.rm(staged, {recursive: true, force: true});
  }
  return release.version;
}

export async function rollback(root = installRoot(), home = os.homedir()) {
  return await withInstallLock(root, async () => {
    await requireStopped(root);
    const {current, previous} = await readVersion(root);
    if (!previous) throw Error('no_previous_release');
    await smoke(versionDir(root, previous));
    await replaceActive(root, {current: previous, previous: current}, home);
    return previous;
  });
}
