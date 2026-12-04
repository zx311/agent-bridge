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
import {makeBundle, readRuntime} from '../scripts/release.mjs';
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
  for (const name of ['.agents/agents/sub-codex.md', 'LICENSE', 'test/bridge.test.ts', '.github/workflows/release.yml']) {
    assert.ok((await fs.stat(path.join(snapshot, name))).isFile());
  }
  for (const name of ['.git', 'AGENTS.md', 'docs', 'config.local.json', 'test/live-codex.ts', 'test/live-agy.ts']) {
    await assert.rejects(fs.stat(path.join(snapshot, name)), {code: 'ENOENT'});
  }
  assert.doesNotMatch(await fs.readFile(path.join(snapshot, 'README.md'), 'utf8'), /docs\/changes\.md/);
});

test('updates use stable GitHub releases and require both assets for a newer version', async () => {
  const assets = [bundleName, signatureName].map(name => ({name}));
  const github = async url => {
    assert.equal(url, 'https://api.github.com/repos/zx311/local-agent-bridge/releases/latest');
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
  assert.equal(execFileSync(process.execPath, [...nodeFlags, launcher, 'setup', 'version'], {env, encoding: 'utf8'}).trim(), '0.1.0');
  await fs.writeFile(config, '{ "adapter": "exec" }');
  const plugin = path.join(base, '.gemini', 'config', 'plugins', 'local-codex-bridge');
  const pluginAgent = path.join(plugin, 'agents', 'sub-codex.md');
  await fs.mkdir(path.dirname(pluginAgent), {recursive: true});
  await fs.writeFile(pluginAgent, originalAgent);
  await fs.writeFile(path.join(plugin, 'mcp_config.json'), JSON.stringify({mcpServers: {codex: {args: [...nodeFlags, launcher]}}}));

  payload.set(agent, Buffer.from('Version two plugin template'));
  const second = signed('0.1.1');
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

  await stageRelease(...second, '0.1.1', options);
  assert.deepEqual(await readVersion(root), {current: '0.1.1', previous: '0.1.0'});
  assert.equal(await fs.readFile(pluginAgent, 'utf8'), 'Version two plugin template');
  const entry = path.join(versionDir(root, '0.1.1'), 'src', 'config.ts');
  const cfg = execFileSync(process.execPath, [...nodeFlags, '--input-type=module', '-e',
    'const {loadConfig}=await import(process.argv[1]); console.log((await loadConfig()).adapter);',
    pathToFileURL(entry).href], {env, encoding: 'utf8'}).trim();
  assert.equal(cfg, 'exec');
  assert.equal(await rollback(root, base), '0.1.0');
  assert.deepEqual(await fs.readFile(pluginAgent), originalAgent);
  assert.equal(await fs.readFile(config, 'utf8'), '{ "adapter": "exec" }');
  const agy = execFileSync(process.execPath, [...nodeFlags, launcher], {input: toolList, env, encoding: 'utf8'});
  assert.ok(JSON.parse(agy).result.tools.some(tool => tool.name === 'ask_codex'));
});
