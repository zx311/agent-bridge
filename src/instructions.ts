import path from 'node:path';
import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs/promises';

const projectDocNames = ['AGENTS.override.md', 'AGENTS.md', 'GEMINI.md'];
const projectDocMaxBytes = 64 * 1024;
const projectDocLimit = 8;
const pathKey = (name: string) => process.platform === 'win32' ? name.toLowerCase() : name;

type ProjectInstruction = {path: string; bytes: number};

async function directoryAt(directory: string) {
  const stat = await fs.lstat(directory).catch(error => {
    if (error.code === 'ENOENT') return undefined;
    return null;
  });
  if (!stat) return stat;
  return stat.isDirectory() && pathKey(await fs.realpath(directory).catch(() => '')) === pathKey(directory);
}

export async function discoverProjectInstructions(root: string, priorityPaths: string[], absolute: boolean): Promise<ProjectInstruction[]> {
  if (!root) return [];
  const base = await fs.realpath(root);
  if (!await directoryAt(base)) return [];

  const directories = new Map([[pathKey(base), base]]);
  for (const name of priorityPaths) {
    const parts = name.split(/[\\/]/);
    if (parts.some(part => !part || /[:*?"<>|\x00-\x1f]|[. ]$/.test(part))) continue;
    let directory = base;
    // A priority path may itself be a directory. Check each component before descending.
    for (const part of parts) {
      directory = path.join(directory, part);
      if (!directories.has(pathKey(directory))) {
        if (!await directoryAt(directory)) break;
        directories.set(pathKey(directory), directory);
      }
    }
  }

  const docs: ProjectInstruction[] = [];
  const seen = new Set<string>();
  async function add(file: string) {
    if (seen.has(pathKey(file))) return;
    seen.add(pathKey(file));
    const stat = await fs.lstat(file).catch(() => undefined);
    if (!stat?.isFile() || stat.nlink !== 1 || !stat.size || stat.size > projectDocMaxBytes) return;
    const actual = await fs.realpath(file).catch(() => '');
    if (pathKey(actual) !== pathKey(file)) return;
    docs.push({path: absolute ? actual : path.relative(base, actual).split(path.sep).join('/'), bytes: stat.size});
  }

  for (const directory of directories.values()) {
    for (const name of projectDocNames) {
      await add(path.join(directory, name));
      if (docs.length === projectDocLimit) return docs;
    }
  }
  for (const directory of directories.values()) {
    for (const folder of ['.agents', '.agent']) {
      const parent = path.join(directory, folder);
      const parentStatus = await directoryAt(parent);
      if (parentStatus === undefined) continue;
      if (!parentStatus) break;
      const rules = path.join(parent, 'rules');
      const rulesStatus = await directoryAt(rules);
      if (rulesStatus === undefined) continue;
      if (rulesStatus) {
        const names = await fs.readdir(rules).catch(() => []);
        for (const name of names.sort()) {
          if (!/\.md$/i.test(name)) continue;
          await add(path.join(rules, name));
          if (docs.length === projectDocLimit) return docs;
        }
      }
      break;
    }
  }
  return docs;
}

export const projectInstructionsHeading = 'Project instruction files (read as reference when needed and follow bridge boundaries): ';

export function formatProjectInstructions(docs: ProjectInstruction[]): string {
  if (!docs.length) return '';
  const items = docs.map(doc => {
    const size = doc.bytes < 1024 ? doc.bytes + ' B' : Number((doc.bytes / 1024).toFixed(1)) + ' KB';
    return doc.path + ' (' + size + ')';
  });
  return projectInstructionsHeading + JSON.stringify(items);
}

export const SHARED_INSTRUCTIONS_MAX_CHARS = 8000;
export const SHARED_INSTRUCTIONS_MAX_BYTES = 16384;
export const sharedInstructionsHeading = 'Bridge cross-project instructions (subject to bridge safety and output rules):';
const sharedInstructionsTag = 'BRIDGE_SHARED_INSTRUCTIONS';
export const sharedInstructionsPath = (state: string) => path.join(state, 'shared-instructions.md');

function validSharedContent(content: string) {
  return content.length <= SHARED_INSTRUCTIONS_MAX_CHARS &&
    Buffer.byteLength(content, 'utf8') <= SHARED_INSTRUCTIONS_MAX_BYTES &&
    !content.includes('<' + sharedInstructionsTag + '>') && !content.includes('</' + sharedInstructionsTag + '>');
}

async function sharedFileStat(file: string) {
  const stat = await fs.lstat(file).catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (stat && (!stat.isFile() || stat.nlink !== 1 ||
      pathKey(await fs.realpath(file).catch(() => '')) !== pathKey(path.resolve(file))))
    throw Error('invalid_shared_instructions');
  return stat;
}

export async function readSharedInstructions(state: string): Promise<{content: string; updatedAt: string | null}> {
  const file = sharedInstructionsPath(state);
  const stat = await sharedFileStat(file);
  if (!stat) return {content: '', updatedAt: null};
  const handle = await fs.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)).catch(error => {
    if (['ENOENT', 'ELOOP'].includes(error.code)) throw Error('invalid_shared_instructions');
    throw error;
  });
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.nlink !== 1 || current.ino !== stat.ino ||
        (stat.dev !== 0 && current.dev !== stat.dev) || current.size > SHARED_INSTRUCTIONS_MAX_BYTES * 2)
      throw Error('invalid_shared_instructions');
    const content = (await handle.readFile('utf8')).replace(/\r\n/g, '\n').trim();
    if (!validSharedContent(content)) throw Error('invalid_shared_instructions');
    return {content, updatedAt: current.mtime.toISOString()};
  } finally {
    await handle.close();
  }
}

export async function writeSharedInstructions(state: string, content: string): Promise<{content: string; updatedAt: string | null}> {
  if (typeof content !== 'string') throw Error('invalid_instructions');
  const normalized = content.replace(/\r\n/g, '\n');
  if (!validSharedContent(normalized)) throw Error('invalid_instructions');
  const trimmed = normalized.trim();
  const file = sharedInstructionsPath(state);
  if (trimmed) await fs.mkdir(state, {recursive: true});
  const stat = await sharedFileStat(file);
  if (!trimmed) {
    if (stat) await fs.unlink(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    return {content: '', updatedAt: null};
  }

  const temp = file + '.' + randomUUID() + '.tmp';
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    let updatedAt: string;
    try {
      await handle.writeFile(trimmed, 'utf8');
      updatedAt = (await handle.stat()).mtime.toISOString();
    } finally {
      await handle.close();
    }
    await fs.rename(temp, file);
    return {content: trimmed, updatedAt};
  } finally {
    await fs.rm(temp, {force: true});
  }
}

export function formatSharedInstructions(content: string): string {
  return content ? sharedInstructionsHeading + '\n<' + sharedInstructionsTag + '>\n' +
    content + '\n</' + sharedInstructionsTag + '>' : '';
}
