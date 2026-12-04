import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import {stat} from 'node:fs/promises';
import {StringDecoder} from 'node:string_decoder';

export function childEnv(chain: string) {
  const env: Record<string,string> = {};
  for (const name of ['SystemRoot','WINDIR','COMSPEC','USERPROFILE','HOME','HOMEDRIVE','HOMEPATH','LOCALAPPDATA','APPDATA','TEMP','TMP','PATH','PATHEXT','LANG','ProgramFiles','ProgramFiles(x86)','ProgramData']) {
    if (process.env[name]) env[name] = process.env[name]!;
  }
  return {...env, AGENT_BRIDGE_CHAIN: chain};
}

export async function terminateTree(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform !== 'win32') {
    try {process.kill(-child.pid,'SIGKILL');} catch (error) {if (error.code !== 'ESRCH') throw error;}
    return;
  }
  const killer = spawn(path.join(process.env.SystemRoot!, 'System32', 'taskkill.exe'),
    ['/PID', String(child.pid), '/T', '/F'], {windowsHide:true, stdio:'ignore'});
  await new Promise<void>((resolve,reject) => {
    killer.once('error',reject);
    killer.once('close',code => code && child.exitCode === null && child.signalCode === null ? reject(Error('cleanup_failed')) : resolve());
  });
}
export async function run(exe: string, args: string[], input: string, cwd: string, env: NodeJS.ProcessEnv, timeout: number, signal?: AbortSignal,
    acceptInit?: (line: string) => boolean, stopOnLine?: (line: string, stream: 'stdout' | 'stderr') => string | undefined) {
  if (signal?.aborted) throw Error('cancelled');
  if (!Number.isFinite(timeout) || timeout <= 0) throw Error('timed_out');
  const win = process.platform === 'win32';
  const child = spawn(exe,args,{cwd,env,shell:false,windowsHide:true,detached:!win,stdio:'pipe'});
  let reason = '', size = 0;
  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  let cleanup: Promise<void> = Promise.resolve();
  function stop(why: string) {
    if (reason || !child.pid) return;
    reason = why;
    cleanup = terminateTree(child).catch(() => {reason='cleanup_failed'; child.kill();});
  }
  for (const [name, stream, chunks] of [['stdout',child.stdout,stdout],['stderr',child.stderr,stderr]] as const) {
    const decoder = stopOnLine ? new StringDecoder('utf8') : undefined;
    let remaining = '';
    const watch = (line: string) => {
      if (reason) return;
      const detected = stopOnLine?.(line,name);
      if (detected) stop(detected);
    };
    stream.on('data',(chunk: Buffer)=>{
      size += chunk.length;
      if (size > 8*1024*1024) stop('output_limit'); else chunks.push(chunk);
      if (!decoder || reason) return;
      const lines = (remaining + decoder.write(chunk)).split('\n');
      remaining = lines.pop()!;
      for (const line of lines) watch(line);
    });
    if (decoder) stream.once('end',() => watch(remaining + decoder.end()));
  }
  const abort = ()=>stop('cancelled');
  const timer = setTimeout(()=>stop('timed_out'),timeout);
  signal?.addEventListener('abort',abort,{once:true});
  child.stdin.on('error',()=>{});
  try {
    const closed = new Promise<number|null>((resolve,reject)=>{
      child.once('error',reject); child.once('close',resolve);
    });
    if (acceptInit) {
      let offset = 0;
      const handshake = (chunk: Buffer) => {
        if (reason) return;
        const end = chunk.indexOf(10);
        offset += end < 0 ? chunk.length : end + 1;
        if (offset > 128 * 1024) {stop('agy_init_invalid'); return;}
        if (end < 0) return;
        child.stdout.off('data',handshake);
        try {
          if (acceptInit(Buffer.concat(stdout,offset).toString('utf8').trim())) child.stdin.end(input,'utf8');
          else stop('agy_policy_unconfirmed');
        } catch {stop('agy_init_invalid');}
      };
      child.stdout.on('data',handshake);
    } else child.stdin.end(input,'utf8');
    const exitCode = await closed;
    await cleanup;
    return {exitCode,reason,stdout:Buffer.concat(stdout).toString('utf8'),stderr:Buffer.concat(stderr).toString('utf8')};
  } finally {clearTimeout(timer); signal?.removeEventListener('abort',abort)}
}

export function failure(message: string) {
  if (/quota|rate.limit|usage.limit|429|too many requests/i.test(message)) return 'quota';
  if (/not logged|sign.in|login required|unauthenticated|authentication|401/i.test(message)) return 'auth_required';
  if (/permission|access.denied|sandbox/i.test(message)) return 'permission_error';
  if (/connect|network|timed out|dns/i.test(message)) return 'connection_error';
  return 'cli_error';
}

const probes = new Map<string, {mtime: number; until: number}>();
export async function preflight(exe: string, cwd: string, deadline: number, signal?: AbortSignal, invoke = run) {
  const {mtimeMs} = await stat(exe);
  const cached = probes.get(exe);
  if (cached?.mtime === mtimeMs && cached.until > Date.now()) return;
  const probe = async (args: string[]) => {
    const result = await invoke(exe, args, '', cwd, childEnv('antigravity>codex'), Math.min(15000, deadline - Date.now()), signal);
    if (result.reason) throw Error(result.reason);
    return result;
  };
  const auth = await probe(['login', 'status']);
  if (auth.exitCode !== 0 || !/^Logged in using ChatGPT\s*$/im.test(auth.stdout + '\n' + auth.stderr))
    throw Error('chatgpt_login_required');
  const help = await probe(['exec', '--help']);
  const required = ['--sandbox','--ignore-user-config','--ignore-rules','--json','--output-schema','--ephemeral'];
  if (help.exitCode !== 0 || required.some(flag => !(help.stdout + help.stderr).includes(flag)))
    throw Error('unsupported_cli');
  probes.set(exe, {mtime: mtimeMs, until: Date.now() + 60000});
}
