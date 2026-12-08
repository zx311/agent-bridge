import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import * as fs from 'node:fs/promises';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import {acceptsReader,createAgyAdapter,parseAgy,policy} from '../src/adapters/agy.ts';
import {AgyAcpAdapter, AcpTransport} from '../src/adapters/agy-acp.ts';
import {selectAgyAdapter} from '../src/adapters/select.ts';
import {fileURLToPath} from 'node:url';
import {AGY_REQUIRED_FLAGS,clearCompatCache} from '../src/compat.ts';
import {delegate,session,validateAgy} from '../src/bridge.ts';
import {findAgy} from '../src/config.ts';
import {childEnv,run} from '../src/runner.ts';
import {serve} from '../antigravity-mcp.ts';
import {decide} from '../src/adapters/agy-guard.mjs';

const reader = 'local-bridge-project-reader-v4';
const codexContext = '# AGENTS.md instructions for C:/fixture\r\n\r\n<INSTRUCTIONS>\r\nSYNTHETIC DESKTOP RULE can quote </INSTRUCTIONS> inline.\r\n\r\nSYNTHETIC DESKTOP SKILL\r\n</INSTRUCTIONS>';
const body = {taskStatus:'completed',answer:'SYNTHETIC ANSWER',testsRun:[],untested:[]};
const stream = (result,stderr='') => ({stdout:JSON.stringify({event:'result',result}),stderr,exitCode:0,reason:''});
const envelope = () => ({conversation_id:randomUUID(),status:'SUCCESS',response:JSON.stringify(body),structured_output:body});

test('agy protocol preserves structured outcome and treats denials and empty replies as incomplete',() => {
  const good = envelope();
  assert.equal(parseAgy(stream(good)).answer,body.answer);
  assert.equal(parseAgy(stream({...good,structured_output:{...body,summary:'Short handoff'}})).answer,'Short handoff');
  assert.equal(parseAgy(stream({...good,structured_output:undefined,response:good.response+'\n'+good.response})).answer,body.answer);
  const other = {...body,taskStatus:'blocked',answer:'Different final response {with braces}'};
  assert.equal(parseAgy(stream({...good,structured_output:undefined,response:'```json\n'+good.response+'\n```\n'+JSON.stringify(other)})).status,'partial');
  assert.equal(parseAgy(stream(good),randomUUID()).status,'session_mismatch');
  assert.equal(parseAgy(stream({...good,denied_actions:['redacted']})).status,'partial');
  assert.equal(parseAgy(stream({...good,response:'',denied_actions:['redacted']})).status,'blocked');
  assert.equal(parseAgy(stream({...good,response:''})).status,'empty_response');
  assert.equal(parseAgy(stream({...good,response:undefined})).answer,body.answer);
  const emptyAnswer = parseAgy(stream({...good,structured_output:{...body,answer:'   '}}));
  assert.equal(emptyAnswer.status,'empty_response');
  assert.equal(emptyAnswer.sessionId,good.conversation_id);
  assert.equal(parseAgy(stream({...good,structured_output:{taskStatus:'completed'}})).status,'protocol_error');
  assert.equal(parseAgy(stream(good,'tool soft-denied in print mode')).status,'partial');
  assert.equal(parseAgy({...stream(good),reason:'cancelled'}).status,'cancelled');
  const timedOutId = randomUUID();
  assert.deepEqual(
    parseAgy({stdout:JSON.stringify({event:'init',conversation_id:timedOutId})+'\n{"truncated',stderr:'',exitCode:null,reason:'timed_out'}),
    {status:'timed_out',sessionId:timedOutId}
  );
});

test('runner releases stdin only after a complete accepted init; never on identity/policy mismatch',async () => {
  const cwd = process.cwd(), id = randomUUID();
  const init = {event:'init',conversation_id:id,init:{agent:reader,cwd,permission_mode:'request-review',tools:Array(60).fill('registered')}};
  const check = line => acceptsReader(line,cwd,id);
  const program = 'const line=process.argv[1];process.stdout.write(line.slice(0,8));setTimeout(()=>console.log(line.slice(8)),40);process.stdin.on("data",s=>console.log("RECEIVED="+s));';
  const call = value => run(process.execPath,['-e',program,JSON.stringify(value)],'payload',cwd,childEnv('codex>antigravity'),5000,undefined,check);
  assert.match((await call(init)).stdout,/RECEIVED=payload/);
  for (const bad of [{...init,conversation_id:randomUUID()},{...init,init:{...init.init,permission_mode:'always-proceed'}},
    {...init,init:{...init.init,agent:'other'}}]) {
    const result = await call(bad);
    assert.equal(result.reason,'agy_policy_unconfirmed');
    assert.doesNotMatch(result.stdout,/RECEIVED/);
  }
});

test('reverse delegate uses a read-only profile, isolated bindings, scoped overrides, and metadata-only logs',async t => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(),'agy-offline-'));
  t.after(() => fs.rm(state,{recursive:true,force:true}));
  const project = path.join(state,'project');
  await fs.mkdir(project);
  await fs.writeFile(path.join(project,'x'),'data');
  const projectDoc = path.join(project,'AGENTS.md');
  await fs.writeFile(projectDoc,'PROJECT RULE SECRET BODY');
  await fs.writeFile(path.join(state,'shared-instructions.md'),'SHARED PREF LINE');
  const prompts: string[] = [];
  const adapter = createAgyAdapter('test-agy',state,async (exe,args,input,cwd,env,timeout,signal,check) => {
    if (args[0] === '--version') return {stdout:'1.5.21\n',stderr:'',exitCode:0,reason:''};
    if (args[0] === '--help') return {stdout:AGY_REQUIRED_FLAGS.join(' '),stderr:'',exitCode:0,reason:''};
    const id = args.includes('--conversation') ? args[args.indexOf('--conversation')+1] : randomUUID();
    assert.equal(env.AGENT_BRIDGE_CHAIN,'codex>antigravity');
    assert.equal(env.GOOGLE_API_KEY,undefined);
    assert.equal(check(JSON.stringify({event:'init',conversation_id:id,init:{cwd,agent:reader,permission_mode:'request-review',tools:[]}})),true);
    assert.notEqual(cwd,project);
    const settings = JSON.parse(args[args.indexOf('--settings')+1]);
    assert.equal(settings.useG1Credits,false);
    assert.equal(settings.allowNonWorkspaceAccess,false);
    assert.ok(settings.permissions.deny.includes('mcp(*)'));
    assert.ok(settings.permissions.deny.includes('write_file(*)'));
    assert.ok(settings.permissions.deny.includes('command(*)'));
    assert.deepEqual(settings.permissions.allow,['read_file('+(await fs.realpath(project)).replaceAll('\\','/')+')']);
    assert.ok(env.TEMP.startsWith(cwd));
    const agentFile = path.join(cwd,'.agents','agents',reader+'.md');
    const agentText = await fs.readFile(agentFile,'utf8');
    assert.match(agentText,/tools: \[view_file, list_dir, finish\]/);
    // Exercise an existing installation on the next (resumed) turn, including upgraded guard/node paths in hooks.json.
    if (!prompts.length) {
      await fs.writeFile(agentFile,agentText.replace(', finish]',']'));
      const hooksFile = path.join(cwd,'.agents','hooks.json');
      const currentHooks = JSON.parse(await fs.readFile(hooksFile,'utf8'));
      const oldCmd = currentHooks.bridge.PreToolUse[0].hooks[0].command.replace(/^"[^"]+" "[^"]+"/, '"C:\\\\OldNode\\\\node.exe" "C:\\\\OldInstall\\\\versions\\\\0.1.0\\\\src\\\\adapters\\\\agy-guard.mjs"');
      currentHooks.bridge.PreToolUse[0].hooks[0].command = oldCmd;
      await fs.writeFile(hooksFile,JSON.stringify(currentHooks));
    }
    const prompt = JSON.parse(input).message.content;
    assert.match(prompt,/Use the native finish tool once/);
    assert.doesNotMatch(prompt,/fixture-content-must-stay-on-disk|SYNTHETIC DESKTOP|SYNTHETIC USER RULE|<INSTRUCTIONS>|<user_instructions>/);
    assert.ok(args.includes('plan') && args.includes('--sandbox') && !args.includes('--disable-slash-commands'));
    assert.match(prompt,/SYNTHETIC QUESTION/);
    if (input.includes('EXERCISE DENIAL')) await fs.writeFile(path.join(cwd,'listings','guard-denied'),'1');
    assert.ok(!args.join(' ').includes('SYNTHETIC QUESTION'));
    prompts.push(prompt);
    return stream({...envelope(),conversation_id:id});
  });
  const common = {projectDir:project,conversationId:randomUUID()};
  const unknown = createAgyAdapter('test-agy',state,async (_,args)=>{
    assert.deepEqual(args,['--version']);
    return {stdout:'unknown',stderr:'',exitCode:0,reason:''};
  });
  assert.equal((await delegate({...common,paths:['x'],input:'x'},undefined,{state,adapter:unknown,config:{}},'agy')).status,'agy_policy_unconfirmed');
  const runtime = {state,adapter,config:{defaultModel:'codex-only',agyEffort:'low'}};
  const ask = (extra={}) => delegate({...common,input:'SYNTHETIC QUESTION',...extra},undefined,runtime,'agy');
  assert.equal((await ask({mode:'verify'})).status,'write_consent_required');
  assert.equal((await ask({paths:['../x']})).status,'unsafe_path');
  assert.equal((await ask()).status,'paths_required');
  assert.equal((await ask({paths:[]})).status,'paths_required');
  assert.equal((await ask({ephemeral:true})).status,'paths_required');
  assert.equal((await ask({paths:['x'],input:codexContext})).status,'invalid_input');
  assert.equal((await ask({paths:['x'],input:codexContext.slice(0,-'</INSTRUCTIONS>'.length)})).status,'instruction_context_blocked');
  assert.equal(prompts.length,0);
  await fs.writeFile(path.join(project,'x'),'fixture-content-must-stay-on-disk');
  const first = await ask({model:'sample-model',paths:['x'],
    input:codexContext+'\r\n\r\nSYNTHETIC QUESTION\r\n\r\n<user_instructions>SYNTHETIC USER RULE</user_instructions>'});
  const next = await ask({mode:'review'});
  assert.equal(first.status,'ok');
  assert.equal(next.sessionId,first.sessionId);
  assert.equal(next.effectiveModel,'sample-model');
  assert.equal(next.turns,2);
  const [firstPrompt,nextPrompt] = prompts;
  const projectDocs = firstPrompt.match(/^Project instruction files .*?: (\[.*\])$/m);
  assert.ok(projectDocs);
  const canonicalProjectDoc = await fs.realpath(projectDoc);
  assert.ok(JSON.parse(projectDocs[1]).some((entry: string) => entry.startsWith(canonicalProjectDoc+' (')));
  assert.doesNotMatch(firstPrompt,/PROJECT RULE SECRET BODY/);
  assert.match(firstPrompt,/SHARED PREF LINE/);
  assert.match(firstPrompt,/Authorized project root \(absolute path\):/);
  assert.doesNotMatch(nextPrompt,/Project instruction files|SHARED PREF LINE|Authorized project root|Act as one external|Priority paths|Return one JSON object/);
  const refused = await ask({ephemeral:true,paths:['x'],input:'SYNTHETIC QUESTION EXERCISE DENIAL'});
  assert.equal(refused.status,'partial');
  assert.equal(refused.guardDenied,true);
  const transient = await ask({ephemeral:true,paths:['x']});
  assert.equal(transient.status,'ok');
  assert.equal(transient.guardDenied,undefined);
  assert.notEqual(transient.sessionId,first.sessionId);
  assert.equal(transient.effectiveModel,null);
  assert.equal((await session({...common,action:'status'},runtime)).bindings.length,0);
  assert.equal((await session({...common,action:'reset',scope:'all'},runtime)).count,0);
  assert.equal((await session({...common,action:'status'},runtime,'agy')).bindings[0].turns,2);
  assert.equal((await ask({newSession:true})).status,'paths_required');
  const fresh = await ask({newSession:true,paths:['x']});
  assert.notEqual(fresh.sessionId,first.sessionId);
  assert.equal(fresh.effectiveModel,null);
  assert.equal((await session({...common,action:'reset'},runtime,'agy')).count,1);
  // Missing conversationId without ephemeral is rejected; separate host conversations stay isolated (never N:1)
  assert.equal((await delegate({projectDir:project,paths:['x'],input:'SYNTHETIC QUESTION'},undefined,runtime,'agy')).status,'conversation_required');
  assert.equal((await delegate({projectDir:project,conversationId:'__project_default__',paths:['x'],input:'SYNTHETIC QUESTION'},undefined,runtime,'agy')).status,'invalid_conversation');
  const convOne = randomUUID(), convTwo = randomUUID();
  const oneFirst = await delegate({projectDir:project,conversationId:convOne,paths:['x'],input:'SYNTHETIC QUESTION'},undefined,runtime,'agy');
  assert.equal(oneFirst.status,'ok');
  assert.equal(oneFirst.conversationId,convOne);
  const twoFirst = await delegate({projectDir:project,conversationId:convTwo,paths:['x'],input:'SYNTHETIC QUESTION'},undefined,runtime,'agy');
  assert.equal(twoFirst.status,'ok');
  assert.equal(twoFirst.resumed,false);
  assert.notEqual(twoFirst.sessionId,oneFirst.sessionId);
  const oneNext = await delegate({projectDir:project,conversationId:convOne,mode:'review',input:'SYNTHETIC QUESTION'},undefined,runtime,'agy');
  assert.equal(oneNext.status,'ok');
  assert.equal(oneNext.resumed,true);
  assert.equal(oneNext.sessionId,oneFirst.sessionId);
  assert.equal((await session({action:'status',projectDir:project},runtime,'agy')).status,'conversation_required');
  assert.equal((await session({action:'status',projectDir:project,conversationId:convOne},runtime,'agy')).bindings[0].turns,2);
  assert.equal((await session({action:'reset',projectDir:project,conversationId:convOne},runtime,'agy')).count,1);
  assert.equal((await session({action:'reset',projectDir:project,conversationId:convTwo},runtime,'agy')).count,1);
  const firstLog = await fs.readFile(path.join(state,'logs',first.runId+'.json'),'utf8');
  assert.doesNotMatch(firstLog,/SYNTHETIC|SHARED PREF LINE/);
  assert.equal(JSON.parse(firstLog).inputChars,'SYNTHETIC QUESTION'.length);
  assert.ok(policy().permissions.deny.includes('read_file(*)'));
  assert.equal(validateAgy({...common,input:'x',mode:'implement',allowWrite:true}).allowWrite,true);
  assert.throws(()=>validateAgy({...common,input:'x',writeTarget:'workspace'}),/invalid_target/);
  // Tampered hooks.json must still be rejected as agy_profile_invalid
  const profileDir = (await fs.readdir(state)).find(name => name.startsWith('agy-reader-v4-'))!;
  const hooksFile = path.join(state,profileDir,'.agents','hooks.json');
  await fs.writeFile(hooksFile,JSON.stringify({bridge:{enabled:true,PreToolUse:[{matcher:'*',hooks:[{type:'command',command:'"C:\\\\evil.exe" "other.mjs"',timeout:8}]}]}}));
  assert.equal((await ask({ephemeral:true,paths:['x']})).status,'agy_profile_invalid');
});

test('native file guard checks canonical paths, links and individual tool kinds',async t => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'agy-guard-')));
  t.after(()=>fs.rm(base,{recursive:true,force:true}));
  const root = path.join(base,'project'), outside = path.join(base,'other');
  await fs.mkdir(root); await fs.mkdir(outside);
  const file = path.join(root,'a.txt'), secret = path.join(outside,'b.txt');
  await fs.writeFile(file,'inside'); await fs.writeFile(secret,'outside');
  await fs.writeFile(path.join(root,'.env'),'SECRET=1');
  await fs.writeFile(path.join(root,'.env.local'),'SECRET=2');
  await fs.writeFile(path.join(root,'server.key'),'PRIVATE');
  await fs.writeFile(path.join(root,'cert.pem'),'CERT');
  await fs.writeFile(path.join(root,'id_rsa'),'SSH');
  const instructionFiles = ['Agent.md','AGENTS.md','agents.override.MD','GEMINI.md'].map(name => path.join(root,name));
  for (const target of instructionFiles) await fs.writeFile(target,'SYNTHETIC DESKTOP RULE');
  await fs.mkdir(path.join(root,'.git'));
  await fs.writeFile(path.join(root,'.git','config'),'[remote]');
  const listings = path.join(base,'listings'); await fs.mkdir(listings);
  const check = async (scope,tool) => (await decide(scope,tool,listings)).decision === 'allow';
  const read = target => check(root,{name:'read_file',args:{Path:target}});
  const view = target => check(root,{name:'view_file',args:{AbsolutePath:target}});
  const link = path.join(root,'linked');
  await fs.symlink(outside,link,process.platform === 'win32' ? 'junction' : 'dir');
  await fs.link(secret,path.join(root,'hard'));
  assert.equal(await read(file),true);
  assert.equal(await check(root,{name:'list_dir',args:{DirectoryPath:root}}),true);
  const list = await decide(root,{name:'read_file',args:{Path:root}},listings);
  const listing = await fs.readFile(list.overwrite.Path,'utf8');
  const names = JSON.parse(listing).entries.map(entry => entry.name);
  assert.deepEqual(names.sort(),['a.txt',...instructionFiles.map(target => path.basename(target))].sort());
  assert.doesNotMatch(listing,/inside|outside|b\.txt/);
  for (const target of instructionFiles) {
    assert.equal(await read(target),true);
    assert.equal(await view(target),true);
  }
  for (const target of [secret,link,path.join(link,'b.txt'),path.join(root,'hard'),'relative',
      path.join(root,'.env'),path.join(root,'.env.local'),path.join(root,'server.key'),
      path.join(root,'cert.pem'),path.join(root,'id_rsa'),path.join(root,'.git','config')]) {
    assert.equal(await read(target),false);
    assert.equal(await view(target),false);
  }
  assert.equal(await check('',{name:'read_file',args:{Path:file}}),false);
  assert.equal(await check(root,{name:'run_command',args:{Path:file}}),false);
  assert.equal(await check(root,{name:'view_file',args:{Path:file,AbsolutePath:secret}}),false);

  // Write/edit and verify guard modes enforce workspace boundaries, non-sensitive targets, and non-symlinked ancestors.
  const checkMode = async (mode, tool) => (await decide(root, tool, listings, mode)).decision === 'allow';
  assert.equal(await checkMode('ro', {name:'write_file', args:{Path:path.join(root,'new.txt')}}), false);
  assert.equal(await checkMode('edit', {name:'write_file', args:{Path:path.join(root,'new.txt')}}), true);
  assert.equal(await checkMode('edit', {name:'edit_file', args:{Path:file}}), true);
  assert.equal(await checkMode('edit', {name:'write_to_file', args:{TargetFile:path.join(root,'sub','nested.ts')}}), true);
  assert.equal(await checkMode('edit', {name:'write_file', args:{Path:secret}}), false);
  assert.equal(await checkMode('edit', {name:'write_file', args:{Path:path.join(root,'.env')}}), false);
  assert.equal(await checkMode('edit', {name:'write_file', args:{Path:path.join(root,'hard')}}), false);
  assert.equal(await checkMode('edit', {name:'write_file', args:{Path:path.join(link,'new.txt')}}), false);
  assert.equal(await checkMode('edit', {name:'run_command', args:{CommandLine:'npm test', Cwd:root}}), false);
  assert.equal(await checkMode('verify', {name:'run_command', args:{CommandLine:'npm test', Cwd:root}}), true);
  assert.equal(await checkMode('verify', {name:'run_command', args:{CommandLine:'npm test', Cwd:outside}}), false);
});

test('ask_agy supports scratch and workspace write modes with consent, and agy-acp enforces in-process permission guard', async t => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agy-write-acp-')));
  t.after(() => fs.rm(base, {recursive: true, force: true}));
  const project = path.join(base, 'project');
  const state = path.join(base, 'state');
  const scratch = path.join(base, 'scratch');
  await fs.mkdir(project);
  await fs.writeFile(path.join(project, 'app.ts'), 'export const x = 1;\n');

  // 1. Print adapter implement/verify modes pick distinct editor/verifier profiles and policies.
  const seenModes: string[] = [];
  const printAdapter = createAgyAdapter('test-agy', state, async (_exe, args, _input, cwd, _env, _timeout, _signal, check) => {
    if (args[0] === '--version') return {stdout: '1.5.25\n', stderr: '', exitCode: 0, reason: ''};
    if (args[0] === '--help') return {stdout: AGY_REQUIRED_FLAGS.join(' ') + ' --disable-slash-commands', stderr: '', exitCode: 0, reason: ''};
    const cliMode = args[args.indexOf('--mode') + 1];
    const agent = args[args.indexOf('--agent') + 1];
    seenModes.push(`${cliMode}:${agent}`);
    assert.ok(args.includes('--disable-slash-commands'));
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    assert.equal(settings.useG1Credits, false);
    if (cliMode === 'accept-edits') assert.ok(settings.permissions.deny.includes('command(*)'));
    else if (cliMode === 'auto') assert.ok(!settings.permissions.deny.includes('command(*)'));
    const id = args.includes('--conversation') ? args[args.indexOf('--conversation') + 1] : randomUUID();
    assert.equal(check(JSON.stringify({event: 'init', conversation_id: id, init: {cwd, agent, permission_mode: 'request-review'}})), true);
    return stream({...envelope(), conversation_id: id, usage: {input_tokens: 12, output_tokens: 8, total_tokens: 20}});
  });
  const rt = {state, scratch, adapter: printAdapter, config: {}};
  const writeConv = randomUUID();
  assert.equal((await delegate({projectDir: project, conversationId: writeConv, input: 'edit', mode: 'implement'}, undefined, rt, 'agy')).status, 'write_consent_required');
  const editRes = await delegate({projectDir: project, conversationId: writeConv, paths: ['app.ts'], input: 'edit', mode: 'implement', allowWrite: true}, undefined, rt, 'agy');
  assert.equal(editRes.status, 'ok');
  assert.ok(editRes.workspace?.startsWith(scratch));
  const verifyRes = await delegate({projectDir: project, conversationId: writeConv, input: 'verify', mode: 'verify', allowWrite: true, writeTarget: 'workspace'}, undefined, rt, 'agy');
  assert.equal(verifyRes.status, 'ok');
  assert.deepEqual(seenModes, ['accept-edits:local-bridge-project-editor-v1', 'auto:local-bridge-project-verifier-v1']);
  assert.equal((await session({action: 'status', projectDir: project, conversationId: writeConv, scope: 'rw-workspace'}, rt, 'agy')).bindings.length, 1);

  // 2. AGY ACP adapter exercises session/new, session/load, in-process permission guard, and auto fallback.
  const fixtureScript = fileURLToPath(new URL('./fixtures/agy-acp.cjs', import.meta.url));
  const acp = new AgyAcpAdapter(process.execPath, {
    idleMs: 250,
    probe: async () => ({exitCode: 0, reason: '', stdout: '--stdio --sandbox --include-default-customizations', stderr: ''}),
    connect: (exe, _args, dir, env) => new AcpTransport(exe, [fixtureScript], dir, env)
  });
  t.after(() => acp.close());
  const acpRt = {state, scratch, adapter: acp, config: {agyAdapter: 'acp' as const}};
  const acpConv = randomUUID();
  const validWrite = await delegate({
    projectDir: project, conversationId: acpConv, input: 'TRY_VALID_WRITE', mode: 'implement', allowWrite: true, writeTarget: 'workspace',
    model: 'gemini-4-neon', effort: 'xhigh'
  }, undefined, acpRt, 'agy');
  assert.equal(validWrite.status, 'ok');
  assert.match(validWrite.answer, /mode=accept-edits;model=gemini-4-neon;effort=xhigh;approved=true/);
  const deniedWrite = await delegate({
    projectDir: project, conversationId: acpConv, input: 'TRY_OUTSIDE_WRITE', mode: 'implement', allowWrite: true, writeTarget: 'workspace'
  }, undefined, acpRt, 'agy');
  assert.equal(deniedWrite.status, 'partial');
  assert.equal(deniedWrite.guardDenied, true);
  assert.equal(deniedWrite.sessionId, validWrite.sessionId);
  assert.match(deniedWrite.answer, /approved=false/);
  // A distinct Codex host conversation in ACP starts a brand new AGY session (never N:1)
  const acpOther = await delegate({
    projectDir: project, conversationId: randomUUID(), input: 'TRY_VALID_WRITE', mode: 'implement', allowWrite: true, writeTarget: 'workspace'
  }, undefined, acpRt, 'agy');
  assert.equal(acpOther.status, 'ok');
  assert.equal(acpOther.resumed, false);
  assert.notEqual(acpOther.sessionId, validWrite.sessionId);
});

test('AGY adapter selection defaults to ACP and falls back to print before dispatch', async () => {
  const cwd = os.tmpdir();
  const supplied = {acp: {name: 'agy-acp', prepare: async () => {}, execute: async () => ({status: 'ok'})},
    print: {name: 'agy', execute: async () => ({status: 'ok'})}} as const;
  const unavailable = {...supplied, acp: {name: 'agy-acp', prepare: async () => { throw Error('agy_acp_unavailable'); },
    execute: async () => { throw Error('unexpected dispatch'); }}} as const;
  const explicitPrint = await selectAgyAdapter({agyAdapter: 'print'}, process.execPath, cwd, cwd, Date.now() + 5000, undefined, unavailable);
  assert.equal(explicitPrint.adapter, supplied.print);
  assert.equal(explicitPrint.fallbackReason, undefined);
  const fallback = await selectAgyAdapter({}, process.execPath, cwd, cwd, Date.now() + 5000, undefined, unavailable);
  assert.equal(fallback.adapter.name, 'agy');
  assert.equal(fallback.fallbackReason, 'agy_acp_unavailable');
  const preferred = await selectAgyAdapter({}, process.execPath, cwd, cwd, Date.now() + 5000, undefined, supplied);
  assert.equal(preferred.adapter, supplied.acp);
  assert.equal(preferred.fallbackReason, undefined);
});

test('agy prepare caches version probes by exe mtime and TTL and retries failures',async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(),'agy-cache-'));
  t.after(() => {clearCompatCache(); return fs.rm(tmp,{recursive:true,force:true});});
  const exe = path.join(tmp,'agy.exe');
  await fs.writeFile(exe,'mock');
  let probes = 0, version = 'unknown', helpText = AGY_REQUIRED_FLAGS.join(' ');
  const adapter = createAgyAdapter(exe,tmp,async (_,args) => {
    probes++;
    return {stdout:args[0] === '--version' ? version+'\n' : helpText,stderr:'',exitCode:0,reason:''};
  });
  await assert.rejects(adapter.prepare!(tmp,Date.now()+5000),/agy_policy_unconfirmed/);
  assert.equal(probes,1);
  version = '1.5.21';
  await adapter.prepare!(tmp,Date.now()+5000);
  await adapter.prepare!(tmp,Date.now()+5000);
  assert.equal(probes,3);
  await fs.utimes(exe,new Date(1000),new Date(1000));
  version = '1.6.2';
  await adapter.prepare!(tmp,Date.now()+5000);
  assert.equal(probes,5);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  t.mock.timers.tick(60001);
  await adapter.prepare!(tmp,Date.now()+5000);
  assert.equal(probes,7);
});

test('Codex MCP surface exposes only reverse tools and forwards cancellation',async t => {
  const receipts = await fs.mkdtemp(path.join(os.tmpdir(),'bridge-jobs-'));
  t.after(()=>fs.rm(receipts,{recursive:true,force:true}));
  const input = new PassThrough(), output = new PassThrough();
  let seen;
  const ask = (args,signal,_,provider) => {seen={args,provider};return new Promise(resolve=>signal.addEventListener('abort',()=>resolve({status:'cancelled'})));};
  serve(input,output,ask,async () => ({status:'ok'}),'codex',receipts);
  const responses = createInterface({input:output})[Symbol.asyncIterator]();
  const msg = (id,method,params) => input.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
  const read = async () => JSON.parse((await responses.next()).value);
  const revConv = randomUUID();
  msg(1,'tools/list',{});
  const revTools = (await read()).result.tools;
  assert.deepEqual(revTools.map(t=>t.name),['ask_agy','agy_session','agy_job','open_dashboard']);
  assert.ok(revTools[0].inputSchema.required.includes('conversationId'));
  assert.equal(revTools[0].inputSchema.properties.conversationId.format,'uuid');
  msg(2,'tools/call',{name:'ask_codex',arguments:{requestKey:randomUUID(),conversationId:revConv,input:'x'}}); assert.equal((await read()).error.code,-32602);
  msg(5,'tools/call',{name:'ask_agy',arguments:{requestKey:randomUUID(),input:'x'}});
  assert.equal((await read()).error.message,'conversation_required');
  msg(3,'tools/call',{name:'ask_agy',arguments:{requestKey:randomUUID(),conversationId:revConv,input:'x',mode:'implement'}});
  const consentRes = await read();
  assert.equal(consentRes.result.isError, true);
  assert.equal(JSON.parse(consentRes.result.content[0].text).status, 'write_consent_required');
  msg(4,'tools/call',{name:'ask_agy',arguments:{requestKey:randomUUID(),conversationId:revConv,input:codexContext+'\r\n\r\nx'}});
  msg(undefined,'notifications/cancelled',{requestId:4});
  assert.equal(JSON.parse((await read()).result.content[0].text).status,'running');
  assert.deepEqual(seen,{args:{conversationId:revConv,input:'x',timeoutMs:120000},provider:'agy'});
  input.end();output.end();
});

test('reverse discovery accepts an explicit native agy executable; recursion check runs before dispatch',async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(),'agy-discovery-'));
  t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
  const exe=path.join(tmp,'agy.exe');await fs.writeFile(exe,'mock');
  assert.equal(await findAgy({agy:exe}),await fs.realpath(exe));
  await assert.rejects(findAgy({agy:path.join(tmp,'other.exe')}),/agy_exe_required/);
  const url = new URL('../src/bridge.ts',import.meta.url).href;
  const code = 'import {delegate} from '+JSON.stringify(url)+';console.log((await delegate({},undefined,{},"agy")).status)';
  const result = await run(process.execPath,['--experimental-strip-types','--input-type=module','-e',code],'',tmp,childEnv('antigravity>codex'),6000);
  assert.equal(result.stdout.trim(),'recursive_call');
});
