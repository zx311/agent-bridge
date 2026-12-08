// Deterministic stdio protocol peer. It never launches a model or accesses the network.
const readline = require('node:readline');
const {randomUUID} = require('node:crypto');
const emit = message => process.stdout.write(JSON.stringify(message)+'\n');
const event = (method,params) => emit({method,params});
let threadId,turnId,rawEvents;
let sandboxStatus = process.argv[2] || 'ready';
const sandboxResult = process.argv[3];
let initialized = false;
readline.createInterface({input:process.stdin}).on('line',line => {
  const {id,method,params} = JSON.parse(line);
  const reply = result => emit({id,result});
  if (method === 'initialize') return reply({userAgent:'offline fixture'});
  if (method === 'initialized') { initialized = true; return; }
  if (method === 'account/read') return reply({account:{type:'chatgpt'}});
  if (method === 'windowsSandbox/readiness' && initialized) return reply({status:sandboxStatus});
  if (method === 'windowsSandbox/setupStart') {
    if (!initialized || params?.mode !== 'elevated' || params.cwd !== process.env.CODEX_HOME || sandboxResult === 'refused') {
      return reply({started:false});
    }
    if (sandboxResult !== 'wait') {
      const success = sandboxResult !== 'failed';
      if (success && sandboxResult !== 'still-unready') sandboxStatus = 'ready';
      event('windowsSandbox/setupCompleted',{success});
    }
    return reply({started:true});
  }
  if (method === 'mcpServerStatus/list') return reply({data:[],nextCursor:null});
  if (['thread/start','thread/resume','thread/fork'].includes(method)) {
    threadId = method === 'thread/resume' ? params.threadId : randomUUID();
    rawEvents = params.experimentalRawEvents === true;
    const write = params.sandbox === 'workspace-write';
    return reply({thread:{id:threadId},cwd:params.cwd,approvalPolicy:params.approvalPolicy,modelProvider:params.modelProvider,
      instructionSources:[],sandbox:write ? {type:'workspaceWrite',networkAccess:false,writableRoots:[],excludeTmpdirEnvVar:true,excludeSlashTmp:true} :
      {type:'readOnly',networkAccess:false}});
  }
  if (method === 'turn/start') {
    const input = params.input[0].text;
    if (input.includes('disconnect-now')) return process.exit(0);
    turnId = randomUUID();
    const ids = {threadId,turnId};
    event('thread/tokenUsage/updated',{...ids,tokenUsage:{last:{totalTokens:17}}});
    if (input.includes('sandbox-helper-raw') || input.includes('sandbox-helper-command')) {
      const output = 'fixture-private-output: ShellExecuteExW failed to launch setup helper: 1223';
      if (input.includes('sandbox-helper-raw') && rawEvents) {
        event('rawResponseItem/completed',{...ids,item:{type:'function_call_output',output}});
      }
      if (input.includes('sandbox-helper-command')) {
        event('item/completed',{...ids,item:{type:'commandExecution',id:'sandbox-setup',exitCode:1,status:'failed',aggregatedOutput:output}});
      }
      return reply({turn:{id:turnId}});
    }
    if (input.includes('one-command')) {
      event('item/started',{...ids,item:{id:'cmd-1',type:'commandExecution'}});
      event('item/completed',{...ids,item:{id:'cmd-1',type:'commandExecution',exitCode:0,status:'completed'}});
    }
    if (input.includes('two-commands')) {
      event('item/started',{...ids,item:{id:'cmd-1',type:'commandExecution'}});
      event('item/completed',{...ids,item:{id:'cmd-1',type:'commandExecution',exitCode:0,status:'completed'}});
      event('item/started',{...ids,item:{id:'cmd-2',type:'commandExecution'}});
    }
    reply({turn:{id:turnId}});
    if (input.includes('two-commands') || input.includes('wait-for-abort')) return;
    const text = JSON.stringify({taskStatus:'completed',answer:'offline result',testsRun:[],untested:[]});
    event('item/completed',{...ids,item:{type:'agentMessage',text}});
    return event('turn/completed',{threadId,turn:{id:turnId,status:'completed'}});
  }
  if (method === 'turn/interrupt') {
    reply({});
    event('turn/completed',{threadId,turn:{id:turnId,status:'interrupted'}});
  }
});
