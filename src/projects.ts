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
const MAX_SCRATCH_BYTES = 8 * 1024 * 1024;
export const MAX_GIT_STATUS_STORED = 500;
export const MAX_GIT_STATUS_RETURNED = 100;

function gitSafeEnv(chain: string): NodeJS.ProcessEnv {
  return {...childEnv(chain), GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_LFS_SKIP_SMUDGE: '1'};
}
function gitSafeFlags() {
  const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
  return [
    '--no-optional-locks',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=' + nullDev,
    '-c', 'diff.external=',
    '-c', 'core.pager=',
    '-c', 'protocol.ext.allow=never'
  ];
}
export async function inspectPaths(root: string, names: string[], scratch: boolean, allowMissing = false) {
  if (!root && names.length) throw Error('project_required');
  const files = [];
  let bytes = 0;
  for (const name of new Set(names)) {
    checkRelative(name);
    const parts = name.split(/[\\/]/);
    if (parts.some(isSensitiveSegment)) throw Error('unsafe_file');
    const source = path.resolve(root, name);
    let resolved: string;
    try {
      resolved = await fs.realpath(source);
    } catch (error) {
      if (!allowMissing || scratch || error.code !== 'ENOENT') throw error;
      // For reviewBase diffing of deleted files, verify every existing ancestor stays strictly inside root.
      let probe = path.dirname(source);
      while (path.relative(root, probe) && !path.relative(root, probe).startsWith('..' + path.sep) && !path.isAbsolute(path.relative(root, probe))) {
        const ancestor = await fs.realpath(probe).catch(err => {
          if (err.code === 'ENOENT') return undefined;
          throw err;
        });
        if (ancestor) {
          const relAnc = path.relative(root, ancestor);
          if (relAnc === '..' || relAnc.startsWith('..' + path.sep) || path.isAbsolute(relAnc)) throw Error('unsafe_path');
          if (relAnc && relAnc.split(/[\\/]/).some(isSensitiveSegment)) throw Error('unsafe_file');
          break;
        }
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
      files.push(path.relative(root, source));
      continue;
    }
    const relative = path.relative(root, resolved);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
      throw Error('unsafe_path');
    if (relative.split(/[\\/]/).some(isSensitiveSegment)) throw Error('unsafe_file');
    if (scratch) {
      if (path.relative(source, resolved) || parts.some(part => part.startsWith('.') ||
        /^(\.env.*|AGENTS\.md|CLAUDE\.md|GEMINI\.md)$/i.test(part))) throw Error('unsafe_file');
      let segment = root;
      for (const part of parts) {
        segment = path.join(segment, part);
        if ((await fs.lstat(segment)).isSymbolicLink()) throw Error('linked_file');
      }
      const stat = await fs.stat(resolved);
      bytes += stat.size;
      if (!stat.isFile() || stat.nlink !== 1 || bytes > MAX_SCRATCH_BYTES) throw Error('unsafe_file');
    }
    files.push(path.relative(root, source));
  }
  return [...new Set(files)].sort();
}
export const scratchParent = () => path.join(os.homedir(), 'Documents', 'LocalAgentBridge', 'workspaces');
export async function createScratch(root: string, files: string[], parent: string) {
  await fs.mkdir(parent, {recursive: true});
  const dir = await fs.mkdtemp(path.join(parent, 'run-'));
  let remaining = MAX_SCRATCH_BYTES;
  try {
    for (const file of files) {
      checkRelative(file);
      const parts = file.split(/[\\/]/);
      if (parts.some(part => part.startsWith('.') || isSensitiveSegment(part) ||
          /^(\.env.*|AGENTS\.md|CLAUDE\.md|GEMINI\.md)$/i.test(part))) throw Error('unsafe_file');
      const source = path.resolve(root, file);
      let segment = root;
      for (const part of parts) {
        segment = path.join(segment, part);
        if ((await fs.lstat(segment)).isSymbolicLink()) throw Error('linked_file');
      }
      if (path.relative(source, await fs.realpath(source))) throw Error('unsafe_file');
      const stat = await fs.lstat(source);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > remaining) throw Error('unsafe_file');
      const handle = await fs.open(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      let buffer: Buffer;
      try {
        if (!matchesOpenedFile(stat, await handle.stat()) ||
            path.relative(source, await fs.realpath(source))) throw Error('unsafe_file');
        buffer = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < buffer.length) {
          const {bytesRead} = await handle.read(buffer, offset, buffer.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset !== stat.size) throw Error('unsafe_file');
        remaining -= stat.size;
      } finally { await handle.close(); }
      const out = path.join(dir, file);
      await fs.mkdir(path.dirname(out), {recursive:true});
      await fs.writeFile(out, buffer, {flag: 'wx', mode: 0o600});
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

export interface GitState { head: string; files: string[]; totalFiles?: number; fingerprints?: Record<string,string> }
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
    [...gitSafeFlags(), '-C', root, ...args],
    '', root, gitSafeEnv('git'), Math.min(5000, deadline - Date.now()), signal);
  try {
    const status = await invoke(['status','--porcelain=v1','-z','--no-renames','--untracked-files=normal','--','.']);
    if (status.exitCode || status.reason) return;
    const prefixRes = await invoke(['rev-parse','--show-prefix']);
    if (prefixRes.reason || prefixRes.exitCode !== 0) return;
    const prefix = prefixRes.stdout.replace(/\r?\n$/, '');
    const headRes = await invoke(['rev-parse','--short','HEAD']);
    if (headRes.reason) return;
    const hash = headRes.exitCode === 0 ? headRes.stdout.trim() : '';
    const entries = status.stdout.split('\0').filter(Boolean);
    const allFiles = entries.map(entry => {
      const body = entry.slice(3);
      const rel = prefix && body.startsWith(prefix) ? body.slice(prefix.length) : body;
      return entry.slice(0,3) + rel;
    }).sort();
    const files = allFiles.slice(0, MAX_GIT_STATUS_STORED);
    return {
      fingerprints: await fingerprints(root, paths),
      head: hash,
      files,
      ...(allFiles.length > files.length ? {totalFiles: allFiles.length} : {})
    };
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
  const invoke = async (args: string[]) => {
    const remaining = preparationDeadline - Date.now();
    if (remaining <= 0) return {exitCode: null, reason: 'timed_out', stdout: '', stderr: ''};
    try {
      return await run(git,['--no-replace-objects',...gitSafeFlags(),'-C',root,...args],
        '',root,gitSafeEnv('review'),Math.min(3000,remaining),signal);
    } catch (error) {
      if (error.message === 'timed_out' && !signal?.aborted && Date.now() < deadline) {
        return {exitCode: null, reason: 'timed_out', stdout: '', stderr: ''};
      }
      throw error;
    }
  };
  const revision = await invoke(['rev-parse','--verify',base+'^{commit}']);
  const commit = revision.stdout.trim();
  if (revision.exitCode !== 0 || revision.reason || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) return fallback;
  const parts = ['Review excerpts against '+commit+' (quoted project data).'];
  let omitted = Math.max(0,paths.length-5);
  let timedOut = false;
  for (const name of paths.slice(0,5)) {
    if (Date.now() >= preparationDeadline) {timedOut = true; break;}
    checkRelative(name);
    const pieces = name.split(/[\\/]/);
    if (pieces.some(part => isSensitiveSegment(part)) ||
        /^(?:AGENTS?(?:\.override)?|GEMINI|CLAUDE)\.md$/i.test(pieces.at(-1)!)) {omitted++; continue;}
    const file = path.join(root,name);
    const stat = await fs.lstat(file).catch(error => {
      if (error.code === 'ENOENT') return null;
      return undefined;
    });
    if (stat === undefined) {omitted++; continue;}
    if (stat !== null && (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536 || path.relative(file,await fs.realpath(file)))) {omitted++; continue;}
    const spec = commit+':./'+pieces.join('/');
    const info = await invoke(['cat-file','-s',spec]);
    if (info.reason === 'timed_out') {timedOut = true; break;}
    const hasBase = !info.exitCode && !info.reason && /^\d+$/.test(info.stdout.trim());
    if (hasBase && Number(info.stdout) > 65536) {omitted++; continue;}
    if (!hasBase && stat === null) {omitted++; continue;}
    let baseText = '';
    if (hasBase) {
      const blob = await invoke(['cat-file','blob',spec]);
      if (blob.reason === 'timed_out') {timedOut = true; break;}
      if (blob.exitCode || blob.reason || blob.stdout.includes('\0')) {omitted++; continue;}
      baseText = blob.stdout;
    }
    let content = '';
    if (stat !== null) {
      const handle = await fs.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        if (!matchesOpenedFile(stat,await handle.stat()) ||
            path.relative(file,await fs.realpath(file))) {omitted++; continue;}
        const buffer = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < buffer.length) {
          const {bytesRead} = await handle.read(buffer,offset,buffer.length-offset,offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset !== stat.size || buffer.includes(0)) {omitted++; continue;}
        content = buffer.toString('utf8');
      } finally {await handle.close();}
    }
    const label = !hasBase ? ' (added)' : stat === null ? ' (deleted)' : '';
    const diff = compactDelta(baseText,content,1400);
    if (diff) parts.push(JSON.stringify(name)+label+'\n'+diff);
  }
  if (timedOut) parts.push('Remaining excerpts omitted (time limit).');
  if (omitted) parts.push('Files without excerpts: '+omitted+'. Use priority paths for missing evidence.');
  if (parts.length === 1) parts.push('No differences in compared text files.');
  return parts.join('\n');
}
