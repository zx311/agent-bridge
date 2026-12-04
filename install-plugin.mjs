import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {bridgeEntry} from './launcher.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const action = process.argv[2] || 'check';
if (!['check', 'install', 'uninstall'].includes(action)) {
  console.error('Usage: node install-plugin.mjs [check|install|uninstall]');
  process.exit(1);
}

const pluginId = 'local-codex-bridge';
const pluginDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', pluginId);
const agentSource = path.join(root, '.agents', 'agents', 'sub-codex.md');
const legacyAgents = [path.join('agents', 'codex-reviewer.md')];
const mcpEntry = bridgeEntry(root);

const pluginManifest = JSON.stringify({
  name: pluginId,
  displayName: 'Local Codex Bridge',
  version: '1.0.0',
  description: 'Local Antigravity-Codex MCP bridge and independent read-only sub-codex subagent reusing existing subscriptions.',
  suggestedPrompts: [
    '用 ask_codex 分析当前项目的关键模块并自动保持续聊上下文',
    '派 sub-codex 子 Agent 独立盲审这次改动',
    '用 codex_session 查看或重置当前项目的 Codex 会话绑定'
  ]
}, null, 2) + '\n';

const mcpConfig = JSON.stringify({
  mcpServers: {
    codex: {
      command: process.execPath,
      args: ['--experimental-strip-types', mcpEntry],
      disabled: false
    }
  }
}, null, 2) + '\n';

const pluginReadme = [
  '# Local Codex Bridge Plugin',
  '',
  'Bundles the local `local-codex-bridge` MCP server (`ask_codex`, `codex_session`, `codex_job`, `review_codex`, `open_dashboard`) and the global `sub-codex` read-only subagent.',
  '',
  `Source repository: \`${root}\``
].join('\n') + '\n';

const files = [
  ['plugin.json', pluginManifest],
  ['mcp_config.json', mcpConfig],
  ['README.md', pluginReadme],
  [path.join('agents', 'sub-codex.md'), await fs.readFile(agentSource, 'utf8')]
];

if (action === 'install') {
  await fs.mkdir(path.join(pluginDir, 'agents'), {recursive: true});
  for (const [rel, content] of files) {
    await fs.writeFile(path.join(pluginDir, rel), content, 'utf8');
  }
  for (const rel of legacyAgents) {
    await fs.rm(path.join(pluginDir, rel), {force: true});
  }
  console.log('installed', pluginDir);
} else if (action === 'uninstall') {
  for (const [rel] of files) {
    await fs.rm(path.join(pluginDir, rel), {force: true});
  }
  for (const rel of legacyAgents) {
    await fs.rm(path.join(pluginDir, rel), {force: true});
  }
  for (const dir of [path.join(pluginDir, 'agents'), pluginDir]) {
    const entries = await fs.readdir(dir).catch(() => null);
    if (entries && entries.length === 0) await fs.rmdir(dir);
  }
  console.log('removed', pluginDir);
} else {
  let matched = 0, missing = 0, legacyPresent = 0;
  for (const [rel, expected] of files) {
    const actual = await fs.readFile(path.join(pluginDir, rel), 'utf8').catch(e => e.code === 'ENOENT' ? null : Promise.reject(e));
    if (actual === null) missing++;
    else if (actual === expected) matched++;
  }
  for (const rel of legacyAgents) {
    const exists = await fs.stat(path.join(pluginDir, rel)).then(() => true, e => e.code === 'ENOENT' ? false : Promise.reject(e));
    if (exists) legacyPresent++;
  }
  console.log(matched === files.length && legacyPresent === 0 ? 'installed' : missing === files.length && legacyPresent === 0 ? 'absent' : 'outdated', pluginDir);
}
