import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import * as fs from 'node:fs/promises';
import type {AdapterStrategy} from './adapters/types.ts';
import {hasBlockingCodexConfig} from './codex-home.ts';
import {bridgeConfig} from '../launcher.mjs';

const defaultConfig = () => bridgeConfig(path.resolve(fileURLToPath(new URL('..', import.meta.url))));

export type CodexAuthMode = 'chatgpt' | 'any';
export type AutoOpenDashboard = 'off' | 'link' | 'browser';
export type AgyAdapterStrategy = 'print' | 'acp' | 'auto';

export interface Config {
  adapter?: AdapterStrategy;
  agyAdapter?: AgyAdapterStrategy;
  codex?: string;
  agy?: string;
  agyModel?: string | null;
  agyEffort?: string | null;
  appServerHome?: string;
  codexAuthMode?: CodexAuthMode;
  autoOpenDashboard?: AutoOpenDashboard;
  allowHostTranscriptScan?: boolean;
  defaultModel?: string | null;
  defaultEffort?: string | null;
  projectInstructions?: 'paths' | 'off';
  sharedInstructionsEnabled?: boolean;
}
export function validateConfigObject(config: unknown): Config {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('invalid_config');
  const c = config as Record<string, unknown>;
  const allowed = ['adapter','agyAdapter','codex','agy','agyModel','agyEffort','appServerHome',
    'codexAuthMode','autoOpenDashboard','allowHostTranscriptScan',
    'defaultModel','defaultEffort','projectInstructions','sharedInstructionsEnabled'];
  if (Object.keys(c).some(key => !allowed.includes(key))) throw Error('invalid_config');
  if ((c.codex !== undefined && typeof c.codex !== 'string') ||
      (c.agy !== undefined && typeof c.agy !== 'string') ||
      (c.appServerHome !== undefined && c.appServerHome !== '' && (typeof c.appServerHome !== 'string' || !path.isAbsolute(c.appServerHome))) ||
      (c.adapter !== undefined && !['exec','app-server','auto'].includes(String(c.adapter))) ||
      (c.agyAdapter !== undefined && !['print','acp','auto'].includes(String(c.agyAdapter))) ||
      (c.codexAuthMode !== undefined && !['chatgpt','any'].includes(String(c.codexAuthMode))) ||
      (c.autoOpenDashboard !== undefined && !['off','link','browser'].includes(String(c.autoOpenDashboard))) ||
      (c.allowHostTranscriptScan !== undefined && typeof c.allowHostTranscriptScan !== 'boolean') ||
      (c.projectInstructions !== undefined && c.projectInstructions !== 'paths' && c.projectInstructions !== 'off') ||
      (c.sharedInstructionsEnabled !== undefined && typeof c.sharedInstructionsEnabled !== 'boolean')) throw Error('invalid_config');
  for (const [key, pattern] of [['defaultModel', /^[\w][\w. ()-]{0,100}$/], ['agyModel', /^[\w][\w. ()-]{0,100}$/],
      ['defaultEffort', /^[a-z]{1,16}$/], ['agyEffort', /^[a-z]{1,16}$/]] as const) {
    const val = c[key];
    if (val !== undefined && val !== null && val !== '' && (typeof val !== 'string' || !pattern.test(val))) throw Error('invalid_config');
  }
  return c as Config;
}
export async function loadConfig(file: string | URL = defaultConfig()): Promise<Config> {
  try {
    return validateConfigObject(JSON.parse((await fs.readFile(file,'utf8')).replace(/^\uFEFF/, '')));
  }
  catch (error) { if (error.code === 'ENOENT') return {}; throw Error('invalid_config'); }
}
export async function saveConfig(config: Config, file: string | URL = defaultConfig()): Promise<Config> {
  const clean: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(validateConfigObject(config))) {
    if (val === undefined || val === '') continue;
    clean[key] = val;
  }
  const destPath = file instanceof URL ? fileURLToPath(file) : path.resolve(file);
  const temp = destPath + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temp, JSON.stringify(clean, null, 2) + '\n', {flag: 'wx', mode: 0o600});
    for (let attempt = 0; ; attempt++) {
      try { await fs.rename(temp, destPath); break; }
      catch (error) {
        if (process.platform !== 'win32' || attempt >= 3 || !['EPERM','EACCES','EBUSY'].includes(error.code)) throw error;
        await new Promise(resolve => setTimeout(resolve, 15 * (attempt + 1)));
      }
    }
  } finally {
    await fs.rm(temp, {force: true});
  }
  return clean as Config;
}

function within(parent: string, target: string) {
  const relative = path.relative(parent,target);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..'+path.sep);
}

export async function configureAppServerHome(repoRoot: string, defaultAppHome: string,
    authenticate: (home: string, config: Config) => Promise<void>, configFile?: string | URL,
    commit: (write: () => Promise<Config>) => Promise<Config> = write => write()) {
  const config = await loadConfig(configFile);
  const requestedHome = config.appServerHome || defaultAppHome;
  if (!path.isAbsolute(requestedHome) || within(repoRoot,requestedHome)) throw Error('invalid_app_server_home');
  if (!config.appServerHome) await fs.mkdir(requestedHome,{recursive:true,mode:0o700});
  const lstat = (file: string) => fs.lstat(file).catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  const entry = await lstat(requestedHome);
  if (!entry?.isDirectory() || entry.isSymbolicLink()) throw Error('invalid_app_server_home');

  const home = await fs.realpath(requestedHome);
  const defaultCodexHome = path.join(os.homedir(),'.codex');
  const defaultHomeReal = (await lstat(defaultCodexHome)) ? await fs.realpath(defaultCodexHome) : defaultCodexHome;
  if (within(await fs.realpath(repoRoot),home) || within(defaultHomeReal,home) || within(home,defaultHomeReal))
    throw Error('invalid_app_server_home');
  for (let dir = home; ; dir = path.dirname(dir)) {
    if (await lstat(path.join(dir,'.git'))) throw Error('invalid_app_server_home');
    if (path.dirname(dir) === dir) break;
  }
  if (await hasBlockingCodexConfig(home)) throw Error('app_server_isolation_unavailable');
  for (const layer of ['hooks.json','rules']) {
    if (await lstat(path.join(home,layer))) throw Error('app_server_isolation_unavailable');
  }

  await authenticate(home,config);
  return commit(async () => {
    const current = await loadConfig(configFile);
    if ((current.appServerHome || defaultAppHome) !== requestedHome) throw Error('app_server_home_changed');
    const adapter = current.adapter === 'app-server' ? 'app-server' : 'auto';
    return saveConfig({...current,appServerHome:home,adapter},configFile);
  });
}

export async function findAgy(config: Config) {
  const explicit = process.env.BRIDGE_AGY_EXE || config.agy;
  const home = os.homedir();
  const choices = explicit ? [explicit] : [
    path.join(home, '.gemini', 'bin', 'agy.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe'),
    path.join(home, '.gemini', 'antigravity', 'bin', 'agy.exe'),
    ...(process.env.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, 'agy.exe'))
  ];
  for (const file of choices) {
    if (!path.isAbsolute(file) || path.basename(file).toLowerCase() !== 'agy.exe') continue;
    const real = await fs.realpath(file).catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    });
    if (real && path.basename(real).toLowerCase() === 'agy.exe' && (await fs.stat(real)).isFile()) return real;
  }
  throw Error('agy_exe_required');
}
export async function findCodex(config: Config) {
  const installed = path.join(process.env.LOCALAPPDATA || '', 'OpenAI', 'Codex', 'bin');
  async function candidate(file?: string) {
    if (!file || !path.isAbsolute(file) || path.basename(file).toLowerCase() !== 'codex.exe') return;
    try {
      const real = await fs.realpath(file);
      if (path.basename(real).toLowerCase() === 'codex.exe' && (await fs.stat(real)).isFile()) return real;
    } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
  }
  for (const file of [process.env.BRIDGE_CODEX_EXE, config.codex,
    ...(process.env.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir,'codex.exe'))]) {
    const found = await candidate(file);
    if (found) return found;
  }
  const matches = [];
  if (path.isAbsolute(installed)) {
    const entries = await fs.readdir(installed, {withFileTypes:true}).catch(error => {
      if (error.code === 'ENOENT') return []; throw error;
    });
    for (const entry of entries.filter(item => item.isDirectory())) {
      const file = await candidate(path.join(installed,entry.name,'codex.exe'));
      if (file) matches.push({file, mtime:(await fs.stat(file)).mtimeMs});
    }
  }
  matches.sort((a,b) => b.mtime - a.mtime);
  if (matches.length) return matches[0].file;
  throw Error('official_exe_required');
}
