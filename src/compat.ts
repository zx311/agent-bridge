import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import * as fs from 'node:fs/promises';
import {childEnv, run} from './runner.ts';
import {findAgy, findCodex, loadConfig, type Config} from './config.ts';
import {stateDir} from './state.ts';
import {bridgeConfig, bridgeEntry} from '../launcher.mjs';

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
  plugin: {status: 'installed' | 'outdated' | 'absent'; dir: string};
  codexMcp: {registered: boolean; status: string; command?: string};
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

async function updateCompatRecord(state: string, patch: Partial<CompatStore>) {
  try {
    const current = await readCompat(state);
    const next: CompatStore = {
      ...current,
      ...patch,
      nodeVersion: process.versions.node,
      updatedAt: new Date().toISOString()
    };
    await writeCompat(state, next);
    return next;
  } catch {
    return {nodeVersion: process.versions.node, updatedAt: new Date().toISOString(), ...patch};
  }
}

const agyMemCache = new Map<string, {mtime: number; until: number; record: DepCompat}>();
const codexMemCache = new Map<string, {mtime: number; until: number; record: DepCompat}>();

export function clearCompatCache() {
  agyMemCache.clear();
  codexMemCache.clear();
}

export async function verifyCodexCompat(
  exe: string,
  cwd: string,
  deadline: number,
  state = stateDir(),
  signal?: AbortSignal,
  invoke = run,
  force = false
): Promise<DepCompat> {
  const info = await fs.stat(exe).catch(error => {
    if (invoke !== run && error.code === 'ENOENT') return undefined;
    throw error;
  });
  const mtimeMs = info?.mtimeMs ?? 0;
  if (!force && info) {
    const cached = codexMemCache.get(exe);
    if (cached?.mtime === mtimeMs && cached.until > Date.now() && cached.record.status === 'verified') {
      return cached.record;
    }
  }
  const previous = (await readCompat(state)).codex;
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
  const versionChanged = previous?.version && version && previous.version !== version
    ? {from: previous.version, to: version, detectedAt: new Date().toISOString()}
    : previous?.versionChanged && previous.version === version ? previous.versionChanged : undefined;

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
    },
    ...(versionChanged ? {versionChanged} : {})
  };
  await updateCompatRecord(state, {codex: record});
  if (info && record.status === 'verified') {
    codexMemCache.set(exe, {mtime: mtimeMs, until: Date.now() + 60000, record});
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
  force = false
): Promise<DepCompat> {
  const info = await fs.stat(exe).catch(error => {
    if (invoke !== run && error.code === 'ENOENT') return undefined;
    throw error;
  });
  const mtimeMs = info?.mtimeMs ?? 0;
  if (!force && info) {
    const cached = agyMemCache.get(exe);
    if (cached?.mtime === mtimeMs && cached.until > Date.now() && cached.record.status === 'verified') {
      return cached.record;
    }
  }
  const previous = (await readCompat(state)).agy;
  const probe = async (args: string[]) => {
    const res = await invoke(exe, args, '', cwd, childEnv('codex>antigravity'), Math.min(10000, deadline - Date.now()), signal);
    if (res.reason) throw Error(res.reason);
    return res;
  };
  const verOut = await probe(['--version']);
  const version = verOut.exitCode === 0 ? parseVersion(verOut.stdout + '\n' + verOut.stderr) : '';
  let helpOk = false;
  let missingFlags: string[] = [...AGY_REQUIRED_FLAGS];
  if (version) {
    const help = await probe(['--help']);
    const text = help.stdout + '\n' + help.stderr;
    missingFlags = AGY_REQUIRED_FLAGS.filter(flag => !text.includes(flag));
    helpOk = help.exitCode === 0 && missingFlags.length === 0;
  }
  const reason = !version || !helpOk ? 'agy_policy_unconfirmed' : undefined;
  const versionChanged = previous?.version && version && previous.version !== version
    ? {from: previous.version, to: version, detectedAt: new Date().toISOString()}
    : previous?.versionChanged && previous.version === version ? previous.versionChanged : undefined;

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
      jsonSchema: !missingFlags.includes('--json-schema')
    },
    ...(versionChanged ? {versionChanged} : {})
  };
  await updateCompatRecord(state, {agy: record});
  if (info && record.status === 'verified') {
    agyMemCache.set(exe, {mtime: mtimeMs, until: Date.now() + 60000, record});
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
  const report = await inspectLock(state);
  if (report.status !== 'stale') return {cleared: false, status: report.status};
  await fs.rm(path.join(state, 'active.lock'), {force: true});
  return {cleared: true, status: 'free'};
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

export async function inspectPluginStatus(repoRoot: string, home = os.homedir()): Promise<{status: 'installed' | 'outdated' | 'absent'; dir: string}> {
  const dir = path.join(home, '.gemini', 'config', 'plugins', 'local-codex-bridge');
  const manifest = await fs.readFile(path.join(dir, 'plugin.json'), 'utf8').catch(() => null);
  const mcpRaw = await fs.readFile(path.join(dir, 'mcp_config.json'), 'utf8').catch(() => null);
  const agent = await fs.readFile(path.join(dir, 'agents', 'sub-codex.md'), 'utf8').catch(() => null);
  const legacyAgent = await fs.readFile(path.join(dir, 'agents', 'codex-reviewer.md'), 'utf8').catch(() => null);
  if (!manifest && !mcpRaw && !agent && !legacyAgent) return {status: 'absent', dir};
  if (!manifest || !mcpRaw || !agent || legacyAgent !== null) return {status: 'outdated', dir};
  try {
    const parsed = JSON.parse(mcpRaw);
    const args: string[] = parsed?.mcpServers?.codex?.args ?? [];
    const expectedEntry = bridgeEntry(repoRoot);
    const sourceAgent = await fs.readFile(path.join(repoRoot, '.agents', 'agents', 'sub-codex.md'), 'utf8');
    const entryMatch = args.some(arg => !path.relative(arg, expectedEntry));
    return entryMatch && agent === sourceAgent ? {status: 'installed', dir} : {status: 'outdated', dir};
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
} = {}): Promise<DoctorReport> {
  const repoRoot = options.repoRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const state = options.state ?? stateDir();
  const invoke = options.invoke ?? run;
  const configUrl = options.configPath ?? bridgeConfig(repoRoot);
  const deadline = Date.now() + 20000;

  let config: Config = {};
  let configOk = true;
  let configReason: string | undefined;
  try {
    config = await loadConfig(configUrl);
  } catch (error) {
    configOk = false;
    configReason = error.message;
  }

  let codex: DoctorReport['codex'];
  let codexExe: string | undefined;
  try {
    codexExe = await findCodex(config);
    const compat = await verifyCodexCompat(codexExe, os.tmpdir(), deadline, state, undefined, invoke, true);
    codex = {found: true, compat, ...(compat.reason ? {reason: compat.reason} : {})};
  } catch (error) {
    codex = {found: false, reason: error.message};
  }

  let agy: DoctorReport['agy'];
  try {
    const agyExe = await findAgy(config);
    const compat = await verifyAgyCompat(agyExe, path.dirname(agyExe), deadline, state, undefined, invoke, true);
    agy = {found: true, compat, ...(compat.reason ? {reason: compat.reason} : {})};
  } catch (error) {
    agy = {found: false, reason: error.message};
  }

  const git = await findGit(invoke);
  if (git.found && git.exe) {
    await updateCompatRecord(state, {git: {exe: git.exe, version: git.version || 'unknown', checkedAt: new Date().toISOString()}});
  }

  let codexMcp: DoctorReport['codexMcp'] = {registered: false, status: 'codex_unavailable'};
  if (codexExe) {
    const res = await invoke(codexExe, ['mcp', 'get', 'local-codex-bridge', '--json'], '', os.tmpdir(), childEnv('doctor'), 8000).catch(() => undefined);
    if (res && res.exitCode === 0) {
      try {
        const reg = JSON.parse(res.stdout);
        const args: string[] = reg?.transport?.args ?? [];
        const expectedEntry = bridgeEntry(repoRoot);
        const ok = args.includes('--client=codex') &&
          args.some(arg => typeof arg === 'string' && !path.relative(arg, expectedEntry));
        codexMcp = {
          registered: true,
          status: ok ? 'configured' : 'outdated',
          command: reg?.transport?.command
        };
      } catch {
        codexMcp = {registered: true, status: 'unreadable'};
      }
    } else {
      codexMcp = {registered: false, status: 'not_registered'};
    }
  }

  const plugin = await inspectPluginStatus(repoRoot, options.home);
  const lock = await inspectLock(state);
  const compat = await readCompat(state);

  return {
    checkedAt: new Date().toISOString(),
    node: {exe: process.execPath, version: process.versions.node, ok: meetsMinNode(), required: '>=22.14.0'},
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
