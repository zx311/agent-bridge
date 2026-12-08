import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import * as fs from 'node:fs/promises';
import {runDoctor, meetsMinNode} from './compat.ts';
import {configureAppServerHome, findCodex, loadConfig, saveConfig} from './config.ts';
import {childEnv, run} from './runner.ts';
import {authenticateAppServerHome, defaultAppServerHome} from './app-server-setup.ts';
import {bridgeConfig, bridgeEntry, installRoot, isManaged, readVersion, resolvedNodeExe} from '../launcher.mjs';
import {bundleName, signatureName} from './release-format.mjs';
import {checkForRelease, fetchRelease, rollback, stageRelease, versionOf} from './release-update.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const command = args.find(arg => !arg.startsWith('-')) ?? 'doctor';
const flags = new Set(args.filter(arg => arg.startsWith('-')));

function formatDoctor(report: Awaited<ReturnType<typeof runDoctor>>) {
  const mark = (ok: boolean) => ok ? '[OK]' : '[!!]';
  const lines = [
    `AgyDex — Environment Doctor (${report.checkedAt})`,
    `  ${mark(report.node.ok)} Node.js        ${report.node.version} (required ${report.node.required}) — ${report.node.exe}`,
    `  ${mark(report.config.ok)} Config         adapter=${report.config.adapter}${report.config.reason ? ' (' + report.config.reason + ')' : ''}`,
    `  ${mark(report.codex.found && report.codex.compat?.status === 'verified')} Codex CLI      ${report.codex.found ? `${report.codex.compat?.version ?? 'unknown'} (${report.codex.compat?.status}${report.codex.reason ? ': ' + report.codex.reason : ''})` : `missing (${report.codex.reason})`}`,
    `  ${mark(report.agy.found && report.agy.compat?.status === 'verified')} Antigravity    ${report.agy.found ? `${report.agy.compat?.version ?? 'unknown'} (${report.agy.compat?.status}${report.agy.reason ? ': ' + report.agy.reason : ''})` : `missing (${report.agy.reason})`}`,
    `  ${report.git.found ? '[OK]' : '[--]'} Git (optional) ${report.git.found ? (report.git.version || 'found') : 'not installed (optional: only used for Git delta summaries)'}`,
    `  ${mark(report.plugin.status === 'installed')} AGY Plugin     ${report.plugin.status}${report.plugin.reason ? ` (${report.plugin.reason})` : ''} (${report.plugin.dir})`,
    `  ${mark(report.codexMcp.registered && report.codexMcp.status === 'configured')} Codex MCP      ${report.codexMcp.status}${report.codexMcp.reason ? ` (${report.codexMcp.reason})` : ''}`,
    `  ${mark(report.lock.status === 'free')} State Lock     ${report.lock.status}${report.lock.pid ? ` (pid ${report.lock.pid})` : ''}`
  ];
  if (report.codex.compat?.versionChanged) {
    const c = report.codex.compat.versionChanged;
    lines.push(`  [INFO] Codex updated: ${c.from} -> ${c.to} (re-verified at ${c.detectedAt})`);
  }
  if (report.agy.compat?.versionChanged) {
    const c = report.agy.compat.versionChanged;
    lines.push(`  [INFO] Antigravity updated: ${c.from} -> ${c.to} (CLI contract re-verified at ${c.detectedAt})`);
  }
  const nodeIssues = [
    report.plugin.reason ? `AGY Plugin: ${report.plugin.reason}` : '',
    report.codexMcp.reason ? `Codex MCP: ${report.codexMcp.reason}` : ''
  ].filter(Boolean);
  if (nodeIssues.length) {
    lines.push(`  [WARN] Registered Node path needs refresh (${nodeIssues.join('; ')}). Re-run setup init with Node >= 22.14.0 to pin the resolved executable.`);
  }
  return lines.join('\n');
}

async function runPluginInstaller(action: 'install' | 'uninstall') {
  const script = path.join(repoRoot, 'install-plugin.mjs');
  const res = await run(resolvedNodeExe(), [script, action], '', repoRoot, childEnv('setup'), 15000);
  if (res.exitCode !== 0) throw Error(res.stderr.trim() || `plugin_${action}_failed`);
  return res.stdout.trim();
}

async function deduplicateAgyMcp() {
  const gemini = path.join(os.homedir(), '.gemini');
  const config = path.join(gemini, 'config');
  const file = path.join(config, 'mcp_config.json');
  for (const dir of [gemini, config]) {
    if (!(await fs.lstat(dir))?.isDirectory()) return;
  }
  const stat = await fs.lstat(file);
  if (!stat.isFile()) return;
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  const removed = ['agydex', 'local-codex-bridge'].filter(key => raw?.mcpServers && Object.hasOwn(raw.mcpServers, key));
  if (!removed.length) return;
  for (const key of removed) delete raw.mcpServers[key];

  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temporary, JSON.stringify(raw, null, 2) + '\n', {flag: 'wx', mode: stat.mode & 0o777});
    const current = await fs.lstat(file);
    if (!current.isFile() || current.ino !== stat.ino || current.size !== stat.size ||
        current.mtimeMs !== stat.mtimeMs || current.ctimeMs !== stat.ctimeMs) return;
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, {force: true});
  }
  console.log(`Removed duplicate standalone ${removed.join('/')} entry from ~/.gemini/config/mcp_config.json.`);
}

async function setupInit() {
  if (!meetsMinNode()) {
    console.error(`Node.js >= 22.14.0 is required. Current: ${process.versions.node}`);
    process.exitCode = 1;
    return;
  }
  const next = await loadConfig();
  next.adapter ??= 'auto';
  if (flags.has('--force')) {
    for (const key of ['codex', 'agy'] as const) {
      const pinned = next[key];
      if (!pinned) continue;
      try { await fs.stat(pinned); }
      catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        delete next[key];
      }
    }
  }
  const codexExe = await findCodex(next).catch(() => undefined);
  await saveConfig(next);
  console.log('Saved config.local.json.');

  if (!flags.has('--skip-agy')) {
    console.log(await runPluginInstaller('install'));
    await deduplicateAgyMcp().catch(error => {
      if (error.code !== 'ENOENT') console.warn('Could not deduplicate AGY MCP config:', error.code ?? error.name);
    });
  }

  if (!flags.has('--skip-codex') && codexExe) {
    const mcpEntry = bridgeEntry(repoRoot);
    const nodeExe = resolvedNodeExe();
    const add = await run(codexExe, [
      'mcp', 'add', 'agydex', '--',
      nodeExe, '--experimental-strip-types', mcpEntry, '--client=codex'
    ], '', repoRoot, childEnv('setup'), 15000);
    if (add.exitCode === 0) console.log(`Registered agydex MCP server in Codex CLI (${nodeExe}).`);
    else {
      process.exitCode = 1;
      console.warn('Could not register Codex MCP automatically:', add.stderr.trim() || `exit ${add.exitCode}`);
    }
  }

  const report = await runDoctor({repoRoot});
  console.log('\n' + formatDoctor(report));
}

async function setupUninstall() {
  if (!flags.has('--skip-agy')) {
    console.log(await runPluginInstaller('uninstall'));
  }
  if (!flags.has('--skip-codex')) {
    const config = await loadConfig().catch(() => ({}));
    const codexExe = await findCodex(config).catch(() => undefined);
    if (codexExe) {
      const res = await run(codexExe, ['mcp', 'remove', 'agydex'], '', repoRoot, childEnv('setup'), 10000);
      console.log(res.exitCode === 0 ? 'Removed agydex from Codex MCP.' : 'Codex MCP entry not present.');
    }
  }
}

async function setupAppServer() {
  const configured = await configureAppServerHome(repoRoot,defaultAppServerHome(),(home,config) =>
    authenticateAppServerHome(home,config,{
      onTerminalLogin: dir => console.log(`Sign in to ChatGPT in the browser for this Codex home\n${dir}`),
      onSandboxSetup: dir => console.log(`Setting up the elevated Windows sandbox. Approve the Windows prompt if shown.\n${dir}`)
    }));
  console.log(`Saved appServerHome (${configured.adapter})\n${configured.appServerHome}`);
}

async function initialize() {
  const archive = async (name: string) => fs.readFile(path.join(repoRoot, name)).catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (isManaged(repoRoot)) return setupInit();
  const [bundle, signature] = await Promise.all([archive(bundleName), archive(signatureName)]);
  if (!bundle && !signature) return setupInit();
  if (!bundle || !signature) throw Error('incomplete_install_archive');

  const root = installRoot();
  const migrated = args.find(arg => arg.startsWith('--config='));
  await stageRelease(bundle, signature, await versionOf(repoRoot), {beforeSwitch: async () => {
    const target = path.join(path.dirname(root), 'config.local.json');
    const alreadySaved = await fs.lstat(target).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    if (migrated && alreadySaved) throw Error('managed_config_already_exists');
    if (!alreadySaved) {
      const source = migrated ? path.resolve(migrated.slice('--config='.length)) : bridgeConfig(repoRoot);
      if (migrated && !(await fs.stat(source)).isFile()) throw Error('invalid_migration_config');
      await saveConfig(await loadConfig(source), target);
    }
  }});
  const result = await run(resolvedNodeExe(), ['--experimental-strip-types', path.join(root, 'launcher.mjs'),
    'setup', 'init', ...[...flags].filter(flag => !flag.startsWith('--config='))], '', root, childEnv('setup'), 60_000);
  if (result.stdout.trim()) console.log(result.stdout.trim());
  if (result.stderr.trim()) console.error(result.stderr.trim());
  if (result.exitCode !== 0) throw Error('installed_but_registration_failed');
  console.log('Stable launcher:', path.join(root, 'launcher.mjs'));
}

async function update() {
  const root = installRoot();
  const managed = isManaged(repoRoot);
  const current = managed ? (await readVersion(root)).current : await versionOf(repoRoot);
  if (flags.has('--apply') && !managed) throw Error('updates_require_release_installation');
  const status = await checkForRelease(current);
  if (flags.has('--apply') && status.updateAvailable) {
    const [bundle, signature] = await fetchRelease(status.latest);
    const installed = await stageRelease(bundle, signature, status.latest);
    console.log(`Installed ${installed}. Reopen Codex and Antigravity to use this release.`);
  } else if (flags.has('--json')) {
    console.log(JSON.stringify(status));
  } else {
    const detail = status.updateAvailable ? `${status.latest} is available. Use update --apply to install it.` : 'Up to date.';
    console.log(`AgyDex ${current}. ${detail}`);
  }
}

try {
  if (command === 'doctor') {
    const report = await runDoctor({repoRoot});
    if (!flags.has('--json')) console.log(`AgyDex version: ${await versionOf(repoRoot)}`);
    console.log(flags.has('--json') ? JSON.stringify(report, null, 2) : formatDoctor(report));
    if (!report.node.ok || !report.config.ok) process.exitCode = 1;
  } else if (command === 'init' || command === 'install') {
    await initialize();
  } else if (command === 'uninstall') {
    await setupUninstall();
  } else if (command === 'app-server') {
    await setupAppServer();
  } else if (command === 'version') {
    console.log(await versionOf(repoRoot));
  } else if (command === 'update') {
    await update();
  } else if (command === 'rollback' && isManaged(repoRoot)) {
    console.log(`Switched back to ${await rollback()}. Reopen Codex and Antigravity.`);
  } else {
    console.error('Usage: node setup.mjs [doctor|init|uninstall|app-server|version|update|rollback] [--json] [--apply] [--force] [--skip-agy] [--skip-codex]');
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`Setup ${command} failed:`, error.code ?? error.message);
  process.exitCode = 1;
}
