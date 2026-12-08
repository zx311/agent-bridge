import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {generateKeyPairSync} from 'node:crypto';
import {once} from 'node:events';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath, pathToFileURL} from 'node:url';
import test from 'node:test';
import {readVersion, versionDir} from '../launcher.mjs';
import {assertTrackedInGit, makeBundle, readRuntime} from '../scripts/release.mjs';
import {bundleName, openBundle, signatureName} from '../src/release-format.mjs';
import {checkForRelease, rollback, stageRelease} from '../src/release-update.ts';

const source = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const nodeFlags = ['--experimental-strip-types'];
const toolList = JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/list'}) + '\n';

test('public snapshots contain the install template and offline tests without private development files', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge snapshot '));
  t.after(() => fs.rm(temp, {recursive: true, force: true}));
  const snapshot = path.join(temp, 'source');
  execFileSync(process.execPath, [path.join(source, 'scripts', 'release.mjs'), 'snapshot', snapshot]);
  for (const name of ['.agents/agents/sub-codex.md', 'LICENSE', 'README.md', 'README.zh-CN.md', 'public/dashboard-transcripts-en.png', 'public/dashboard-transcripts.png', 'test/bridge.test.ts', '.github/workflows/release.yml']) {
    assert.ok((await fs.stat(path.join(snapshot, name))).isFile());
  }
  for (const name of ['.git', 'AGENTS.md', 'docs', 'config.local.json', 'test/live-codex.ts', 'test/live-agy.ts']) {
    await assert.rejects(fs.stat(path.join(snapshot, name)), {code: 'ENOENT'});
  }
  assert.doesNotMatch(await fs.readFile(path.join(snapshot, 'README.md'), 'utf8'), /docs\/changes\.md/);
});

test('release provenance rejects an untracked file', async t => {
  const fixture = await fs.mkdtemp(path.join(source, '.release-untracked-'));
  t.after(() => fs.rm(fixture, {recursive: true, force: true}));
  const file = path.join(fixture, 'unsigned.txt');
  await fs.writeFile(file, 'untracked workspace data');
  const name = path.relative(source, file).split(path.sep).join('/');
  assert.doesNotThrow(() => assertTrackedInGit(source, ['package.json']));
  assert.throws(() => assertTrackedInGit(source, ['package.json', name]), {message: `Untracked release files: ${name}`});
});

test('updates use stable GitHub releases and require both assets for a newer version', async () => {
  const assets = [bundleName, signatureName].map(name => ({name}));
  const github = async url => {
    assert.equal(url, 'https://api.github.com/repos/zx311/agent-bridge/releases/latest');
    return Response.json({tag_name: 'v0.9.0', assets});
  };
  assert.deepEqual(await checkForRelease('0.2.0', github), {current: '0.2.0', latest: '0.9.0', updateAvailable: true});
  assert.equal((await checkForRelease('0.12.0', github)).updateAvailable, false);
  await assert.rejects(checkForRelease('0.2.0', async () => Response.json({tag_name: 'v0.9.0', assets: []})),
    /incomplete_latest_release/);
  await assert.rejects(checkForRelease('0.2.0', async () => Response.json({tag_name: 'v0.9.0', prerelease: true, assets})),
    /invalid_latest_release/);
});

test('signed Windows installs keep a stable launcher and config across upgrade and rollback', {timeout: 25_000}, async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge release '));
  t.after(() => fs.rm(base, {recursive: true, force: true}));
  const root = path.join(base, 'LocalAgentBridge', 'install');
  const config = path.join(path.dirname(root), 'config.local.json');
  const launcher = path.join(root, 'launcher.mjs');
  const bundles = path.join(root, 'bundles');
  const env = {...process.env, LOCALAPPDATA: base};
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const payload = await readRuntime(source);
  const agent = '.agents/agents/sub-codex.md';
  const originalAgent = payload.get(agent);
  const signed = (version: string) => {
    const files = new Map(payload);
    files.set('package.json', Buffer.from(JSON.stringify({name: 'local-agent-bridge', type: 'module', version})));
    return makeBundle(version, files, privateKey);
  };
  const first = signed('0.1.0');
  const options = {root, home: base, key: publicKey};
  const [bundle, signature] = first;
  const changed = Buffer.from(bundle);
  changed[10] ^= 1;
  assert.throws(() => openBundle(changed, signature, '0.1.0', publicKey), /invalid_release_signature/);
  assert.throws(() => openBundle(bundle, signature, '0.1.1', publicKey), /invalid_release_bundle/);
  payload.set('src/../outside.ts', Buffer.from('blocked'));
  assert.throws(() => openBundle(...signed('0.1.0'), '0.1.0', publicKey), /invalid_release_file/);
  payload.delete('src/../outside.ts');

  await stageRelease(...first, '0.1.0', options);
  assert.deepEqual(await fs.readFile(path.join(bundles, '0.1.0.json.gz')), bundle);
  assert.deepEqual(await fs.readFile(path.join(bundles, '0.1.0.sig')), signature);
  assert.equal(execFileSync(process.execPath, [...nodeFlags, launcher, 'setup', 'version'], {env, encoding: 'utf8'}).trim(), '0.1.0');
  await fs.writeFile(config, '{ "adapter": "exec" }');
  const plugin = path.join(base, '.gemini', 'config', 'plugins', 'local-codex-bridge');
  const pluginAgent = path.join(plugin, 'agents', 'sub-codex.md');
  await fs.mkdir(path.dirname(pluginAgent), {recursive: true});
  await fs.writeFile(pluginAgent, originalAgent);
  const pluginManifest = path.join(plugin, 'plugin.json');
  await fs.writeFile(pluginManifest, JSON.stringify({name: 'local-codex-bridge', version: '0.1.0'}) + '\n');
  await fs.writeFile(path.join(plugin, 'mcp_config.json'), JSON.stringify({mcpServers: {codex: {args: [...nodeFlags, launcher]}}}));

  // Leading flags before maintenance subcommand must not self-lock via a running lease.
  assert.equal(execFileSync(process.execPath, [...nodeFlags, launcher, 'setup', '--json', 'version'], {env, encoding: 'utf8'}).trim(), '0.1.0');
  // A stale OS-leased marker (even with a live PID) is detected as dead and cleaned up.
  const runningDir = path.join(root, 'running');
  await fs.mkdir(runningDir, {recursive: true});
  await fs.writeFile(path.join(runningDir, `${process.pid}-deadbeefcafe`), '');

  payload.set(agent, Buffer.from('Version two plugin template'));
  const launcherV1 = payload.get('launcher.mjs');
  const launcherV2 = Buffer.concat([launcherV1, Buffer.from('\n// launcher-v2-marker\n')]);
  payload.set('launcher.mjs', launcherV2);
  const second = signed('0.1.1');
  payload.set('launcher.mjs', launcherV1);
  const host = spawn(process.execPath, [...nodeFlags, launcher, '--client=codex'], {env, stdio: ['pipe', 'pipe', 'ignore']});
  const closed = once(host, 'exit');
  const lines = createInterface({input: host.stdout});
  try {
    host.stdin.write(toolList);
    const [line] = await once(lines, 'line');
    assert.ok(JSON.parse(line).result.tools.some(tool => tool.name === 'ask_agy'));
    await assert.rejects(stageRelease(...second, '0.1.1', options), /close_both_hosts_and_dashboard/);
    assert.equal((await readVersion(root)).current, '0.1.0');
  } finally {
    host.stdin.end();
    await closed;
  }

  // Upgrade succeeds even if installed sub-codex.md was deleted, updates root launcher.mjs & plugin.json version.
  await fs.rm(pluginAgent);
  await stageRelease(...second, '0.1.1', options);
  assert.deepEqual(await readVersion(root), {current: '0.1.1', previous: '0.1.0'});
  assert.equal(await fs.readFile(pluginAgent, 'utf8'), 'Version two plugin template');
  assert.equal(JSON.parse(await fs.readFile(pluginManifest, 'utf8')).version, '0.1.1');
  assert.match(await fs.readFile(launcher, 'utf8'), /launcher-v2-marker/);
  // Extra unexpected file in existing version dir triggers release_directory_conflict.
  const extraFile = path.join(versionDir(root, '0.1.1'), 'extra.txt');
  await fs.writeFile(extraFile, 'unexpected');
  await assert.rejects(stageRelease(...second, '0.1.1', options), /release_directory_conflict/);
  await fs.rm(extraFile);

  const entry = path.join(versionDir(root, '0.1.1'), 'src', 'config.ts');
  const cfg = execFileSync(process.execPath, [...nodeFlags, '--input-type=module', '-e',
    'const {loadConfig}=await import(process.argv[1]); console.log((await loadConfig()).adapter);',
    pathToFileURL(entry).href], {env, encoding: 'utf8'}).trim();
  assert.equal(cfg, 'exec');
  const previousEntry = path.join(versionDir(root, '0.1.0'), 'antigravity-mcp.ts');
  const originalEntry = await fs.readFile(previousEntry);
  const tamperedEntry = Buffer.from(originalEntry);
  tamperedEntry[0] ^= 1;
  await fs.writeFile(previousEntry, tamperedEntry);
  await assert.rejects(rollback(root, base, publicKey), /release_directory_conflict/);
  assert.deepEqual(await readVersion(root), {current: '0.1.1', previous: '0.1.0'});
  await fs.writeFile(previousEntry, originalEntry);

  const storedSignature = path.join(bundles, '0.1.0.sig');
  const tamperedSignature = Buffer.from(signature);
  tamperedSignature[0] ^= 1;
  await fs.writeFile(storedSignature, tamperedSignature);
  await assert.rejects(rollback(root, base, publicKey), /invalid_release_signature/);
  await fs.writeFile(storedSignature, signature);
  assert.equal(await rollback(root, base, publicKey), '0.1.0');
  assert.deepEqual(await fs.readFile(pluginAgent), originalAgent);
  assert.equal(JSON.parse(await fs.readFile(pluginManifest, 'utf8')).version, '0.1.0');
  assert.doesNotMatch(await fs.readFile(launcher, 'utf8'), /launcher-v2-marker/);
  assert.equal(await fs.readFile(config, 'utf8'), '{ "adapter": "exec" }');

  // Upgrading through 0.1.1 -> 0.1.2 prunes obsolete 0.1.0 directory while keeping current and previous.
  await stageRelease(...second, '0.1.1', options);
  const third = signed('0.1.2');
  await stageRelease(...third, '0.1.2', options);
  await assert.rejects(fs.stat(versionDir(root, '0.1.0')), {code: 'ENOENT'});
  assert.ok((await fs.stat(versionDir(root, '0.1.1'))).isDirectory());
  assert.ok((await fs.stat(versionDir(root, '0.1.2'))).isDirectory());
  assert.deepEqual((await fs.readdir(bundles)).sort(), ['0.1.1.json.gz', '0.1.1.sig', '0.1.2.json.gz', '0.1.2.sig']);
  const agy = execFileSync(process.execPath, [...nodeFlags, launcher], {input: toolList, env, encoding: 'utf8'});
  assert.ok(JSON.parse(agy).result.tools.some(tool => tool.name === 'ask_codex'));
});
