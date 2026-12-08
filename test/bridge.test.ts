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
import {bindingKey, withLock} from '../src/state.ts';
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
  const conversationId = randomUUID();
  const request = {projectDir:root,input:'private prompt text',conversationId};
  const ask = (opts = {}) => delegate({...request,...opts},undefined,runtime);
  const manage = opts => session({projectDir:root,conversationId,...opts},runtime);
  return {base,root,state,scratch,conversationId,request,runtime,calls,ask,manage};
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

  // In a Git repository, a late abort after completion must still report changedFiles and save the post-write baseline.
  const git = (args: string[]) => execFileSync('git', args, {cwd: f.root, encoding: 'utf8'});
  git(['init', '-q']);
  git(['add', '.']);
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init']);
  const gitController = new AbortController();
  f.runtime.adapter.execute = async (...args) => {
    await fs.writeFile(path.join(f.root, 'written.txt'), 'done');
    const r = await execute(...args);
    gitController.abort();
    return r;
  };
  const gitLateConv = randomUUID();
  const gitRes = await delegate({...f.request,conversationId:gitLateConv,mode:'implement',writeTarget:'workspace',allowWrite:true},gitController.signal,f.runtime);
  assert.equal(gitRes.status,'ok');
  assert.ok(gitRes.changedFiles?.includes('written.txt'));
  assert.ok(gitRes.gitStatus?.some(entry => entry.includes('written.txt')));
  const savedBinding = (await f.manage({action:'status',conversationId:gitLateConv,scope:'rw-workspace'})).bindings[0];
  assert.ok(savedBinding.lastDirtyFiles?.some(entry => entry.includes('written.txt')));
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
  assert.equal((await f.ask({conversationId:randomUUID()})).effectiveModel,'default-model');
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
  // reviewContext sanitizes host instruction blocks before checking the 6000-codepoint budget, and CRLF input normalizes cleanly.
  const paddedContext = '<user_instructions>' + 'x'.repeat(6500) + '</user_instructions>\nValid excerpt';
  const ctxRes = await f.ask({projectDir:undefined,mode:'review',reviewContext:paddedContext,input:'Line 1\r\nLine 2'});
  assert.equal(ctxRes.status,'ok');
  assert.match(f.calls.at(-1).prompt, /Host request \(13 UTF-16 units\):\nLine 1\nLine 2/);
  assert.equal((await f.ask({projectDir:undefined,mode:'review',reviewContext:'查'.repeat(6001)})).status,'invalid_review_context');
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
  const validConv = randomUUID();
  assert.throws(() => validate({input,conversationId:validConv}),/input_too_long/);
  const echoed = await run(process.execPath,['-e','process.stdin.pipe(process.stdout)'],input,f.root,env,6000);
  assert.equal(echoed.stdout,input);
  assert.throws(() => validate({input:'a'.repeat(200001),conversationId:validConv}),/invalid_input/);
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
  const initRes = await read();
  const pkgVersion = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
  assert.equal(initRes.result.serverInfo.name,'local-codex-bridge');
  assert.equal(initRes.result.serverInfo.version,pkgVersion);
  send(2,'tools/list',{});
  const listedTools = (await read()).result.tools;
  assert.deepEqual(listedTools.map(tool => tool.name),['ask_codex','codex_session','codex_job','review_codex','open_dashboard']);
  for (const name of ['ask_codex','review_codex']) {
    const schema = listedTools.find(tool => tool.name === name).inputSchema;
    assert.ok(schema.required.includes('conversationId'));
    assert.equal(schema.properties.conversationId.format,'uuid');
  }
  const convId = randomUUID();
  send(3,'tools/call',{name:'ask_codex',arguments:{requestKey:randomUUID(),conversationId:convId,input:'ok'}});
  assert.equal(JSON.parse((await read()).result.content[0].text).answer,'ok');
  send(4,'tools/call',{name:'ask_codex',arguments:{requestKey:randomUUID(),conversationId:convId,input:'x',unexpected:true}});
  assert.equal((await read()).error.code,-32602);
  send(5,'tools/call',{name:'codex_session',arguments:{action:'list'}});
  assert.equal((await read()).result.isError,false);
  send(7,'tools/call',{name:'ask_codex',arguments:{requestKey:randomUUID(),input:'missing-conv'}});
  const missingConv = (await read()).error;
  assert.equal(missingConv.code,-32602);
  assert.equal(missingConv.message,'conversation_required');
  assert.match(missingConv.data.hint,/conversationId/);
  send(8,'tools/call',{name:'ask_codex',arguments:{requestKey:randomUUID(),conversationId:'__project_default__',input:'bad-conv'}});
  const badConv = (await read()).error;
  assert.equal(badConv.code,-32602);
  assert.equal(badConv.message,'invalid_conversation');
  for (const forbidden of [{mode:'implement'},{allowWrite:true},{conversationId:'other'},{writeTarget:'workspace'}]) {
    send(9,'tools/call',{name:'review_codex',arguments:{requestKey:randomUUID(),conversationId:convId,input:'test',...forbidden}});
    assert.equal((await read()).error.code,-32602);
  }
  send(11,'tools/call',{name:'review_codex',arguments:{requestKey:randomUUID(),input:'missing-review-conv'}});
  assert.equal((await read()).error.message,'conversation_required');
  send(10,'tools/call',{name:'review_codex',arguments:{requestKey:randomUUID(),conversationId:convId,input:'safe'}});
  assert.equal(JSON.parse((await read()).result.content[0].text).answer,'safe');
  send(12,'tools/call',{name:'review_codex',arguments:{requestKey:randomUUID(),ephemeral:true,input:'temp-review'}});
  assert.equal(JSON.parse((await read()).result.content[0].text).answer,'temp-review');
  send(6,'tools/call',{name:'ask_codex',arguments:{requestKey:randomUUID(),conversationId:convId,input:'wait'}});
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

test('1:1 host-to-child binding isolates conversations, forbids shared defaults and N:1, and permits explicit 1:N', async t => {
  const f = await fixture(t);
  // Missing conversationId without ephemeral is rejected for both project and pure-text calls
  assert.equal((await delegate({projectDir:f.root,mode:'analyze',input:'private prompt text'},undefined,f.runtime)).status,'conversation_required');
  assert.equal((await delegate({input:'text only'},undefined,f.runtime)).status,'conversation_required');
  // Reserved, generic, and placeholder conversationIds are rejected
  for (const bad of ['__project_default__','__project_review__','default','main','chat-1',
      '00000000-0000-0000-0000-000000000000','11111111-1111-1111-1111-111111111111',
      'ffffffff-ffff-ffff-ffff-ffffffffffff','12345678-1234-1234-1234-123456789012',
      '12345678-1234-5678-1234-567812345678','01234567-89ab-cdef-0123-456789abcdef']) {
    assert.equal((await delegate({projectDir:f.root,conversationId:bad,input:'bad'},undefined,f.runtime)).status,'invalid_conversation');
  }
  assert.equal((await session({action:'status',projectDir:f.root},f.runtime)).status,'conversation_required');
  assert.equal((await session({action:'reset',projectDir:f.root},f.runtime)).status,'conversation_required');
  assert.equal((await session({action:'set_overrides',projectDir:f.root,conversationId:'__project_default__',effort:'low'},f.runtime)).status,'invalid_conversation');

  // Distinct host conversations on the same project ALWAYS create separate child sessions (never N:1)
  const convA = randomUUID(), convB = randomUUID();
  const a1 = await delegate({projectDir:f.root,conversationId:convA.toUpperCase(),mode:'analyze',input:'first in A'},undefined,f.runtime);
  assert.equal(a1.status,'ok');
  assert.equal(a1.conversationId,convA);
  assert.equal(a1.resumed,false);
  const b1 = await delegate({projectDir:f.root,conversationId:convB,mode:'analyze',input:'first in B'},undefined,f.runtime);
  assert.equal(b1.status,'ok');
  assert.equal(b1.resumed,false);
  assert.notEqual(b1.sessionId,a1.sessionId);

  // Follow-up in convA resumes a1 (1:1); convB stays isolated
  const a2 = await delegate({projectDir:f.root,conversationId:convA,mode:'review',input:'follow up in A'},undefined,f.runtime);
  assert.equal(a2.status,'ok');
  assert.equal(a2.resumed,true);
  assert.equal(a2.sessionId,a1.sessionId);
  assert.equal(a2.turns,2);
  await session({action:'set_overrides',projectDir:f.root,conversationId:convA.toUpperCase(),effort:'low'},f.runtime);
  const a3 = await delegate({projectDir:f.root,conversationId:convA,input:'third in A'},undefined,f.runtime);
  assert.equal(a3.effectiveEffort,'low');
  assert.equal((await session({action:'status',projectDir:f.root,conversationId:convA},f.runtime)).bindings[0].turns,3);

  // Explicit 1:N within convA: ephemeral leaves binding untouched; newSession starts a fresh child session
  const temp = await delegate({projectDir:f.root,conversationId:convA,ephemeral:true,input:'one-off'},undefined,f.runtime);
  assert.equal(temp.status,'ok');
  assert.equal(temp.resumed,false);
  assert.equal(temp.conversationId,undefined);
  assert.notEqual(temp.sessionId,a1.sessionId);
  assert.equal((await session({action:'status',projectDir:f.root,conversationId:convA},f.runtime)).bindings[0].sessionId,a1.sessionId);
  const aNew = await delegate({projectDir:f.root,conversationId:convA,newSession:true,input:'fresh child in A'},undefined,f.runtime);
  assert.equal(aNew.status,'ok');
  assert.equal(aNew.resumed,false);
  assert.notEqual(aNew.sessionId,a1.sessionId);
  assert.equal((await session({action:'status',projectDir:f.root,conversationId:convA},f.runtime)).bindings[0].sessionId,aNew.sessionId);

  // Ephemeral without conversationId or projectDir creates independent one-off sessions
  const e1 = await delegate({input:'one',ephemeral:true},undefined,f.runtime);
  const e2 = await delegate({input:'two',ephemeral:true},undefined,f.runtime);
  assert.equal(e2.resumed,false);
  assert.notEqual(e1.sessionId,e2.sessionId);

  // Storage-layer anti-N:1 guard: refuse binding a child sessionId already owned by another host conversation
  const convC = randomUUID();
  const origExec = f.runtime.adapter.execute;
  f.runtime.adapter.execute = async () => ({status:'ok',sessionId:b1.sessionId,answer:'hijacked',commands:[],testsRun:[],untested:[]});
  const collision = await delegate({projectDir:f.root,conversationId:convC,input:'collision'},undefined,f.runtime);
  assert.equal(collision.status,'session_mismatch');
  assert.equal((await session({action:'status',projectDir:f.root,conversationId:convC},f.runtime)).bindings.length,0);
  f.runtime.adapter.execute = origExec;

  // Pre-dispatch anti-N:1 guard: tampered bindings sharing a sessionId across conversations fail before dispatch
  const canonicalRoot = await fs.realpath(f.root);
  const tamperedKey = bindingKey('ro', convC, canonicalRoot, 'codex');
  const currentBindings = JSON.parse(await fs.readFile(path.join(f.state,'bindings.json'),'utf8'));
  currentBindings[tamperedKey] = {provider:'codex',conversationId:convC,projectRoot:canonicalRoot,scope:'ro',sessionId:b1.sessionId,turns:1,updatedAt:new Date().toISOString()};
  await fs.writeFile(path.join(f.state,'bindings.json'),JSON.stringify(currentBindings));
  const tamperedRun = await delegate({projectDir:f.root,conversationId:convC,input:'tampered resume'},undefined,f.runtime);
  assert.equal(tamperedRun.status,'session_mismatch');
  assert.equal(tamperedRun.dispatched,false);
  assert.equal((await session({action:'reset',projectDir:f.root,conversationId:convC},f.runtime)).count,1);

  // End-to-end MCP review_codex isolates distinct subagent conversations on the same project (no __project_review__)
  const inp = new PassThrough(), out = new PassThrough();
  serve(inp, out, (req, sig, rt, prov) => delegate(req, sig, {...f.runtime, ...rt}, prov),
    (req, rt, prov) => session(req, {...f.runtime, ...rt}, prov), 'antigravity', f.state, {autoOpenDashboard: 'off'});
  const mcpOut = createInterface({input: out})[Symbol.asyncIterator]();
  const mcpCall = async (id: number, name: string, args: Record<string, unknown>) => {
    inp.write(JSON.stringify({jsonrpc: '2.0', id, method: 'tools/call', params: {name, arguments: args}}) + '\n');
    return JSON.parse((await mcpOut.next()).value);
  };
  const subA = randomUUID(), subB = randomUUID();
  const revA1 = JSON.parse((await mcpCall(1, 'review_codex', {requestKey: randomUUID(), conversationId: subA, projectDir: f.root, input: 'review A1'})).result.content[0].text);
  const revA2 = JSON.parse((await mcpCall(2, 'review_codex', {requestKey: randomUUID(), conversationId: subA, projectDir: f.root, input: 'review A2'})).result.content[0].text);
  const revB1 = JSON.parse((await mcpCall(3, 'review_codex', {requestKey: randomUUID(), conversationId: subB, projectDir: f.root, input: 'review B1'})).result.content[0].text);
  const revAFresh = JSON.parse((await mcpCall(4, 'review_codex', {requestKey: randomUUID(), conversationId: subA, projectDir: f.root, input: 'review A fresh', newSession: true})).result.content[0].text);
  assert.equal(revA1.status, 'ok');
  assert.equal(revA2.resumed, true);
  assert.equal(revA2.sessionId, revA1.sessionId);
  assert.equal(revB1.resumed, false);
  assert.notEqual(revB1.sessionId, revA1.sessionId);
  assert.equal(revAFresh.resumed, false);
  assert.notEqual(revAFresh.sessionId, revA1.sessionId);
  inp.end(); out.end();

  // Legacy __project_default__ entries remain inspectable and resettable by explicit conversationId
  const legacyBindings = JSON.parse(await fs.readFile(path.join(f.state,'bindings.json'),'utf8'));
  const legacyKey = 'legacy-default-key';
  legacyBindings[legacyKey] = {provider:'codex',conversationId:'__project_default__',projectRoot:await fs.realpath(f.root),scope:'ro',sessionId:randomUUID(),turns:1,updatedAt:new Date().toISOString()};
  await fs.writeFile(path.join(f.state,'bindings.json'),JSON.stringify(legacyBindings));
  assert.equal((await session({action:'status',projectDir:f.root,conversationId:'__project_default__'},f.runtime)).bindings.length,1);
  assert.equal((await session({action:'reset',projectDir:f.root,conversationId:'__project_default__'},f.runtime)).count,1);
  assert.equal((await session({action:'reset',projectDir:f.root,conversationId:convA},f.runtime)).count,1);
});

test('Phase 1-2 security, scoped locking, reviewBase deleted/dotdir diffs, authMode, and MCP readOnly/retry', async t => {
  const f = await fixture(t);
  // 1. Sensitive segments rejected even in read-only mode
  await fs.writeFile(path.join(f.root, '.env'), 'SECRET=1');
  await fs.writeFile(path.join(f.root, 'cert.pem'), 'KEY');
  assert.equal((await f.ask({paths: ['.env']})).status, 'unsafe_file');
  assert.equal((await f.ask({paths: ['cert.pem']})).status, 'unsafe_file');

  // 2. reviewBase handles deleted files, newly added files, and non-sensitive dotdirs like .github/
  const git = (...args: string[]) => execFileSync('git', ['-C', f.root, ...args], {windowsHide: true, stdio: 'pipe'});
  git('init', '-q');
  await fs.mkdir(path.join(f.root, '.github'), {recursive: true});
  await fs.writeFile(path.join(f.root, '.github', 'ci.yml'), 'v1\n');
  git('add', '输入.txt', '.github/ci.yml');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
  await fs.unlink(path.join(f.root, '输入.txt'));
  await fs.writeFile(path.join(f.root, '.github', 'ci.yml'), 'v2\n');
  await fs.writeFile(path.join(f.root, 'added.ts'), 'export const a = 1;\n');
  const rev = await f.ask({mode: 'review', reviewBase: 'HEAD', paths: ['输入.txt', '.github/ci.yml', 'added.ts']});
  assert.equal(rev.status, 'ok');
  const revPrompt = f.calls.at(-1).prompt;
  assert.match(revPrompt, /\(deleted\)\n@@ -1 \+1 @@\n-source/);
  assert.match(revPrompt, /\(added\)\n@@ -1 \+1 @@\n\+export const a = 1;/);
  assert.match(revPrompt, /-v1\n\+v2/);

  // 3. Pipe-backed stale active.lock recovers even if PID is currently alive (Windows PID reuse immunity)
  await fs.writeFile(path.join(f.state, 'active.lock'), JSON.stringify({pid: process.pid, runId: 'crashed', pipe: true}));
  await withLock(f.state, randomUUID(), async () => {});

  // 4. Scoped locks allow distinct projects to run concurrently and allow session(reset) during active run
  const root2 = path.join(f.base, 'project2');
  await fs.mkdir(root2);
  let releaseFirst!: () => void;
  const firstStarted = new Promise<void>(resolve => {
    const orig = f.runtime.adapter.execute;
    f.runtime.adapter.execute = async (req, ws, p) => {
      if (req.input === 'hold-p1') {
        resolve();
        await new Promise<void>(r => { releaseFirst = r; });
      }
      return orig(req, ws, p);
    };
  });
  const p1Conv = randomUUID(), p2Conv = randomUUID();
  const p1 = delegate({projectDir: f.root, conversationId: p1Conv, input: 'hold-p1'}, undefined, f.runtime);
  await firstStarted;
  const p2 = await delegate({projectDir: root2, conversationId: p2Conv, input: 'parallel-p2'}, undefined, f.runtime);
  assert.equal(p2.status, 'ok');
  assert.equal((await session({action: 'reset', projectDir: root2, conversationId: p2Conv}, f.runtime)).status, 'ok');
  releaseFirst();
  assert.equal((await p1).status, 'ok');

  // 5. codexAuthMode='any' accepts official API key login without passing OPENAI_API_KEY env
  const exe = path.join(f.base, 'codex-any.exe');
  await fs.writeFile(exe, 'mock');
  const apiProbe = async (_file: string, args: string[]) => ({
    exitCode: 0, reason: '', stderr: '',
    stdout: args[0] === 'login' ? 'Logged in using an API key\n' : '--sandbox --ignore-user-config --ignore-rules --json --output-schema --ephemeral'
  });
  await assert.rejects(preflight(exe, f.root, Date.now() + 5000, undefined, apiProbe, 'chatgpt'), /chatgpt_login_required/);
  await preflight(exe, f.root, Date.now() + 5000, undefined, apiProbe, 'any');

  // 6. MCP --read-only rejects writes; review_codex accepts model/effort/newSession; dispatched:false allows key retry
  const inp = new PassThrough(), out = new PassThrough();
  const seenCalls: any[] = [];
  let attempt = 0;
  serve(inp, out, async req => {
    seenCalls.push(req);
    attempt++;
    if (req.input === 'retry-pre-dispatch' && attempt === 1) return {status: 'bridge_busy', dispatched: false};
    return {status: 'ok', dispatched: true, answer: 'done'};
  }, async () => ({status: 'ok'}), 'antigravity', path.join(f.base, 'ro-receipts'), {readOnly: true, autoOpenDashboard: 'off'});
  const responses = createInterface({input: out})[Symbol.asyncIterator]();
  const rpc = async (id: number, method: string, params: unknown) => {
    inp.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n');
    return JSON.parse((await responses.next()).value);
  };
  const roConv = randomUUID();
  assert.equal((await rpc(1, 'tools/call', {name: 'ask_codex', arguments: {requestKey: randomUUID(), conversationId: roConv, input: 'w', mode: 'implement', allowWrite: true}})).error.code, -32602);
  const rk = randomUUID();
  const firstTry = JSON.parse((await rpc(2, 'tools/call', {name: 'review_codex', arguments: {requestKey: rk, conversationId: roConv, input: 'retry-pre-dispatch', model: 'gpt-6.2-sol', effort: 'xhigh', newSession: true}})).result.content[0].text);
  assert.equal(firstTry.status, 'bridge_busy');
  const secondTry = JSON.parse((await rpc(3, 'tools/call', {name: 'review_codex', arguments: {requestKey: rk, conversationId: roConv, input: 'retry-pre-dispatch', model: 'gpt-6.2-sol', effort: 'xhigh', newSession: true}})).result.content[0].text);
  assert.equal(secondTry.status, 'ok');
  assert.equal(seenCalls.at(-1).model, 'gpt-6.2-sol');
  assert.equal(seenCalls.at(-1).effort, 'xhigh');
  assert.equal(seenCalls.at(-1).newSession, true);
  assert.equal(seenCalls.at(-1).conversationId, roConv);
  inp.end(); out.end();

  // 7. outcome.json satisfies OpenAI Strict Structured Outputs invariants (all properties required; nullable summary)
  const outcomeSchema = JSON.parse(await fs.readFile(new URL('../src/adapters/outcome.json', import.meta.url), 'utf8'));
  assert.equal(outcomeSchema.additionalProperties, false);
  assert.deepEqual([...outcomeSchema.required].sort(), Object.keys(outcomeSchema.properties).sort());
  assert.deepEqual(outcomeSchema.properties.summary.type, ['string', 'null']);
});
