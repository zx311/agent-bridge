import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {AppServerAdapter} from './codex-app-server.ts';
import {createExecAdapter} from './codex-exec.ts';
import type {CodexAdapter} from './types.ts';
import type {Config} from '../config.ts';

const servers = new Map<boolean,{key:string; adapter:AppServerAdapter}>();
export async function closeServers() {
  const closing = [...servers.values()].map(({adapter}) => adapter.close());
  servers.clear();
  await Promise.allSettled(closing);
}
export async function selectAdapter(config: Config, exe: string, write: boolean, cwd: string, deadline: number,
    signal?: AbortSignal, requireApp = false, supplied?: {app:CodexAdapter; exec:CodexAdapter}, resumeHome?: string) {
  const exec = supplied?.exec ?? createExecAdapter(exe);
  let strategy = config.adapter ?? 'auto';
  const defaultHome = path.join(os.homedir(),'.codex');
  const execCanResume = !resumeHome || !path.relative(defaultHome,resumeHome);
  const appCanResume = !resumeHome || !path.relative(config.appServerHome || defaultHome,resumeHome);
  if (strategy === 'auto' && !requireApp && !appCanResume && execCanResume) strategy = 'exec';
  if (strategy === 'exec' ? !execCanResume : !appCanResume) throw Error('session_store_mismatch');
  let fallbackReason: string | undefined;
  if (strategy !== 'exec') {
    let app = supplied?.app;
    if (!app) {
      const key = JSON.stringify([exe,(await fs.stat(exe)).mtimeMs,config.appServerHome || undefined]);
      let cached = servers.get(write);
      if (cached?.key !== key) {
        await cached?.adapter.close();
        cached = {key,adapter:new AppServerAdapter(exe,write,{home:config.appServerHome})};
        servers.set(write,cached);
      }
      app = cached.adapter;
    }
    try {
      await app.prepare?.(cwd,deadline,signal);
      return {adapter:app,fallbackReason};
    } catch (error) {
      if (strategy !== 'auto' || requireApp || !execCanResume || signal?.aborted || Date.now() >= deadline ||
          ['cleanup_failed','windows_sandbox_setup_required','windows_sandbox_readiness_unavailable'].includes(error.message)) throw error;
      fallbackReason = /^[a-z_]+$/.test(error.message) ? error.message : 'app_server_unavailable';
    }
  } else if (requireApp) throw Error('app_server_required');
  await exec.prepare?.(cwd,deadline,signal);
  return {adapter:exec,fallbackReason};
}
