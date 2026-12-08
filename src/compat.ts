import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import * as fs from 'node:fs/promises';
import {childEnv, run} from './runner.ts';
import {findAgy, findCodex, loadConfig, type Config} from './config.ts';
import {clearGlobalStaleLock, stateDir} from './state.ts';
import {bridgeConfig, bridgeEntry, resolvedNodeExe} from '../launcher.mjs';

export const CODEX_REQUIRED_FLAGS = [
  '--sandbox', '--ignore-user-config', '--ignore-rules', '--json', '--output-schema', '--ephemeral'
];
export const AGY_REQUIRED_FLAGS = [
  '--add-dir', '--agent', '--mode', '--sandbox', '--settings',
  '--input-format', '--output-format', '--json-schema', '--conversation', '--print-timeout'
];

export interface VersionChange {
  from: string;
  to: string;
  detectedAt: string;
}

export interface DepCompat {
  exe: string;
  mtimeMs: number;
  version: string;
  checkedAt: string;
  status: 'verified' | 'failed';
  reason?: string;
  capabilities: Record<string, boolean>;
  versionChanged?: VersionChange;
}

export interface CompatStore {
  nodeVersion: string;
  updatedAt: string;
  codex?: DepCompat;
  agy?: DepCompat;
  git?: {exe: string; version: string; checkedAt: string};
}

export interface LockReport {
  status: 'free' | 'live' | 'stale' | 'legacy';
  pid?: number;
  startedAt?: string;
  runId?: string;
}

export interface DoctorReport {
  checkedAt: string;
  node: {exe: string; version: string; ok: boolean; required: string};
  config: {ok: boolean; path: string; adapter: string; reason?: string};
  codex: {found: boolean; compat?: DepCompat; reason?: string};
  agy: {found: boolean; compat?: DepCompat; reason?: string};
  git: {found: boolean; optional: true; exe?: string; version?: string; note: string};
  plugin: {status: 'installed' | 'outdated' | 'absent'; dir: string; command?: string; reason?: string};
  codexMcp: {registered: boolean; status: string; command?: string; reason?: string};
  lock: LockReport;
  compat: CompatStore;
}

const versionPattern = /(\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?)/;
export function parseVersion(raw: string) {
  return raw.match(versionPattern)?.[1] ?? '';
}

export function meetsMinNode(version = process.versions.node, minMajor = 22, minMinor = 14) {
  const [major, minor] = version.split('.').map(Number);
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

export async function readCompat(state: string): Promise<CompatStore> {
  try {
    const data = JSON.parse(await fs.readFile(path.join(state, 'compat.json'), 'utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* Missing or malformed compat cache starts fresh. */ }
  return {nodeVersion: process.versions.node, updatedAt: new Date(0).toISOString()};
}

export async function writeCompat(state: string, store: CompatStore) {
  await fs.mkdir(state, {recursive: true});
  const file = path.join(state, 'compat.json');
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temp, JSON.stringify(store, null, 2) + '\n', {flag: 'wx', mode: 0o600});
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, {force: true});
  }
}

const compatWrites = new Map<string, Promise<unknown>>();
function updateCompatRecord(state: string, update: (current: CompatStore) => Partial<CompatStore>) {
  const key = path.resolve(state);
  const prev = compatWrites.get(key) ?? Promise.resolve();
  const next = prev.then(async () => {
    const current = await readCompat(key);
    const patch = update(current);
    if (!Object.keys(patch).length) return;
    await writeCompat(key, {...current, ...patch, nodeVersion: process.versions.node, updatedAt: new Date().toISOString()});
  });
  const settled = next.then(() => {}, () => {});
  compatWrites.set(key, settled);
  void settled.finally(() => { if (compatWrites.get(key) === settled) compatWrites.delete(key); });
  return next;
}

const agyMemCache = new Map<string, {mtime: number; until: number; record: DepCompat}>();
const codexMemCache = new Map<string, {mtime: number; until: number; record: DepCompat}>();

export function clearCompatCache() {
  agyMemCache.clear();
  codexMemCache.clear();
}

export function versionChangeExpired(change?: VersionChange) {
  return !!change && !(Date.parse(change.detectedAt) + 24 * 60 * 60 * 1000 > Date.now());
}

export async function dismissVersionChanges(state: string) {
  await updateCompatRecord(state, current => {
    const patch: Partial<CompatStore> = {};
    for (const key of ['codex', 'agy'] as const) {
      const record = current[key];
      if (record && Object.hasOwn(record, 'versionChanged')) {
        const cleared = {...record};
        delete cleared.versionChanged;
        patch[key] = cleared;
      }
    }
    return patch;
  });
  clearCompatCache();
}

async function saveDependencyCompat(state: string, key: 'codex' | 'agy', record: DepCompat, version: string,
    acknowledgeVersionChanges: boolean) {
  await updateCompatRecord(state, current => {
    const previous = current[key];
    if (!acknowledgeVersionChanges && previous?.version && version) {
      if (previous.version !== version) {
        record.versionChanged = {from: previous.version, to: version, detectedAt: new Date().toISOString()};
      } else if (previous.versionChanged && !versionChangeExpired(previous.versionChanged)) {
        record.versionChanged = previous.versionChanged;
      }
    }
    return {[key]: record};
  }).catch(() => { /* A probe can still report compatibility when its cache cannot be written. */ });
}

export async function verifyCodexCompat(
  exe: string,
  cwd: string,
  deadline: number,
  state = stateDir(),
  signal?: AbortSignal,
  invoke = run,
  force = false,
  acknowledgeVersionChanges = false
): Promise<DepCompat> {
  const info = await fs.stat(exe).catch(error => {
    if (invoke !== run && error.code === 'ENOENT') return undefined;
    throw error;
  });
  const mtimeMs = info?.mtimeMs ?? 0;
  const cacheKey = JSON.stringify([path.resolve(state), exe]);
  if (!force && !acknowledgeVersionChanges && info) {
    const cached = codexMemCache.get(cacheKey);
    if (cached?.mtime === mtimeMs && cached.until > Date.now() && !versionChangeExpired(cached.record.versionChanged)) {
      return cached.record;
    }
  }
  const probe = async (args: string[]) => {
    const res = await invoke(exe, args, '', cwd, childEnv('antigravity>codex'), Math.min(15000, deadline - Date.now()), signal);
    if (res.reason) throw Error(res.reason);
    return res;
  };
  const verOut = await probe(['--version']);
  const version = verOut.exitCode === 0 ? parseVersion(verOut.stdout + '\n' + verOut.stderr) : '';
  const auth = await probe(['login', 'status']);
  const chatgptLogin = auth.exitCode === 0 && /^Logged in using ChatGPT\s*$/im.test(auth.stdout + '\n' + auth.stderr);
  const execHelp = await probe(['exec', '--help']);
  const execText = execHelp.stdout + execHelp.stderr;
  const execFlags = execHelp.exitCode === 0 && CODEX_REQUIRED_FLAGS.every(flag => execText.includes(flag));
  const appHelp = await probe(['app-server', '--help']);
  const appText = appHelp.stdout + appHelp.stderr;
  const appServerStdio = appHelp.exitCode === 0 && /--stdio\b|stdio:\/\//.test(appText);
  const appServerIgnoreConfig = appHelp.exitCode === 0 && appText.includes('--ignore-user-config');
  const appServerIgnoreRules = appHelp.exitCode === 0 && appText.includes('--ignore-rules');

  const reason = !chatgptLogin ? 'chatgpt_login_required' : !execFlags ? 'unsupported_cli' : undefined;
  const record: DepCompat = {
    exe,
    mtimeMs,
    version: version || 'unknown',
    checkedAt: new Date().toISOString(),
    status: reason ? 'failed' : 'verified',
    ...(reason ? {reason} : {}),
    capabilities: {
      chatgptLogin,
      execFlags,
      appServerStdio,
      appServerIgnoreConfig,
      appServerIgnoreRules
    }
  };
  await saveDependencyCompat(state, 'codex', record, version, acknowledgeVersionChanges);
  codexMemCache.delete(cacheKey);
  if (info && record.status === 'verified') {
    codexMemCache.set(cacheKey, {mtime: mtimeMs, until: Date.now() + 60000, record});
  }
  return record;
}

export async function verifyAgyCompat(
  exe: string,
  cwd: string,
  deadline: number,
  state = stateDir(),
  signal?: AbortSignal,
  invoke = run,
  force = false,
  acknowledgeVersionChanges = false
): Promise<DepCompat> {
  const info = await fs.stat(exe).catch(error => {
    if (invoke !== run && error.code === 'ENOENT') return undefined;
    throw error;
  });
  const mtimeMs = info?.mtimeMs ?? 0;
  const cacheKey = JSON.stringify([path.resolve(state), exe]);
  if (!force && !acknowledgeVersionChanges && info) {
    const cached = agyMemCache.get(cacheKey);
    if (cached?.mtime === mtimeMs && cached.until > Date.now() && !versionChangeExpired(cached.record.versionChanged)) {
      return cached.record;
    }
  }
  const probe = async (args: string[]) => {
    const res = await invoke(exe, args, '', cwd, childEnv('codex>antigravity'), Math.min(10000, deadline - Date.now()), signal);
    if (res.reason) throw Error(res.reason);
    return res;
  };
  const verOut = await probe(['--version']);
  const version = verOut.exitCode === 0 ? parseVersion(verOut.stdout + '\n' + verOut.stderr) : '';
  let helpOk = false;
  let disableSlashCommands = false;
  let missingFlags: string[] = [...AGY_REQUIRED_FLAGS];
  if (version) {
    const help = await probe(['--help']);
    const text = help.stdout + '\n' + help.stderr;
    missingFlags = AGY_REQUIRED_FLAGS.filter(flag => !text.includes(flag));
    helpOk = help.exitCode === 0 && missingFlags.length === 0;
    disableSlashCommands = help.exitCode === 0 && text.includes('--disable-slash-commands');
  }
  const reason = !version || !helpOk ? 'agy_policy_unconfirmed' : undefined;
  const record: DepCompat = {
    exe,
    mtimeMs,
    version: version || 'unknown',
    checkedAt: new Date().toISOString(),
    status: reason ? 'failed' : 'verified',
    ...(reason ? {reason} : {}),
    capabilities: {
      validVersion: !!version,
      requiredFlags: helpOk,
      streamJson: !missingFlags.includes('--input-format') && !missingFlags.includes('--output-format'),
      sandboxAndSettings: !missingFlags.includes('--sandbox') && !missingFlags.includes('--settings'),
      jsonSchema: !missingFlags.includes('--json-schema'),
      disableSlashCommands
    }
  };
  await saveDependencyCompat(state, 'agy', record, version, acknowledgeVersionChanges);
  agyMemCache.delete(cacheKey);
  if (info && record.status === 'verified') {
    agyMemCache.set(cacheKey, {mtime: mtimeMs, until: Date.now() + 60000, record});
  }
  return record;
}

export async function inspectLock(state = stateDir()): Promise<LockReport> {
  const lock = path.join(state, 'active.lock');
  try {
    const meta = await fs.lstat(lock);
    if (!meta.isFile() || meta.isSymbolicLink()) return {status: 'legacy'};
    const data = JSON.parse(await fs.readFile(lock, 'utf8'));
    if (!Number.isSafeInteger(data.pid) || data.pid <= 0) return {status: 'legacy'};
    try {
      process.kill(data.pid, 0);
      return {status: 'live', pid: data.pid, startedAt: data.startedAt, runId: data.runId};
    } catch (error) {
      if (error.code === 'ESRCH') return {status: 'stale', pid: data.pid, startedAt: data.startedAt, runId: data.runId};
      return {status: 'live', pid: data.pid, startedAt: data.startedAt, runId: data.runId};
    }
  } catch (error) {
    if (error.code === 'ENOENT') return {status: 'free'};
    return {status: 'legacy'};
  }
}

export async function clearStaleLock(state = stateDir()): Promise<{cleared: boolean; status: LockReport['status']}> {
  return clearGlobalStaleLock(state);
}

export async function findGit(invoke = run) {
  const note = 'Optional enhancement for Git repo resume delta & workspace write change summary; not required for delegation.';
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(item => path.isAbsolute(item))) {
    const candidate = path.join(dir, process.platform === 'win32' ? 'git.exe' : 'git');
    if ((await fs.stat(candidate).catch(() => undefined))?.isFile()) {
      const res = await invoke(candidate, ['--version'], '', os.tmpdir(), childEnv('doctor'), 5000).catch(() => undefined);
      return {found: true, optional: true as const, exe: candidate, version: res?.exitCode === 0 ? parseVersion(res.stdout) : '', note};
    }
  }
  return {found: false, optional: true as const, note};
}

export async function inspectRegisteredNode(
  command: unknown,
  invoke = run
): Promise<{ok: boolean; command?: string; resolved?: string; reason?: string}> {
  if (typeof command !== 'string' || !command.trim()) return {ok: false, reason: 'missing_node_command'};
  if (!path.isAbsolute(command)) return {ok: false, command, reason: 'unstable_node_path'};
  let real: string;
  try {
    real = await fs.realpath(command);
    if (!(await fs.stat(real)).isFile()) return {ok: false, command, reason: 'node_missing'};
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return {ok: false, command, reason: 'node_missing'};
    return {ok: false, command, reason: 'node_unreadable'};
  }
  if (path.relative(command, real) !== '') {
    return {ok: false, command, resolved: real, reason: 'node_symlink'};
  }
  const currentReal = resolvedNodeExe();
  if (path.relative(real, currentReal) === '') {
    return meetsMinNode() ? {ok: true, command, resolved: real} : {ok: false, command, resolved: real, reason: 'node_too_old'};
  }
  const probe = await invoke(real, ['--version'], '', os.tmpdir(), childEnv('doctor'), 5000).catch(() => undefined);
  const version = probe && !probe.reason && probe.exitCode === 0 ? parseVersion(probe.stdout + '\n' + probe.stderr) : '';
  if (!version || !meetsMinNode(version)) return {ok: false, command, resolved: real, reason: 'node_too_old'};
  return {ok: true, command, resolved: real};
}

export async function inspectPluginStatus(
  repoRoot: string,
  home = os.homedir(),
  invoke = run
): Promise<{status: 'installed' | 'outdated' | 'absent'; dir: string; command?: string; reason?: string}> {
  const dir = path.join(home, '.gemini', 'config', 'plugins', 'local-codex-bridge');
  const manifest = await fs.readFile(path.join(dir, 'plugin.json'), 'utf8').catch(() => null);
  const mcpRaw = await fs.readFile(path.join(dir, 'mcp_config.json'), 'utf8').catch(() => null);
  const agent = await fs.readFile(path.join(dir, 'agents', 'sub-codex.md'), 'utf8').catch(() => null);
  const legacyAgent = await fs.readFile(path.join(dir, 'agents', 'codex-reviewer.md'), 'utf8').catch(() => null);
  if (!manifest && !mcpRaw && !agent && !legacyAgent) return {status: 'absent', dir};
  if (!manifest || !mcpRaw || !agent || legacyAgent !== null) return {status: 'outdated', dir};
  try {
    const parsed = JSON.parse(mcpRaw);
    const server = parsed?.mcpServers?.codex;
    const command = typeof server?.command === 'string' ? server.command : undefined;
    const args: string[] = Array.isArray(server?.args) ? server.args : [];
    const expectedEntry = bridgeEntry(repoRoot);
    const sourceAgent = await fs.readFile(path.join(repoRoot, '.agents', 'agents', 'sub-codex.md'), 'utf8');
    const entryMatch = args.some(arg => typeof arg === 'string' && path.isAbsolute(arg) && !path.relative(arg, expectedEntry));
    if (!entryMatch || agent !== sourceAgent) {
      return {status: 'outdated', dir, ...(command ? {command} : {})};
    }
    const nodeCheck = await inspectRegisteredNode(command, invoke);
    if (!nodeCheck.ok) {
      return {status: 'outdated', dir, ...(command ? {command} : {}), ...(nodeCheck.reason ? {reason: nodeCheck.reason} : {})};
    }
    return {status: 'installed', dir, ...(command ? {command} : {})};
  } catch {
    return {status: 'outdated', dir};
  }
}

export async function runDoctor(options: {
  repoRoot?: string;
  state?: string;
  configPath?: URL;
  home?: string;
  invoke?: typeof run;
  acknowledgeVersionChanges?: boolean;
} = {}): Promise<DoctorReport> {
  const repoRoot = options.repoRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const state = options.state ?? stateDir();
  const invoke = options.invoke ?? run;
  const configUrl = options.configPath ?? bridgeConfig(repoRoot);
  let config: Config = {};
  let configOk = true;
  let configReason: string | undefined;
  try {
    config = await loadConfig(configUrl);
  } catch (error) {
    configOk = false;
    configReason = error.message;
  }

  const [codexResult, agy, git] = await Promise.all([
    (async (): Promise<{report: DoctorReport['codex']; exe?: string}> => {
      try {
        const exe = await findCodex(config);
        const compat = await verifyCodexCompat(exe, os.tmpdir(), Date.now() + 20000, state, undefined, invoke, true, options.acknowledgeVersionChanges);
        return {report: {found: true, compat, ...(compat.reason ? {reason: compat.reason} : {})}, exe};
      } catch (error) {
        return {report: {found: false, reason: error.message}};
      }
    })(),
    (async (): Promise<DoctorReport['agy']> => {
      try {
        const agyExe = await findAgy(config);
        const compat = await verifyAgyCompat(agyExe, path.dirname(agyExe), Date.now() + 15000, state, undefined, invoke, true, options.acknowledgeVersionChanges);
        return {found: true, compat, ...(compat.reason ? {reason: compat.reason} : {})};
      } catch (error) {
        return {found: false, reason: error.message};
      }
    })(),
    findGit(invoke)
  ]);
  const codex = codexResult.report;
  const codexExe = codexResult.exe;
  if (git.found && git.exe) {
    await updateCompatRecord(state, () => ({git: {exe: git.exe, version: git.version || 'unknown', checkedAt: new Date().toISOString()}})).catch(() => {});
  }

  let codexMcp: DoctorReport['codexMcp'] = {registered: false, status: 'codex_unavailable'};
  if (codexExe) {
    const res = await invoke(codexExe, ['mcp', 'get', 'local-codex-bridge', '--json'], '', os.tmpdir(), childEnv('doctor'), 8000).catch(() => undefined);
    if (res && res.exitCode === 0) {
      try {
        const reg = JSON.parse(res.stdout);
        const args: string[] = Array.isArray(reg?.transport?.args) ? reg.transport.args : [];
        const command = typeof reg?.transport?.command === 'string' ? reg.transport.command : undefined;
        const expectedEntry = bridgeEntry(repoRoot);
        const entryOk = args.includes('--client=codex') &&
          args.some(arg => typeof arg === 'string' && path.isAbsolute(arg) && !path.relative(arg, expectedEntry));
        const nodeCheck = entryOk ? await inspectRegisteredNode(command, invoke) : undefined;
        const ok = entryOk && !!nodeCheck?.ok;
        codexMcp = {
          registered: true,
          status: ok ? 'configured' : 'outdated',
          ...(command ? {command} : {}),
          ...(nodeCheck && !nodeCheck.ok && nodeCheck.reason ? {reason: nodeCheck.reason} : {})
        };
      } catch {
        codexMcp = {registered: true, status: 'unreadable'};
      }
    } else {
      codexMcp = {registered: false, status: 'not_registered'};
    }
  }

  const plugin = await inspectPluginStatus(repoRoot, options.home, invoke);
  const lock = await inspectLock(state);
  if (options.acknowledgeVersionChanges) await dismissVersionChanges(state);
  const compat = await readCompat(state);

  return {
    checkedAt: new Date().toISOString(),
    node: {exe: resolvedNodeExe(), version: process.versions.node, ok: meetsMinNode(), required: '>=22.14.0'},
    config: {ok: configOk, path: configUrl.protocol === 'file:' ? fileURLToPath(configUrl) : String(configUrl), adapter: config.adapter ?? 'auto', ...(configReason ? {reason: configReason} : {})},
    codex,
    agy,
    git,
    plugin,
    codexMcp,
    lock,
    compat
  };
}
