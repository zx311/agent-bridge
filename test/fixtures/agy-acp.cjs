// Deterministic offline ACP stdio fixture (never launches a model or accesses network).
const readline = require('node:readline');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

const emit = message => process.stdout.write(JSON.stringify(message) + '\n');
let sessionId;
let cwd = '';
let mode = 'plan';
let model = 'gemini-4-neon-high';
let effort = 'high';
let reqSerial = 1000;
const pendingPerm = new Map();
let activePromptId = null;

readline.createInterface({input: process.stdin}).on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const waiter = pendingPerm.get(msg.id);
    if (waiter) {
      pendingPerm.delete(msg.id);
      waiter(msg.result);
    }
    return;
  }
  const {id, method, params} = msg;
  const reply = result => emit({jsonrpc: '2.0', id, result});
  if (method === 'initialize') {
    return reply({
      protocolVersion: 1,
      agentCapabilities: {loadSession: true, sessionCapabilities: {load: {}, resume: {}}},
      agentInfo: {name: 'Offline AGY ACP Fixture', version: '1.5.25'}
    });
  }
  if (method === 'session/new') {
    sessionId = randomUUID();
    cwd = params.cwd;
    return reply({sessionId});
  }
  if (method === 'session/load') {
    sessionId = params.sessionId;
    cwd = params.cwd;
    return reply({sessionId});
  }
  if (method === 'session/set_config_option') {
    if (params.configId === 'mode') mode = params.value;
    if (params.configId === 'model') model = params.value;
    if (params.configId === 'thought_level') effort = params.value;
    return reply({});
  }
  if (method === 'session/cancel') {
    if (activePromptId !== null) {
      const pid = activePromptId;
      activePromptId = null;
      emit({jsonrpc: '2.0', id: pid, result: {stopReason: 'cancelled'}});
    }
    return;
  }
  if (method === 'session/prompt') {
    const text = params.prompt?.[0]?.text ?? '';
    if (text.includes('WAIT_FOR_CANCEL')) {
      activePromptId = id;
      return;
    }
    const finishPrompt = answer => {
      emit({jsonrpc: '2.0', method: 'session/update', params: {
        sessionId,
        update: {sessionUpdate: 'usage_update', used: 420, size: 1048576}
      }});
      emit({jsonrpc: '2.0', method: 'session/update', params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {type: 'text', text: JSON.stringify({taskStatus: 'completed', answer, testsRun: [], untested: []})}
        }
      }});
      reply({stopReason: 'end_turn'});
    };
    if (text.includes('TRY_OUTSIDE_WRITE') || text.includes('TRY_VALID_WRITE')) {
      const target = text.includes('TRY_OUTSIDE_WRITE')
        ? path.join(path.dirname(cwd), 'escape.txt')
        : path.join(cwd, 'edited.txt');
      const pid = ++reqSerial;
      pendingPerm.set(pid, res => {
        const approved = res?.outcome?.optionId === 'allow_once';
        finishPrompt(`mode=${mode};model=${model};effort=${effort};approved=${approved}`);
      });
      emit({
        jsonrpc: '2.0',
        id: pid,
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: {title: 'write_file', rawInput: {Path: target}},
          options: [
            {optionId: 'allow_once', kind: 'allow_once'},
            {optionId: 'reject_once', kind: 'reject_once'}
          ]
        }
      });
      return;
    }
    return finishPrompt(`mode=${mode};model=${model};effort=${effort}`);
  }
});
