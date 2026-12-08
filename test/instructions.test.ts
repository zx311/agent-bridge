import test from 'node:test';
import type {TestContext} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createExecAdapter, invocation, parse} from '../src/adapters/codex-exec.ts';
import type {BridgeRequest, CodexAdapter} from '../src/adapters/types.ts';
import {delegate, session, validate, validateAgy} from '../src/bridge.ts';
import type {Config} from '../src/config.ts';
import {
  discoverProjectInstructions, projectInstructionsHeading, readSharedInstructions,
  sharedInstructionsHeading, sharedInstructionsPath, writeSharedInstructions
} from '../src/instructions.ts';

async function tempDirectory(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-instructions-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  return fs.realpath(dir);
}

test('Codex exec isolates project documents and host features', () => {
  for (const sessionId of [undefined, randomUUID()]) {
    const {args} = invocation({mode: 'review', input: 'Review this file', sessionId}, process.cwd(), 'Review this file');
    const settings = args.flatMap((arg, index) => arg === '-c' ? [args[index + 1]] : []);
    assert.ok(settings.includes('agents.enabled=false'));
    assert.ok(settings.includes('skills.include_instructions=false'));
    assert.deepEqual(settings.filter(value => value.startsWith('project_doc_max_bytes=') || value.startsWith('features.')).sort(), [
      'features.apps=false', 'features.hooks=false', 'features.multi_agent_v2=false', 'features.plugin_hooks=false',
      'features.plugins=false', 'features.skip_host_skill_discovery=true', 'project_doc_max_bytes=0'
    ]);
  }
});

test('both request validators strip line-start instruction blocks and preserve inline mentions', () => {
  const question = '  How should a parser handle `<INSTRUCTIONS>` and `<user_instructions>` inline?  ';
  const convId = randomUUID();
  for (const check of [validate, validateAgy]) {
    assert.equal(check({input: question, conversationId: convId}).input, question);
    const unicodeBoundary = '🙂'.repeat(4000);
    assert.equal(check({input:unicodeBoundary, conversationId: convId}).input,unicodeBoundary);
    const paths = ['one.ts','two.ts','three.ts','four.ts','five.ts'];
    assert.deepEqual(check({input:question, conversationId: convId, paths}).paths,paths);
    const wrapped = [
      '# AGENTS.md instructions for the project', '', '  <INSTRUCTIONS>', 'Project fixture text', '</INSTRUCTIONS>',
      question, '\t<user_instructions>User fixture text</user_instructions>'
    ].join('\r\n');
    assert.equal(check({input: wrapped, conversationId: convId}).input, question.trim());
    for (const tag of ['INSTRUCTIONS', 'user_instructions']) {
      for (const malformed of [`<${tag}`, `<${tag}>unclosed`, `</${tag}>`]) {
        assert.throws(() => check({input: `${question}\n  ${malformed}`, conversationId: convId}), {message: 'instruction_context_blocked'});
      }
    }
  }
});

test('project discovery walks priority ancestors, applies rule fallback and caps canonical paths', async t => {
  const base = await tempDirectory(t);
  const root = path.join(base, 'project');
  const write = async (name: string, content = 'rule') => {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), {recursive: true});
    await fs.writeFile(file, content);
  };
  const expected = [
    'AGENTS.override.md', 'AGENTS.md', 'GEMINI.md', 'src/AGENTS.md', 'src/deep/GEMINI.md',
    '.agent/rules/root.md', 'src/.agents/rules/module.md'
  ];
  for (const name of expected) await write(name, name === 'src/deep/GEMINI.md' ? 'x'.repeat(64 * 1024) : 'rule');
  await write('src/deep/main.ts', 'source');
  await write('src/.agent/rules/shadowed.md');
  await write('src/.agents/rules/notes.txt');
  await write('src/.agents/rules/empty.md', '');
  await write('src/.agents/rules/oversize.md', 'x'.repeat(64 * 1024 + 1));
  const outside = path.join(base, 'outside');
  await fs.mkdir(outside);
  const outsideDoc = path.join(outside, 'AGENTS.md');
  await fs.writeFile(outsideDoc, 'outside rule');
  await fs.link(outsideDoc, path.join(root, 'src/deep/AGENTS.override.md'));
  await fs.symlink(outside, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  try {
    await fs.symlink(path.join(root, 'AGENTS.md'), path.join(root, 'src/.agents/rules/linked.md'), 'file');
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
  }

  const priority = ['src/deep/main.ts', 'src\\deep\\main.ts', 'src/deep', 'linked'];
  if (process.platform === 'win32') priority.push('SRC/DEEP');
  const docs = expected.map(name => ({path: name, bytes: name === 'src/deep/GEMINI.md' ? 64 * 1024 : 4}));
  assert.deepEqual(await discoverProjectInstructions(root, priority, false), docs);
  assert.deepEqual(await discoverProjectInstructions(root, priority, true),
    docs.map(doc => ({...doc, path: path.join(root, doc.path)})));

  await write('src/.agents/rules/rule-1.md');
  await write('src/.agents/rules/rule-2.md');
  assert.deepEqual(await discoverProjectInstructions(root, priority, false),
    [...docs, {path: 'src/.agents/rules/rule-1.md', bytes: 4}]);
});

test('delegation injects instruction context for fresh sessions and respects each policy', async t => {
  const base = await tempDirectory(t);
  const root = path.join(base, 'project');
  const state = path.join(base, 'state');
  const scratch = path.join(base, 'scratch');
  const projectBody = 'Fixture project instruction body';
  const sharedBody = 'Fixture shared instruction body';
  await fs.mkdir(path.join(root, 'src'), {recursive: true});
  await fs.writeFile(path.join(root, 'AGENTS.md'), projectBody);
  await fs.writeFile(path.join(root, 'src', 'GEMINI.md'), projectBody);
  await fs.writeFile(path.join(root, 'src', 'main.ts'), 'source');
  await writeSharedInstructions(state, sharedBody);

  const prompts: string[] = [];
  const adapter: CodexAdapter = {name: 'app-server', async execute(request, _workspace, prompt) {
    prompts.push(prompt);
    return {status: 'ok', sessionId: request.fork ? randomUUID() : request.sessionId ?? randomUUID()};
  }};
  const fixtureConv = randomUUID();
  const ask = async (request: Partial<BridgeRequest> = {}, config: Config = {}, project = true, shared = true) => {
    const count = prompts.length;
    const result = await delegate({input: 'Review fixture source', projectDir: root, conversationId: fixtureConv,
      paths: ['src/main.ts'], ...request}, undefined, {adapter, state, scratch, config});
    assert.equal(result.status, 'ok');
    assert.equal(prompts.length, count + 1);
    const prompt = prompts[count];
    const projectLine = prompt.split('\n').find(line => line.startsWith(projectInstructionsHeading));
    assert.equal(projectLine, project ? projectInstructionsHeading + JSON.stringify([
      `AGENTS.md (${Buffer.byteLength(projectBody)} B)`, `src/GEMINI.md (${Buffer.byteLength(projectBody)} B)`
    ]) : undefined);
    assert.ok(!prompt.includes(projectBody));
    assert.equal(prompt.includes(sharedInstructionsHeading), shared);
    assert.equal(prompt.includes(`<BRIDGE_SHARED_INSTRUCTIONS>\n${sharedBody}\n</BRIDGE_SHARED_INSTRUCTIONS>`), shared);
    const log = await fs.readFile(path.join(state, 'logs', result.runId + '.json'), 'utf8');
    const parsedLog = JSON.parse(log);
    assert.equal(parsedLog.runId, result.runId);
    assert.equal(parsedLog.inputChars, [...(request.input ?? 'Review fixture source')].length);
    assert.ok(!log.includes(sharedBody));
    return result;
  };

  const first = await ask();
  assert.equal(first.resumed, false);
  assert.match(prompts[0], /Act as one external agent\./);
  assert.match(prompts[0], /active shell syntax and available tools/);
  assert.match(prompts[0], /Batch cohesive file edits cleanly/);
  assert.match(prompts[0], /Do not run tests in read-only modes/);
  assert.match(prompts[0], /Priority paths: \["src(?:\\\/|\\\\|\/)main\.ts"\]/);
  const resumed = await ask({paths: []}, {}, false, false);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.sessionId, first.sessionId);
  assert.doesNotMatch(prompts[1], /Act as one external agent\.|Priority paths:/);
  const fork = await ask({mode: 'review', fork: true, paths: []}, {}, false, false);
  assert.equal(fork.forkedFrom, first.sessionId);
  assert.notEqual(fork.sessionId, first.sessionId);
  assert.doesNotMatch(prompts[2], /Act as one external agent\.|Priority paths:/);
  const ephemeral = await ask({ephemeral: true});
  assert.notEqual(ephemeral.sessionId, first.sessionId);
  assert.equal(ephemeral.resumed, false);
  const fresh = await ask({newSession: true});
  assert.notEqual(fresh.sessionId, first.sessionId);
  assert.equal(fresh.resumed, false);
  await ask({projectDir: undefined, conversationId: undefined, ephemeral: true, paths: []}, {}, false, true);
  await ask({ephemeral: true}, {projectInstructions: 'off'}, false, true);
  await ask({ephemeral: true}, {sharedInstructionsEnabled: false}, true, false);
  const scratchRun = await ask({mode: 'implement', allowWrite: true, input: 'Implement and run the full regression suite'}, {}, false, true);
  assert.equal(path.dirname(scratchRun.workspace!), scratch);
  assert.match(prompts.at(-1)!, /run the full regression suite\n\nVerification: Run only targeted regression checks for changed behavior/);
  const verified = await ask({mode: 'verify', allowWrite: true, paths: undefined}, {}, false, false);
  assert.equal(verified.sessionId,scratchRun.sessionId);
  assert.match(prompts.at(-1)!, /Run only targeted regression checks for changed behavior.*host-assigned checks runnable in this sandbox.*Do not invoke or retry binaries or paths outside this sandbox once denied\/missing.*testsRun.*untested/);
  assert.doesNotMatch(prompts.at(-1)!, /Act as one external agent\./);
});

test('shared instruction storage round trips normalized content and rejects links', async t => {
  const base = await tempDirectory(t);
  const state = path.join(base, 'state');
  const file = sharedInstructionsPath(state);
  const empty = {content: '', updatedAt: null};
  assert.deepEqual(await readSharedInstructions(state), empty);
  const saved = await writeSharedInstructions(state, ' first line\r\nsecond line \r\n');
  assert.equal(saved.content, 'first line\nsecond line');
  assert.ok(saved.updatedAt);
  assert.deepEqual(await readSharedInstructions(state), saved);
  const alias = path.join(base, 'alias');
  await fs.symlink(state, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const invalid = {message: 'invalid_shared_instructions'};
  await assert.rejects(readSharedInstructions(alias), invalid);
  await assert.rejects(writeSharedInstructions(alias, 'replacement'), invalid);
  assert.deepEqual(await writeSharedInstructions(state, ''), empty);
  assert.deepEqual(await readSharedInstructions(state), empty);

  const target = path.join(base, 'target.md');
  await fs.writeFile(target, 'original');
  for (const makeLink of [
    () => fs.symlink(target, file, 'file'),
    () => fs.link(target, file)
  ]) {
    try { await makeLink(); } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') continue;
      throw error;
    }
    await assert.rejects(readSharedInstructions(state), invalid);
    await assert.rejects(writeSharedInstructions(state, 'replacement'), invalid);
    await assert.rejects(writeSharedInstructions(state, ''), invalid);
    assert.equal(await fs.readFile(target, 'utf8'), 'original');
    await fs.unlink(file);
  }
  await fs.symlink(base, file, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(readSharedInstructions(state), invalid);
  await assert.rejects(writeSharedInstructions(state, 'replacement'), invalid);
  await assert.rejects(writeSharedInstructions(state, ''), invalid);
  await fs.unlink(file);
});

test('shared instruction reads and writes reject reserved tags and oversized content', async t => {
  const state = await tempDirectory(t);
  const file = sharedInstructionsPath(state);
  for (const content of ['prefix <BRIDGE_SHARED_INSTRUCTIONS>', '</BRIDGE_SHARED_INSTRUCTIONS> suffix',
    'x'.repeat(8001), '\u4e2d'.repeat(5462)]) {
    await assert.rejects(writeSharedInstructions(state, content), {message: 'invalid_instructions'});
    await fs.writeFile(file, content);
    await assert.rejects(readSharedInstructions(state), {message: 'invalid_shared_instructions'});
  }
});

test('timed-out exec preserves sessionId, logs it, and lets the next turn resume instead of cold-starting', async t => {
  const base = await tempDirectory(t);
  const root = path.join(base, 'project');
  const state = path.join(base, 'state');
  await fs.mkdir(root, {recursive: true});
  const sid = randomUUID();

  // Partial stdout recovery on timeout/cancel (including truncated trailing line)
  const partialStdout = [
    'null',
    JSON.stringify({type: 'thread.started', thread_id: sid}),
    JSON.stringify({type: 'item.completed', item: {type: 'command_execution', exit_code: 0, status: 'completed'}}),
    '{"type":"item.started","truncated'
  ].join('\n');
  assert.deepEqual(
    parse({stdout: partialStdout, stderr: '', exitCode: null, reason: 'timed_out'}),
    {status: 'timed_out', sessionId: sid, commands: [{exitCode: 0, status: 'completed'}]}
  );

  let turn = 0;
  const seenArgs: string[][] = [];
  const adapter = createExecAdapter('mock-codex.exe', async (_exe, args) => {
    seenArgs.push(args);
    turn++;
    if (turn === 1) {
      return {stdout: partialStdout, stderr: '', exitCode: null, reason: 'timed_out'};
    }
    return {
      stdout: [
        JSON.stringify({type: 'thread.started', thread_id: sid}),
        JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text: JSON.stringify({taskStatus: 'completed', answer: 'resumed ok', testsRun: [], untested: []})}}),
        JSON.stringify({type: 'turn.completed'})
      ].join('\n'),
      stderr: '', exitCode: 0, reason: ''
    };
  });
  adapter.prepare = async () => {};

  const timeoutConv = randomUUID();
  const first = await delegate({input: 'first attempt', projectDir: root, conversationId: timeoutConv}, undefined, {adapter, state, config: {}});
  assert.equal(first.status, 'timed_out');
  assert.equal(first.sessionId, sid);
  assert.equal(first.turns, 0);
  const log = JSON.parse(await fs.readFile(path.join(state, 'logs', first.runId + '.json'), 'utf8'));
  assert.equal(log.sessionId, sid);
  assert.equal((await session({action: 'status', projectDir: root, conversationId: timeoutConv}, {state})).bindings[0].sessionId, sid);

  const second = await delegate({input: 'continue', projectDir: root, conversationId: timeoutConv}, undefined, {adapter, state, config: {}});
  assert.equal(second.status, 'ok');
  assert.equal(second.resumed, true);
  assert.equal(second.sessionId, sid);
  assert.equal(second.turns, 1);
  assert.ok(seenArgs[1].includes('resume') && seenArgs[1].includes(sid));
});
