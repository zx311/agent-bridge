import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {createHash, randomUUID} from 'node:crypto';
import * as fs from 'node:fs/promises';
import type {Scope,Provider} from './adapters/types.ts';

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

// An OS-owned endpoint serializes both dead-owner recovery and release.
// An old directory lock has no owner metadata and must be treated as busy.
export async function withLock<T>(state: string, runId: string, work: () => Promise<T>, wait?: {deadline:number; signal?:AbortSignal}): Promise<T> {
  await fs.mkdir(state, {recursive: true});
  const key = digest(canonical(await fs.realpath(state))).slice(0, 32);
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\LocalAgentBridge-' + key :
    '\0LocalAgentBridge-' + key;
  let gate: net.Server;
  for (;;) {
    if (wait?.signal?.aborted) throw Error('cancelled');
    if (wait && Date.now() >= wait.deadline) throw Error('timed_out');
    gate = net.createServer(socket => socket.destroy());
    try {
      await new Promise<void>((resolve, reject) => {
        gate.once('error', error => reject(error.code === 'EADDRINUSE' || error.code === 'EACCES' ?
          Error('bridge_busy') : error));
        gate.listen(endpoint, resolve);
      });
      break;
    } catch (error) {
      if (!wait || error.message !== 'bridge_busy') throw error;
      if (wait.signal?.aborted) throw Error('cancelled');
      const remaining = wait.deadline - Date.now();
      if (remaining <= 0) throw Error('timed_out');
      await delay(Math.min(250,remaining),undefined,{signal:wait.signal}).catch(() => {throw Error('cancelled');});
    }
  }
  const lock = path.join(state, 'active.lock');
  let owned = false;
  try {
    try {
      const meta = await fs.lstat(lock);
      if (!meta.isFile() || meta.isSymbolicLink()) throw Error('bridge_busy');
      const old = JSON.parse(await fs.readFile(lock, 'utf8'));
      if (!Number.isSafeInteger(old.pid) || old.pid <= 0) throw Error('bridge_busy');
      try { process.kill(old.pid, 0); throw Error('bridge_busy'); }
      catch (error) { if (error.code !== 'ESRCH') throw Error('bridge_busy'); }
      await fs.unlink(lock);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const temp = path.join(state, runId + '.owner.tmp');
    try {
      await fs.writeFile(temp, JSON.stringify({pid: process.pid, startedAt: new Date().toISOString(), runId}), {flag:'wx'});
      await fs.link(temp, lock);
      owned = true;
    } finally { await fs.rm(temp, {force:true}); }
    if (wait?.signal?.aborted) throw Error('cancelled');
    if (wait && Date.now() >= wait.deadline) throw Error('timed_out');
    return await work();
  } finally {
    try { if (owned) await fs.unlink(lock); }
    finally { await new Promise<void>(resolve => gate.close(() => resolve())); }
  }
}
