import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {createHash, randomUUID} from 'node:crypto';
import * as fs from 'node:fs/promises';
import type {Mode, Scope, Provider} from './adapters/types.ts';

export interface ActiveRun {
  runId: string;
  pid: number;
  provider: Provider;
  mode: Mode;
  scope: Scope;
  projectRoot?: string;
  conversationId?: string;
  sessionId?: string;
  model?: string;
  effort?: string;
  startedAt: string;
}

export interface Binding {
  provider?: Provider;
  conversationId: string;
  projectRoot: string;
  scope: Scope;
  sessionId?: string;
  sessionHome?: string;
  execUsageTotal?: Record<string,number>;
  modelOverride?: string;
  effortOverride?: string;
  turns: number;
  updatedAt: string;
  lastGitHead?: string;
  lastDirtyFiles?: string[];
  lastFingerprints?: Record<string,string>;
  workspace?: string;
  paths?: string[];
}
export type Bindings = Record<string, Binding>;
export const stateDir = () => path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'LocalAgentBridge');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const canonical = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
export const bindingKey = (scope: Scope, conversation: string, root: string, provider: Provider = 'codex') =>
  digest([provider === 'agy' ? 'agy-' + scope : scope, conversation, canonical(root)].join('\0'));

const activeRunUuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const activeRunsLimit = 64;
const activeRunMaxBytes = 8 * 1024;

function isPidAlive(pid: unknown): boolean {
  if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return false;
  try { process.kill(pid as number, 0); return true; }
  catch (error) { return error?.code !== 'ESRCH'; }
}

async function activeRunsDir(state: string, create: boolean): Promise<string | undefined> {
  const dir = path.join(state, 'active-runs');
  const meta = await fs.lstat(dir).catch(() => undefined);
  if (meta) return meta.isDirectory() && !meta.isSymbolicLink() ? dir : undefined;
  if (!create) return undefined;
  await fs.mkdir(dir, {recursive: true});
  const created = await fs.lstat(dir).catch(() => undefined);
  return created?.isDirectory() && !created.isSymbolicLink() ? dir : undefined;
}

export async function writeActiveRun(state: string, run: ActiveRun): Promise<void> {
  if (!activeRunUuid.test(run.runId)) return;
  const dir = await activeRunsDir(state, true);
  if (!dir) return;
  const file = path.join(dir, run.runId.toLowerCase() + '.json');
  const temp = file + '.' + randomUUID() + '.tmp';
  const payload: ActiveRun = {
    runId: run.runId.toLowerCase(),
    pid: run.pid,
    provider: run.provider,
    mode: run.mode,
    scope: run.scope,
    ...(run.projectRoot ? {projectRoot: run.projectRoot} : {}),
    ...(run.conversationId && activeRunUuid.test(run.conversationId) ? {conversationId: run.conversationId.toLowerCase()} : {}),
    ...(run.sessionId && activeRunUuid.test(run.sessionId) ? {sessionId: run.sessionId.toLowerCase()} : {}),
    ...(run.model ? {model: run.model} : {}),
    ...(run.effort ? {effort: run.effort} : {}),
    startedAt: run.startedAt
  };
  try {
    await fs.writeFile(temp, JSON.stringify(payload), {flag: 'wx', mode: 0o600});
    await bindingFileAccess(() => fs.rename(temp, file));
  } finally {
    await fs.rm(temp, {force: true}).catch(() => {});
  }
}

export async function clearActiveRun(state: string, runId: string): Promise<void> {
  if (!activeRunUuid.test(runId)) return;
  const dir = await activeRunsDir(state, false);
  if (!dir) return;
  await fs.rm(path.join(dir, runId.toLowerCase() + '.json'), {force: true}).catch(() => {});
}

export async function readActiveRuns(state: string): Promise<ActiveRun[]> {
  const dir = await activeRunsDir(state, false);
  if (!dir) return [];
  let entries: string[];
  try { entries = await fs.readdir(dir); }
  catch { return []; }
  const live: ActiveRun[] = [];
  for (const name of entries.filter(n => n.endsWith('.json')).slice(0, activeRunsLimit)) {
    const file = path.join(dir, name);
    const stat = await fs.lstat(file).catch(() => undefined);
    if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > activeRunMaxBytes) continue;
    let parsed: any;
    try { parsed = JSON.parse(await fs.readFile(file, 'utf8')); }
    catch { continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    if (!isPidAlive(parsed.pid)) {
      await fs.rm(file, {force: true}).catch(() => {});
      continue;
    }
    const provider = parsed.provider === 'agy' ? 'agy' : parsed.provider === 'codex' ? 'codex' : undefined;
    const scope = ['ro', 'rw-scratch', 'rw-workspace'].includes(parsed.scope) ? parsed.scope as Scope : undefined;
    if (!provider || !scope || typeof parsed.runId !== 'string' || !activeRunUuid.test(parsed.runId) ||
        typeof parsed.mode !== 'string' || typeof parsed.startedAt !== 'string' || !Number.isFinite(Date.parse(parsed.startedAt))) continue;
    live.push({
      runId: parsed.runId.toLowerCase(),
      pid: parsed.pid,
      provider,
      mode: parsed.mode as Mode,
      scope,
      ...(typeof parsed.projectRoot === 'string' && parsed.projectRoot ? {projectRoot: parsed.projectRoot} : {}),
      ...(typeof parsed.conversationId === 'string' && activeRunUuid.test(parsed.conversationId) ? {conversationId: parsed.conversationId.toLowerCase()} : {}),
      ...(typeof parsed.sessionId === 'string' && activeRunUuid.test(parsed.sessionId) ? {sessionId: parsed.sessionId.toLowerCase()} : {}),
      ...(typeof parsed.model === 'string' && parsed.model ? {model: parsed.model} : {}),
      ...(typeof parsed.effort === 'string' && parsed.effort ? {effort: parsed.effort} : {}),
      startedAt: parsed.startedAt
    });
  }
  return live;
}

async function bindingFileAccess<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {return await operation();}
    catch (error) {
      if (process.platform !== 'win32' || attempt >= 3 || !['EPERM','EACCES','EBUSY'].includes(error.code)) throw error;
      await delay(15 * (attempt + 1));
    }
  }
}
export async function readBindings(state: string): Promise<Bindings> {
  try {
    const records = JSON.parse(await bindingFileAccess(() => fs.readFile(path.join(state, 'bindings.json'), 'utf8')));
    if (!records || typeof records !== 'object' || Array.isArray(records)) throw Error('invalid_bindings');
    return records;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}
export async function writeBindings(state: string, records: Bindings) {
  const file = path.join(state, 'bindings.json');
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temp, JSON.stringify(records), {flag: 'wx', mode: 0o600});
    await bindingFileAccess(() => fs.rename(temp, file));
  } finally { await fs.rm(temp, {force: true}); }
}

function pipeEndpoint(prefix: string, id: string) {
  return (process.platform === 'win32' ? '\\\\.\\pipe\\LocalAgentBridge-' : '\0LocalAgentBridge-') + prefix + id;
}

async function stateKey(state: string) {
  await fs.mkdir(state, {recursive: true});
  return digest(canonical(await fs.realpath(state))).slice(0, 32);
}

async function acquirePipe(endpoint: string, wait?: {deadline:number; signal?:AbortSignal}): Promise<net.Server> {
  for (;;) {
    if (wait?.signal?.aborted) throw Error('cancelled');
    if (wait && Date.now() >= wait.deadline) throw Error('timed_out');
    const gate = net.createServer(socket => socket.destroy());
    try {
      await new Promise<void>((resolve, reject) => {
        gate.once('error', error => reject(error.code === 'EADDRINUSE' || error.code === 'EACCES' ?
          Error('bridge_busy') : error));
        gate.listen(endpoint, resolve);
      });
      return gate;
    } catch (error) {
      if (!wait || error.message !== 'bridge_busy') throw error;
      if (wait.signal?.aborted) throw Error('cancelled');
      const remaining = wait.deadline - Date.now();
      if (remaining <= 0) throw Error('timed_out');
      await delay(Math.min(250,remaining),undefined,{signal:wait.signal}).catch(() => {throw Error('cancelled');});
    }
  }
}

async function isPipeOccupied(endpoint: string): Promise<boolean> {
  const probe = net.createServer(socket => socket.destroy());
  return await new Promise<boolean>((resolve, reject) => {
    probe.once('error', error => {
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES') resolve(true);
      else reject(error);
    });
    probe.listen(endpoint, () => probe.close(() => resolve(false)));
  });
}

async function isLegacyLockOccupied(lock: string): Promise<boolean> {
  try {
    const meta = await fs.lstat(lock);
    if (!meta.isFile() || meta.isSymbolicLink()) return true;
    const old = JSON.parse(await fs.readFile(lock, 'utf8'));
    if (old?.pipe === true) return false;
    if (!Number.isSafeInteger(old?.pid) || old.pid <= 0) return true;
    try { process.kill(old.pid, 0); return true; }
    catch (error) { return error.code !== 'ESRCH'; }
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    return true;
  }
}

// Short-lived OS-owned pipe lock serializing atomic read-modify-write of bindings.json
// without blocking on or being blocked by long-running model delegations.
export async function withBindingsLock<T>(state: string, work: () => Promise<T>, wait?: {deadline:number; signal?:AbortSignal}): Promise<T> {
  const key = await stateKey(state);
  const effectiveWait = wait ?? {deadline: Date.now() + 5000};
  const gate = await acquirePipe(pipeEndpoint('bindings-', key), effectiveWait);
  try {
    return await work();
  } finally {
    await new Promise<void>(resolve => gate.close(() => resolve()));
  }
}

// Acquire the global lock pipe briefly to safely clear a dead active.lock without racing a live owner.
export async function clearGlobalStaleLock(state: string): Promise<{cleared: boolean; status: 'free' | 'live' | 'stale' | 'legacy'}> {
  const key = await stateKey(state);
  const lock = path.join(state, 'active.lock');
  let gate: net.Server;
  try {
    gate = await acquirePipe(pipeEndpoint('', key));
  } catch (error) {
    if (error.message === 'bridge_busy') return {cleared: false, status: 'live'};
    throw error;
  }
  try {
    const meta = await fs.lstat(lock).catch(error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!meta) return {cleared: false, status: 'free'};
    if (!meta.isFile() || meta.isSymbolicLink()) return {cleared: false, status: 'legacy'};
    let old: any;
    try { old = JSON.parse(await fs.readFile(lock, 'utf8')); }
    catch { return {cleared: false, status: 'legacy'}; }
    if (old?.pipe === true) {
      // We own the OS pipe, so any pipe-backed lock file is guaranteed stale regardless of PID reuse.
      await fs.unlink(lock).catch(e => { if (e.code !== 'ENOENT') throw e; });
      return {cleared: true, status: 'free'};
    }
    if (!Number.isSafeInteger(old?.pid) || old.pid <= 0) return {cleared: false, status: 'legacy'};
    try { process.kill(old.pid, 0); return {cleared: false, status: 'live'}; }
    catch (error) { if (error.code !== 'ESRCH') return {cleared: false, status: 'live'}; }
    await fs.unlink(lock).catch(e => { if (e.code !== 'ENOENT') throw e; });
    return {cleared: true, status: 'free'};
  } finally {
    await new Promise<void>(resolve => gate.close(() => resolve()));
  }
}

// An OS-owned endpoint serializes both dead-owner recovery and release.
// When scopeKey is provided, delegations on distinct (provider, scope, projectRoot) run concurrently
// while still respecting any active global lock or legacy active.lock.
export async function withLock<T>(state: string, runId: string, work: () => Promise<T>, wait?: {deadline:number; signal?:AbortSignal}, scopeKey?: string): Promise<T> {
  const key = await stateKey(state);
  const globalEndpoint = pipeEndpoint('', key);
  const lock = path.join(state, 'active.lock');

  if (scopeKey) {
    const scopedEndpoint = pipeEndpoint('exec-', key + '-' + digest(scopeKey).slice(0, 24));
    for (;;) {
      if (wait?.signal?.aborted) throw Error('cancelled');
      if (wait && Date.now() >= wait.deadline) throw Error('timed_out');
      const blocked = await isPipeOccupied(globalEndpoint) || await isLegacyLockOccupied(lock);
      if (!blocked) break;
      if (!wait) throw Error('bridge_busy');
      const remaining = wait.deadline - Date.now();
      if (remaining <= 0) throw Error('timed_out');
      await delay(Math.min(250, remaining), undefined, {signal: wait.signal}).catch(() => {throw Error('cancelled');});
    }
    const gate = await acquirePipe(scopedEndpoint, wait);
    try {
      if (wait?.signal?.aborted) throw Error('cancelled');
      if (wait && Date.now() >= wait.deadline) throw Error('timed_out');
      return await work();
    } finally {
      await new Promise<void>(resolve => gate.close(() => resolve()));
    }
  }

  const gate = await acquirePipe(globalEndpoint, wait);
  let owned = false;
  try {
    try {
      const meta = await fs.lstat(lock);
      if (!meta.isFile() || meta.isSymbolicLink()) throw Error('bridge_busy');
      const old = JSON.parse(await fs.readFile(lock, 'utf8'));
      if (old?.pipe !== true) {
        if (!Number.isSafeInteger(old?.pid) || old.pid <= 0) throw Error('bridge_busy');
        try { process.kill(old.pid, 0); throw Error('bridge_busy'); }
        catch (error) { if (error.code !== 'ESRCH') throw Error('bridge_busy'); }
      }
      await fs.unlink(lock);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const temp = path.join(state, runId + '.owner.tmp');
    try {
      await fs.writeFile(temp, JSON.stringify({pid: process.pid, startedAt: new Date().toISOString(), runId, pipe: true}), {flag:'wx'});
      await fs.link(temp, lock);
      owned = true;
    } finally { await fs.rm(temp, {force:true}); }
    if (wait?.signal?.aborted) throw Error('cancelled');
    if (wait && Date.now() >= wait.deadline) throw Error('timed_out');
    return await work();
  } finally {
    try { if (owned) await fs.unlink(lock).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
    finally { await new Promise<void>(resolve => gate.close(() => resolve())); }
  }
}
