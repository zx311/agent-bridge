import * as fs from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {bridgeEntry, installRoot, isManaged, resolvedNodeExe} from './launcher.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const action = process.argv[2] || 'check';
if (!['check', 'install', 'uninstall'].includes(action)) {
  console.error('Usage: node install-plugin.mjs [check|install|uninstall]');
  process.exit(1);
}

const pluginId = 'local-codex-bridge';
const pluginPath = ['.gemini', 'config', 'plugins', pluginId];
const pluginDir = path.join(os.homedir(), ...pluginPath);
const agentSource = path.join(root, '.agents', 'agents', 'sub-codex.md');
const legacyAgents = [path.join('agents', 'codex-reviewer.md')];
const mcpEntry = bridgeEntry(root);
const pkgVersion = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')).version;

const pluginManifest = JSON.stringify({
  name: pluginId,
  displayName: 'Local Codex Bridge',
  version: pkgVersion,
  description: 'Local Antigravity-Codex MCP bridge and independent read-only sub-codex subagent reusing existing subscriptions.',
  suggestedPrompts: [
    '用 ask_codex 分析当前项目的关键模块并在当前对话内保持 1:1 续聊',
    '派 sub-codex 子 Agent 独立盲审这次改动',
    '用 codex_session 查看或重置当前对话的 Codex 会话绑定'
  ]
}, null, 2) + '\n';

const mcpConfig = JSON.stringify({
  mcpServers: {
    codex: {
      command: resolvedNodeExe(),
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
  isManaged(root) ? `Install root: \`${installRoot()}\`` : `Source repository: \`${root}\``
].join('\n') + '\n';

const files = [
  ['plugin.json', pluginManifest],
  ['mcp_config.json', mcpConfig],
  ['README.md', pluginReadme],
  [path.join('agents', 'sub-codex.md'), await fs.readFile(agentSource, 'utf8')]
];

async function lstatIfPresent(file) {
  return fs.lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
}

async function ensureDirectories(parent, parts, create) {
  for (const part of parts) {
    parent = path.join(parent, part);
    let entry = await lstatIfPresent(parent);
    if (!entry && create) {
      await fs.mkdir(parent).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
      entry = await fs.lstat(parent);
    }
    if (!entry) return false;
    if (!entry.isDirectory()) throw Error(`Unsafe plugin directory: ${parent}`);
  }
  return true;
}

async function writePluginFile(file, content) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temporary, content, {flag: 'wx', encoding: 'utf8'});
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, {force: true});
  }
}

const installing = action === 'install';
const pluginExists = await ensureDirectories(os.homedir(), pluginPath, installing);
const agentsExist = pluginExists && await ensureDirectories(pluginDir, ['agents'], installing);
const hasParent = rel => path.dirname(rel) === '.' ? pluginExists : agentsExist;

if (action === 'install') {
  for (const [rel] of files) {
    const file = path.join(pluginDir, rel);
    const existing = await lstatIfPresent(file);
    if (existing && !existing.isFile()) throw Error(`Unsafe plugin file: ${file}`);
  }
  for (const [rel, content] of files) {
    await writePluginFile(path.join(pluginDir, rel), content);
  }
  for (const rel of legacyAgents) {
    await fs.rm(path.join(pluginDir, rel), {force: true});
  }
  console.log('installed', pluginDir);
} else if (action === 'uninstall') {
  for (const rel of [...files.map(([name]) => name), ...legacyAgents]) {
    if (hasParent(rel)) await fs.rm(path.join(pluginDir, rel), {force: true});
  }
  const directories = [...(agentsExist ? [path.join(pluginDir, 'agents')] : []), ...(pluginExists ? [pluginDir] : [])];
  for (const dir of directories) {
    const entries = await fs.readdir(dir).catch(() => null);
    if (entries && entries.length === 0) await fs.rmdir(dir);
  }
  console.log('removed', pluginDir);
} else {
  let matched = 0, missing = 0, legacyPresent = 0;
  for (const [rel, expected] of files) {
    const file = path.join(pluginDir, rel);
    const existing = hasParent(rel) ? await lstatIfPresent(file) : undefined;
    if (!existing) missing++;
    else if (existing.isFile() && await fs.readFile(file, 'utf8') === expected) matched++;
  }
  for (const rel of legacyAgents) {
    if (hasParent(rel) && await lstatIfPresent(path.join(pluginDir, rel))) legacyPresent++;
  }
  console.log(matched === files.length && legacyPresent === 0 ? 'installed' : missing === files.length && legacyPresent === 0 ? 'absent' : 'outdated', pluginDir);
}
