import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {AppServerAdapter} from './codex-app-server.ts';
import {createExecAdapter} from './codex-exec.ts';
import {AgyAcpAdapter} from './agy-acp.ts';
import {createAgyAdapter} from './agy.ts';
import type {BridgeAdapter, CodexAdapter} from './types.ts';
import type {Config} from '../config.ts';

const servers = new Map<boolean,{key:string; adapter:AppServerAdapter}>();
let acpServer: {key: string; adapter: AgyAcpAdapter} | undefined;
export async function closeServers() {
  const closing = [...servers.values()].map(({adapter}) => adapter.close());
  servers.clear();
  if (acpServer) {
    closing.push(acpServer.adapter.close());
    acpServer = undefined;
  }
  await Promise.allSettled(closing);
}
export async function selectAgyAdapter(config: Config, exe: string, state: string, cwd: string, deadline: number, signal?: AbortSignal,
    supplied?: {acp?: BridgeAdapter; print?: BridgeAdapter}): Promise<{adapter: BridgeAdapter; fallbackReason?: string}> {
  const strategy = config.agyAdapter ?? 'auto';
  const printAdapter = supplied?.print ?? createAgyAdapter(exe, state);
  let fallbackReason: string | undefined;
  if (strategy !== 'print') {
    let acp = supplied?.acp;
    if (!acp) {
      const key = JSON.stringify([exe, (await fs.stat(exe)).mtimeMs]);
      if (acpServer?.key !== key) {
        await acpServer?.adapter.close();
        acpServer = {key, adapter: new AgyAcpAdapter(exe)};
      }
      acp = acpServer.adapter;
    }
    try {
      await acp.prepare?.(cwd, deadline, signal);
      return {adapter: acp, fallbackReason};
    } catch (error) {
      if (strategy !== 'auto' || signal?.aborted || Date.now() >= deadline || error.message === 'cleanup_failed') throw error;
      fallbackReason = /^[a-z_]+$/.test(error.message) ? error.message : 'agy_acp_unavailable';
    }
  }
  await printAdapter.prepare?.(cwd, deadline, signal);
  return {adapter: printAdapter, fallbackReason};
}
export async function selectAdapter(config: Config, exe: string, write: boolean, cwd: string, deadline: number,
    signal?: AbortSignal, requireApp = false, supplied?: {app:CodexAdapter; exec:CodexAdapter}, resumeHome?: string) {
  const authMode = config.codexAuthMode ?? 'chatgpt';
  const exec = supplied?.exec ?? createExecAdapter(exe, undefined, authMode);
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
      const key = JSON.stringify([exe,(await fs.stat(exe)).mtimeMs,config.appServerHome || undefined,authMode]);
      let cached = servers.get(write);
      if (cached?.key !== key) {
        await cached?.adapter.close();
        cached = {key,adapter:new AppServerAdapter(exe,write,{home:config.appServerHome,authMode})};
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
