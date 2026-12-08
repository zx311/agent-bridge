import {createHash, sign} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {gzipSync} from 'node:zlib';
import {validVersion} from '../launcher.mjs';
import {bundleName, signatureName, openBundle, rootFiles, runtimeFile} from '../src/release-format.mjs';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicExtras = ['.gitignore', '.github/workflows/release.yml', 'README.zh-CN.md', 'scripts/release.mjs'];

export function assertTrackedInGit(root, names) {
  const tracked = new Set(execFileSync('git', ['-C', root, 'ls-files', '--cached', '-z', '--', '.'], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true
  }).split('\0').filter(Boolean));
  const untracked = Array.from(names).filter(name => !tracked.has(name));
  if (untracked.length) throw Error(`Untracked release files: ${untracked.join(', ')}`);
}

async function filesIn(directory, relative = '') {
  const entries = await fs.readdir(path.join(directory, relative), {withFileTypes: true});
  const files = [];
  for (const entry of entries) {
    const name = relative ? relative + '/' + entry.name : entry.name;
    if (entry.isDirectory()) files.push(...await filesIn(directory, name));
    else if (entry.isFile()) files.push(name);
    else throw Error(`Unexpected link or special file: ${name}`);
  }
  return files.sort();
}

export async function readRuntime(root) {
  const publicDir = await fs.lstat(path.join(root, 'public')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (publicDir && !publicDir.isDirectory()) throw Error('public must be an ordinary directory');
  const names = [...rootFiles, ...await filesIn(root, 'src')];
  if (publicDir) names.push(...await filesIn(root, 'public'));
  const files = new Map();
  for (const name of names) {
    if (!runtimeFile(name)) throw Error(`Unexpected runtime file: ${name}`);
    const file = path.join(root, name);
    const real = await fs.realpath(file);
    if (path.relative(path.join(await fs.realpath(root), name), real) || !(await fs.lstat(file)).isFile()) {
      throw Error(`Unsafe release file: ${name}`);
    }
    const contents = await fs.readFile(file);
    if (name === 'README.md') {
      // Private documentation links are omitted from the public copies.
      const text = contents.toString('utf8');
      const marker = /\r?\n<!--\s*private-docs-start\s*-->|\r?\n详细技术契约、架构与开发规范请查阅：/;
      const trimmed = text.split(marker)[0].trimEnd() + '\n';
      if (/\(docs\/[a-z0-9-]+\.md\)/i.test(trimmed)) throw Error('Public README still links private docs');
      files.set(name, Buffer.from(trimmed));
    } else {
      files.set(name, contents);
    }
  }
  return files;
}

export function makeBundle(version, files, key) {
  const payload = {format: 1, version, files: Array.from(files, ([name, contents]) => [name, contents.toString('base64')])};
  const archive = gzipSync(JSON.stringify(payload));
  return [archive, sign(null, archive, key)];
}

async function writeFiles(target, files) {
  for (const [name, contents] of files) {
    const file = path.join(target, name);
    await fs.mkdir(path.dirname(file), {recursive: true});
    await fs.writeFile(file, contents, {flag: 'wx'});
  }
}

async function snapshot(target, strictGit) {
  const files = await readRuntime(source);
  const realSource = await fs.realpath(source);
  for (const name of [...publicExtras, ...await filesIn(source, 'test')]) {
    if (/^test\/live-/.test(name)) continue;
    if (!publicExtras.includes(name) && !/^test\/(?:fixtures\/)?[a-z0-9-]+(?:\.test)?\.(?:ts|cjs)$/.test(name)) {
      throw Error(`Unexpected public test file: ${name}`);
    }
    const file = path.join(source, name);
    const real = await fs.realpath(file);
    if (path.relative(path.join(realSource, name), real) || !(await fs.lstat(file)).isFile()) {
      throw Error(`Unsafe snapshot file: ${name}`);
    }
    files.set(name, await fs.readFile(file));
  }
  if (strictGit) assertTrackedInGit(source, files.keys());
  await fs.mkdir(target);
  await writeFiles(target, files);
  console.log(`Exported ${files.size} public files to ${target}`);
}

async function pack(target) {
  const files = await readRuntime(source);
  assertTrackedInGit(source, files.keys());
  const key = process.env.BRIDGE_RELEASE_SIGNING_KEY ||
    (process.env.BRIDGE_RELEASE_SIGNING_KEY_FILE && await fs.readFile(process.env.BRIDGE_RELEASE_SIGNING_KEY_FILE, 'utf8'));
  if (!key) throw Error('Release signing key required');
  const version = JSON.parse(files.get('package.json').toString()).version;
  const tag = process.env.RELEASE_TAG || (process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : '');
  if (!validVersion(version) || (tag && tag !== 'v' + version)) {
    throw Error('Release tag must match package.json');
  }
  const [bundle, signature] = makeBundle(version, files, key);
  openBundle(bundle, signature, version);
  await fs.mkdir(target);
  await writeFiles(path.join(target, 'windows'), files);
  await writeFiles(target, [[bundleName, bundle], [signatureName, signature]]);
  await writeFiles(path.join(target, 'windows'), [[bundleName, bundle], [signatureName, signature]]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, ...args] = process.argv.slice(2);
  const argument = action === 'snapshot' ? args.find(arg => arg !== '--strict-git') : args[0];
  if (action === 'snapshot' && argument) await snapshot(path.resolve(argument), args.includes('--strict-git') || process.env.CI === 'true');
  else if (action === 'pack') await pack(path.resolve(argument || 'release-out'));
  else if (action === 'hash' && argument) {
    const input = path.resolve(argument);
    console.log(createHash('sha256').update(await fs.readFile(input)).digest('hex') + '  ' + path.basename(input));
  } else {
    console.error('Usage: node scripts/release.mjs snapshot <empty-path> [--strict-git] | pack [new-path] | hash <file>');
    process.exitCode = 1;
  }
}
