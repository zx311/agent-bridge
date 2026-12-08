import path from 'node:path';
import os from 'node:os';
import * as fs from 'node:fs/promises';
import {childEnv, run, failure} from '../runner.ts';
import {AppTransport} from './app-transport.ts';
import {codexContextArgs} from './codex-options.ts';
import {isWindowsSandboxSetupError, windowsSandboxSetupFailed} from './windows-sandbox.ts';
import {hasBlockingCodexConfig} from '../codex-home.ts';
import type {CodexAdapter, ExecRequest} from './types.ts';

const schema = JSON.parse(await fs.readFile(new URL('./outcome.json',import.meta.url),'utf8'));
const bridgeVersion = JSON.parse(await fs.readFile(new URL('../../package.json',import.meta.url),'utf8')).version;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const isolation = () => Error('app_server_isolation_unavailable');
const samePath = (left, right) => typeof left === 'string' && path.isAbsolute(left) && !path.relative(left,right);
const exists = async (file: string) => fs.lstat(file).then(() => true).catch(error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});

// Older servers cannot ignore TOML or execution rules. Only use such a server
// with an isolated CLI home and project ancestry, without copying credentials.
async function checkLayers(home: string, workdirs: string[], ignoreConfig: boolean, ignoreRules: boolean) {
  const files = [];
  if (!ignoreConfig) {
    if (await hasBlockingCodexConfig(home)) throw isolation();
    files.push(path.join(home,'hooks.json'));
  }
  if (!ignoreRules) files.push(path.join(home,'rules'));
  for (const cwd of workdirs) {
    const ancestors = [];
    for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
      ancestors.push(dir);
      if (await exists(path.join(dir,'.git'))) break;
      if (path.dirname(dir) === dir) {ancestors.length = 1; break;}
    }
    for (const dir of ancestors) {
      if (!ignoreConfig) files.push(path.join(dir,'.codex','config.toml'),path.join(dir,'.codex','hooks.json'));
      if (!ignoreRules) files.push(path.join(dir,'.codex','rules'),path.join(dir,'.agents','rules'));
    }
  }
  for (const file of files) if (await exists(file)) throw isolation();
}

export class AppServerAdapter implements CodexAdapter {
  readonly name = 'app-server' as const;
  private exe: string;
  private write: boolean;
  private home: string;
  private authMode: 'chatgpt' | 'any';
  private idleMs: number;
  private helper: typeof run;
  private connect: (exe: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => AppTransport;
  private client?: AppTransport;
  private flags?: {ignoreConfig:boolean; ignoreRules:boolean; stdio:boolean};
  constructor(exe: string, write: boolean, options: {
    home?: string; authMode?: 'chatgpt' | 'any'; idleMs?: number; probe?: typeof run; connect?: AppServerAdapter['connect']
  } = {}) {
    this.exe = exe;
    this.write = write;
    this.home = options.home || path.join(os.homedir(),'.codex');
    this.authMode = options.authMode ?? 'chatgpt';
    this.idleMs = options.idleMs ?? 60000;
    this.helper = options.probe ?? run;
    this.connect = options.connect ?? ((...args) => new AppTransport(...args));
  }

  async prepare(cwd: string, deadline: number, signal?: AbortSignal) {
    const env = {...childEnv('antigravity>codex'),CODEX_HOME:this.home};
    if (!this.flags) {
      const help = await this.helper(this.exe,['app-server','--help'],'',os.tmpdir(),env,Math.min(5000,deadline-Date.now()),signal);
      if (help.reason) throw Error(help.reason);
      if (help.exitCode || !/--stdio\b|stdio:\/\//.test(help.stdout)) throw Error('unsupported_app_server');
      this.flags = {ignoreConfig:help.stdout.includes('--ignore-user-config'),ignoreRules:help.stdout.includes('--ignore-rules'),
        stdio:help.stdout.includes('--stdio')};
    }
    const fresh = !this.client || this.client.dead;
    const startupDir = os.tmpdir();
    const workdirs = fresh && !samePath(startupDir,cwd) ? [cwd,startupDir] : [cwd];
    await checkLayers(this.home,workdirs,this.flags.ignoreConfig,this.flags.ignoreRules);
    if (fresh) {
      const args = ['app-server',...(this.flags.stdio ? ['--stdio'] : ['--listen','stdio://']),...codexContextArgs,
        '-c','model_provider="openai"','-c','approval_policy="never"',
        '-c','shell_environment_policy.set.AGENT_BRIDGE_CHAIN="antigravity>codex"',
        '-c','sandbox_workspace_write.network_access=false','-c','sandbox_workspace_write.exclude_tmpdir_env_var=true',
        '-c','sandbox_workspace_write.exclude_slash_tmp=true','-c','windows.sandbox="' + (this.write ? 'elevated' : 'unelevated') + '"'];
      if (this.flags.ignoreConfig) args.push('--ignore-user-config');
      if (this.flags.ignoreRules) args.push('--ignore-rules');
      this.client = this.connect(this.exe,args,startupDir,env);
    }
    const client = this.client!;
    await client.bounded(Math.min(deadline,Date.now()+8000),signal,async () => {
      if (fresh) {
        const hello = await client.request('initialize',{clientInfo:{name:'local-agent-bridge',version:bridgeVersion},capabilities:{experimentalApi:true}});
        if (typeof hello?.userAgent !== 'string') throw Error('unsupported_app_server');
        client.notify('initialized');
      }
      const auth = await client.request('account/read',{refreshToken:false});
      const authType = auth?.account?.type;
      if (authType !== 'chatgpt' && !(this.authMode === 'any' && authType === 'apiKey')) throw Error('chatgpt_login_required');
      if (this.write && process.platform === 'win32') {
        const readiness = await client.request('windowsSandbox/readiness',undefined).catch(error => {
          if (error.message === 'app_server_rpc_error') throw Error('windows_sandbox_readiness_unavailable');
          throw error;
        });
        if (readiness?.status === 'updateRequired' || readiness?.status === 'notConfigured')
          throw Error('windows_sandbox_setup_required');
        if (readiness?.status !== 'ready') throw Error('windows_sandbox_readiness_unavailable');
      }
    });
    client.release(this.idleMs);
  }

  async execute(request: ExecRequest, workspace: string, prompt: string, deadline: number, signal?: AbortSignal, onDispatch?: () => void, onSession?: (sessionId: string) => void) {
    const client = this.client;
    if (!client || client.dead) throw Error('app_server_disconnected');
    let submitted = false, tokenUsage;
    const guardWindowsSetup = this.write && process.platform === 'win32';
    let setupFailed = false;
    const commands = [];
    let threadId: string | undefined, turnId: string | undefined, interruptSent = false;
    const interrupt = () => {
      if (!threadId || !turnId || interruptSent || client.dead) return;
      interruptSent = true;
      void client.request('turn/interrupt',{threadId,turnId}).catch(() => {});
    };
    try {
      return await client.bounded(deadline,signal,async () => {
        await checkLayers(this.home,[workspace],this.flags!.ignoreConfig,this.flags!.ignoreRules);
        const method = request.fork ? 'thread/fork' : request.sessionId ? 'thread/resume' : 'thread/start';
        const thread = await client.request(method,{
          cwd:workspace, model:request.model, modelProvider:'openai', approvalPolicy:'never',
          sandbox:this.write ? 'workspace-write' : 'read-only',threadId:request.sessionId,
          ...(method !== 'thread/resume' ? {ephemeral:!!(request.ephemeral || request.fork)} : {}),
          ...(method === 'thread/start' && guardWindowsSetup ? {experimentalRawEvents:true} : {}),
          config:{project_doc_max_bytes:0,'shell_environment_policy.set.AGENT_BRIDGE_CHAIN':'antigravity>codex'}
        });
        threadId = thread?.thread?.id;
        if (!threadId || !uuid.test(threadId) || request.fork && request.sessionId === threadId ||
            !request.fork && request.sessionId && request.sessionId !== threadId) throw Error('session_mismatch');
        onSession?.(threadId);
        const policy = thread.sandbox;
        if (!samePath(thread.cwd,workspace) || thread.modelProvider !== 'openai' || thread.approvalPolicy !== 'never' ||
            policy?.type !== (this.write ? 'workspaceWrite' : 'readOnly') || policy.networkAccess !== false ||
            !Array.isArray(thread.instructionSources) || thread.instructionSources.length ||
            (this.write && (policy.excludeTmpdirEnvVar !== true || policy.excludeSlashTmp !== true ||
             !Array.isArray(policy.writableRoots) || policy.writableRoots.some(dir => !samePath(dir,workspace))))) throw isolation();
        const tools = await client.request('mcpServerStatus/list',{threadId,limit:1});
        if (!Array.isArray(tools.data) || tools.data.length || tools.nextCursor) throw isolation();

        let finalText = '', limited = false;
        let baseTotal: Record<string, number> | undefined;
        const started = new Set<string>();
        const early: [string,any][] = [];
        let finish: (value: any) => void;
        const done = new Promise(resolve => {finish = resolve;});
        const event = (name: string,p: any) => {
          if (!p || p.threadId !== threadId) return;
          if (!turnId) {early.push([name,p]); return;}
          if ((p.turnId ?? p.turn?.id) !== turnId) return;
          if (name === 'thread/tokenUsage/updated' && p.tokenUsage) {
            const incoming = p.tokenUsage;
            if (!baseTotal && incoming.total && incoming.last) {
              const baseline: Record<string, number> = {};
              for (const k of ['inputTokens','cachedInputTokens','outputTokens','reasoningOutputTokens','totalTokens']) {
                if (Number.isSafeInteger(incoming.total[k]) && Number.isSafeInteger(incoming.last[k])) {
                  baseline[k] = Math.max(0, incoming.total[k] - incoming.last[k]);
                }
              }
              if (Object.keys(baseline).length) baseTotal = baseline;
            }
            if (baseTotal && incoming.total) {
              const turnDelta: Record<string, number> = {};
              for (const [k, baseVal] of Object.entries(baseTotal)) {
                if (Number.isSafeInteger(incoming.total[k]) && incoming.total[k] >= baseVal) {
                  turnDelta[k] = incoming.total[k] - baseVal;
                }
              }
              tokenUsage = {...incoming, last: Object.keys(turnDelta).length ? turnDelta : incoming.last};
            } else {
              tokenUsage = incoming;
            }
          }
          if (name === 'item/started' && p.item?.type === 'commandExecution') {
            started.add(p.item.id ?? `cmd-${started.size}`);
            if (request.maxCommands && started.size > request.maxCommands) {limited = true; interrupt();}
          }
          if (name === 'item/completed' && p.item?.type === 'commandExecution')
            commands.push({exitCode:p.item.exitCode ?? null,status:p.item.status});
          if (guardWindowsSetup && !setupFailed) {
            const commandFailure = name === 'item/completed' && p.item?.type === 'commandExecution' && p.item.exitCode !== 0;
            const toolOutput = name === 'rawResponseItem/completed' && ['function_call_output','custom_tool_call_output'].includes(p.item?.type);
            const output = commandFailure ? p.item.aggregatedOutput : toolOutput ? JSON.stringify(p.item.output) : '';
            if (isWindowsSandboxSetupError(output)) {
              setupFailed = true;
              interrupt();
              finish(undefined);
            }
          }
          if (name === 'item/completed' && p.item?.type === 'agentMessage') finalText = p.item.text;
          if (name === 'turn/completed') finish(p.turn);
        };
        client.onEvent = event;
        submitted = true;
        onDispatch?.();
        const startedTurn = await client.request('turn/start',{threadId,input:[{type:'text',text:prompt,text_elements:[]}],
          effort:request.effort,outputSchema:schema});
        turnId = startedTurn?.turn?.id;
        if (!turnId) throw Error('app_server_protocol_error');
        for (const [name,params] of early) event(name,params);
        const turn: any = await done;
        const common = {sessionId:threadId,commands,tokenUsage};
        if (setupFailed) return {...common,status:windowsSandboxSetupFailed};
        if (limited) return {...common,status:'command_limit'};
        if (turn.status !== 'completed') return {...common,status:turn.status === 'interrupted' ? 'cancelled' : failure(turn.error?.message ?? '')};
        let body;
        try {body = JSON.parse(finalText);} catch {throw Error('protocol_error');}
        if (!['completed','partial','blocked'].includes(body?.taskStatus) || typeof body.answer !== 'string' ||
            !Array.isArray(body.testsRun) || !body.testsRun.every(item => typeof item === 'string') ||
            !Array.isArray(body.untested) || !body.untested.every(item => typeof item === 'string')) throw Error('protocol_error');
        const handoff = typeof body.summary === 'string' && body.summary.trim() ? body.summary : body.answer;
        const status = body.taskStatus === 'completed' ? 'ok' : body.taskStatus;
        if (status === 'ok' && !handoff.trim()) return {...common,status:'empty_response',answer:''};
        return {...common,status,answer:handoff,testsRun:body.testsRun,untested:body.untested};
      },interrupt);
    } catch (error) {
      if (submitted && threadId && error.message === 'timed_out') return {status:'timed_out',sessionId:threadId,tokenUsage,commands};
      throw error;
    } finally {
      if (setupFailed) await client.close();
      else client.release(this.idleMs);
    }
  }
  async close() {await this.client?.close();}
}
