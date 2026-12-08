import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import * as fs from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {AppServerAdapter} from '../src/adapters/codex-app-server.ts';
import {AppTransport} from '../src/adapters/app-transport.ts';
import {selectAdapter} from '../src/adapters/select.ts';
import {delegate,session} from '../src/bridge.ts';
import {configureAppServerHome, loadConfig, saveConfig} from '../src/config.ts';
import {authenticateAppServerHome} from '../src/app-server-setup.ts';

async function setup(t,write = false,readiness = 'ready') {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(),'app-server-test-'));
  const transports = [];
  const script = fileURLToPath(new URL('./fixtures/app-server.cjs',import.meta.url));
  const app = new AppServerAdapter(process.execPath,write,{
    home:cwd,idleMs:250,
    probe:async () => ({exitCode:0,reason:'',stdout:'--stdio',stderr:''}),
    connect:(exe,args,dir,env) => {
      assert.equal(env.OPENAI_API_KEY,undefined);
      assert.ok(args.includes('--stdio'));
      assert.ok(args.includes('agents.enabled=false'));
      assert.ok(args.includes('skills.include_instructions=false'));
      const client = new AppTransport(exe,[script,readiness],dir,env);
      transports.push(client);
      return client;
    }
  });
  t.after(async () => {await app.close(); await fs.rm(cwd,{recursive:true,force:true});});
  const deadline = () => Date.now()+8000;
  const conversationId = randomUUID();
  const runtime = {config:{adapter:'app-server'},state:path.join(cwd,'state'),adapter:app};
  const ask = (options = {},signal?) => delegate({mode:'analyze',input:'read',conversationId,projectDir:cwd,...options},signal,runtime);
  return {cwd,app,ask,conversationId,runtime,transports,deadline};
}

test('app-server setup saves an external home only after ChatGPT login',async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(),'bridge-app-server-setup-'));
  t.after(() => fs.rm(base,{recursive:true,force:true}));
  const repo = path.join(base,'repo'), home = path.join(base,'app-home');
  const configFile = path.join(repo,'config.local.json');
  await fs.mkdir(repo);
  const initial = {adapter:'exec',defaultEffort:'low'} as const;
  await saveConfig(initial,configFile);
  await assert.rejects(configureAppServerHome(repo,home,async () => {throw Error('chatgpt_login_required');},configFile),
    /chatgpt_login_required/);
  assert.deepEqual(await loadConfig(configFile),initial);

  const login = async (dir: string) => {
    assert.equal(dir,await fs.realpath(home));
    assert.deepEqual(await fs.readdir(dir),[]);
  };
  const configured = await configureAppServerHome(repo,home,login,configFile);
  assert.deepEqual(configured,{...initial,adapter:'auto',appServerHome:await fs.realpath(home)});
  assert.deepEqual(await configureAppServerHome(repo,path.join(base,'unused'),login,configFile),configured);

  const trust = '[projects.'+JSON.stringify(repo)+']\ntrust_level = "trusted"\n\n[windows]\nsandbox = "elevated"\n';
  const toml = path.join(home,'config.toml');
  await fs.writeFile(toml,trust);
  assert.deepEqual(await configureAppServerHome(repo,home,async dir => {
    assert.equal(dir,await fs.realpath(home));
  },configFile),configured);

  await fs.writeFile(toml,'[windows]\nsandbox = "none"\n');
  const unexpectedLogin = async () => assert.fail('invalid home passed to login');
  await assert.rejects(configureAppServerHome(repo,home,unexpectedLogin,configFile),/app_server_isolation_unavailable/);
  await fs.writeFile(toml,trust+'[mcp_servers.fixture]\ncommand = "fixture"\n');
  await assert.rejects(configureAppServerHome(repo,home,unexpectedLogin,configFile),/app_server_isolation_unavailable/);
  await saveConfig({...configured,appServerHome:repo},configFile);
  await assert.rejects(configureAppServerHome(repo,home,unexpectedLogin,configFile),/invalid_app_server_home/);
});

test('app-server home setup honors the configured login mode and platform',async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(),'app-home-auth-'));
  t.after(() => fs.rm(home,{recursive:true,force:true}));
  const codex = path.join(home,'codex.exe');
  await fs.writeFile(codex,'mock');
  const calls: string[][] = [];
  let loginExit = 1;
  let auth = 'Logged in using an API key';
  const options = {
    platform:'linux' as const,
    invoke:async (_exe, args, _input, cwd, env) => {
      assert.equal(cwd,home);
      assert.equal(env.CODEX_HOME,home);
      calls.push(args);
      if (args[1] === 'status') return {exitCode:0,stdout:auth,stderr:'',reason:''};
      if (loginExit === 0) auth = 'Logged in using ChatGPT';
      return {exitCode:loginExit,stdout:'',stderr:'',reason:''};
    },
    connect:() => assert.fail('sandbox setup is Windows-only')
  };
  await authenticateAppServerHome(home,{codex,codexAuthMode:'any'},options);
  assert.deepEqual(calls.splice(0),[['login','status']]);
  await assert.rejects(authenticateAppServerHome(home,{codex},options),{message:'chatgpt_login_required'});
  assert.deepEqual(calls.splice(0),[['login','status'],['login']]);
  loginExit = 0;
  await authenticateAppServerHome(home,{codex,codexAuthMode:'chatgpt'},options);
  assert.deepEqual(calls,[['login','status'],['login'],['login','status']]);
});

test('Windows app-server home setup checks readiness, waits for completion and closes its transport',async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(),'app-home-sandbox-'));
  t.after(() => fs.rm(home,{recursive:true,force:true}));
  const codex = path.join(home,'codex.exe');
  await fs.writeFile(codex,'mock');
  const script = fileURLToPath(new URL('./fixtures/app-server.cjs',import.meta.url));
  const cases = [
    {status:'ready'},
    {status:'notConfigured'},
    {status:'updateRequired'},
    {status:'notConfigured',result:'refused',error:'windows_sandbox_setup_failed'},
    {status:'notConfigured',result:'failed',error:'windows_sandbox_setup_failed'},
    {status:'notConfigured',result:'wait',error:'windows_sandbox_setup_failed'},
    {status:'notConfigured',result:'still-unready',error:'windows_sandbox_readiness_unavailable'},
    {status:'unrecognized',error:'windows_sandbox_readiness_unavailable'}
  ];
  for (const {status,result,error} of cases) {
    await t.test(status + (result ? '/' + result : ''),async () => {
      const controller = new AbortController();
      const setupHomes: string[] = [];
      const requests: string[] = [];
      const needsSetup = status === 'notConfigured' || status === 'updateRequired';
      const stdio = status !== 'updateRequired';
      let client: AppTransport | undefined;
      const auth = authenticateAppServerHome(home,{codex,codexAuthMode:'any'},{
        platform:'win32',signal:controller.signal,
        invoke:async (_exe,args) => {
          if (args[0] === 'login') assert.deepEqual(args,['login','status']);
          else assert.deepEqual(args,['app-server','--help']);
          return {exitCode:0,reason:'',stderr:'',stdout:args[0] === 'login' ? 'Logged in using an API key' : stdio ? '--stdio' : 'stdio://'};
        },
        onSandboxSetup:dir => setupHomes.push(dir),
        connect:(_exe,args,cwd,env) => {
          assert.deepEqual(args.slice(0,stdio ? 2 : 3),stdio ? ['app-server','--stdio'] : ['app-server','--listen','stdio://']);
          assert.ok(args.includes('windows.sandbox="elevated"'));
          assert.ok(args.includes('agents.enabled=false'));
          assert.equal(env.CODEX_HOME,home);
          assert.equal(cwd,home);
          client = new AppTransport(process.execPath,[script,status,result ?? ''],cwd,env);
          const peer = client.child;
          const exited = new Promise<void>(resolve => peer.once('close',() => resolve()));
          const close = client.close.bind(client);
          client.close = async () => {
            peer.stdin.end();
            await exited;
            await close();
          };
          const request = client.request.bind(client);
          client.request = async (method,params) => {
            requests.push(method);
            const response = await request(method,params);
            if (method === 'windowsSandbox/setupStart' && result === 'wait') controller.abort();
            return response;
          };
          return client;
        }
      });
      if (error) await assert.rejects(auth,{message:error});
      else await auth;
      assert.deepEqual(setupHomes,needsSetup ? [home] : []);
      assert.deepEqual(requests,['initialize','windowsSandbox/readiness',
        ...(needsSetup ? ['windowsSandbox/setupStart'] : []),
        ...(needsSetup && (!result || result === 'still-unready') ? ['windowsSandbox/readiness'] : [])]);
      assert.equal(client?.dead,true);
    });
  }
});

test('app-server fork and token events preserve the main thread; reuse, idle expiry, restart',async t => {
  const f = await setup(t);
  const first = await f.ask();
  assert.equal(first.status,'ok');
  assert.equal(first.tokenUsage.last.totalTokens,17);
  await fs.writeFile(path.join(f.cwd,'config.toml'),'[projects.'+JSON.stringify(f.cwd)+']\ntrust_level = "trusted"\n');
  const resume = await f.ask();
  assert.equal(resume.sessionId,first.sessionId);
  const fork = await f.ask({mode:'review',fork:true});
  assert.equal(fork.forkedFrom,first.sessionId);
  assert.notEqual(fork.sessionId,first.sessionId);
  const state = await session({action:'status',conversationId:f.conversationId,projectDir:f.cwd},f.runtime);
  assert.equal(state.bindings[0].sessionId,first.sessionId);
  assert.equal(state.bindings[0].turns,2);
  assert.equal(f.transports.length,1);
  await new Promise(resolve => setTimeout(resolve,450));
  assert.ok(f.transports[0].dead);
  const after = await f.ask();
  assert.equal(after.sessionId,first.sessionId);
  assert.equal(f.transports.length,2);
});

test('submitted timeout preserves binding and resumes the same thread',async t => {
  const f = await setup(t);
  const held = f.ask({input:'wait-for-abort',timeoutMs:1500});
  const first = await held;
  assert.equal(first.status,'timed_out');
  assert.ok(first.sessionId);
  const log = JSON.parse(await fs.readFile(path.join(f.runtime.state,'logs',first.runId+'.json'),'utf8'));
  assert.equal(log.dispatched,true);
  assert.equal(log.usage.totalTokens,17);
  assert.ok(log.executionMs > 0);
  assert.equal((await f.ask()).sessionId,first.sessionId);
});

test('app-server soft limit and abort, no replay after a disconnected submitted turn',async t => {
  const f = await setup(t);
  const within = await f.ask({input:'one-command',maxCommands:1});
  assert.equal(within.status,'ok');
  assert.equal(within.commands.length,1);
  assert.equal((await f.ask({input:'two-commands',maxCommands:1})).status,'command_limit');
  const controller = new AbortController();
  const cancelled = f.ask({input:'wait-for-abort'},controller.signal);
  setTimeout(() => controller.abort(),120);
  assert.equal((await cancelled).status,'cancelled');
  assert.equal((await f.ask({input:'disconnect-now'})).status,'app_server_disconnected');
  assert.equal((await f.ask()).status,'ok');
});

test('auto falls back only before submission; explicit adapter and app-only features report isolation failure',async t => {
  const f = await setup(t);
  const exec = {name:'exec',prepare:async () => {},execute:async () => {throw Error('unexpected_call');}};
  const choose = (adapter,required = false) => selectAdapter({adapter},process.execPath,false,f.cwd,f.deadline(),undefined,required,{app:f.app,exec});
  assert.equal((await choose('auto')).adapter,f.app);
  await fs.writeFile(path.join(f.cwd,'config.toml'),'# test fixture');
  const fallback = await choose('auto');
  assert.equal(fallback.adapter,exec);
  assert.equal(fallback.fallbackReason,'app_server_isolation_unavailable');
  await assert.rejects(choose('app-server'),/app_server_isolation_unavailable/);
  await assert.rejects(choose('auto',true),/app_server_isolation_unavailable/);
  await assert.rejects(choose('exec',true),/app_server_required/);
  assert.equal((await choose('exec')).adapter,exec);
  const blankHome = new AppServerAdapter(process.execPath,false,{home:'',probe:async (_exe,_args,_input,_cwd,env) => {
    assert.equal(env.CODEX_HOME,path.join(os.homedir(),'.codex'));
    return {exitCode:0,reason:'',stdout:'',stderr:''};
  }});
  await assert.rejects(blankHome.prepare(f.cwd,f.deadline()),/unsupported_app_server/);
});

test('app-server workspace writes require explicit consent and a workspace sandbox', async t => {
  const f = await setup(t,true);
  assert.equal((await f.ask({mode:'implement',writeTarget:'workspace'})).status,'write_consent_required');
  assert.equal((await f.ask({mode:'implement',allowWrite:true,writeTarget:'workspace'})).status,'ok');
});

test('Windows app-server stops before dispatch when sandbox setup is required', {skip:process.platform !== 'win32'}, async t => {
  const f = await setup(t,true,'updateRequired');
  const exec = {name:'exec',prepare:async () => assert.fail('sandbox setup failure triggered exec fallback'),
    execute:async () => assert.fail('sandbox setup failure dispatched')};
  const runtime = {...f.runtime,adapter:undefined,config:{adapter:'auto'},adapters:{app:f.app,exec}};
  const result = await delegate({input:'write',conversationId:f.conversationId,projectDir:f.cwd,mode:'implement',allowWrite:true,writeTarget:'workspace'},undefined,runtime);
  assert.equal(result.status,'windows_sandbox_setup_required');
  assert.equal(result.dispatched,false);
  assert.equal(result.sessionId,undefined);
});

test('Windows app-server stops after the first reported sandbox setup failure and preserves the session', {skip:process.platform !== 'win32'}, async t => {
  const f = await setup(t,true);
  const options = {mode:'implement',allowWrite:true,writeTarget:'workspace'};
  const first = await f.ask({...options,input:'sandbox-helper-raw'});
  assert.equal(first.status,'windows_sandbox_setup_failed');
  assert.equal(first.dispatched,true);
  assert.equal(first.turns,0);
  assert.ok(f.transports[0].dead);
  const log = await fs.readFile(path.join(f.runtime.state,'logs',first.runId+'.json'),'utf8');
  assert.doesNotMatch(log,/fixture-private-output|ShellExecuteExW/);
  const resumed = await f.ask({...options,input:'sandbox-helper-command'});
  assert.equal(resumed.status,'windows_sandbox_setup_failed');
  assert.equal(resumed.sessionId,first.sessionId);
  assert.equal(resumed.resumed,true);
  assert.ok(f.transports[1].dead);
  assert.equal((await f.ask(options)).sessionId,first.sessionId);
});

test('delegate auto routing never replays a submitted turn and can recover a pre-turn disconnect',async t => {
  const f = await setup(t);
  let executions = 0;
  const exec = {name:'exec', execute:async () => {
    executions++;
    return {status:'ok',sessionId:'12345678-1234-1234-1234-123456789abc'};
  }};
  const runtime = {...f.runtime,adapter:undefined,config:{adapter:'auto'},adapters:{app:f.app,exec}};
  const req = {input:'disconnect-now',conversationId:f.conversationId,projectDir:f.cwd};
  const lost = await delegate(req,undefined,runtime);
  assert.equal(lost.status,'app_server_disconnected');
  assert.equal(executions,0);
  const unavailable = {...runtime,adapters:{exec,app:{name:'app-server',execute:async () => {throw Error('app_server_disconnected');}}}};
  const recovered = await delegate(req,undefined,unavailable);
  assert.equal(recovered.adapter,'exec');
  assert.equal(recovered.fallbackReason,'app_server_disconnected');
  assert.equal(executions,1);
});

test('auto resumes a Codex binding only through an adapter in its original store',async t => {
  const f = await setup(t);
  const id = '12345678-1234-1234-1234-123456789abc';
  let execCalls = 0;
  const exec = {name:'exec',execute:async request => {
    execCalls++;
    return {status:'ok',sessionId:request.sessionId ?? id};
  }};
  const unavailable = {name:'app-server',prepare:async () => {throw Error('app_server_isolation_unavailable');},
    execute:async () => assert.fail('unavailable server dispatched')};
  const request = {input:'read',conversationId:f.conversationId,projectDir:f.cwd};
  const runtime = {state:f.runtime.state,adapters:{app:unavailable,exec}};
  const first = await delegate(request,undefined,{...runtime,config:{adapter:'exec'}});
  assert.equal(first.sessionId,id);
  const config = {adapter:'auto',appServerHome:f.cwd};
  const resumed = await delegate(request,undefined,{...runtime,config});
  assert.equal(resumed.adapter,'exec');
  assert.equal(resumed.sessionId,id);
  assert.equal(resumed.resumed,true);

  const independent = {...request,conversationId:randomUUID()};
  const appRuntime = {...runtime,config,adapters:{app:f.app,exec}};
  const separate = await delegate(independent,undefined,appRuntime);
  assert.equal(separate.adapter,'app-server');
  assert.notEqual(separate.sessionId,id);
  const continued = await delegate(independent,undefined,appRuntime);
  assert.equal(continued.sessionId,separate.sessionId);
  const blocked = await delegate(independent,undefined,{...runtime,config});
  assert.equal(blocked.status,'app_server_isolation_unavailable');
  assert.equal(blocked.dispatched,false);
  assert.equal(execCalls,2);
  assert.equal((await session({action:'status',projectDir:f.cwd,conversationId:independent.conversationId},appRuntime))
    .bindings[0].sessionId,separate.sessionId);
});

test('CLI project trust entries preserve workspace binding while executable layers still block',async t => {
  const f = await setup(t,true);
  const exec = {name:'exec',execute:async () => assert.fail('app-server binding moved to exec')};
  const config = {adapter:'auto',appServerHome:f.cwd};
  const runtime = {...f.runtime,adapter:undefined,config,adapters:{app:f.app,exec}};
  const request = {input:'write',conversationId:f.conversationId,projectDir:f.cwd,mode:'implement',allowWrite:true,writeTarget:'workspace'};
  const first = await delegate(request,undefined,runtime);
  assert.equal(first.status,'ok');
  assert.equal(first.conversationId,f.conversationId);
  const configFile = path.join(f.cwd,'config.toml');
  for (const empty of ['', '\uFEFF  \r\n']) {
    await fs.writeFile(configFile, empty);
    await f.app.close();
    const okEmpty = await delegate(request,undefined,runtime);
    assert.equal(okEmpty.status,'ok');
    assert.equal(okEmpty.adapter,'app-server');
  }
  const trust = "[projects.'"+f.cwd.replace(/\\/g,'\\\\')+"']\r\ntrust_level = \"trusted\"\r\n\r\n"+
    '[projects.'+JSON.stringify(path.join(f.cwd,'other'))+']\r\ntrust_level = "untrusted"\r\n\r\n[windows]\r\nsandbox = "elevated"\r\n';
  await fs.writeFile(configFile,'\uFEFF'+trust);
  await f.app.close();
  const resumed = await delegate(request,undefined,runtime);
  assert.equal(resumed.status,'ok');
  assert.equal(resumed.adapter,'app-server');
  assert.equal(resumed.resumed,true);
  assert.equal(resumed.sessionId,first.sessionId);

  await fs.writeFile(configFile,"[windows]\nsandbox = 'unelevated'\n");
  await f.app.close();
  const unelevated = await delegate(request,undefined,runtime);
  assert.equal(unelevated.status,'ok');
  assert.equal(unelevated.adapter,'app-server');
  assert.equal(unelevated.sessionId,first.sessionId);

  for (const toml of [trust+'[mcp_servers.fixture]\ncommand = "fixture"\n',
    trust+'other = true\n','[projects."relative"]\ntrust_level = "trusted"\n',
    '[windows]\nsandbox = "none"\n','[windows]\nother = true\n']) {
    await fs.writeFile(configFile,toml);
    const blocked = await delegate(request,undefined,runtime);
    assert.equal(blocked.status,'app_server_isolation_unavailable');
    assert.equal(blocked.dispatched,false);
  }
  await fs.writeFile(configFile,trust);
  for (const layer of ['hooks.json','.codex/config.toml','.agents/rules']) {
    const file = path.join(f.cwd,layer);
    await fs.mkdir(path.dirname(file),{recursive:true});
    await fs.writeFile(file,'# fixture');
    const blocked = await delegate(request,undefined,runtime);
    assert.equal(blocked.status,'app_server_isolation_unavailable');
    assert.equal(blocked.dispatched,false);
    await fs.unlink(file);
  }
  const binding = await session({action:'status',conversationId:f.conversationId,projectDir:f.cwd,scope:'rw-workspace'},runtime);
  assert.equal(binding.bindings[0].sessionId,first.sessionId);
});
