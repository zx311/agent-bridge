import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {activeFile, installRoot, readVersion, requireStopped, resolvedNodeExe, validVersion, versionDir, withInstallLock} from '../launcher.mjs';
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

async function download(url: string, max: number, fetcher: typeof fetch, options: {
  timeoutMs?: number;
  headers?: Record<string, string>;
} = {}): Promise<Buffer> {
  const response = await fetcher(url, {
    ...(options.headers ? {headers: options.headers} : {}),
    signal: AbortSignal.timeout(options.timeoutMs ?? 30_000)
  });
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
  const response = await download(`https://api.github.com/repos/${repository}/releases/latest`, 256 * 1024, fetcher, {
    timeoutMs: 15_000,
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': `LocalAgentBridge/${current}`
    }
  });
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
  const headers = {'User-Agent': `LocalAgentBridge/${version}`};
  return await Promise.all([
    download(base + bundleName, downloadLimit, fetcher, {timeoutMs: 120_000, headers}),
    download(base + signatureName, 64, fetcher, {timeoutMs: 30_000, headers})
  ] as const);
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

async function readOptional(file: string) {
  return await fs.readFile(file).catch(error => {
    if (missing(error)) return undefined;
    throw error;
  });
}

async function readStoredRelease(root: string, version: string, key?: Parameters<typeof openBundle>[3]) {
  const dir = path.join(root, 'bundles');
  if (!(await fs.lstat(dir)).isDirectory()) throw Error('invalid_release_bundle_storage');
  const read = async (suffix: string, maxBytes: number) => {
    const file = path.join(dir, version + suffix);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > maxBytes) throw Error('invalid_release_bundle_storage');
    const handle = await fs.open(file, 'r');
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size !== stat.size) throw Error('invalid_release_bundle_storage');
      const bytes = Buffer.alloc(stat.size + 1);
      const {bytesRead} = await handle.read(bytes, 0, bytes.length, 0);
      const current = await fs.lstat(file);
      if (bytesRead !== stat.size || !current.isFile() || current.ino !== stat.ino ||
          current.size !== stat.size || current.mtimeMs !== stat.mtimeMs) throw Error('invalid_release_bundle_storage');
      return bytes.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  };
  const [raw, signature] = await Promise.all([read('.json.gz', downloadLimit), read('.sig', 64)]);
  return openBundle(raw, signature, version, key);
}

async function verifyExistingDir(dest: string, expectedFiles: Map<string, Buffer>) {
  let count = 0;
  const expectedDirs = new Set<string>();
  for (const name of expectedFiles.keys()) {
    for (let dir = path.posix.dirname(name); dir !== '.'; dir = path.posix.dirname(dir)) expectedDirs.add(dir);
  }
  const walk = async (relative: string) => {
    const entries = await fs.readdir(path.join(dest, relative), {withFileTypes: true});
    for (const entry of entries) {
      const name = relative ? relative + '/' + entry.name : entry.name;
      const full = path.join(dest, name);
      const stat = await fs.lstat(full);
      if (stat.isSymbolicLink()) throw Error('release_directory_conflict');
      if (stat.isDirectory()) {
        if (!expectedDirs.has(name)) throw Error('release_directory_conflict');
        await walk(name);
      } else if (stat.isFile()) {
        const expected = expectedFiles.get(name);
        if (!expected || stat.size !== expected.length || !(await fs.readFile(full)).equals(expected)) throw Error('release_directory_conflict');
        count++;
      } else {
        throw Error('release_directory_conflict');
      }
    }
  };
  try {
    if (!(await fs.lstat(path.dirname(dest))).isDirectory() || !(await fs.lstat(dest)).isDirectory()) {
      throw Error('release_directory_conflict');
    }
    await walk('');
  } catch (error) {
    if (error.message === 'release_directory_conflict') throw error;
    throw Error('release_directory_conflict');
  }
  if (count !== expectedFiles.size) throw Error('release_directory_conflict');
}

async function pruneOldVersions(root: string, keep: Set<string>) {
  const versions = path.join(root, 'versions');
  const entries = await fs.readdir(versions, {withFileTypes: true}).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || !validVersion(entry.name) || keep.has(entry.name)) continue;
    await fs.rm(path.join(versions, entry.name), {recursive: true, force: true}).catch(() => {});
  }
  const bundles = path.join(root, 'bundles');
  if (!(await fs.lstat(bundles).catch(() => undefined))?.isDirectory()) return;
  for (const entry of await fs.readdir(bundles, {withFileTypes: true}).catch(() => [])) {
    const version = entry.name.replace(/\.(?:json\.gz|sig)$/, '');
    if (!entry.isFile() || version === entry.name || !validVersion(version) || keep.has(version)) continue;
    await fs.rm(path.join(bundles, entry.name), {force: true}).catch(() => {});
  }
}

async function smoke(root: string) {
  const entry = path.join(root, 'antigravity-mcp.ts');
  for (const [tool, args] of [['ask_codex', []], ['ask_agy', ['--client=codex']]] as const) {
    const result = await run(resolvedNodeExe(), ['--experimental-strip-types', entry, ...args],
      setupRequest, root, childEnv('setup'), 10_000);
    if (result.exitCode !== 0 || !JSON.parse(result.stdout)?.result?.tools?.some(item => item.name === tool)) {
      throw Error('release_startup_check_failed');
    }
  }
}

async function replaceActive(root: string, next: {current: string; previous: string | null}, home: string) {
  const nextDir = versionDir(root, next.current);
  const launcherFile = path.join(root, 'launcher.mjs');
  const oldLauncher = await readOptional(launcherFile);
  const newLauncher = await fs.readFile(path.join(nextDir, 'launcher.mjs'));
  const launcherChanged = !oldLauncher || !oldLauncher.equals(newLauncher);

  const plugin = path.join(home, '.gemini', 'config', 'plugins', 'local-codex-bridge');
  const registered = await fs.readFile(path.join(plugin, 'mcp_config.json'), 'utf8').then(data => {
    const args = JSON.parse(data)?.mcpServers?.codex?.args;
    return Array.isArray(args) && args.some(arg => typeof arg === 'string' &&
      path.relative(arg, launcherFile) === '');
  }).catch(error => {
    if (missing(error) || error instanceof SyntaxError) return false;
    throw error;
  });
  const installedAgent = path.join(plugin, 'agents', 'sub-codex.md');
  const oldAgent = registered ? await readOptional(installedAgent) : undefined;
  const newAgent = registered ? await fs.readFile(path.join(nextDir, '.agents', 'agents', 'sub-codex.md')) : undefined;
  const manifestFile = path.join(plugin, 'plugin.json');
  const oldManifest = registered ? await readOptional(manifestFile) : undefined;
  let newManifest: Buffer | undefined;
  if (oldManifest) {
    try {
      const parsed = JSON.parse(oldManifest.toString('utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.version !== next.current) {
        newManifest = Buffer.from(JSON.stringify({...parsed, version: next.current}, null, 2) + '\n', 'utf8');
      }
    } catch { /* Preserve an unreadable custom manifest rather than failing switch. */ }
  }

  let wroteLauncher = false, wroteAgent = false, wroteManifest = false;
  try {
    if (launcherChanged) {
      await atomicWrite(launcherFile, newLauncher);
      wroteLauncher = true;
    }
    if (newAgent) {
      await fs.mkdir(path.dirname(installedAgent), {recursive: true});
      await atomicWrite(installedAgent, newAgent);
      wroteAgent = true;
    }
    if (newManifest) {
      await atomicWrite(manifestFile, newManifest);
      wroteManifest = true;
    }
    await atomicWrite(activeFile(root), JSON.stringify(next) + '\n');
  } catch (error) {
    if (wroteManifest && oldManifest) await atomicWrite(manifestFile, oldManifest).catch(() => {});
    if (wroteAgent) {
      if (oldAgent) await atomicWrite(installedAgent, oldAgent).catch(() => {});
      else await fs.rm(installedAgent, {force: true}).catch(() => {});
    }
    if (wroteLauncher && oldLauncher) await atomicWrite(launcherFile, oldLauncher).catch(() => {});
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
  const verifiedRaw = Buffer.from(raw);
  const verifiedSignature = Buffer.from(signature);
  const root = options.root ?? installRoot();
  const versions = path.join(root, 'versions');
  const dest = versionDir(root, release.version);
  await fs.mkdir(versions, {recursive: true});
  if (!(await fs.lstat(versions)).isDirectory()) throw Error('release_directory_conflict');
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
        await verifyExistingDir(dest, release.files);
      } else {
        await fs.rename(staged, dest);
      }
      const bundles = path.join(root, 'bundles');
      await fs.mkdir(bundles, {recursive: true});
      if (!(await fs.lstat(bundles)).isDirectory()) throw Error('invalid_release_bundle_storage');
      const stored = existing ? await readStoredRelease(root, release.version, options.key).catch(() => undefined) : undefined;
      // Keep a valid pair intact across retries of the same release.
      if (!stored || stored.files.size !== release.files.size ||
          [...stored.files].some(([name, bytes]) => !release.files.get(name)?.equals(bytes))) {
        await atomicWrite(path.join(bundles, release.version + '.json.gz'), verifiedRaw);
        await atomicWrite(path.join(bundles, release.version + '.sig'), verifiedSignature);
      }
      await options.beforeSwitch?.();
      if (active?.current !== release.version) {
        const next = {current: release.version, previous: active?.current ?? null};
        await replaceActive(root, next, options.home ?? os.homedir());
        await pruneOldVersions(root, new Set([next.current, ...(next.previous ? [next.previous] : [])]));
      } else {
        const launcherFile = path.join(root, 'launcher.mjs');
        const oldLauncher = await readOptional(launcherFile);
        const newLauncher = release.files.get('launcher.mjs');
        if (newLauncher && (!oldLauncher || !oldLauncher.equals(newLauncher))) {
          await atomicWrite(launcherFile, newLauncher);
        }
      }
    });
  } finally {
    await fs.rm(staged, {recursive: true, force: true});
  }
  return release.version;
}

export async function rollback(root = installRoot(), home = os.homedir(), key?: Parameters<typeof openBundle>[3]) {
  return await withInstallLock(root, async () => {
    await requireStopped(root);
    const {current, previous} = await readVersion(root);
    if (!previous) throw Error('no_previous_release');
    const release = await readStoredRelease(root, previous, key);
    const previousDir = versionDir(root, previous);
    await verifyExistingDir(previousDir, release.files);
    await smoke(previousDir);
    await replaceActive(root, {current: previous, previous: current}, home);
    return previous;
  });
}
