import path from 'node:path';
import {isSensitiveSegment} from './adapters/agy-guard.mjs';
import os from 'node:os';
import {createHash} from 'node:crypto';
import type {Stats} from 'node:fs';
import * as fs from 'node:fs/promises';
import {run, childEnv} from './runner.ts';

export async function projectRoot(value?: string) {
  if (value === undefined) return '';
  if (!path.isAbsolute(value)) throw Error('invalid_project');
  const root = await fs.realpath(value);
  if (!(await fs.stat(root)).isDirectory()) throw Error('invalid_project');
  return root;
}
export function checkRelative(name: string) {
  if (typeof name !== 'string' || !name || path.win32.isAbsolute(name) ||
      name.split(/[\\/]/).some(part => !part || part === '..' || part === '.' ||
      /[:*?"<>|\x00-\x1f]|[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)))
    throw Error('unsafe_path');
}
export async function inspectPaths(root: string, names: string[], scratch: boolean) {
  if (!root && names.length) throw Error('project_required');
  const files = [];
  let bytes = 0;
  for (const name of new Set(names)) {
    checkRelative(name);
    const source = path.resolve(root, name);
    const resolved = await fs.realpath(source);
    const relative = path.relative(root, resolved);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
      throw Error('unsafe_path');
    if (scratch) {
      if (path.relative(source, resolved) || name.split(/[\\/]/).some(part => part.startsWith('.') ||
        /^(\.env.*|AGENTS\.md|CLAUDE\.md|GEMINI\.md)$/i.test(part))) throw Error('unsafe_file');
      let segment = root;
      for (const part of name.split(/[\\/]/)) {
        segment = path.join(segment, part);
        if ((await fs.lstat(segment)).isSymbolicLink()) throw Error('linked_file');
      }
      const stat = await fs.stat(resolved);
      bytes += stat.size;
      if (!stat.isFile() || stat.nlink !== 1 || bytes > 8 * 1024 * 1024) throw Error('unsafe_file');
    }
    files.push(path.relative(root, source));
  }
  return [...new Set(files)].sort();
}
export const scratchParent = () => path.join(os.homedir(), 'Documents', 'LocalAgentBridge', 'workspaces');
export async function createScratch(root: string, files: string[], parent: string) {
  await fs.mkdir(parent, {recursive: true});
  const dir = await fs.mkdtemp(path.join(parent, 'run-'));
  try {
    for (const file of files) {
      const out = path.join(dir, file);
      await fs.mkdir(path.dirname(out), {recursive:true});
      await fs.copyFile(path.join(root, file), out, fs.constants.COPYFILE_EXCL);
    }
    return dir;
  } catch (error) { await fs.rm(dir, {recursive:true, force:true}); throw error; }
}
export async function resumeScratch(dir: string, parent: string) {
  const base = await fs.realpath(parent);
  const actual = await fs.realpath(dir).catch(() => { throw Error('scratch_missing'); });
  if (path.relative(base, path.dirname(actual)) || !/^run-[\w-]+$/.test(path.basename(actual)) ||
      path.relative(dir, actual) || !(await fs.stat(actual)).isDirectory()) throw Error('invalid_scratch');
  return actual;
}

export interface GitState { head: string; files: string[]; fingerprints?: Record<string,string> }
function matchesOpenedFile(stat: Stats, opened: Stats) {
  // Windows lstat can report device 0 even when fstat has a volume ID.
  return opened.isFile() && opened.ino === stat.ino && (stat.dev === 0 || opened.dev === stat.dev) &&
    opened.nlink === 1 && opened.size === stat.size;
}

async function fingerprints(root: string, paths: string[]) {
  const result: Record<string,string> = Object.create(null);
  let remaining = 4 * 1024 * 1024;
  for (const name of paths.slice(0,32)) {
    const file = path.resolve(root,name);
    try {
      checkRelative(name);
      if (path.relative(file,await fs.realpath(file))) continue;
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > remaining) continue;
      const handle = await fs.open(file,'r');
      try {
        if (!matchesOpenedFile(stat,await handle.stat())) continue;
        if (path.relative(file,await fs.realpath(file))) continue;
        const buffer = Buffer.alloc(stat.size);
        remaining -= stat.size;
        let offset = 0;
        while (offset < buffer.length) {
          const {bytesRead} = await handle.read(buffer,offset,buffer.length-offset,offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset === stat.size) result[name] = createHash('sha256').update(buffer).digest('hex');
      } finally {await handle.close();}
    } catch { /* Files can disappear during a turn. */ }
  }
  return result;
}
export function observedPaths(before?: GitState, after?: GitState) {
  if (!before || !after) return undefined;
  const old = new Set(before.files), current = new Set(after.files);
  const removed = before.files.filter(entry => !current.has(entry));
  const added = after.files.filter(entry => !old.has(entry));
  const names = [...removed,...added].map(entry => entry.slice(3));
  return [...new Set([...names,...editedPaths(before.fingerprints,after.fingerprints)])].sort();
}
function editedPaths(before: Record<string,string> = {}, after: Record<string,string> = {}) {
  return Object.keys(after).filter(name => Object.hasOwn(before,name) && before[name] !== after[name]).map(name=>name.split(path.sep).join('/'));
}
async function findGit() {
  // Resolve from absolute PATH entries before switching cwd to the caller's project.
  let git: string | undefined;
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir))) {
    const candidate = path.join(dir, process.platform === 'win32' ? 'git.exe' : 'git');
    if ((await fs.stat(candidate).catch(() => undefined))?.isFile()) { git = candidate; break; }
  }
  return git;
}
export async function gitState(root: string, deadline: number, signal?: AbortSignal, paths: string[] = []): Promise<GitState | undefined> {
  if (!root) return;
  const git = await findGit();
  if (!git) return;
  const invoke = (args: string[]) => run(git,
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', root, ...args],
    '', root, childEnv('antigravity>codex'), Math.min(5000, deadline - Date.now()), signal);
  try {
    const status = await invoke(['status','--porcelain=v1','-z','--no-renames','--untracked-files=all','--','.']);
    if (status.exitCode || status.reason) return;
    const revision = await invoke(['rev-parse','--show-prefix','--short','HEAD']);
    if (revision.reason) return;
    const [prefix, hash] = revision.stdout.split(/\r?\n/);
    const entries = status.stdout.split('\0').filter(Boolean);
    const files = entries.map(entry => entry.slice(0,3) + entry.slice(3 + prefix.length)).sort();
    return {fingerprints:await fingerprints(root,paths), head: revision.exitCode === 0 ? hash : '', files};
  } catch (error) {
    if (signal?.aborted || Date.now() >= deadline) throw error;
    return;
  }
}
export function changes(previous, current?: GitState) {
  if (!current || !previous || !Array.isArray(previous.lastDirtyFiles)) return '';
  const before = new Set<string>(previous.lastDirtyFiles);
  const after = new Set(current.files);
  const entries = [...current.files.filter(file => !before.has(file)).map(file => '+ ' + file),
    ...[...before].filter(file => !after.has(file)).map(file => '- ' + file)];
  entries.push(...editedPaths(previous.lastFingerprints,current.fingerprints).map(name => "edited " + name));
  if (!entries.length && previous.lastGitHead === current.head) return '';
  return 'Git changes since previous turn: ' + JSON.stringify({
    previousHead: previous.lastGitHead, head: current.head, entries: entries.slice(0, 30), total: entries.length
  });
}

// Preserve line numbers and a small amount of surrounding evidence. Common
// runs are elided; bounded lookahead avoids quadratic work on unrelated texts.
function compactDelta(original: string, current: string, budget: number) {
  const left = original.replaceAll('\r\n','\n').split('\n');
  const right = current.replaceAll('\r\n','\n').split('\n');
  const lines: string[] = [];
  let i = 0, j = 0, size = 0;
  while (i < left.length || j < right.length) {
    if (i < left.length && j < right.length && left[i] === right[j]) {i++; j++; continue;}
    const hunk = ['@@ -' + (i+1) + ' +' + (j+1) + ' @@'];
    if (i && j && left[i-1] === right[j-1]) hunk.push(' ' + right[j-1]);
    let oldCount = Math.min(32,left.length-i), newCount = Math.min(32,right.length-j);
    let distance = Infinity;
    for (let a=0; a<Math.min(32,left.length-i); a++) {
      for (let b=0; b<Math.min(32,right.length-j); b++) {
        if (a+b < distance && left[i+a] === right[j+b]) {
          oldCount=a; newCount=b; distance=a+b;
        }
      }
    }
    hunk.push(...left.slice(i,i+oldCount).map(line=>'-'+line),...right.slice(j,j+newCount).map(line=>'+'+line));
    i+=oldCount; j+=newCount;
    if (j<right.length && right[j] === left[i]) hunk.push(' '+right[j]);
    const text = hunk.join('\n');
    if (size + text.length + 1 > budget) {
      lines.push(text.slice(0,Math.max(0,budget-size)),'[diff truncated]');
      break;
    }
    lines.push(text);
    size += text.length+1;
  }
  return lines.join('\n');
}

export async function reviewPatch(root: string, paths: string[], base: string, deadline: number, signal?: AbortSignal) {
  const git = await findGit();
  const preparationDeadline = Math.min(deadline,Date.now()+4000);
  const fallback = 'Baseline diff unavailable. Use the supplied question, excerpts and priority paths.';
  if (!git) return fallback;
  const invoke = (args: string[]) => run(git,['--no-replace-objects','--no-optional-locks','-C',root,...args],
    '',root,childEnv('review'),Math.min(3000,preparationDeadline-Date.now()),signal);
  const revision = await invoke(['rev-parse','--verify',base+'^{commit}']);
  const commit = revision.stdout.trim();
  if (revision.exitCode !== 0 || revision.reason || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) return fallback;
  const parts = ['Review excerpts against '+commit+' (quoted project data).'];
  let omitted = Math.max(0,paths.length-8);
  for (const name of paths.slice(0,8)) {
    if (Date.now() >= preparationDeadline) {parts.push('Remaining excerpts omitted (time limit).'); break;}
    checkRelative(name);
    const pieces = name.split(/[\\/]/);
    if (pieces.some(part => part.startsWith('.') || isSensitiveSegment(part)) ||
        /^(?:AGENTS?(?:\.override)?|GEMINI|CLAUDE)\.md$/i.test(pieces.at(-1)!)) {omitted++; continue;}
    const file = path.join(root,name);
    const stat = await fs.lstat(file).catch(()=>undefined);
    if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 65536 || path.relative(file,await fs.realpath(file))) {omitted++; continue;}
    const spec = commit+':./'+pieces.join('/');
    const info = await invoke(['cat-file','-s',spec]);
    if (info.exitCode || info.reason || !/^\d+$/.test(info.stdout.trim()) || Number(info.stdout)>65536) {omitted++; continue;}
    const blob = await invoke(['cat-file','blob',spec]);
    if (blob.exitCode || blob.reason || blob.stdout.includes('\0')) {omitted++; continue;}
    const handle = await fs.open(file,'r');
    let content: string;
    try {
      if (!matchesOpenedFile(stat,await handle.stat()) ||
          path.relative(file,await fs.realpath(file))) {omitted++; continue;}
      const buffer = Buffer.alloc(stat.size);
      if ((await handle.read(buffer,0,stat.size,0)).bytesRead !== stat.size || buffer.includes(0)) {omitted++; continue;}
      content = buffer.toString('utf8');
    } finally {await handle.close();}
    const diff = compactDelta(blob.stdout,content,1400);
    if (diff) parts.push(JSON.stringify(name)+'\n'+diff);
  }
  if (omitted) parts.push('Files without excerpts: '+omitted+'. Use priority paths for missing evidence.');
  if (parts.length === 1) parts.push('No differences in compared text files.');
  return parts.join('\n');
}
