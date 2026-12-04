import path from 'node:path';
import {lstat, opendir, realpath, writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';

export function isSensitiveSegment(name) {
  return /^\.env/i.test(name) || /^\.git$/i.test(name) ||
    /^(?:\.npmrc|\.pypirc|\.netrc|_netrc|\.htpasswd)$/i.test(name) ||
    /^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)$/i.test(name) ||
    /\.(?:pem|key|p12|pfx|jks|keystore|ppk)$/i.test(name);
}

// agy performs the actual read. This hook only inspects the proposed path and its metadata.
async function inspect(root, tool) {
  if (!root || !['read_file','view_file','list_dir'].includes(tool?.name)) return false;
  const directory = tool.name === 'list_dir';
  const field = directory ? 'DirectoryPath' : tool.name === 'read_file' ? 'Path' : 'AbsolutePath';
  if (['DirectoryPath','Path','AbsolutePath'].some(key => key !== field && Object.hasOwn(tool.args ?? {},key))) return false;
  const target = tool.args?.[field];
  if (typeof target !== 'string' || !path.isAbsolute(target) || /[\x00-\x1f]/.test(target)) return false;
  const relative = path.relative(root,target);
  if (relative === '..' || relative.startsWith('..'+path.sep) || path.isAbsolute(relative)) return false;
  if (relative && relative.split(/[\\/]/).some(isSensitiveSegment)) return false;
  // Pass only unambiguous ordinary names to the native reader, including on Windows.
  if (target.split(/[\\/]/).some((p,i) => p === '..' || p === '.' || /[. ]$/.test(p) ||
      (i > 0 && /[:*?"<>|]/.test(p)) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(p))) return false;
  const info = await lstat(target);
  if (info.isSymbolicLink()) return false;
  const actual = await realpath(target);
  if (path.relative(path.resolve(root,relative),actual)) return false;
  if (info.isDirectory()) return {actual,directory:true};
  if (!directory && info.isFile() && info.nlink === 1) return {actual,directory:false};
  return false;
}

export async function decide(root, tool, listings) {
  if (tool?.name === 'finish') return {decision:'allow'};
  const item = await inspect(root,tool);
  if (!item) return {decision:'deny',reason:'Bridge permits only native non-credential reads inside the requested project.'};
  if (!item.directory || tool.name === 'list_dir') return {decision:'allow'};
  // 1.5.21 exposes only read_file on some models. Supply a listing on demand, never file contents.
  const entries = [];
  let truncated = false;
  for await (const entry of await opendir(item.actual)) {
    if (isSensitiveSegment(entry.name)) continue;
    if (entry.isFile()) {
      const info = await lstat(path.join(item.actual,entry.name)).catch(() => undefined);
      if (!info?.isFile() || info.nlink !== 1) continue;
    } else if (!entry.isDirectory()) continue;
    if (entries.length >= 2000) {truncated = true; break;}
    entries.push({name:entry.name,directory:entry.isDirectory()});
  }
  if (!listings || path.relative(listings,await realpath(listings))) throw Error('invalid_listing_directory');
  const file = path.join(listings,randomUUID()+'.json');
  await writeFile(file,JSON.stringify({directory:item.actual,entries,truncated}),{flag:'wx',mode:0o600});
  return {decision:'allow',overwrite:{[tool.name === 'view_file' ? 'AbsolutePath' : 'Path']:file}};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  let response = {decision:'deny',reason:'Bridge could not verify this project read.'};
  const listings = Buffer.from(process.argv[3] ?? '', 'base64url').toString('utf8');
  try {
    let input = '';
    for await (const chunk of process.stdin) {
      input += chunk;
      if (input.length > 4 * 1024 * 1024) throw Error();
    }
    const root = Buffer.from(process.argv[2] ?? '', 'base64url').toString('utf8');
    response = await decide(root,JSON.parse(input).toolCall,listings);
  } catch { /* A malformed request or an unresolved path is denied. */ }
  if (response.decision === 'deny' && listings && !path.relative(listings,await realpath(listings))) {
    // Record only that a tool was denied. Never persist tool arguments or file contents.
    await writeFile(path.join(listings,'guard-denied'),'1',{flag:'wx',mode:0o600}).catch(()=>{});
  }
  console.log(JSON.stringify(response));
}
