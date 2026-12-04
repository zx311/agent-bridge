import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import {delegate, session, validate} from '../src/bridge.ts';
import {invocation, parse, createExecAdapter} from '../src/adapters/codex-exec.ts';
import {childEnv, run, preflight} from '../src/runner.ts';
import {withLock} from '../src/state.ts';
import {inspectPaths} from '../src/projects.ts';
import {serve} from '../antigravity-mcp.ts';
import {findCodex} from '../src/config.ts';
import {loadConfig} from '../src/config.ts';
import {pathToFileURL} from 'node:url';
import './app-server.test.ts';
import './agy.test.ts';
import './phase6.test.ts';
import './instructions.test.ts';
import './jobs.test.ts';
import './release.test.ts';

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(),'bridge 离线 '));
  t.after(() => fs.rm(base,{recursive:true,force:true}));
  const root = path.join(base,'project'), state = path.join(base,'state'), scratch = path.join(base,'scratch');
  await fs.mkdir(root);
  await fs.writeFile(path.join(root,'输入.txt'),'source');
  const calls = [];
  const adapter = {name:'exec', async execute(request, workspace, prompt) {
    calls.push({request, workspace, prompt});
    return {status:'ok',sessionId:request.sessionId ?? randomUUID(),answer:'private answer text',commands:[],testsRun:[],untested:[]};
  }};
  const runtime = {state,scratch,config:{adapter:'auto'},adapter};
  const request = {projectDir:root,input:'private prompt text',conversationId:'chat-1'};
  const ask = (opts = {}) => delegate({...request,...opts},undefined,runtime);
  const manage = opts => session({projectDir:root,conversationId:'chat-1',...opts},runtime);
  return {base,root,state,scratch,request,runtime,calls,ask,manage};
}

test('exec usage separates session totals from comparable turn deltas',async t => {
  const f = await fixture(t);
  const execute = f.runtime.adapter.execute;
  let inputTokens = 100;
  f.runtime.adapter.execute = async (...args) => ({...await execute(...args),tokenUsage:{total:{inputTokens}}});
  assert.equal((await f.ask()).tokenUsage.last.inputTokens,100);
  inputTokens = 130;
  const second = await f.ask();
  const log = JSON.parse(await fs.readFile(path.join(f.state,'logs',second.runId+'.json'),'utf8'));
  assert.equal(log.usage.inputTokens,30);
  assert.equal(log.sessionUsage.inputTokens,130);
  inputTokens = 12;
  assert.equal((await f.ask()).tokenUsage.last,undefined);
  assert.equal((await f.ask({newSession:true})).tokenUsage.last.inputTokens,12);
});

test('read current project, validate paths and reject external directory links', async t => {
  const f = await fixture(t);
  assert.equal((await f.ask({paths:['输入.txt']})).status,'ok');
  assert.equal(f.calls[0].workspace,await fs.realpath(f.root));
  for (const name of ['../outside',path.join(f.root,'输入.txt'),'C:outside','a/../输入.txt']) {
    assert.equal((await f.ask({paths:[name]})).status,'unsafe_path');
  }
  const outside = path.join(f.base,'outside');
  await fs.mkdir(outside);
  await fs.symlink(outside,path.join(f.root,'link'),'junction');
  assert.equal((await f.ask({paths:['link']})).status,'unsafe_path');
  await assert.rejects(fs.stat(f.scratch),{code:'ENOENT'});
  for (let i = 0; i < 2; i++) assert.equal((await f.ask({projectDir:undefined})).status,'ok');
  assert.equal(f.calls[1].workspace,f.calls[2].workspace);
  assert.equal(path.basename(f.calls[1].workspace),'empty-workspace');
});

test('completed writes survive a late abort and keep their binding', async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  const execute = f.runtime.adapter.execute;
  f.runtime.adapter.execute = async (...args) => {
    const result = await execute(...args);
    controller.abort(); // The model finished, but Git audit now sees an aborted signal.
    return result;
  };
  const result = await delegate({...f.request,mode:'implement',writeTarget:'workspace',allowWrite:true},controller.signal,f.runtime);
  assert.equal(result.status,'ok');
  assert.equal(result.answer,'private answer text');
  assert.equal(result.gitStatus,undefined);
  assert.equal((await f.manage({action:'status',scope:'rw-workspace'})).bindings[0].sessionId,result.sessionId);
});

test('deleted projects can be listed, inspected and reset',async t => {
  const f = await fixture(t);
  const first = await f.ask();
  await fs.rm(f.root,{recursive:true});
  for (const action of ['list','status']) assert.equal((await f.manage({action})).bindings[0].sessionId,first.sessionId);
  assert.notEqual((await f.manage({action:'set_overrides',model:'x'})).status,'ok');
  assert.equal((await f.manage({action:'reset'})).count,1);
  assert.deepEqual((await f.manage({action:'status'})).bindings,[]);
});

test('unused scratch is cleaned; started writes retain a recoverable artifact',async t => {
  const f = await fixture(t);
  const request = {mode:'implement',allowWrite:true,paths:['输入.txt']};
  f.runtime.adapter.prepare = async () => {throw Error('chatgpt_login_required');};
  assert.equal((await f.ask(request)).status,'chatgpt_login_required');
  await assert.rejects(fs.stat(f.scratch),{code:'ENOENT'});
  delete f.runtime.adapter.prepare;
  f.runtime.adapter.execute = async () => {throw Error('cancelled');};
  assert.equal((await f.ask(request)).workspace,undefined);
  assert.deepEqual(await fs.readdir(f.scratch),[]);
  f.runtime.adapter.execute = async (r,cwd,p,d,s,start) => {
    start();
    await fs.writeFile(path.join(cwd,'result'),'recover');
    throw Error('app_server_disconnected');
  };
  const failed = await f.ask(request);
  assert.equal(await fs.readFile(path.join(failed.workspace,'result'),'utf8'),'recover');
});

test('config rejects malformed or non-object JSON',async t => {
  const f = await fixture(t);
  const file = pathToFileURL(path.join(f.base,'config.json'));
  for (const value of ['null','[]','false','"text"','{','{"codex":42}']) {
    await fs.writeFile(file,value);
    await assert.rejects(loadConfig(file),/invalid_config/);
  }
});

test('writes require consent; scratch resumes its own copy; workspace writes are separate',async t => {
  const f = await fixture(t);
  for (const mode of ['implement','verify']) assert.equal((await f.ask({mode})).status,'write_consent_required');
  const write = {mode:'implement',allowWrite:true,paths:['输入.txt']};
  const first = await f.ask(write);
  assert.equal(first.status,'ok');
  await fs.writeFile(path.join(first.workspace,'输入.txt'),'edited');
  const second = await f.ask({mode:'verify',allowWrite:true});
  assert.equal(second.workspace,first.workspace);
  assert.equal(second.sessionId,first.sessionId);
  assert.equal(await fs.readFile(path.join(second.workspace,'输入.txt'),'utf8'),'edited');
  assert.equal(await fs.readFile(path.join(f.root,'输入.txt'),'utf8'),'source');
  assert.equal((await f.ask({...write,paths:[]})).status,'scratch_paths_changed');
  const direct = await f.ask({...write,writeTarget:'workspace'});
  assert.equal(direct.status,'ok');
  assert.notEqual(direct.sessionId,first.sessionId);
  assert.equal(direct.workspace,undefined);
  assert.equal(f.calls.at(-1).workspace,await fs.realpath(f.root));
  assert.notEqual((await f.ask()).sessionId,direct.sessionId);
  assert.equal((await f.ask({...write,writeTarget:'workspace',projectDir:undefined})).status,'project_required');
  for (const name of ['.env','AGENTS.md','claude.md','GEMINI.md']) {
    await fs.writeFile(path.join(f.root,name),'data');
    await assert.rejects(inspectPaths(f.root,[name],true),/unsafe_file/);
  }
  await fs.link(path.join(f.root,'输入.txt'),path.join(f.root,'hardlink'));
  await assert.rejects(inspectPaths(f.root,['hardlink'],true),/unsafe_file/);
  await fs.writeFile(path.join(f.root,'large'),Buffer.alloc(8*1024*1024+1));
  await assert.rejects(inspectPaths(f.root,['large'],true),/unsafe_file/);
});

test('conversation bindings, defaults, temporary turns, restart and local session operations',async t => {
  const f = await fixture(t);
  f.runtime.config.defaultModel = 'default-model';
  const first = await f.ask({mode:'analyze',model:'chosen',effort:'high'});
  const next = await f.ask({mode:'review'});
  assert.equal(next.sessionId,first.sessionId);
  assert.equal(next.resumed,true);
  assert.equal(next.turns,2);
  assert.equal(next.effectiveModel,'chosen');
  assert.equal(next.effectiveEffort,'high');
  const temp = await f.ask({ephemeral:true,model:'temporary'});
  assert.notEqual(temp.sessionId,first.sessionId);
  assert.equal((await f.manage({action:'status'})).bindings[0].turns,2);
  await f.manage({action:'set_overrides',model:null,effort:'low'});
  assert.equal((await f.ask()).effectiveModel,'default-model');
  await f.manage({action:'set_overrides',effort:null});
  assert.equal((await f.ask()).effectiveEffort,null);
  const reset = await f.ask({newSession:true});
  assert.notEqual(reset.sessionId,first.sessionId);
  assert.equal(reset.effectiveModel,'default-model');
  assert.equal(reset.turns,1);
  assert.equal((await f.ask({conversationId:'new'})).effectiveModel,'default-model');
  assert.equal((await f.manage({action:'list',conversationId:undefined})).bindings.length,2);
  assert.equal((await f.manage({action:'reset'})).count,1);
  assert.equal((await f.manage({action:'status'})).bindings.length,0);
  const files = await fs.readdir(path.join(f.state,'logs'));
  const saved = [await fs.readFile(path.join(f.state,'bindings.json'),'utf8')];
  for (const file of files) saved.push(await fs.readFile(path.join(f.state,'logs',file),'utf8'));
  assert.doesNotMatch(saved.join(''),/private (prompt|answer) text/);
});

test('Git delta detects commit and dirty entries; direct writes return reviewable status', async t => {
  const f = await fixture(t);
  const git = (...args) => execFileSync('git',['-C',f.root,...args],{windowsHide:true,stdio:'pipe'});
  git('init','-q');
  git('add','输入.txt');
  git('-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','-qm','base');
  assert.equal((await f.ask()).status,'ok');
  await fs.writeFile(path.join(f.root,'新 file.txt'),'x');
  await f.ask();
  assert.match(f.calls.at(-1).prompt,/Git changes since previous turn:.*新 file.txt/);
  await f.ask();
  assert.doesNotMatch(f.calls.at(-1).prompt,/Git changes since/);
  git('add','新 file.txt');
  git('-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','-qm','next');
  await f.ask();
  assert.match(f.calls.at(-1).prompt,/previousHead/);
  await fs.writeFile(path.join(f.root,'新 file.txt'),'changed');
  const write = await f.ask({mode:'verify',allowWrite:true,writeTarget:'workspace'});
  assert.ok(write.gitStatus.some(entry => entry.endsWith('新 file.txt')));
  assert.deepEqual(write.changedFiles,[]);
  await f.ask({paths:['新 file.txt']});
  await fs.writeFile(path.join(f.root,'新 file.txt'),'updated');
  await f.ask();
  assert.match(f.calls.at(-1).prompt,/edited 新 file.txt/);
});

test('running delegation permits snapshot queries and an async waiter',async t => {
  const f = await fixture(t);
  await f.ask();
  let queued;
  await withLock(f.state,randomUUID(),async () => {
    assert.equal((await f.manage({action:'status'})).bindings.length,1);
    assert.equal((await f.manage({action:'list'})).status,'ok');
    queued = delegate(f.request,undefined,{...f.runtime,waitForLock:true});
    await new Promise(resolve => setTimeout(resolve,80));
    assert.equal(f.calls.length,1);
  });
  assert.equal((await queued).status,'ok');
});

test('review evidence works with a Git baseline, text only, and a non-Git project',async t => {
  const f = await fixture(t);
  const opts = {mode:'review',reviewBase:'HEAD',paths:['输入.txt'],reviewContext:'Check the updated wording'};
  assert.equal((await f.ask(opts)).status,'ok');
  assert.match(f.calls.at(-1).prompt,/Baseline diff unavailable/);
  const git = (...args) => execFileSync('git',['-C',f.root,...args],{stdio:'pipe'});
  git('init','-q');
  git('add','输入.txt');
  git('-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','commit','-qm','base');
  await fs.writeFile(path.join(f.root,'输入.txt'),'updated');
  assert.equal((await f.ask(opts)).status,'ok');
  assert.match(f.calls.at(-1).prompt,/-source\n\+updated/);
  assert.match(f.calls.at(-1).prompt,/Check the updated wording/);
  assert.equal((await f.ask({...opts,reviewBase:'--help'})).status,'invalid_review_base');
  assert.equal((await f.ask({projectDir:undefined,mode:'review',reviewContext:'Excerpt only'})).status,'ok');
  assert.match(f.calls.at(-1).prompt,/Excerpt only/);
});

test('dead owner recovery admits exactly one contender; live and legacy locks stay occupied',async t => {
  const f = await fixture(t);
  await fs.mkdir(f.state);
  const lock = path.join(f.state,'active.lock');
  const dead = Number(execFileSync(process.execPath,['-p','process.pid'],{encoding:'utf8'}));
  await fs.writeFile(lock,JSON.stringify({pid:dead}));
  const hold = () => new Promise(resolve => setTimeout(resolve,150));
  const results = await Promise.allSettled([withLock(f.state,randomUUID(),hold),withLock(f.state,randomUUID(),hold)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length,1);
  assert.match(results.find(r => r.status === 'rejected').reason.message,/bridge_busy/);
  await fs.writeFile(lock,JSON.stringify({pid:process.pid}));
  assert.equal((await f.ask()).status,'bridge_busy');
  await fs.unlink(lock);
  await fs.mkdir(lock);
  assert.equal((await f.ask()).status,'bridge_busy');
});

test('exec routing, subscription checks, cache hits, expiry and failed probe retries',async t => {
  const f = await fixture(t);
  const exe = path.join(f.base,'codex.exe');
  await fs.writeFile(exe,'mock');
  let count = 0, auth = 'API key';
  const probe = async (file,args) => {
    count++;
    return {exitCode:0,reason:'',stderr:'',stdout:args[0] === 'login' ? auth :
      '--sandbox --ignore-user-config --ignore-rules --json --output-schema --ephemeral'};
  };
  const check = () => preflight(exe,f.root,Date.now()+5000,undefined,probe);
  await assert.rejects(check(),/chatgpt_login_required/);
  auth = 'Logged in using ChatGPT';
  await check(); await check();
  assert.equal(count,3);
  await fs.utimes(exe,new Date(0),new Date(0));
  await check(); assert.equal(count,5);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  t.mock.timers.tick(60001);
  await check(); assert.equal(count,7);
  for (const strategy of ['auto','exec']) {
    f.runtime.config.adapter = strategy;
    assert.equal((await f.ask()).adapter,'exec');
  }
  assert.equal(createExecAdapter(exe).name,'exec');
  const call = invocation({mode:'verify',sessionId:randomUUID(),input:'x'},f.root,'question');
  assert.ok(call.args.includes('workspace-write'));
  assert.ok(call.args.includes('resume'));
  assert.ok(invocation({mode:'ask',input:'x',ephemeral:true},f.root,'x').args.includes('--ephemeral'));
  assert.equal(parse({stdout:'',stderr:'429',exitCode:1}).status,'quota');
  assert.equal(parse({stdout:'',stderr:'',exitCode:0}).status,'protocol_error');
});

test('discover most recent installed executable when a pinned version disappears',async t => {
  const f = await fixture(t);
  const original = {LOCALAPPDATA:process.env.LOCALAPPDATA,PATH:process.env.PATH,BRIDGE_CODEX_EXE:process.env.BRIDGE_CODEX_EXE};
  t.after(() => {for (const [key,val] of Object.entries(original)) {
    if (val === undefined) delete process.env[key]; else process.env[key] = val;
  }});
  process.env.LOCALAPPDATA = f.base;
  process.env.PATH = f.root;
  delete process.env.BRIDGE_CODEX_EXE;
  const bin = path.join(f.base,'OpenAI','Codex','bin');
  for (const [name,seconds] of [['older',10],['newer',20]]) {
    const dir = path.join(bin,name);
    await fs.mkdir(dir,{recursive:true});
    const file = path.join(dir,'codex.exe');
    await fs.writeFile(file,'mock'); await fs.utimes(file,seconds,seconds);
  }
  assert.equal(await findCodex({codex:path.join(bin,'missing','codex.exe')}),await fs.realpath(path.join(bin,'newer','codex.exe')));
});

test('exec adapter runs a synthetic CLI over stdin and parses the protocol on resume', async t => {
  const f = await fixture(t);
  const shim = path.join(f.base,'offline-codex.cjs');
  const id = randomUUID();
  await fs.writeFile(shim, [
    "const args = process.argv.slice(2);",
    "if (args[0] === 'login') console.log('Logged in using ChatGPT');",
    "else if (args.includes('--help')) console.log('--sandbox --ignore-user-config --ignore-rules --json --output-schema --ephemeral');",
    "else { let input=''; process.stdin.setEncoding('utf8'); process.stdin.on('data',part=>input+=part);",
    "process.stdin.on('end',()=>{",
    "if (!input.includes('private prompt text') || !args.includes('read-only') || !args.includes('--output-schema')) process.exit(2);",
    "const emit = event => console.log(JSON.stringify(event));",
    "emit({type:'thread.started',thread_id:" + JSON.stringify(id) + "});",
    "emit({type:'item.completed',item:{type:'command_execution',exit_code:0,status:'completed'}});",
    "emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({taskStatus:'completed',answer:args.includes('resume')?'resumed':'first',testsRun:[],untested:[]})}});",
    "emit({type:'turn.completed'}); }); }"
  ].join('\n'));
  f.runtime.adapter = createExecAdapter(process.execPath,(exe,args,...rest) => run(exe,[shim,...args],...rest));
  assert.equal((await f.ask()).answer,'first');
  const next = await f.ask();
  assert.equal(next.answer,'resumed');
  assert.equal(next.commands[0].exitCode,0);
  assert.equal(next.sessionId,id);
});

test('Windows exec stops after the first reported sandbox setup failure and preserves the session', {skip:process.platform !== 'win32'}, async t => {
  const f = await fixture(t);
  const shim = path.join(f.base,'offline-sandbox-exec.cjs');
  const id = randomUUID();
  await fs.writeFile(shim, `
    const args = process.argv.slice(2);
    if (args[0] === 'login') console.log('Logged in using ChatGPT');
    else if (args.includes('--help')) console.log('--sandbox --ignore-user-config --ignore-rules --json --output-schema --ephemeral');
    else {
      const output = 'fixture-private-output: ShellExecuteExW failed to launch setup helper: 1223';
      console.log(JSON.stringify({type:'thread.started',thread_id:${JSON.stringify(id)}}));
      if (args.includes('resume')) {
        console.log(JSON.stringify({type:'item.completed',item:{type:'command_execution',exit_code:1,aggregated_output:output,status:'failed'}}));
      } else {
        process.stderr.write(output.slice(0,30));
        setTimeout(() => process.stderr.write(output.slice(30)+'\\n'),20);
      }
      setInterval(() => {},5000);
    }
  `);
  f.runtime.adapter = createExecAdapter(process.execPath,(exe,args,...rest) => run(exe,[shim,...args],...rest));
  const options = {allowWrite:true,writeTarget:'workspace'};
  const first = await f.ask({...options,mode:'implement'});
  assert.equal(first.status,'windows_sandbox_setup_failed');
  assert.equal(first.dispatched,true);
  assert.equal(first.sessionId,id);
  assert.equal(first.turns,0);
  const resumed = await f.ask({...options,mode:'verify'});
  assert.equal(resumed.status,'windows_sandbox_setup_failed');
  assert.equal(resumed.sessionId,id);
  assert.equal(resumed.resumed,true);
  const log = await fs.readFile(path.join(f.state,'logs',resumed.runId+'.json'),'utf8');
  assert.doesNotMatch(log,/fixture-private-output|ShellExecuteExW/);
});

test('real process enforces recursion marker, filters credentials and preserves long UTF-8 input',async t => {
  const f = await fixture(t);
  const env = childEnv('antigravity>codex');
  assert.equal(env.OPENAI_API_KEY,undefined);
  const url = new URL('../src/bridge.ts',import.meta.url).href;
  const guard = await run(process.execPath,['--experimental-strip-types','--input-type=module','-e',
    'import {delegate} from '+JSON.stringify(url)+';console.log((await delegate({})).status)'],'',f.root,env,8000);
  assert.equal(guard.stdout.trim(),'recursive_call');
  const input = '中文 & | " %PATH% '+'很长'.repeat(95000);
  assert.throws(() => validate({input}),/input_too_long/);
  const echoed = await run(process.execPath,['-e','process.stdin.pipe(process.stdout)'],input,f.root,env,6000);
  assert.equal(echoed.stdout,input);
  assert.throws(() => validate({input:'a'.repeat(200001)}),/invalid_input/);
});

test('timeout and abort terminate the child process tree',async t => {
  const f = await fixture(t);
  const code = "const cp=require('child_process'),fs=require('fs');const c=cp.spawn(process.execPath,['-e','setInterval(()=>{},5000)'],{stdio:'inherit'});fs.writeFileSync('pid',String(c.pid));setInterval(()=>{},5000)";
  for (const abort of [false,true]) {
    const controller = new AbortController();
    const timer = abort && setTimeout(() => controller.abort(),1000);
    try {
      const result = await run(process.execPath,['-e',code],'',f.root,childEnv('test'),abort ? 8000 : 1200,controller.signal);
      assert.equal(result.reason,abort ? 'cancelled' : 'timed_out');
      const pid = Number(await fs.readFile(path.join(f.root,'pid'),'utf8'));
      assert.throws(() => process.kill(pid,0),{code:'ESRCH'});
      await fs.unlink(path.join(f.root,'pid'));
    } finally {if (timer) clearTimeout(timer);}
  }
});

test('MCP initialization, tool contracts, valid calls, parameter errors and cancellation', async t => {
  const receipts = await fs.mkdtemp(path.join(os.tmpdir(),'bridge-jobs-'));
  t.after(()=>fs.rm(receipts,{recursive:true,force:true}));
  const input = new PassThrough(), output = new PassThrough();
  const ask = async (r, signal) => {
    if (r.input === 'wait') return new Promise(resolve => signal.addEventListener('abort',() => resolve({status:'cancelled'})));
    return {status:'ok',answer:r.input};
  };
  serve(input,output,ask,async () => ({status:'ok',bindings:[]}),'antigravity',receipts);
  const responses = createInterface({input:output})[Symbol.asyncIterator]();
  const send = (id,method,params) => input.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
  const read = async () => JSON.parse((await responses.next()).value);
  input.write('\n  \r\n');
  send(1,'initialize',{protocolVersion:'2025-03-26'});
  assert.equal((await read()).result.serverInfo.name,'local-codex-bridge');
  send(2,'tools/list',{});
  assert.deepEqual((await read()).result.tools.map(tool => tool.name),['ask_codex','codex_session','codex_job','review_codex','open_dashboard']);
  send(3,'tools/call',{name:'ask_codex',arguments:{requestKey:randomUUID(),input:'ok'}});
  assert.equal(JSON.parse((await read()).result.content[0].text).answer,'ok');
  send(4,'tools/call',{name:'ask_codex',arguments:{requestKey:randomUUID(),input:'x',unexpected:true}});
  assert.equal((await read()).error.code,-32602);
  send(5,'tools/call',{name:'codex_session',arguments:{action:'list'}});
  assert.equal((await read()).result.isError,false);
  for (const forbidden of [{mode:'implement'},{allowWrite:true},{conversationId:'other'},{writeTarget:'workspace'}]) {
    send(9,'tools/call',{name:'review_codex',arguments:{requestKey:randomUUID(),input:'test',...forbidden}});
    assert.equal((await read()).error.code,-32602);
  }
  send(10,'tools/call',{name:'review_codex',arguments:{requestKey:randomUUID(),input:'safe'}});
  assert.equal(JSON.parse((await read()).result.content[0].text).answer,'safe');
  send(6,'tools/call',{name:'ask_codex',arguments:{requestKey:randomUUID(),input:'wait'}});
  send(undefined,'notifications/cancelled',{requestId:6});
  assert.equal(JSON.parse((await read()).result.content[0].text).status,'running');
  input.end(); output.end();
});

test('first-turn blocked does not persist a binding; later blocked keeps an established session', async t => {
  const f = await fixture(t);
  let nextStatus = 'blocked';
  f.runtime.adapter = {
    name: 'exec',
    async execute(request) {
      f.calls.push({request});
      return {status:nextStatus,sessionId:request.sessionId ?? randomUUID(),answer:'',commands:[],testsRun:[],untested:[]};
    }
  };
  const blockedFirst = await f.ask();
  assert.equal(blockedFirst.status,'blocked');
  assert.equal(blockedFirst.turns,0);
  assert.equal((await f.manage({action:'status'})).bindings.length,0);
  nextStatus = 'ok';
  const okFirst = await f.ask();
  assert.equal(okFirst.status,'ok');
  assert.equal(okFirst.resumed,false);
  assert.equal(okFirst.turns,1);
  assert.notEqual(okFirst.sessionId,blockedFirst.sessionId);
  assert.equal((await f.manage({action:'status'})).bindings[0].sessionId,okFirst.sessionId);
  nextStatus = 'blocked';
  const blockedSecond = await f.ask();
  assert.equal(blockedSecond.status,'blocked');
  assert.equal(blockedSecond.resumed,true);
  assert.equal(blockedSecond.sessionId,okFirst.sessionId);
  assert.equal((await f.manage({action:'status'})).bindings[0].sessionId,okFirst.sessionId);
});

test('omitting conversationId with projectDir automatically binds and resumes the project default session', async t => {
  const f = await fixture(t);
  const first = await delegate({projectDir:f.root,mode:'analyze',input:'private prompt text'},undefined,f.runtime);
  assert.equal(first.status,'ok');
  assert.equal(first.conversationId,'__project_default__');
  assert.equal(first.resumed,false);
  const second = await delegate({projectDir:f.root,mode:'review',input:'follow up'},undefined,f.runtime);
  assert.equal(second.status,'ok');
  assert.equal(second.resumed,true);
  assert.equal(second.sessionId,first.sessionId);
  assert.equal(second.turns,2);
  await session({action:'set_overrides',projectDir:f.root,effort:'low'},f.runtime);
  const third = await delegate({projectDir:f.root,input:'third'},undefined,f.runtime);
  assert.equal(third.effectiveEffort,'low');
  assert.equal((await session({action:'status',projectDir:f.root},f.runtime)).bindings[0].turns,3);
  assert.equal((await session({action:'reset',projectDir:f.root},f.runtime)).count,1);
  // Without projectDir and conversationId, calls remain independent
  const a = await delegate({input:'one'},undefined,f.runtime);
  const b = await delegate({input:'two'},undefined,f.runtime);
  assert.equal(b.resumed,false);
  assert.notEqual(a.sessionId,b.sessionId);
});
