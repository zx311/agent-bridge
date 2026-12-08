import path from 'node:path';
import os from 'node:os';
import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';
import {childEnv, failure, run, terminateTree} from '../runner.ts';
import {decide} from './agy-guard.mjs';
import type {BridgeAdapter, ExecRequest} from './types.ts';

const byteLimit = 8 * 1024 * 1024;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

function agyGuardMode(mode: ExecRequest['mode']): 'ro' | 'edit' | 'verify' {
  return mode === 'verify' ? 'verify' : mode === 'implement' ? 'edit' : 'ro';
}

function acpSessionMode(mode: ExecRequest['mode']): 'plan' | 'accept-edits' | 'default' {
  return mode === 'verify' ? 'default' : mode === 'implement' ? 'accept-edits' : 'plan';
}

function parseAcpOutcome(raw: string) {
  const trimmed = raw.trim();
  if (!trimmed) return {status: 'empty_response', answer: ''};
  const source = trimmed.replace(/^\s*```(?:json)?\s*$/gim, '').trim();
  if (source.startsWith('{') && source.endsWith('}')) {
    try {
      const body = JSON.parse(source);
      if (['completed', 'partial', 'blocked'].includes(body?.taskStatus) && typeof body.answer === 'string' &&
          Array.isArray(body.testsRun) && body.testsRun.every(item => typeof item === 'string') &&
          Array.isArray(body.untested) && body.untested.every(item => typeof item === 'string')) {
        const handoff = typeof body.summary === 'string' && body.summary.trim() ? body.summary : body.answer;
        const status = body.taskStatus === 'completed' ? 'ok' : body.taskStatus;
        return {
          status: status === 'ok' && !handoff.trim() ? 'empty_response' : status,
          answer: handoff,
          testsRun: body.testsRun,
          untested: body.untested
        };
      }
    } catch { /* Fall back to plain assistant text below. */ }
  }
  return {status: 'ok', answer: trimmed, testsRun: [], untested: []};
}

function selectPermissionOption(options: any[], allow: boolean): string | undefined {
  if (!Array.isArray(options)) return undefined;
  const preferred = allow
    ? ['allow_once', 'allow', 'allow_always']
    : ['reject_once', 'reject', 'deny', 'reject_always'];
  for (const kind of preferred) {
    const hit = options.find(opt => opt?.kind === kind || opt?.optionId === kind);
    if (hit?.optionId) return hit.optionId;
  }
  return allow ? undefined : options[options.length - 1]?.optionId;
}

function normalizeAcpToolCall(params: any) {
  const call = params?.toolCall ?? params;
  if (!call || typeof call !== 'object') return undefined;
  const name = call.title ?? call.name ?? call.kind;
  const rawInput = call.rawInput ?? call.args ?? call.arguments ?? {};
  return {name: typeof name === 'string' ? name : '', args: rawInput && typeof rawInput === 'object' ? rawInput : {}};
}

export class AcpTransport {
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
  onUpdate?: (params: any) => void;
  onPermission?: (params: any) => Promise<any>;
  onFailure?: (error: Error) => void;

  constructor(exe: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    this.child = spawn(exe, args, {cwd, env, windowsHide: true, shell: false, detached: process.platform !== 'win32', stdio: 'pipe'});
    this.exited = new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      this.child.once('close', finish);
      this.child.once('error', finish);
    });
    const fail = () => this.invalidate(Error('agy_acp_disconnected'));
    this.child.once('error', fail);
    this.child.once('close', fail);
    this.child.stdin.on('error', fail);
    this.child.stderr.on('data', chunk => this.count(chunk.length));
    this.child.stdout.on('data', (chunk: Buffer) => {
      if (!this.count(chunk.length)) return;
      this.buffer += this.decoder.write(chunk);
      let index;
      while ((index = this.buffer.indexOf('\n')) >= 0 && !this.dead) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (!line) continue;
        try { this.receive(JSON.parse(line)); }
        catch { this.invalidate(Error('agy_acp_protocol_error')); }
      }
    });
  }

  private count(n: number) {
    this.bytes += n;
    if (this.bytes > byteLimit) this.invalidate(Error('output_limit'));
    return !this.dead;
  }

  private receive(message: any) {
    if (typeof message.method === 'string') {
      if (message.id !== undefined) {
        if (message.method === 'session/request_permission' && this.onPermission) {
          void this.onPermission(message.params)
            .then(result => { if (!this.dead) this.send({jsonrpc: '2.0', id: message.id, result}); })
            .catch(() => { if (!this.dead) this.send({jsonrpc: '2.0', id: message.id, result: {outcome: {outcome: 'cancelled'}}}); });
          return;
        }
        // Fail closed for all other server-initiated requests (fs/terminal/unknown).
        this.send({jsonrpc: '2.0', id: message.id, error: {code: -32601, message: 'Method unavailable'}});
        return;
      }
      if (message.method === 'session/update') this.onUpdate?.(message.params);
      return;
    }
    const item = this.pending.get(message.id);
    if (!item) return;
    this.pending.delete(message.id);
    if (message.error) item.reject(Error(message.error.message || 'agy_acp_rpc_error'));
    else if (Object.hasOwn(message, 'result')) item.resolve(message.result);
    else item.reject(Error('agy_acp_protocol_error'));
  }

  private send(message: any) {
    if (this.dead) throw Error('agy_acp_disconnected');
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  notify(method: string, params?: unknown) { this.send({jsonrpc: '2.0', method, params}); }
  request(method: string, params: unknown): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = ++this.serial;
      this.pending.set(id, {resolve, reject});
      try { this.send({jsonrpc: '2.0', id, method, params}); }
      catch (error) { this.pending.delete(id); reject(error); }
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
    const failurePromise = new Promise<never>((_, reject) => { this.onFailure = reject; });
    try {
      timer = setTimeout(() => stop('timed_out'), Math.max(1, deadline - Date.now()));
      signal?.addEventListener('abort', cancel, {once: true});
      return await Promise.race([failurePromise, work()]);
    } catch (error) {
      await this.close(closeGraceMs);
      throw error;
    } finally {
      clearTimeout(timer!);
      signal?.removeEventListener('abort', cancel);
      this.onFailure = undefined;
      this.onUpdate = undefined;
      this.onPermission = undefined;
    }
  }

  release(idleMs: number) {
    clearTimeout(this.idle);
    if (!this.dead) this.idle = setTimeout(() => { void this.close().catch(() => {}); }, idleMs).unref();
  }

  close(graceMs = 0): Promise<void> {
    if (!this.closing) {
      this.dead = true;
      clearTimeout(this.idle);
      const reason = Error('agy_acp_disconnected');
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

export class AgyAcpAdapter implements BridgeAdapter {
  readonly name = 'agy-acp' as const;
  private exe: string;
  private idleMs: number;
  private helper: typeof run;
  private connect: (exe: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => AcpTransport;
  private client?: AcpTransport;
  private probed = false;
  private supportsLoad = false;

  constructor(exe: string, options: {
    idleMs?: number;
    probe?: typeof run;
    connect?: AgyAcpAdapter['connect'];
  } = {}) {
    this.exe = exe;
    this.idleMs = options.idleMs ?? 60000;
    this.helper = options.probe ?? run;
    this.connect = options.connect ?? ((...args) => new AcpTransport(...args));
  }

  async prepare(_cwd: string, deadline: number, signal?: AbortSignal) {
    const env = {...childEnv('codex>antigravity'), AGY_CLI_DISABLE_AUTO_UPDATE: 'true'};
    if (!this.probed) {
      const help = await this.helper(this.exe, ['acp', '--help'], '', path.dirname(this.exe), env, Math.min(8000, deadline - Date.now()), signal);
      if (help.reason) throw Error(help.reason);
      const text = help.stdout + '\n' + help.stderr;
      if (help.exitCode || !text.includes('--stdio') || !text.includes('--sandbox')) throw Error('agy_acp_unavailable');
      this.probed = true;
    }
    const fresh = !this.client || this.client.dead;
    if (fresh) {
      const args = ['acp', '--stdio', '--sandbox', '--include-default-customizations=false'];
      this.client = this.connect(this.exe, args, os.tmpdir(), env);
    }
    const client = this.client!;
    await client.bounded(Math.min(deadline, Date.now() + 10000), signal, async () => {
      if (fresh) {
        const hello = await client.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {fs: {readTextFile: false, writeTextFile: false}, terminal: false},
          clientInfo: {name: 'local-agent-bridge', version: '0.1.2'}
        });
        if (typeof hello?.agentInfo?.name !== 'string') throw Error('agy_acp_unavailable');
        this.supportsLoad = !!(hello?.agentCapabilities?.loadSession || hello?.agentCapabilities?.sessionCapabilities?.load);
      }
    });
    client.release(this.idleMs);
  }

  async execute(request: ExecRequest, workspace: string, prompt: string, deadline: number, signal?: AbortSignal, onDispatch?: () => void, onSession?: (sessionId: string) => void) {
    const client = this.client;
    if (!client || client.dead) throw Error('agy_acp_disconnected');
    const root = request.projectDir ? workspace : '';
    const guardMode = agyGuardMode(request.mode);
    const modeId = acpSessionMode(request.mode);
    let sessionId: string | undefined = request.sessionId;
    let submitted = false;
    let guardDenied = false;
    let text = '';
    let latestUsage: {used?: number; size?: number} | undefined;
    const interrupt = () => {
      if (!sessionId || client.dead) return;
      try { client.notify('session/cancel', {sessionId}); } catch {}
    };

    try {
      return await client.bounded(deadline, signal, async () => {
        if (request.sessionId) {
          if (!this.supportsLoad) throw Error('agy_acp_resume_unsupported');
          const loaded = await client.request('session/load', {sessionId: request.sessionId, cwd: workspace, mcpServers: []});
          const resolvedId = loaded?.sessionId ?? request.sessionId;
          if (!uuid.test(resolvedId) || resolvedId !== request.sessionId) throw Error('session_mismatch');
          sessionId = resolvedId;
        } else {
          const created = await client.request('session/new', {cwd: workspace, mcpServers: []});
          sessionId = created?.sessionId;
          if (!sessionId || !uuid.test(sessionId)) throw Error('agy_acp_protocol_error');
        }
        onSession?.(sessionId);

        const setOption = async (configId: string, value: string) => {
          await client.request('session/set_config_option', {sessionId, configId, value}).catch(() => {});
        };
        await setOption('mode', modeId);
        if (request.model) await setOption('model', request.model);
        if (request.effort) await setOption('thought_level', request.effort);

        client.onPermission = async params => {
          const toolCall = normalizeAcpToolCall(params);
          const verdict = await decide(root, toolCall, undefined, guardMode).catch(() => ({decision: 'deny'}));
          const allow = verdict.decision === 'allow';
          if (!allow) guardDenied = true;
          const optionId = selectPermissionOption(params?.options, allow);
          return optionId
            ? {outcome: {outcome: 'selected', optionId}}
            : {outcome: {outcome: 'cancelled'}};
        };

        client.onUpdate = params => {
          if (params?.sessionId && params.sessionId !== sessionId) return;
          const upd = params?.update;
          if (!upd) return;
          if (upd.sessionUpdate === 'agent_message_chunk' && typeof upd.content?.text === 'string') {
            text += upd.content.text;
          } else if (upd.sessionUpdate === 'usage_update' && typeof upd.used === 'number') {
            latestUsage = {used: upd.used, size: typeof upd.size === 'number' ? upd.size : undefined};
          }
        };

        const fullPrompt = request.sessionId ? prompt : [
          root ? 'Authorized project root (absolute path): ' + JSON.stringify(root) + '.' : 'This request has no project directory. Answer using the conversation only.',
          prompt,
          'Return one JSON object with taskStatus (completed, partial or blocked), answer, optional summary (only when answer is long), testsRun and untested.'
        ].join('\n\n');

        submitted = true;
        onDispatch?.();
        const res = await client.request('session/prompt', {
          sessionId,
          prompt: [{type: 'text', text: fullPrompt}]
        });
        if (res?.stopReason === 'cancelled') return {status: 'cancelled', sessionId, commands: []};
        const parsed = parseAcpOutcome(text || (typeof res?.text === 'string' ? res.text : ''));
        const status = guardDenied && parsed.status === 'ok' ? 'partial' : parsed.status;
        return {
          ...parsed,
          status,
          sessionId,
          commands: [],
          ...(guardDenied ? {guardDenied: true} : {}),
          ...(latestUsage?.used !== undefined ? {tokenUsage: {total: {totalTokens: latestUsage.used}}} : {})
        };
      }, interrupt);
    } catch (error) {
      if (submitted && sessionId && error.message === 'timed_out') return {status: 'timed_out', sessionId, commands: []};
      if (error.message && !/^[a-z_]+$/.test(error.message)) throw Error(failure(error.message));
      throw error;
    } finally {
      client.release(this.idleMs);
    }
  }

  async close() { await this.client?.close(); }
}
