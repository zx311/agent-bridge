import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import {serve} from '../antigravity-mcp.ts';
import {dashboardPath} from '../src/dashboard-server.ts';
import {JobManager, ASYNC_DEFAULT_TIMEOUT_MS, validateJobRequest} from '../src/jobs.ts';

test('all delegation tools advertise and enforce prompt and path limits before dispatch', async t => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(),'bridge-path-limit-'));
  t.after(() => fs.rm(state,{recursive:true,force:true}));
  const paths = Array.from({length:6},(_,i) => `file-${i}.ts`);
  for (const client of ['antigravity','codex'] as const) {
    const input = new PassThrough(), output = new PassThrough();
    t.after(() => {input.end(); output.end();});
    const calls = [];
    serve(input,output,async request => {calls.push(request); return {status:'ok'};},undefined,client,state);
    const responses = createInterface({input:output})[Symbol.asyncIterator]();
    let id = 0;
    const rpc = async (method,params) => {
      input.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params}) + '\n');
      return JSON.parse((await responses.next()).value);
    };
    const hostInstructions = (await rpc('initialize',{})).result.instructions;
    assert.match(hostInstructions,/1:1 host-to-child binding/);
    assert.match(hostInstructions,/natural-language request into a brief yourself/);
    const budget = /Before drafting input, budget 3000 Unicode code points.*4000/;
    assert.match(hostInstructions,budget);
    assert.match(hostInstructions,/one owner per deliverable and check/);
    assert.match(hostInstructions,/independent deliverables/);
    assert.match(hostInstructions,/tightly scoped/);
    assert.match(hostInstructions,/runnable in the child's sandbox/);
    assert.match(hostInstructions,/prefer git diff/);
    assert.match(hostInstructions,/before starting the next step/);
    const listed = (await rpc('tools/list',{})).result.tools;
    const names = client === 'antigravity' ? ['ask_codex','review_codex'] : ['ask_agy'];
    for (const name of names) {
      const tool = listed.find(tool => tool.name === name);
      if (name === 'review_codex') {
        assert.match(tool.description,/parent host plans stages/i);
        assert.ok(tool.inputSchema.properties.model && tool.inputSchema.properties.effort && tool.inputSchema.properties.newSession);
      }
      assert.ok(tool.inputSchema.required.includes('conversationId'));
      const properties = tool.inputSchema.properties;
      assert.equal(properties.conversationId.format,'uuid');
      assert.match(properties.requestKey.description,/distinct UUID.*each authorized step/);
      assert.equal(properties.paths.maxItems,5);
      assert.equal(properties.input.maxLength,4000);
      for (const async of [false,true]) {
        const convId = randomUUID();
        const missingConv = (await rpc('tools/call',{name,arguments:{requestKey:randomUUID(),input:'Read only',projectDir:state,async}})).error;
        assert.equal(missingConv.message,'conversation_required');
        assert.match(missingConv.data.hint,/1:1 binding/);
        const args = {requestKey:randomUUID(),conversationId:convId,input:'Read only',projectDir:state,paths,async};
        assert.equal((await rpc('tools/call',{name,arguments:args})).error.message,'invalid_paths');
        const longInput = {...args,input:'查'.repeat(4001),paths:paths.slice(0,5)};
        const rejected = (await rpc('tools/call',{name,arguments:longInput})).error;
        assert.equal(rejected.message,'input_too_long');
        assert.match(rejected.data.hint,/3000.*shorten.*split/);
        assert.equal(calls.length,0);
      }
    }
  }
  assert.deepEqual(await fs.readdir(state),[]);
});

test('validateJobRequest enforces action, UUID jobId, and bounded waitMs', () => {
  const id = randomUUID();
  assert.deepEqual(validateJobRequest({action: 'list'}), {action: 'list'});
  assert.deepEqual(validateJobRequest({action: 'status', jobId: id}), {action: 'status', jobId: id});
  assert.deepEqual(validateJobRequest({action: 'wait', jobId: id, waitMs: 500}), {action: 'wait', jobId: id, waitMs: 500});
  assert.deepEqual(validateJobRequest({action: 'cancel', jobId: id}), {action: 'cancel', jobId: id});
  for (const bad of [
    null, [], {}, {action: 'bogus'}, {action: 'list', jobId: id}, {action: 'status'},
    {action: 'status', jobId: 'not-a-uuid'}, {action: 'status', jobId: id, waitMs: 500},
    {action: 'wait', jobId: id, waitMs: 50}, {action: 'wait', jobId: id, waitMs: 150001},
    {action: 'cancel', jobId: id, extra: 1}
  ]) {
    assert.throws(() => validateJobRequest(bad));
  }
});

test('first accepted project delegation offers one authenticated dashboard link in both directions', async t => {
  const cases = [
    {client:'codex', name:'ask_agy', async:false},
    {client:'codex', name:'ask_agy', async:true},
    {client:'antigravity', name:'ask_codex', async:false},
    {client:'antigravity', name:'ask_codex', async:true},
    {client:'antigravity', name:'review_codex', async:true}
  ] as const;
  for (const {client,name,async} of cases) {
    await t.test(`${name} ${async ? 'background' : 'synchronous'}`, async t => {
      const state = await fs.mkdtemp(path.join(os.tmpdir(),'bridge-launch-'));
      const input = new PassThrough(), output = new PassThrough();
      const finish = Promise.withResolvers<void>();
      t.after(async () => {
        finish.resolve();
        input.end();
        output.end();
        await fs.rm(state,{recursive:true,force:true});
      });
      serve(input,output,async request => {
        if (request.input === 'failed') return {status:'local_error'};
        if (async && request.input === 'project') await finish.promise;
        return {status:'ok'};
      },undefined,client,state);
      const responses = createInterface({input:output})[Symbol.asyncIterator]();
      let id = 0;
      const rpc = async (method,params) => {
        input.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
        return JSON.parse((await responses.next()).value);
      };
      const call = async (name,args) => JSON.parse((await rpc('tools/call',{name,arguments:args})).result.content[0].text);
      const instructions = (await rpc('initialize',{})).result.instructions;
      assert.match(instructions,/built-in side-panel browser/);
      assert.ok(instructions.includes(`pathname ${dashboardPath}`));
      assert.equal((await call(name,{input:'text only',conversationId:randomUUID(),requestKey:randomUUID()})).dashboard,undefined);
      const project = {projectDir:state,paths:['test.txt'],ephemeral:true};
      const failed = await call(name,{...project,input:'failed',requestKey:randomUUID()});
      assert.equal(failed.status,'local_error');
      assert.equal(failed.dashboard,undefined);

      const args = {...project,input:'project',requestKey:randomUUID(),async};
      const first = await call(name,args);
      assert.equal(first.status,async ? 'running' : 'ok');
      const url = new URL(first.dashboard.url);
      assert.equal(url.hostname,'127.0.0.1');
      assert.equal(url.pathname,dashboardPath);
      assert.match(url.searchParams.get('launch') ?? '',/^[a-f0-9]{64}$/);
      assert.equal((await fetch(`${url.origin}/api/logs${url.search}`)).status,401);
      assert.equal((await fetch(url,{headers:{origin:'http://example.test'},redirect:'manual'})).status,403);
      const exchange = await fetch(url,{redirect:'manual'});
      assert.equal(exchange.status,302);
      assert.equal(exchange.headers.get('location'),dashboardPath);
      const cookie = exchange.headers.get('set-cookie')!;
      assert.match(cookie,new RegExp(`^lab_page_${url.port}=[a-f0-9]{64}; HttpOnly; SameSite=Strict; Path=${dashboardPath}$`));
      const page = await fetch(url.origin + dashboardPath,{headers:{cookie:cookie.split(';')[0]}});
      assert.equal(page.status,200);
      assert.match(page.headers.get('content-security-policy') ?? '',/frame-ancestors 'none'/);
      await page.text();
      assert.equal((await fetch(url,{redirect:'manual'})).status,401);
      assert.equal((await call(name,args)).dashboard,undefined);
      finish.resolve();
      if (async) {
        const job = await call(client === 'codex' ? 'agy_job' : 'codex_job',{action:'join',jobId:first.jobId});
        assert.equal(job.result.status,'ok');
        assert.equal(job.dashboard,undefined);
      }
      assert.equal((await call(name,{...args,requestKey:randomUUID()})).dashboard,undefined);
      assert.equal((await call('open_dashboard',{})).origin,url.origin);
      const receipts = await fs.readdir(path.join(state,'requests'));
      for (const receipt of receipts) {
        assert.doesNotMatch(await fs.readFile(path.join(state,'requests',receipt),'utf8'),/127\.0\.0\.1|launch=/);
      }
    });
  }
});

test('MCP async jobs support bounded wait, non-destructive wait cancel, job cancel, and clean shutdown', async t => {
  const receipts = await fs.mkdtemp(path.join(os.tmpdir(),'bridge-jobs-'));
  t.after(()=>fs.rm(receipts,{recursive:true,force:true}));
  const input = new PassThrough(), output = new PassThrough();
  const pending = new Map<string, {resolve: (value: any) => void; signal: AbortSignal; req: any}>();
  const ask = async (req: any, signal: AbortSignal) => new Promise(resolve => {
    pending.set(req.input, {resolve, signal, req});
    signal.addEventListener('abort', () => resolve({status: 'cancelled', mode: req.mode ?? 'ask', runId: randomUUID()}), {once: true});
  });
  serve(input, output, ask as any, async () => ({status: 'ok'}), 'antigravity',receipts);
  const responses = createInterface({input: output})[Symbol.asyncIterator]();
  const send = (id: number | undefined, method: string, params: unknown) =>
    input.write(JSON.stringify({jsonrpc: '2.0', ...(id !== undefined ? {id} : {}), method, params}) + '\n');
  const read = async () => JSON.parse((await responses.next()).value);

  const convId = randomUUID();
  // Sync validation still blocks invalid async flag and missing write consent before creating a job
  send(1, 'tools/call', {name: 'ask_codex', arguments: {requestKey:randomUUID(),conversationId:convId,input: 'bad', async: 'yes'}});
  assert.equal((await read()).error.code, -32602);
  send(2, 'tools/call', {name: 'ask_codex', arguments: {requestKey:randomUUID(),conversationId:convId,input: 'write-without-consent', mode: 'implement', async: true}});
  const consent = await read();
  assert.equal(consent.result.isError, true);
  assert.equal(JSON.parse(consent.result.content[0].text).status, 'write_consent_required');

  // Start async job -> immediate running handle with 600s default timeout
  send(3, 'tools/call', {name: 'ask_codex', arguments: {requestKey:randomUUID(),conversationId:convId,input: 'job-one', mode: 'analyze', async: true}});
  const started = JSON.parse((await read()).result.content[0].text);
  assert.equal(started.status, 'running');
  assert.equal(started.timeoutMs, ASYNC_DEFAULT_TIMEOUT_MS);
  assert.deepEqual(started.nextAction,{tool:'codex_job',arguments:{action:'wait',jobId:started.jobId,waitMs:150000}});
  assert.equal(pending.get('job-one')?.req.timeoutMs, ASYNC_DEFAULT_TIMEOUT_MS);
  assert.equal('async' in pending.get('job-one')?.req, false);

  // Bounded wait expires without cancelling the job
  send(4, 'tools/call', {name: 'codex_job', arguments: {action: 'wait', jobId: started.jobId, waitMs: 120}});
  assert.equal(JSON.parse((await read()).result.content[0].text).status, 'running');
  assert.equal(pending.get('job-one')?.signal.aborted, false);

  // Cancelling a wait RPC call must NOT abort the background job
  send(5, 'tools/call', {name: 'codex_job', arguments: {action: 'join', jobId: started.jobId}});
  send(undefined, 'notifications/cancelled', {requestId: 5});
  assert.equal(JSON.parse((await read()).result.content[0].text).status, 'running');
  assert.equal(pending.get('job-one')?.signal.aborted, false);

  // Complete job -> wait returns full result immediately; list returns metadata only
  const sid = randomUUID(), runId = randomUUID();
  send(6, 'tools/call', {name: 'codex_job', arguments: started.nextAction.arguments});
  await new Promise(resolve => setImmediate(resolve));
  pending.get('job-one')!.resolve({status: 'ok', answer: 'secret-answer-body', sessionId: sid, runId});
  const done = JSON.parse((await read()).result.content[0].text);
  assert.equal(done.status, 'done');
  assert.equal(done.result.answer, 'secret-answer-body');
  assert.equal(done.result.sessionId, sid);

  send(7, 'tools/call', {name: 'codex_job', arguments: {action: 'list'}});
  const listedRaw = (await read()).result.content[0].text;
  assert.doesNotMatch(listedRaw, /secret-answer-body|job-one/);
  const listed = JSON.parse(listedRaw);
  assert.equal(listed.jobs.length, 1);
  assert.equal(listed.jobs[0].jobId, started.jobId);
  assert.equal(listed.jobs[0].resultStatus, 'ok');

  // Unknown jobId returns job_not_found with isError=true
  send(8, 'tools/call', {name: 'codex_job', arguments: {action: 'status', jobId: randomUUID()}});
  const missing = await read();
  assert.equal(missing.result.isError, true);
  assert.equal(JSON.parse(missing.result.content[0].text).status, 'job_not_found');

  // Cancel running job via codex_job(action: 'cancel')
  send(9, 'tools/call', {name: 'ask_codex', arguments: {requestKey:randomUUID(),conversationId:convId,input: 'job-two', async: true, timeoutMs: 30000}});
  const second = JSON.parse((await read()).result.content[0].text);
  send(10, 'tools/call', {name: 'codex_job', arguments: {action: 'cancel', jobId: second.jobId}});
  const cancelled = JSON.parse((await read()).result.content[0].text);
  assert.equal(pending.get('job-two')?.signal.aborted, true);
  assert.equal(cancelled.status, 'done');
  assert.equal(cancelled.result.status, 'cancelled');

  // Closing MCP transport aborts any still-running background job
  send(11, 'tools/call', {name: 'ask_codex', arguments: {requestKey:randomUUID(),conversationId:convId,input: 'job-three', async: true}});
  await read();
  assert.equal(pending.get('job-three')?.signal.aborted, false);
  input.end();
  output.end();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(pending.get('job-three')?.signal.aborted, true);
});

test('Codex MCP surface supports symmetric ask_agy async jobs via agy_job', async t => {
  const receipts = await fs.mkdtemp(path.join(os.tmpdir(),'bridge-jobs-'));
  t.after(()=>fs.rm(receipts,{recursive:true,force:true}));
  const input = new PassThrough(), output = new PassThrough();
  const ask = async (_req: any, _signal: AbortSignal, _rt: any, provider: string) => ({status: 'ok', answer: 'from-' + provider});
  serve(input, output, ask as any, async () => ({status: 'ok'}), 'codex',receipts);
  const responses = createInterface({input: output})[Symbol.asyncIterator]();
  const send = (id: number, method: string, params: unknown) =>
    input.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n');
  const read = async () => JSON.parse((await responses.next()).value);

  send(1, 'tools/call', {name: 'ask_agy', arguments: {requestKey:randomUUID(),conversationId:randomUUID(),input: 'analyze module', async: true}});
  const started = JSON.parse((await read()).result.content[0].text);
  assert.equal(started.status, 'running');
  assert.equal(started.provider, 'agy');
  assert.deepEqual(started.nextAction,{tool:'agy_job',arguments:{action:'join',jobId:started.jobId}});
  send(2, 'tools/call', {name: 'agy_job', arguments: {action: 'join', jobId: started.jobId}});
  const done = JSON.parse((await read()).result.content[0].text);
  assert.equal(done.status, 'done');
  assert.equal(done.result.answer, 'from-agy');
  input.end();
  output.end();
});

test('a lost response, another worker and a restart never dispatch the same key again', async t => {
  const state = await fs.mkdtemp(path.join(os.tmpdir(),'bridge-recovery-'));
  t.after(()=>fs.rm(state,{recursive:true,force:true}));
  for (const provider of ['codex','agy'] as const) {
    const original = new JobManager(state), restarted = new JobManager(state);
    const key = randomUUID(), sessionId = randomUUID();
    let calls = 0, release;
    const run = async () => {calls++; await new Promise(resolve=>{release=resolve;}); return {status:'ok',sessionId,answer:'private answer'};};
    const start = (manager,signature='private input') => manager.start(provider,'ask',1000,run,key,signature);
    assert.equal(start(original).jobId,key);
    await Promise.resolve();
    assert.equal(start(original).status,'running');
    assert.equal(start(original,'different task').status,'request_key_conflict');
    assert.equal(start(restarted).status,'recovery_only');
    release();
    assert.equal((await original.handle({action:'join',jobId:key},provider)).result.answer,'private answer');
    assert.equal(start(original).status,'done');
    assert.equal(start(restarted).sessionId,sessionId);
    assert.equal((await restarted.handle({action:'status',jobId:key},provider)).resultStatus,'ok');
    assert.equal(calls,1);
    for(const name of await fs.readdir(path.join(state,'requests')))
      assert.doesNotMatch(await fs.readFile(path.join(state,'requests',name),'utf8'),/private/);
  }
  // Corrupted .done receipt recovers gracefully, missing reservation returns conflict, and providers do not collide in memory.
  const corruptedKey = randomUUID();
  await fs.writeFile(path.join(state, 'requests', 'codex-' + corruptedKey + '.done'), '{truncated');
  const mgr = new JobManager(state);
  assert.deepEqual(await mgr.handle({action: 'status', jobId: corruptedKey}, 'codex'), {status: 'recovery_only', jobId: corruptedKey});
  assert.equal(mgr.start('codex', 'ask', 1000, async () => ({status: 'ok'}), corruptedKey, 'sig').status, 'request_key_conflict');
  const sharedKey = randomUUID();
  assert.equal(mgr.start('codex', 'ask', 1000, async () => ({status: 'ok', answer: 'from-codex'}), sharedKey, 'sig').status, 'running');
  assert.equal(mgr.start('agy', 'ask', 1000, async () => ({status: 'ok', answer: 'from-agy'}), sharedKey, 'sig').status, 'running');
  assert.equal((await mgr.handle({action: 'join', jobId: sharedKey}, 'codex')).result.answer, 'from-codex');
  assert.equal((await mgr.handle({action: 'join', jobId: sharedKey}, 'agy')).result.answer, 'from-agy');
});
