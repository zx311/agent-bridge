import {readFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {delegate, MAX_DELEGATION_INPUT_CHARS, MAX_DELEGATION_PATHS, session, validate, validateAgy, validateSession} from './src/bridge.ts';
import {validateConfigObject, type AutoOpenDashboard} from './src/config.ts';
import {bridgeConfig} from './launcher.mjs';
import {closeServers} from './src/adapters/select.ts';
import {dashboardPath, startDashboard, type DashboardHandle} from './src/dashboard-server.ts';
import {ASYNC_DEFAULT_TIMEOUT_MS, DEFAULT_JOB_WAIT_MS, JobManager, MAX_JOB_WAIT_MS, MIN_JOB_WAIT_MS, validateJobRequest} from './src/jobs.ts';

import {modes} from './src/adapters/types.ts';
const versions = ['2025-11-25','2025-06-18','2025-03-26','2024-11-05'];
const MAX_RPC_LINE_BYTES = 1024 * 1024;
const bridgeVersion = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const projectDir = {type:'string',description:'Absolute project directory.'};
const input = {type:'string',minLength:1,maxLength:MAX_DELEGATION_INPUT_CHARS,
  description:'Target <=3000 Unicode chars (hard limit 4000). Concise bullets: goal, scope, exact constraints, acceptance, and sandbox-runnable child checks only.'};
const paths = {type:'array',maxItems:MAX_DELEGATION_PATHS,items:{type:'string'},description:'Up to 5 essential relative paths.'};
const conversationId = {type:'string',format:'uuid',
  description:'Current host conversation UUID for 1:1 binding (in Antigravity use Conversation ID; otherwise keep one fresh non-placeholder UUID for this conversation only). Never reuse across different host conversations.'};
const sessionConversationId = {type:'string',minLength:1,maxLength:512,
  description:'Target host conversation UUID (required for status/reset/set_overrides; optional filter for list; legacy IDs accepted for status/reset cleanup).'};
const reviewContext = {type:'string',maxLength:6000,description:'Optional review-only short approved excerpt or constraints.'};
const requestKey = {type:'string',format:'uuid',description:'Save a distinct UUID before each authorized step; reuse it to recover via the matching job tool on timeout/lost reply.'};
const reviewBase = {type:'string',description:'Optional review-only baseline commit (HEAD or 7-64 hex) with explicit text paths for bounded diff.'};
const hostGuidance = `Keep 1:1 host-to-child binding: pass the current host conversation UUID as conversationId (in Antigravity use your Conversation ID; otherwise generate one fresh UUID per host conversation and reuse it only within that conversation, never reusing another conversation's ID from list or any shared project ID); pass newSession: true or ephemeral: true only when the user explicitly requests a new child session. Before drafting input, budget 3000 Unicode code points (hard max ${MAX_DELEGATION_INPUT_CHARS}); shorten or split independent deliverables if exceeded, and keep each write step tightly scoped (avoid bundling multiple large file rewrites into one turn) to limit polling and rework. For authorized delegations, turn the user's natural-language request into a brief yourself with one owner per deliverable and check; state concrete syntax, compatibility, and style constraints up front, assign only checks runnable in the child's sandbox (keep host-only runtimes/linters on the host and mark them host-owned), and omit host prompts and project rule text. For multi-deliverable requests, post a short plan, delegate one step at a time, inspect actual results (prefer git diff over re-reading whole files, and run linters in error-only/quiet mode on noisy legacy files), post 1-2 sentences in the user chat with outcome/verification or blocker before starting the next step, reuse the original requestKey on lost replies, pause dependent steps on failure, and finish with one summary.`;
const stagedReview = 'The parent host plans stages and posts user updates; return this single review step result.';
const dashboardGuidance = (mode: AutoOpenDashboard) => mode === 'off'
  ? 'Use open_dashboard when the user asks to view the AgyDex local dashboard.'
  : mode === 'browser'
    ? `When a project delegation returns dashboard.url or open_dashboard returns url (for example when the user asks to open the AgyDex dashboard), navigate to that loopback URL in the built-in side-panel browser (reuse 127.0.0.1 tab at pathname ${dashboardPath}). Only navigate; do not inspect dashboard content. If unavailable, offer the link.`
    : `When a project delegation returns dashboard.url or open_dashboard returns url (for example when the user asks to open the AgyDex dashboard), share that loopback link with the user (do not auto-launch browser automation unless requested; if opening in the built-in side-panel browser, reuse 127.0.0.1 tab at pathname ${dashboardPath}).`;
const jobSchema = {
  type:'object',additionalProperties:false,required:['action'],properties:{
    action:{type:'string',enum:['status','wait','join','cancel','list']},
    jobId:{type:'string',description:'Job UUID from an async delegation call.'},
    waitMs:{type:'integer',minimum:MIN_JOB_WAIT_MS,maximum:MAX_JOB_WAIT_MS,description:'Bounded wait ms for action=wait (default/max 150000).'}
  }
};
const reviewModes = ['ask','analyze','plan','review'];
const dashboardTool = {
  name:'open_dashboard',
  description:`Start or reuse the local AgyDex Web Dashboard (127.0.0.1${dashboardPath}) when the user asks to open the AgyDex or bridge dashboard, settings, bindings, or read-only transcripts.`,
  inputSchema:{type:'object',additionalProperties:false,properties:{}}
};
const codexSessionTool = {
  name:'codex_session',description:'Locally inspect, reset, or set per-conversation model/effort overrides (conversationId required except list; default scope ro, all for list; null clears override).',
  inputSchema:{type:'object',additionalProperties:false,required:['action'],properties:{
    action:{type:'string',enum:['status','reset','list','set_overrides']},conversationId:sessionConversationId,projectDir,
    scope:{type:'string',enum:['ro','rw-scratch','rw-workspace','all']},
    model:{type:['string','null']},effort:{type:['string','null']}
  }}
};
const codexJobTool = {
  name:'codex_job',description:'Inspect, wait/join, cancel, or list background ask_codex jobs. Wait wakes on completion; repeat wait only while running with the same jobId.',
  inputSchema:jobSchema
};
const reviewCodexTool = {
  name:'review_codex', description:`Read-only Codex inquiry for subagents. ${stagedReview} Bind 1:1 using this subagent's current Conversation ID UUID as conversationId (never share across conversations); pass newSession or ephemeral only when explicitly asked for a fresh review session.`,
  inputSchema:{type:'object',additionalProperties:false,required:['input','requestKey','conversationId'],properties:{
    input,mode:{type:'string',enum:reviewModes},
    newSession:{type:'boolean',description:'Start a new review session for this subagent only when explicitly requested.'},
    ephemeral:{type:'boolean',description:'One-off session without reading/writing bindings; use only when explicitly requested.'},async:{type:'boolean'},
    model:{type:'string'},effort:{type:'string'},
    requestKey,conversationId,projectDir,reviewBase,reviewContext,paths
  }}
};
function buildToolList(readOnly = false) {
  const askProperties: Record<string, any> = {
    input, mode:{type:'string',enum:readOnly ? reviewModes : modes,default:'ask'},
    requestKey,conversationId,projectDir,reviewBase,reviewContext,paths,
    newSession:{type:'boolean',description:'Start a new child session for this host conversation only when the user explicitly requests one.'},
    ephemeral:{type:'boolean',description:'One-off session without reading/writing bindings; use only when the user explicitly requests a temporary session.'},
    async:{type:'boolean',description:'Run in background (default timeoutMs 600000); follow returned codex_job nextAction.'},
    fork:{type:'boolean',description:'Fork existing read-only binding for this conversationId in app-server.'},
    maxCommands:{type:'integer',minimum:1,maximum:1000,description:'App-server command limit.'},
    model:{type:'string'},effort:{type:'string'},
    timeoutMs:{type:'integer',minimum:100,maximum:3600000}
  };
  if (!readOnly) {
    askProperties.allowWrite = {type:'boolean'};
    askProperties.writeTarget = {type:'string',enum:['scratch','workspace']};
  }
  return [{
    name:'ask_codex',
    description: readOnly
      ? 'Delegate an authorized read-only request to Codex. Bind 1:1 with the current host conversation UUID via conversationId (never share across host conversations). Pass newSession/ephemeral only when the user explicitly asks for a new child session. Use async for long tasks.'
      : 'Delegate an authorized request to Codex. Bind 1:1 with the current host conversation UUID via conversationId (never share across host conversations). Pass newSession/ephemeral only when the user explicitly asks for a new child session. Writing/verify require allowWrite (default scratch). Stop automatic retries on Windows sandbox setup errors. Use async for long tasks.',
    inputSchema:{type:'object',additionalProperties:false,required:['input','requestKey','conversationId'],properties:askProperties}
  }, codexSessionTool, codexJobTool, reviewCodexTool, dashboardTool];
}
const toolList = buildToolList(false);

function buildReverseTools(readOnly = false) {
  const askProperties: Record<string, any> = {
    input,mode:{type:'string',enum:readOnly ? reviewModes : modes,default:'ask'},
    requestKey,conversationId,projectDir,reviewBase,reviewContext,paths,
    newSession:{type:'boolean',description:'Start a new child session for this host conversation only when the user explicitly requests one.'},
    ephemeral:{type:'boolean',description:'One-off session without reading/writing bindings; use only when the user explicitly requests a temporary session.'},
    async:{type:'boolean',description:'Run in background (default timeoutMs 600000); follow returned agy_job nextAction.'},
    model:{type:'string'},effort:{type:'string'},
    timeoutMs:{type:'integer',minimum:100,maximum:3600000}
  };
  if (!readOnly) {
    askProperties.allowWrite = {type:'boolean'};
    askProperties.writeTarget = {type:'string',enum:['scratch','workspace']};
  }
  return [{
    name:'ask_agy',
    description: readOnly
      ? 'Delegate an authorized read-only request to Google Antigravity. New project read-only sessions require >=1 relative path. Bind 1:1 with the current host conversation UUID via conversationId (keep one fresh UUID per host conversation; never share across host conversations). Pass newSession/ephemeral only when the user explicitly asks for a new child session. Use async for long tasks.'
      : 'Delegate an authorized request to Google Antigravity. New project read-only sessions require >=1 relative path. Writing/verify require allowWrite (default scratch). Bind 1:1 with the current host conversation UUID via conversationId (keep one fresh UUID per host conversation; never share across host conversations). Pass newSession/ephemeral only when the user explicitly asks for a new child session. Use async for long tasks.',
    inputSchema:{type:'object',additionalProperties:false,required:['input','requestKey','conversationId'],properties:askProperties}
  },{
    ...codexSessionTool, name:'agy_session', description:'Locally inspect, reset, or set overrides on Antigravity bindings (conversationId required except list; default scope ro, all for list; null clears override).',
    inputSchema:{...codexSessionTool.inputSchema,properties:{...codexSessionTool.inputSchema.properties,scope:{type:'string',enum:readOnly ? ['ro','all'] : ['ro','rw-scratch','rw-workspace','all']}}}
  },{
    name:'agy_job',description:'Inspect, wait/join, cancel, or list background ask_agy jobs. Cancelling wait/join leaves the job running.',
    inputSchema:jobSchema
  }, dashboardTool];
}
const reverseTools = buildReverseTools(false);

export function serve(input = process.stdin, output = process.stdout, ask = delegate, manage = session, client: 'codex'|'antigravity' = 'antigravity', receiptState?:string, options: {readOnly?: boolean; autoOpenDashboard?: AutoOpenDashboard} = {}) {
  const reverse = client === 'codex';
  const readOnly = !!options.readOnly;
  const provider = reverse ? 'agy' : 'codex';
  const tools = reverse ? (readOnly ? buildReverseTools(true) : reverseTools) : (readOnly ? buildToolList(true) : toolList);
  const runningReceipt = result => ({...result,nextAction:{tool:provider+'_job',arguments:reverse ?
    {action:'join',jobId:result.jobId} : {action:'wait',jobId:result.jobId,waitMs:DEFAULT_JOB_WAIT_MS}}});
  const active = new Map<string | number,AbortController>();
  const jobs = new JobManager(receiptState);
  let dashboard: Promise<DashboardHandle> | undefined;
  let dashboardOffered = false;
  let closed = false;
  const resolveAutoDashboard = (): AutoOpenDashboard => {
    if (options.autoOpenDashboard) return options.autoOpenDashboard;
    try {
      const cfg = validateConfigObject(JSON.parse(readFileSync(bridgeConfig(fileURLToPath(new URL('.', import.meta.url))), 'utf8').replace(/^\uFEFF/, '')));
      return cfg.autoOpenDashboard ?? 'link';
    } catch { return 'link'; }
  };
  function ensureDashboard() {
    dashboard ??= startDashboard({state:receiptState}).catch(error => {
      dashboard = undefined;
      throw error;
    });
    return dashboard;
  }
  const send = value => { if (!output.writableEnded && !output.destroyed) output.write(JSON.stringify({jsonrpc:'2.0',...value})+'\n'); };
  async function dispatch(line: string) {
    if (!line.trim()) return;
    if (Buffer.byteLength(line, 'utf8') > MAX_RPC_LINE_BYTES) {
      send({id:null,error:{code:-32600,message:'Request too large'}}); return;
    }
    let msg;
    try {msg = JSON.parse(line);} catch {send({id:null,error:{code:-32700,message:'Parse error'}}); return;}
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      send({id:msg?.id ?? null,error:{code:-32600,message:'Invalid request'}}); return;
    }
    const {id, method, params} = msg;
    if (method === 'notifications/cancelled') {active.get(params?.requestId)?.abort(); return;}
    if (id === undefined) return;
    if (typeof id !== 'string' && typeof id !== 'number') {
      send({id:null,error:{code:-32600,message:'Invalid request ID'}}); return;
    }
    const reply = result => send({id,result});
    const error = (code,message,data = undefined) => send({id,error:{code,message,data}});
    if (active.has(id)) return error(-32600,'Duplicate request ID');
    switch (method) {
      case 'initialize': {
        const dashMode = resolveAutoDashboard();
        return reply({
          protocolVersion:versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
          capabilities:{tools:{}},serverInfo:{name:'agydex',version:bridgeVersion},
          instructions:[hostGuidance, ...(reverse ? [] : [stagedReview]), dashboardGuidance(dashMode)].join(' ')
        });
      }
      case 'ping': return reply({});
      case 'tools/list': return reply({tools});
      case 'tools/call': {
        if (process.env.AGENT_BRIDGE_CHAIN) {
          return reply({isError:true,content:[{type:'text',text:JSON.stringify({status:'recursive_call'})}]});
        }
        const review = params?.name === 'review_codex';
        const isDashboard = params?.name === 'open_dashboard';
        const isJob = params?.name === 'codex_job' || params?.name === 'agy_job';
        if (!tools.some(tool => tool.name === params?.name)) return error(-32602,'Unknown tool');
        if (isDashboard) {
          const args = params.arguments ?? {};
          if (typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) return error(-32602,'invalid_arguments');
          try {
            const handle = await ensureDashboard();
            return reply({isError:false,content:[{type:'text',text:JSON.stringify({status:'ok',url:handle.issueLaunchUrl(),origin:handle.origin})}]});
          } catch { return error(-32603,'Dashboard failed to start'); }
        }
        if (isJob) {
          let jobReq;
          try { jobReq = validateJobRequest(params.arguments); }
          catch (err) { return error(-32602, err.message); }
          const controller = new AbortController();
          active.set(id, controller);
          try {
            const result = await jobs.handle(jobReq, provider, controller.signal);
            return reply({isError:result.status === 'job_not_found',content:[{type:'text',text:JSON.stringify(result.status === 'running' ? runningReceipt(result) : result)}]});
          } catch { return error(-32603,'Local bridge failed'); }
          finally { active.delete(id); }
        }
        const isAsk = params.name === 'ask_agy' || params.name === 'ask_codex' || review;
        let args = params.arguments;
        let runAsync = false;
        if (review) {
          if (!args || typeof args !== 'object' || Array.isArray(args) ||
              Object.keys(args).some(key => !['input','mode','projectDir','paths','reviewBase','reviewContext','conversationId','newSession','ephemeral','async','model','effort','requestKey'].includes(key)) ||
              !reviewModes.includes(args.mode ?? 'review')) return error(-32602,'Read-only review arguments required');
          args = {...args,mode:args.mode ?? 'review'};
        }
        if (readOnly && (params.name === 'ask_codex' || params.name === 'ask_agy') && args && typeof args === 'object' && !Array.isArray(args)) {
          if (args.allowWrite !== undefined || args.writeTarget !== undefined || (args.mode !== undefined && !reviewModes.includes(args.mode))) {
            return error(-32602,'Read-only server mode');
          }
        }
        if (isAsk && args && typeof args === 'object' && !Array.isArray(args) && Object.hasOwn(args, 'async')) {
          if (typeof args.async !== 'boolean') return error(-32602, 'invalid_arguments');
          runAsync = args.async;
          const rest = {...args};
          delete rest.async;
          args = rest;
        }
        const key = args?.requestKey;
        if (isAsk && args && typeof args === 'object') {
          args = {...args};
          delete args.requestKey;
        }
        try {
          if (!isAsk) validateSession(args,provider);
          else args = reverse ? validateAgy(args) : validate(args);
        }
        catch (err) {
          if (err.message === 'input_too_long') return error(-32602,err.message,{maxLength:MAX_DELEGATION_INPUT_CHARS,hint:'No job started. Aim for 3000 characters or fewer. Choose whether to shorten the same step or split independently verifiable deliverables before submitting again. Do not retry unchanged.'});
          if (err.message === 'conversation_required' || err.message === 'invalid_conversation') {
            return error(-32602,err.message,{hint:isAsk
              ? 'No job started. Pass the current host conversation UUID as conversationId for 1:1 binding (in Antigravity use Conversation ID; otherwise generate one fresh non-placeholder UUID for this conversation and reuse it only within this conversation), or set ephemeral: true for an explicit one-off session.'
              : 'Provide conversationId (required for status, reset, and set_overrides; use action "list" to inspect bindings).'});
          }
          if (err.message !== 'write_consent_required') return error(-32602, err.message);
          return reply({isError:true,content:[{type:'text',text:JSON.stringify({status:err.message})}]});
        }
        const controller = new AbortController();
        active.set(id,controller);
        try {
          if (isAsk) {
            if (typeof key !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(key)) return error(-32602,'request_key_required');
            const timeoutMs = args.timeoutMs ?? (runAsync ? ASYNC_DEFAULT_TIMEOUT_MS : 120000);
            const started = jobs.start(provider,args.mode ?? 'ask',timeoutMs,
              signal => ask({...args,timeoutMs},signal,{waitForLock:runAsync},provider),key,JSON.stringify([params.name,Object.keys(args).sort().map(k=>[k,args[k]])]));
            const accepted = 'accepted' in started;
            const dashMode = accepted && args.projectDir && !dashboardOffered ? resolveAutoDashboard() : 'off';
            const projectDashboard = accepted && args.projectDir && dashMode !== 'off' ? ensureDashboard().catch(() => undefined) : undefined;
            let result: any = started;
            if (accepted) {
              const {accepted: _, ...receipt} = started;
              result = receipt;
            }
            if (!runAsync && started.status === 'running') result = await jobs.handle({action:'join',jobId:started.jobId},provider,controller.signal);
            if (!runAsync && result.status === 'done') result = {...result.result,jobId:result.jobId};
            if (result.status === 'running') result = runningReceipt(result);
            if (projectDashboard && !dashboardOffered && !controller.signal.aborted && (result.status === 'running' || result.status === 'ok')) {
              const handle = await projectDashboard;
              if (handle && !closed && !dashboardOffered && !controller.signal.aborted) {
                dashboardOffered = true;
                result = {...result,dashboard:{url:handle.issueLaunchUrl(),mode:dashMode}};
              }
            }
            return reply({isError:!['running','done','ok'].includes(result.status),content:[{type:'text',text:JSON.stringify(result)}]});
          }
          const result = await manage(args,{},provider);
          return reply({isError:result.status !== 'ok',content:[{type:'text',text:JSON.stringify(result)}]});
        } catch { return error(-32603,'Local bridge failed'); }
        finally { active.delete(id); }
      }
      default: return error(-32601,'Method not found');
    }
  }
  const lines = createInterface({input,crlfDelay:Infinity});
  lines.on('line',line => {void dispatch(line);});
  lines.on('close',() => {
    closed = true;
    for (const controller of active.values()) controller.abort();
    jobs.abortAll();
    void closeServers();
    void dashboard?.then(handle => handle.close()).catch(() => {});
  });
  return lines;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  let client: 'codex' | 'antigravity' = 'antigravity';
  let readOnly = false;
  for (const arg of args) {
    if (arg === '--client=codex') client = 'codex';
    else if (arg === '--read-only') readOnly = true;
    else throw Error('invalid_client');
  }
  serve(process.stdin,process.stdout,delegate,session,client,undefined,{readOnly});
}
