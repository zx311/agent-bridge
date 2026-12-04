import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {delegate, MAX_DELEGATION_INPUT_CHARS, MAX_DELEGATION_PATHS, session, validate, validateAgy, validateSession} from './src/bridge.ts';
import {modes} from './src/adapters/types.ts';
import {closeServers} from './src/adapters/select.ts';
import {dashboardPath, startDashboard, type DashboardHandle} from './src/dashboard-server.ts';
import {ASYNC_DEFAULT_TIMEOUT_MS, DEFAULT_JOB_WAIT_MS, JobManager, MAX_JOB_WAIT_MS, MIN_JOB_WAIT_MS, validateJobRequest} from './src/jobs.ts';

const versions = ['2025-11-25','2025-06-18','2025-03-26','2024-11-05'];
const projectDir = {type:'string',description:'Absolute project directory. Read-only modes can read the project. paths indicate priority files.'};
const input = {type:'string',minLength:1,maxLength:MAX_DELEGATION_INPUT_CHARS,
  description:'Aim for at most 3000 Unicode characters; keep essential context up to the hard limit. Write the goal, allowed edits, essential constraints and acceptance criteria in a few bullets. Assign each check once: name only child-owned focused checks or explicitly assign none. Reserve final integration and environment-specific checks for the host. Reuse passing testsRun for the same command, relevant code and environment; revisit failed, missing or stale checks. Omit repeated implementation details and broad test plans.'};
const paths = {type:'array',maxItems:MAX_DELEGATION_PATHS,items:{type:'string'},description:'Send only essential relative paths. Each entry counts toward the limit.'};
const conversationId = {type:'string',minLength:1,maxLength:512};
const reviewContext = {type:'string',maxLength:6000,description:'Optional for review: a short approved excerpt, relevant constraints or before/after facts. Put the specific decision or question in input.'};
const requestKey = {type:'string',format:'uuid',description:'Save a distinct UUID before submitting each authorized step. On timeout or lost reply, recover that step via the matching job tool with this UUID as jobId. Keep the original key for retries.'};
const reviewBase = {type:'string',description:'For code review, provide HEAD or a baseline commit and explicit authorized text file paths for a bounded diff. For documents or no Git, put a short excerpt, constraints and a specific question in input.'};
const inputBudget = `Before drafting input, budget 3000 Unicode code points. Pick essential evidence and acceptance criteria first. If they will exceed ${MAX_DELEGATION_INPUT_CHARS}, shorten the scope description or split independent deliverables before drafting. When local counting is available, check the finished input before submission.`;
const delegationContext = inputBudget + ' Send a concise task, key constraints and essential evidence. Use reviewBase with approved files for a bounded diff, or reviewContext for short excerpts. Omit host prompts and project rule text.';
const hostAssignment = 'For an authorized delegation, turn the user\'s natural-language request into a brief yourself. Derive the goal, scope and acceptance criteria. Assign one owner per deliverable and check. Pass confirmed facts and accessible evidence or an approved redacted sample. Leave investigation and implementation to the owner. Handle host-only evidence and final acceptance yourself. Ask the user only when missing intent or permission materially changes the work.';
const stagedDelegation = hostAssignment + ' When the request has independently verifiable deliverables, show a short plan in the user chat and delegate one step at a time. Keep tightly coupled work together. After each step, inspect its actual result (await background work first). Post 1-2 sentences in the user chat with the outcome and verification or blocker before starting the next step. Continue within the original authorization without asking between steps. Resolve unknown outcomes using the original requestKey and pause dependent steps on failure. Finish with one summary of deliverables, verification and remaining work.';
const stagedReview = 'The parent host plans the stages and posts each update in the user chat. Return the result of this single authorized review step to the parent before it dispatches the next.';
const dashboardInstruction = `When a project delegation returns dashboard.url or open_dashboard returns url, navigate to that exact loopback URL in the current conversation's built-in side-panel browser. Reuse a tab in this conversation at 127.0.0.1 with pathname ${dashboardPath} when possible, even if its port has changed. Only navigate; do not inspect dashboard content. If in-app browsing is unavailable or blocked, offer the link. Keep following nextAction for a running job. Use open_dashboard on request to recover a disconnected panel or an expired link.`;
const jobSchema = {
  type:'object',additionalProperties:false,required:['action'],properties:{
    action:{type:'string',enum:['status','wait','join','cancel','list']},
    jobId:{type:'string',description:'Job UUID returned by an async delegation call. Required for status, wait, and cancel.'},
    waitMs:{type:'integer',minimum:MIN_JOB_WAIT_MS,maximum:MAX_JOB_WAIT_MS,description:'Bounded wait duration in ms for action=wait (default and max 150000; use a shorter wait with a shorter RPC deadline).'}
  }
};
const toolList = [{
  name:'ask_codex',
  description:`Delegate an explicitly authorized request to Codex. ${stagedDelegation} ${delegationContext} With projectDir, omit conversationId to reuse the project default. Use newSession to start fresh. For long tasks use async and the returned codex_job wait immediately. Completion wakes the pending call; only re-arm it on running. Use a local loop when available. Writing and focused regression checks require allowWrite. Scratch is the default write target. Report Windows sandbox setup errors and stop automatic retries.`,
  inputSchema:{type:'object',additionalProperties:false,required:['input','requestKey'],properties:{
    input, mode:{type:'string',enum:modes,default:'ask'},
    requestKey,projectDir,reviewBase,reviewContext,paths,conversationId,
    newSession:{type:'boolean'},ephemeral:{type:'boolean',description:'Use only when the user requests a temporary conversation. Projects bind by default.'},allowWrite:{type:'boolean'},
    async:{type:'boolean',description:'Start in the background and return a jobId immediately (default timeoutMs 600000 when omitted). Wait or cancel via codex_job.'},
    fork:{type:'boolean',description:'Review an existing read-only binding in a separate app-server thread.'},
    maxCommands:{type:'integer',minimum:1,maximum:1000,description:'Allow up to this many commands in an app-server turn; interrupt when the next command starts.'},
    writeTarget:{type:'string',enum:['scratch','workspace']},model:{type:'string'},effort:{type:'string'},
    timeoutMs:{type:'integer',minimum:100,maximum:3600000}
  }}
},{
  name:'codex_session',description:'Inspect, reset, or change per-conversation overrides locally. Omit conversationId with projectDir to target the project default binding; omit projectDir for an unscoped conversation. list can filter across projects. Default scope is ro for targeted actions, all for list. Null removes an override.',
  inputSchema:{type:'object',additionalProperties:false,required:['action'],properties:{
    action:{type:'string',enum:['status','reset','list','set_overrides']},conversationId,projectDir,
    scope:{type:'string',enum:['ro','rw-scratch','rw-workspace','all']},
    model:{type:['string','null']},effort:{type:['string','null']}
  }}
},{
  name:'codex_job',description:'Inspect, wait on, cancel, or list local background jobs started via ask_codex with async: true. Use bounded wait with an RPC deadline; use join only when long waits are supported. Cancelling join leaves the job running. Completion wakes wait immediately. Its 150000ms default and maximum is a watchdog; only repeat on running, with the same jobId.',
  inputSchema:jobSchema
}];
const dashboardTool = {
  name:'open_dashboard',
  description:`Start, reopen or reuse the local Web Dashboard for settings, bindings and read-only transcript viewing. Navigate the existing 127.0.0.1${dashboardPath} tab in this conversation to the returned URL when possible.`,
  inputSchema:{type:'object',additionalProperties:false,properties:{}}
};

const reviewModes = ['ask','analyze','plan','review'];
toolList.push({
  name:'review_codex', description:`Delegate an explicitly authorized read-only inquiry from a native subagent. ${stagedReview} ${delegationContext} Project reviews reuse a dedicated review binding. Use ephemeral only when the user requests a temporary review. For long reviews use async only when codex_job is available for bounded wait.`,
  inputSchema:{type:'object',additionalProperties:false,required:['input','requestKey'],properties:{
    input,mode:{type:'string',enum:reviewModes},
    ephemeral:{type:'boolean'},async:{type:'boolean'},requestKey,projectDir,reviewBase,reviewContext,paths
  }}
}, dashboardTool);

const reverseTools = [{
  name:'ask_agy',
  description:`Delegate to Google Antigravity when requested. ${stagedDelegation} ${delegationContext} New project sessions (including ephemeral) require at least one relative path. Follow-ups may omit paths. With projectDir, omit conversationId to reuse the project default. Use newSession to start fresh. For long tasks use async and follow the returned nextAction.`,
  inputSchema:{type:'object',additionalProperties:false,required:['input','requestKey'],properties:{
    input,mode:{type:'string',enum:reviewModes},
    requestKey,projectDir,reviewBase,reviewContext,paths,conversationId,
    newSession:{type:'boolean'},ephemeral:{type:'boolean',description:'Projects bind by default. Use only for an explicitly requested temporary conversation.'},
    async:{type:'boolean',description:'Start in the background and return a jobId immediately (default timeoutMs 600000 when omitted). Join or cancel via agy_job.'},
    model:{type:'string'},effort:{type:'string'},
    timeoutMs:{type:'integer',minimum:100,maximum:3600000}
  }}
},{
  ...toolList[1], name:'agy_session', description:'Inspect or update only the local Antigravity read-only bindings. Omit conversationId with projectDir to target the project default binding. Reset removes the local mapping. Null removes a model/effort override.',
  inputSchema:{...toolList[1].inputSchema,properties:{...toolList[1].inputSchema.properties,scope:{type:'string',enum:['ro','all']}}}
},{
  name:'agy_job',description:'Inspect, wait on, cancel, or list local background jobs started via ask_agy with async: true. Use bounded wait with an RPC deadline; use join only when long waits are supported. Cancelling join leaves the job running. Completion wakes wait immediately. Its 150000ms default and maximum is a watchdog; only repeat on running, with the same jobId.',
  inputSchema:jobSchema
}, dashboardTool];

export function serve(input = process.stdin, output = process.stdout, ask = delegate, manage = session, client: 'codex'|'antigravity' = 'antigravity', receiptState?:string) {
  const reverse = client === 'codex';
  const provider = reverse ? 'agy' : 'codex';
  const tools = reverse ? reverseTools : toolList;
  const runningReceipt = result => ({...result,nextAction:{tool:provider+'_job',arguments:reverse ?
    {action:'join',jobId:result.jobId} : {action:'wait',jobId:result.jobId,waitMs:DEFAULT_JOB_WAIT_MS}}});
  const active = new Map<string | number,AbortController>();
  const jobs = new JobManager(receiptState);
  let dashboard: Promise<DashboardHandle> | undefined;
  let dashboardOffered = false;
  let closed = false;
  function ensureDashboard() {
    dashboard ??= startDashboard({state:receiptState}).catch(error => {
      dashboard = undefined;
      throw error;
    });
    return dashboard;
  }
  const send = value => output.write(JSON.stringify({jsonrpc:'2.0',...value})+'\n');
  async function dispatch(line: string) {
    if (!line.trim()) return;
    let msg;
    try {msg = JSON.parse(line);} catch {send({id:null,error:{code:-32700,message:'Parse error'}}); return;}
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      send({id:msg?.id ?? null,error:{code:-32600,message:'Invalid request'}}); return;
    }
    const {id, method, params} = msg;
    if (method === 'notifications/cancelled') {active.get(params?.requestId)?.abort(); return;}
    if (id === undefined) return;
    const reply = result => send({id,result});
    const error = (code,message,data = undefined) => send({id,error:{code,message,data}});
    if (active.has(id)) return error(-32600,'Duplicate request ID');
    switch (method) {
      case 'initialize': return reply({
        protocolVersion:versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities:{tools:{}},serverInfo:{name:'local-codex-bridge',version:'2.0.0'},
        instructions:[inputBudget, stagedDelegation, ...(reverse ? [] : [stagedReview]), dashboardInstruction,
          reverse ? 'In Codex desktop, use @Browser.' : 'In Antigravity App, use its built-in browser for agents when available. If browser automation would use external Chrome, offer the link instead.'
        ].join(' ')
      });
      case 'ping': return reply({});
      case 'tools/list': return reply({tools});
      case 'tools/call': {
        const review = params?.name === 'review_codex';
        const isDashboard = params?.name === 'open_dashboard';
        const isJob = params?.name === 'codex_job' || params?.name === 'agy_job';
        if (!tools.some(tool => tool.name === params?.name)) return error(-32602,'Unknown tool');
        if (isDashboard) {
          const args = params.arguments ?? {};
          if (typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) return error(-32602,'invalid_arguments');
          try {
            const handle = await ensureDashboard();
            return reply({isError:false,content:[{type:'text',text:JSON.stringify({status:'ok',url:handle.url,origin:handle.origin})}]});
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
              Object.keys(args).some(key => !['input','mode','projectDir','paths','reviewBase','reviewContext','ephemeral','async','requestKey'].includes(key)) ||
              !reviewModes.includes(args.mode ?? 'review')) return error(-32602,'Read-only review arguments required');
          args = {...args,mode:args.mode ?? 'review',ephemeral:args.ephemeral ?? !args.projectDir,...(args.projectDir ? {conversationId:'__project_review__'} : {})};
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
            const projectDashboard = accepted && args.projectDir ? ensureDashboard().catch(() => undefined) : undefined;
            let result: any = started;
            if (accepted) {
              const {accepted: _, ...receipt} = started;
              result = receipt;
            }
            if (!runAsync && started.status === 'running') result = await jobs.handle({action:'join',jobId:started.jobId},provider,controller.signal);
            if (!runAsync && result.status === 'done') result = {...result.result,jobId:result.jobId};
            if (result.status === 'running') result = runningReceipt(result);
            if (projectDashboard && !dashboardOffered && (result.status === 'running' || result.status === 'ok')) {
              const handle = await projectDashboard;
              if (handle && !closed && !dashboardOffered) {
                dashboardOffered = true;
                result = {...result,dashboard:{url:handle.issueLaunchUrl()}};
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
  if (args.length > 1 || (args.length && args[0] !== '--client=codex')) throw Error('invalid_client');
  serve(process.stdin,process.stdout,delegate,session,args.length ? 'codex' : 'antigravity');
}
