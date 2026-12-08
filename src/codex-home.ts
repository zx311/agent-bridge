import path from 'node:path';
import os from 'node:os';
import * as fs from 'node:fs/promises';

async function isIndependentHome(home: string) {
  const nativeHome = path.join(os.homedir(),'.codex');
  const realNativeHome = await fs.realpath(nativeHome).catch(error => {
    if (error.code === 'ENOENT') return nativeHome;
    throw error;
  });
  const realHome = await fs.realpath(home);
  const separate = (relative: string) => path.isAbsolute(relative) || relative === '..' || relative.startsWith('..'+path.sep);
  return separate(path.relative(realNativeHome,realHome)) && separate(path.relative(realHome,realNativeHome));
}

export async function hasBlockingCodexConfig(home: string) {
  const file = path.join(home,'config.toml');
  const entry = await fs.lstat(file).catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!entry) return false;
  // Accept only Codex's own project trust and Windows sandbox records. Keep arbitrary TOML out.
  const limit = 64 * 1024;
  if (!entry.isFile() || entry.size > limit || !(await isIndependentHome(home))) return true;
  const handle = await fs.open(file,'r');
  try {
    const bytes = Buffer.alloc(limit + 1);
    const {bytesRead} = await handle.read(bytes);
    if (bytesRead !== entry.size) return true;
    const lines = bytes.subarray(0,bytesRead).toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => /[^ \t]/.test(line));
    if (!lines.length) return false;
    if (lines.length % 2) return true;
    for (let index = 0; index < lines.length; index += 2) {
      if (/^[ \t]*\[windows\][ \t]*$/.test(lines[index])) {
        if (!/^[ \t]*sandbox[ \t]*=[ \t]*(?:"(?:elevated|unelevated)"|'(?:elevated|unelevated)')[ \t]*$/.test(lines[index+1])) return true;
        continue;
      }
      const section = /^[ \t]*\[projects\.(?:'([^'\x00-\x1f\x7f]+)'|("(?:[^"\\\x00-\x1f\x7f]|\\["\\])+"))\][ \t]*$/.exec(lines[index]);
      if (!section || !/^[ \t]*trust_level[ \t]*=[ \t]*"(?:trusted|untrusted)"[ \t]*$/.test(lines[index+1])) return true;
      const project = section[1] ?? JSON.parse(section[2]);
      if (!path.isAbsolute(project)) return true;
    }
    return false;
  } finally {await handle.close();}
}
