import {createHash, randomUUID} from 'node:crypto';
import {realpathSync, unlinkSync} from 'node:fs';
import * as fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

export const installRoot = () => path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'LocalAgentBridge', 'install');
export function resolvedNodeExe(exe = process.execPath) {
  try { return realpathSync.native(exe); }
  catch {
    try { return realpathSync(exe); }
    catch { return exe; }
  }
}
export const validVersion = value => typeof value === 'string' && /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/.test(value);
export const activeFile = root => path.join(root, 'current.json');
export const versionDir = (root, version) => path.join(root, 'versions', version);
export const isManaged = source => validVersion(path.basename(source)) &&
  path.relative(path.join(installRoot(), 'versions'), path.dirname(source)) === '';
export const bridgeEntry = source => isManaged(source) ? path.join(installRoot(), 'launcher.mjs') :
  path.join(source, 'antigravity-mcp.ts');
export const bridgeConfig = source => pathToFileURL(path.join(isManaged(source) ? path.dirname(installRoot()) : source,
  'config.local.json'));

async function rootKey(root) {
  await fs.mkdir(root, {recursive: true});
  const label = await fs.realpath(root);
  return createHash('sha256').update(process.platform === 'win32' ? label.toLowerCase() : label).digest('hex').slice(0, 32);
}

function leaseEndpoint(key, id) {
  return (process.platform === 'win32' ? '\\\\.\\pipe\\LocalAgentBridge-lease-' : '\0LocalAgentBridge-lease-') + key + '-' + id;
}

async function leaseAlive(endpoint) {
  const probe = net.createServer(socket => socket.destroy());
  return await new Promise((resolve, reject) => {
    probe.once('error', error => {
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES') resolve(true);
      else reject(error);
    });
    probe.listen(endpoint, () => probe.close(() => resolve(false)));
  });
}

export async function readVersion(root) {
  const state = JSON.parse(await fs.readFile(activeFile(root), 'utf8'));
  if (!validVersion(state?.current) || (state.previous !== null && !validVersion(state.previous))) {
    throw Error('invalid_install_version');
  }
  return state;
}

export async function withInstallLock(root, work) {
  const key = await rootKey(root);
  const endpoint = (process.platform === 'win32' ? '\\\\.\\pipe\\LocalAgentBridge-install-' : '\0LocalAgentBridge-install-') + key;
  const gate = net.createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    gate.once('error', error => reject(error.code === 'EADDRINUSE' || error.code === 'EACCES' ? Error('install_busy_retry') : error));
    gate.listen(endpoint, resolve);
  });
  try {
    return await work();
  } finally {
    await new Promise(resolve => gate.close(resolve));
  }
}

export async function requireStopped(root) {
  const dir = path.join(root, 'running');
  const markers = await fs.readdir(dir).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  if (!markers.length) return;
  const key = await rootKey(root);
  for (const marker of markers) {
    if (/^[1-9]\d*-[0-9a-f]{12}$/.test(marker)) {
      if (await leaseAlive(leaseEndpoint(key, marker))) {
        throw Error('close_both_hosts_and_dashboard_before_switching');
      }
      await fs.unlink(path.join(dir, marker)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      continue;
    }
    if (!/^[1-9]\d*$/.test(marker) || !Number.isSafeInteger(Number(marker))) throw Error('invalid_install_lease');
    try {
      process.kill(Number(marker), 0);
      throw Error('close_both_hosts_and_dashboard_before_switching');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
    await fs.unlink(path.join(dir, marker)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

async function launch() {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const args = process.argv.slice(2);
  const mode = ['setup', 'dashboard'].includes(args[0]) ? args.shift() : 'mcp';
  const entry = {setup: 'src/setup-cli.ts', dashboard: 'src/dashboard-cli.ts', mcp: 'antigravity-mcp.ts'}[mode];
  const subcommand = args.find(arg => !arg.startsWith('-'));
  const maintenance = mode === 'setup' && ['update', 'rollback', 'version'].includes(subcommand);
  const active = await withInstallLock(root, async () => {
    const version = await readVersion(root);
    if (!maintenance) {
      const key = await rootKey(root);
      const leaseId = `${process.pid}-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
      const leaseGate = net.createServer(socket => socket.destroy());
      await new Promise((resolve, reject) => {
        leaseGate.once('error', reject);
        leaseGate.listen(leaseEndpoint(key, leaseId), resolve);
      });
      leaseGate.unref();
      const dir = path.join(root, 'running');
      await fs.mkdir(dir, {recursive: true});
      const lease = path.join(dir, leaseId);
      await fs.writeFile(lease, '', {flag: 'wx'});
      process.once('exit', () => {
        try { leaseGate.close(); } catch {}
        try { unlinkSync(lease); } catch {}
      });
    }
    return path.join(versionDir(root, version.current), entry);
  });
  process.argv = [resolvedNodeExe(), active, ...args];
  await import(pathToFileURL(active).href);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  launch().catch(error => {
    console.error('Bridge launch failed:', error.message);
    process.exitCode = 1;
  });
}
