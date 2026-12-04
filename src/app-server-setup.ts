import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {findCodex, type Config} from './config.ts';
import {childEnv, run} from './runner.ts';
import {stateDir} from './state.ts';

export function defaultAppServerHome(state?: string) {
  const base = state ?? (process.env.LOCALAPPDATA ? stateDir() : path.join(os.homedir(),'.local-agent-bridge'));
  return path.join(base,'codex-app-server');
}

export async function authenticateAppServerHome(home: string, config: Config, options: {
  signal?: AbortSignal;
  onTerminalLogin?: (home: string) => void;
} = {}) {
  const cli = await findCodex(config);
  const env = {...childEnv('setup'),CODEX_HOME:home};
  const loggedIn = async () => {
    const status = await run(cli,['login','status'],'',home,env,10000,options.signal);
    if (status.reason) throw Error(status.reason);
    return status.exitCode === 0 && /^Logged in using ChatGPT\s*$/im.test(status.stdout+'\n'+status.stderr);
  };
  if (await loggedIn()) return;

  let exitCode: number | null;
  if (options.onTerminalLogin) {
    options.onTerminalLogin(home);
    exitCode = await new Promise<number | null>((resolve,reject) => {
      const login = spawn(cli,['login'],{cwd:home,env,stdio:'inherit'});
      login.once('error',reject);
      login.once('close',resolve);
    });
  } else {
    const result = await run(cli,['login'],'',home,env,300000,options.signal);
    if (result.reason) throw Error(result.reason);
    exitCode = result.exitCode;
  }
  if (exitCode !== 0 || !(await loggedIn())) throw Error('chatgpt_login_required');
}
