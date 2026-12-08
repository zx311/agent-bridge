import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';
import {terminateTree} from '../runner.ts';

const byteLimit = 8 * 1024 * 1024;
const protocolError = () => Error('app_server_protocol_error');

// One MCP worker holds the bridge lock throughout a turn. RPC responses and events
// can arrive interleaved, including completion before the turn/start response.
export class AppTransport {
  child: ChildProcessWithoutNullStreams;
  private pending = new Map<number, {resolve: (value: any) => void; reject: (error: Error) => void}>();
  private serial = 0;
  private buffer = '';
  private bytes = 0;
  private decoder = new StringDecoder('utf8');
  private closing?: Promise<void>;
  private exited: Promise<void>;
  private idle?: NodeJS.Timeout;
  dead = false;
  onEvent?: (method: string, params: any) => void;
  onFailure?: (error: Error) => void;

  constructor(exe: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    this.child = spawn(exe,args,{cwd,env,windowsHide:true,shell:false,detached:process.platform !== 'win32',stdio:'pipe'});
    this.exited = new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      this.child.once('close', finish);
      this.child.once('error', finish);
    });
    const fail = () => this.invalidate(Error('app_server_disconnected'));
    this.child.once('error',fail);
    this.child.once('close',fail);
    this.child.stdin.on('error',fail);
    this.child.stderr.on('data',chunk => this.count(chunk.length));
    this.child.stdout.on('data',(chunk: Buffer) => {
      if (!this.count(chunk.length)) return;
      this.buffer += this.decoder.write(chunk);
      let index;
      while ((index = this.buffer.indexOf('\n')) >= 0 && !this.dead) {
        const line = this.buffer.slice(0,index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (!line) continue;
        try { this.receive(JSON.parse(line)); }
        catch { this.invalidate(protocolError()); }
      }
    });
  }

  private count(n: number) {
    this.bytes += n;
    if (this.bytes > byteLimit) this.invalidate(Error('output_limit'));
    return !this.dead;
  }

  private receive(message) {
    if (typeof message.method === 'string') {
      if (message.id !== undefined) {
        // Never authorize server-initiated approval, tool, credential or user-input requests.
        this.send({id:message.id,error:{code:-32601,message:'Client request unavailable'}});
        return;
      }
      this.onEvent?.(message.method,message.params);
      return;
    }
    const item = this.pending.get(message.id);
    if (!item) return;
    this.pending.delete(message.id);
    if (message.error) item.reject(Error('app_server_rpc_error'));
    else if (Object.hasOwn(message,'result')) item.resolve(message.result);
    else item.reject(protocolError());
  }

  private send(message) {
    if (this.dead) throw Error('app_server_disconnected');
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  notify(method: string, params?: unknown) { this.send({method,params}); }
  request(method: string, params: unknown): Promise<any> {
    return new Promise((resolve,reject) => {
      const id = ++this.serial;
      this.pending.set(id,{resolve,reject});
      try {this.send({id,method,params});}
      catch (error) {this.pending.delete(id); reject(error);}
    });
  }

  private invalidate(error: Error, graceMs = 0) {
    if (this.dead) return;
    this.dead = true;
    clearTimeout(this.idle);
    for (const item of this.pending.values()) item.reject(error);
    this.pending.clear();
    this.onFailure?.(error);
    void this.close(graceMs).catch(() => {});
  }

  async bounded<T>(deadline: number, signal: AbortSignal | undefined, work: () => Promise<T>, interrupt?: () => void): Promise<T> {
    clearTimeout(this.idle);
    this.bytes = 0;
    if (signal?.aborted || Date.now() >= deadline) {
      await this.close();
      throw Error(signal?.aborted ? 'cancelled' : 'timed_out');
    }
    let timer: NodeJS.Timeout;
    let closeGraceMs = 0;
    const stop = (reason: string) => {
      try {
        if (interrupt && !this.dead && this.child.stdin.writable) {
          closeGraceMs = 200;
          interrupt();
        }
      } finally {
        this.invalidate(Error(reason), closeGraceMs);
      }
    };
    const cancel = () => stop('cancelled');
    const failure = new Promise<never>((_,reject) => {this.onFailure = reject;});
    try {
      timer = setTimeout(() => stop('timed_out'),Math.max(1,deadline - Date.now()));
      signal?.addEventListener('abort',cancel,{once:true});
      return await Promise.race([failure,work()]);
    } catch (error) {
      await this.close(closeGraceMs);
      throw error;
    } finally {
      clearTimeout(timer!);
      signal?.removeEventListener('abort',cancel);
      this.onFailure = undefined;
      this.onEvent = undefined;
    }
  }

  release(idleMs: number) {
    clearTimeout(this.idle);
    if (!this.dead) this.idle = setTimeout(() => {void this.close().catch(() => {});},idleMs).unref();
  }
  close(graceMs = 0): Promise<void> {
    if (!this.closing) {
      this.dead = true;
      clearTimeout(this.idle);
      const reason = Error('app_server_disconnected');
      for (const item of this.pending.values()) item.reject(reason);
      this.pending.clear();
      this.onFailure?.(reason);
      this.closing = (async () => {
        if (graceMs > 0 && this.child.exitCode === null && this.child.signalCode === null) {
          await Promise.race([this.exited, new Promise<void>(resolve => setTimeout(resolve, graceMs))]);
        }
        try {
          await terminateTree(this.child);
        } catch {
          try { this.child.kill(); } catch {}
          throw Error('cleanup_failed');
        } finally {
          try { this.child.stdin.destroy(); } catch {}
          try { this.child.stdout.destroy(); } catch {}
          try { this.child.stderr.destroy(); } catch {}
        }
        await Promise.race([this.exited, new Promise<void>(resolve => setTimeout(resolve, 1500))]);
      })();
    }
    return this.closing;
  }
}
