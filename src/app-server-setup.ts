import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {findCodex, type Config} from './config.ts';
import {childEnv, run} from './runner.ts';
import {stateDir} from './state.ts';
import {AppTransport} from './adapters/app-transport.ts';
import {codexContextArgs} from './adapters/codex-options.ts';
import {windowsSandboxSetupFailed} from './adapters/windows-sandbox.ts';

type SandboxClient = Pick<AppTransport, 'request' | 'notify' | 'onEvent' | 'bounded' | 'close'>;
interface SetupOptions {
  signal?: AbortSignal;
  onTerminalLogin?: (home: string) => void;
  onSandboxSetup?: (home: string) => void;
  invoke?: typeof run;
  connect?: (exe: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => SandboxClient;
  platform?: NodeJS.Platform;
}

export function defaultAppServerHome(state?: string) {
  const base = state ?? (process.env.LOCALAPPDATA ? stateDir() : path.join(os.homedir(),'.local-agent-bridge'));
  return path.join(base,'codex-app-server');
}

export async function authenticateAppServerHome(home: string, config: Config, options: SetupOptions = {}) {
  const cli = await findCodex(config);
  const env = {...childEnv('setup'),CODEX_HOME:home};
  const invoke = options.invoke ?? run;
  const authPattern = config.codexAuthMode === 'any'
    ? /^Logged in using (?:ChatGPT|an API key)\s*$/im
    : /^Logged in using ChatGPT\s*$/im;
  const loggedIn = async () => {
    const status = await invoke(cli,['login','status'],'',home,env,10000,options.signal);
    if (status.reason) throw Error(status.reason);
    return status.exitCode === 0 && authPattern.test(status.stdout+'\n'+status.stderr);
  };

  if (!(await loggedIn())) {
    options.onTerminalLogin?.(home);
    let exitCode: number | null;
    if (options.onTerminalLogin && !options.invoke) {
      exitCode = await new Promise<number | null>((resolve,reject) => {
        const login = spawn(cli,['login'],{cwd:home,env,stdio:'inherit',signal:options.signal});
        login.once('error',error => reject(options.signal?.aborted ? Error('cancelled') : error));
        login.once('close',resolve);
      });
    } else {
      const result = await invoke(cli,['login'],'',home,env,300000,options.signal);
      if (result.reason) throw Error(result.reason);
      exitCode = result.exitCode;
    }
    if (exitCode !== 0 || !(await loggedIn())) throw Error('chatgpt_login_required');
  }

  if ((options.platform ?? process.platform) === 'win32') await setupWindowsSandbox(cli,home,env,options);
}

async function setupWindowsSandbox(cli: string, home: string, env: NodeJS.ProcessEnv, options: SetupOptions) {
  const {signal} = options;
  const readinessUnavailable = 'windows_sandbox_readiness_unavailable';
  let errorCode = readinessUnavailable;
  let client: SandboxClient | undefined;
  try {
    const help = await (options.invoke ?? run)(cli,['app-server','--help'],'',home,env,5000,signal);
    const helpText = help.stdout + '\n' + help.stderr;
    if (help.reason || help.exitCode !== 0 || !/--stdio\b|stdio:\/\//.test(helpText)) throw Error(readinessUnavailable);
    const args = ['app-server',...(/--stdio\b/.test(helpText) ? ['--stdio'] : ['--listen','stdio://']),
      ...codexContextArgs,'-c','windows.sandbox="elevated"'];
    const {version} = JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));
    const connect = options.connect ?? ((...args) => new AppTransport(...args));
    const transport = client = connect(cli,args,home,env);
    const readiness = () => transport.request('windowsSandbox/readiness',undefined);
    const initial = await transport.bounded(Date.now()+8000,signal,async () => {
      const hello = await transport.request('initialize',{clientInfo:{name:'local-agent-bridge',version},capabilities:{experimentalApi:true}});
      if (typeof hello?.userAgent !== 'string') throw Error(readinessUnavailable);
      transport.notify('initialized');
      return readiness();
    });
    if (initial?.status === 'ready') return;
    if (initial?.status !== 'notConfigured' && initial?.status !== 'updateRequired') throw Error(readinessUnavailable);

    errorCode = windowsSandboxSetupFailed;
    await transport.bounded(Date.now()+180000,signal,async () => {
      options.onSandboxSetup?.(home);
      const completed = new Promise<boolean>(resolve => {
        transport.onEvent = (method,params) => {
          if (method === 'windowsSandbox/setupCompleted') resolve(params?.success === true);
        };
      });
      const started = await transport.request('windowsSandbox/setupStart',{mode:'elevated',cwd:home});
      if (started?.started !== true || !(await completed)) throw Error(windowsSandboxSetupFailed);
    });

    errorCode = readinessUnavailable;
    const confirmed = await transport.bounded(Date.now()+8000,signal,readiness);
    if (confirmed?.status !== 'ready') throw Error(readinessUnavailable);
  } catch (error) {
    throw Error(errorCode,{cause:error});
  } finally {
    await client?.close().catch(error => { throw Error(errorCode,{cause:error}); });
  }
}
