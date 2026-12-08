import http from 'node:http';
import path from 'node:path';
import {randomBytes, timingSafeEqual} from 'node:crypto';
import * as fs from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {configureAppServerHome, loadConfig, saveConfig} from './config.ts';
import {authenticateAppServerHome, defaultAppServerHome} from './app-server-setup.ts';
import {clearStaleLock, dismissVersionChanges, runDoctor, versionChangeExpired} from './compat.ts';
import {readActiveRuns, readBindings, stateDir, withBindingsLock} from './state.ts';
import {session} from './bridge.ts';
import {readSharedInstructions, writeSharedInstructions, sharedInstructionsPath, SHARED_INSTRUCTIONS_MAX_CHARS} from './instructions.ts';
import {listTranscripts, readTranscript, type TranscriptProvider, type TranscriptRoots} from './transcripts.ts';
import {discoverModels, readCodexContextWindows} from './models.ts';
import {bridgeConfig, isManaged, resolvedNodeExe} from '../launcher.mjs';
import {repository} from './release-format.mjs';
import {checkForRelease, versionOf} from './release-update.ts';

const uiHtmlPath = fileURLToPath(new URL('./dashboard-ui.html', import.meta.url));
const repoRootDefault = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const launchLifetimeMs = 5 * 60 * 1000;
const maxLaunchTickets = 8;
export const dashboardPath = '/local-agent-bridge/';

export interface DashboardOptions {
  port?: number;
  state?: string;
  repoRoot?: string;
  configPath?: URL;
  transcriptRoots?: TranscriptRoots;
  home?: string;
  appServerLogin?: typeof authenticateAppServerHome;
  discoverModels?: typeof discoverModels;
  releaseFetch?: typeof fetch;
}

export interface DashboardHandle {
  url: string;
  origin: string;
  port: number;
  token: string;
  issueLaunchUrl(): string;
  close(): Promise<void>;
}

function safeEqual(a: string, b: string) {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function parseCookies(header?: string) {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      try {
        cookies[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
      } catch { /* Ignore malformed cookies from unrelated local origins/ports. */ }
    }
  }
  return cookies;
}

function renderSecuredHtml(template: string, token: string, nonce: string) {
  return template.replace('<head>', `<head>\n  <meta name="bridge-token" content="${token}">`)
    .replace(/<(style|script)>(?=\r?\n)/g, `<$1 nonce="${nonce}">`);
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 64 * 1024) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn: false}) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) throw Error('payload_too_large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks, size).toString('utf8');
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

async function readRecentLogs(state: string, limit = 60) {
  const dir = path.join(state, 'logs');
  const entries = await fs.readdir(dir, {withFileTypes: true}).catch(() => []);
  const files: {file: string; mtimeMs: number}[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const full = path.join(dir, entry.name);
    const stat = await fs.stat(full).catch(() => null);
    if (stat) files.push({file: full, mtimeMs: stat.mtimeMs});
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const logs = [];
  for (const item of files.slice(0, limit)) {
    try {
      const parsed = JSON.parse(await fs.readFile(item.file, 'utf8'));
      logs.push({
        runId: parsed.runId,
        provider: parsed.provider ?? 'codex',
        mode: parsed.mode,
        status: parsed.status,
        elapsedMs: parsed.elapsedMs,
        time: new Date(item.mtimeMs).toISOString()
      });
    } catch { /* Skip corrupted log entries. */ }
  }
  return logs;
}

export async function startDashboard(options: DashboardOptions = {}): Promise<DashboardHandle> {
  const state = options.state ?? stateDir();
  const repoRoot = options.repoRoot ?? repoRootDefault;
  const configPath = options.configPath ?? bridgeConfig(repoRoot);
  const transcriptRoots = {...options.transcriptRoots, state: options.transcriptRoots?.state ?? state};
  let cachedContextWindows: {appServerHome?: string; windows: ReturnType<typeof readCodexContextWindows>} | undefined;
  async function currentTranscriptRoots(provider?: TranscriptProvider): Promise<TranscriptRoots> {
    const config = await loadConfig(configPath).catch(() => undefined);
    const appServerHome = config?.appServerHome || transcriptRoots.appServerHome;
    let modelContextWindows = transcriptRoots.modelContextWindows;
    if (provider === 'codex') {
      if (!cachedContextWindows || cachedContextWindows.appServerHome !== appServerHome) {
        const windows = readCodexContextWindows({
          appServerHome,
          codexHomeDirs: options.home ? [path.join(options.home, '.codex')] : undefined
        });
        cachedContextWindows = {appServerHome, windows};
        void windows.catch(() => { if (cachedContextWindows?.windows === windows) cachedContextWindows = undefined; });
      }
      modelContextWindows = {...await cachedContextWindows.windows, ...modelContextWindows};
    }
    return {
      ...transcriptRoots,
      allowHostTranscriptScan: transcriptRoots.allowHostTranscriptScan ?? (config?.allowHostTranscriptScan === true),
      appServerHome,
      modelContextWindows,
      configDefaults: {
        codexModel: config?.defaultModel ?? undefined,
        codexEffort: config?.defaultEffort ?? undefined,
        agyModel: config?.agyModel ?? undefined,
        agyEffort: config?.agyEffort ?? undefined
      }
    };
  }
  const token = randomBytes(32).toString('hex');
  const pageToken = randomBytes(32).toString('hex');
  const launchTickets = new Map<string, number>();
  const uiHtml = await fs.readFile(uiHtmlPath, 'utf8');

  let cachedDoctor: ReturnType<typeof runDoctor> | undefined;
  let cachedModels: ReturnType<typeof discoverModels> | undefined;
  let releaseCheck: ReturnType<typeof latestRelease> | undefined;
  let appServerSetup: AbortController | undefined;
  let actualPort = options.port ?? 0;
  let configWrites = Promise.resolve();
  function refreshDoctor(acknowledgeVersionChanges = false) {
    const pending = runDoctor({repoRoot, state, configPath, home: options.home, acknowledgeVersionChanges});
    cachedDoctor = pending;
    void pending.catch(() => { if (cachedDoctor === pending) cachedDoctor = undefined; });
    return pending;
  }

  function updateConfig<T>(update: () => Promise<T>): Promise<T> {
    const pending = configWrites.then(() => withBindingsLock(state, update));
    configWrites = pending.then(() => {}, () => {});
    return pending;
  }

  async function currentRelease() {
    const version = await versionOf(repoRoot).catch(error => {
      if (repoRoot !== repoRootDefault && error.code === 'ENOENT') return versionOf(repoRootDefault);
      throw error;
    });
    return {current: version, managed: isManaged(repoRoot), nodeExe: resolvedNodeExe()};
  }

  async function latestRelease() {
    const {current, managed, nodeExe} = await currentRelease();
    const result = await checkForRelease(current, options.releaseFetch);
    return {...result, managed, nodeExe, releaseUrl: `https://github.com/${repository}/releases/tag/v${result.latest}`};
  }

  const instructionsResponse = (enabled: boolean, saved: Awaited<ReturnType<typeof readSharedInstructions>>) => ({
    enabled, ...saved, path: sharedInstructionsPath(state), maxChars: SHARED_INSTRUCTIONS_MAX_CHARS
  });

  const json = (res: http.ServerResponse, code: number, payload: unknown) => {
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(JSON.stringify(payload));
  };

  const server = http.createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? '';
      if (host !== `127.0.0.1:${actualPort}` && host !== `localhost:${actualPort}`) {
        json(res, 403, {error: 'invalid_host'});
        return;
      }
      const parsedUrl = new URL(req.url ?? '/', `http://${host}`);
      const pathname = parsedUrl.pathname;
      const isApi = pathname.startsWith('/api/');
      const headerToken = req.headers['x-bridge-token'];
      const hasValidToken = typeof headerToken === 'string' && safeEqual(headerToken, token);
      if (parsedUrl.searchParams.has('token') || (isApi && !hasValidToken)) {
        json(res, 401, {error: 'unauthorized'});
        return;
      }

      const originHeader = req.headers.origin;
      const requiresOrigin = isApi && (req.method === 'POST' || req.method === 'PUT');
      if ((originHeader !== undefined || requiresOrigin) &&
          originHeader !== `http://127.0.0.1:${actualPort}` && originHeader !== `http://localhost:${actualPort}`) {
        json(res, 403, {error: 'forbidden_origin'});
        return;
      }

      if ((pathname === '/' || pathname === dashboardPath) && (req.method === 'GET' || req.method === 'HEAD')) {
        const cookieName = `lab_page_${actualPort}`;
        const ticket = req.method === 'GET' ? parsedUrl.searchParams.get('launch') : null;
        if (ticket !== null) {
          const expiresAt = launchTickets.get(ticket);
          launchTickets.delete(ticket);
          if (expiresAt === undefined || Date.now() >= expiresAt) {
            json(res, 401, {error: 'unauthorized'});
            return;
          }
          res.writeHead(302, {
            Location: dashboardPath,
            'Set-Cookie': `${cookieName}=${pageToken}; HttpOnly; SameSite=Strict; Path=${dashboardPath}`,
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer'
          });
          res.end();
          return;
        }
        const cookieToken = parseCookies(req.headers.cookie)[cookieName] ?? '';
        if (pathname !== dashboardPath || (!hasValidToken && !safeEqual(cookieToken, pageToken))) {
          json(res, 401, {error: 'unauthorized'});
          return;
        }
        const nonce = randomBytes(18).toString('base64');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Local-Agent-Bridge': 'dashboard',
          'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'`
        });
        res.end(req.method === 'GET' ? renderSecuredHtml(uiHtml, token, nonce) : undefined);
        return;
      }

      if (!isApi) {
        json(res, 404, {error: 'not_found'});
        return;
      }

      if (pathname === '/api/version' && req.method === 'GET') {
        json(res, 200, await currentRelease());
        return;
      }
      if (pathname === '/api/version/check' && req.method === 'POST') {
        const pending = releaseCheck ??= latestRelease();
        try {
          json(res, 200, await pending);
        } catch {
          json(res, 502, {error: 'update_check_failed'});
        } finally {
          if (releaseCheck === pending) releaseCheck = undefined;
        }
        return;
      }
      if (pathname === '/api/doctor' && req.method === 'GET') {
        const pending = cachedDoctor ?? refreshDoctor();
        let report = await pending;
        if ([report.codex, report.agy].some(({compat}) => versionChangeExpired(compat?.versionChanged))) {
          report = await (cachedDoctor && cachedDoctor !== pending ? cachedDoctor : refreshDoctor());
        }
        json(res, 200, report);
        return;
      }
      if (pathname === '/api/doctor/refresh' && req.method === 'POST') {
        json(res, 200, await refreshDoctor(true));
        return;
      }
      if (pathname === '/api/doctor/ack-version-change' && req.method === 'POST') {
        await dismissVersionChanges(state);
        cachedDoctor = undefined;
        json(res, 200, {ok: true});
        return;
      }
      if (pathname === '/api/config' && req.method === 'GET') {
        json(res, 200, await loadConfig(configPath));
        return;
      }
      if (pathname === '/api/models' && req.method === 'GET') {
        const refresh = parsedUrl.searchParams.get('refresh') === '1';
        if (refresh) cachedContextWindows = undefined;
        if (!cachedModels || refresh) {
          const discover = options.discoverModels ?? discoverModels;
          const codexHomeDirs = options.home ? [path.join(options.home, '.codex')] : undefined;
          const pending = loadConfig(configPath).catch(() => ({})).then(config => discover({config, ...(codexHomeDirs ? {codexHomeDirs} : {})}));
          cachedModels = pending;
          void pending.catch(() => { if (cachedModels === pending) cachedModels = undefined; });
        }
        json(res, 200, await cachedModels);
        return;
      }
      if (pathname === '/api/config/app-server' && req.method === 'POST') {
        const body = await readJsonBody(req,1024).catch(() => null);
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) {
          json(res, 400, {error: 'invalid_config'});
          return;
        }
        if (appServerSetup) {
          json(res, 409, {error: 'app_server_setup_in_progress'});
          return;
        }
        const controller = new AbortController();
        appServerSetup = controller;
        const abort = () => controller.abort();
        res.once('close',abort);
        try {
          const login = options.appServerLogin ?? authenticateAppServerHome;
          const saved = await configureAppServerHome(repoRoot,defaultAppServerHome(options.state),
            (home,config) => login(home,config,{signal:controller.signal}),configPath,
            write => updateConfig(() => {
              if (controller.signal.aborted) throw Error('cancelled');
              return write();
            }));
          cachedDoctor = undefined;
          cachedModels = undefined;
          cachedContextWindows = undefined;
          if (!res.destroyed) json(res, 200, {appServerHome: saved.appServerHome, adapter: saved.adapter});
        } catch (error) {
          const known = ['invalid_config','invalid_app_server_home','official_exe_required','app_server_isolation_unavailable',
            'app_server_home_changed','chatgpt_login_required','windows_sandbox_setup_failed',
            'windows_sandbox_readiness_unavailable','timed_out','cancelled'].includes(error.message);
          if (!res.destroyed) json(res, known ? 400 : 500, {error: known ? error.message : 'app_server_setup_failed'});
        } finally {
          res.off('close',abort);
          appServerSetup = undefined;
        }
        return;
      }
      if (pathname === '/api/config' && req.method === 'PUT') {
        const body = await readJsonBody(req).catch(error => {
          if (error instanceof SyntaxError) throw Error('invalid_config');
          throw error;
        });
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error('invalid_config');
        const saved = await updateConfig(async () => {
          const current = await loadConfig(configPath);
          for (const key of ['codex', 'agy'] as const) {
            if (!Object.hasOwn(body, key)) continue;
            if (typeof body[key] !== 'string') throw Error('invalid_config');
            if (body[key].trim() !== (current[key] ?? '').trim()) throw Error('executable_path_readonly');
          }
          return saveConfig({sharedInstructionsEnabled: current.sharedInstructionsEnabled, ...body,
            codex: current.codex, agy: current.agy}, configPath);
        });
        cachedDoctor = undefined;
        cachedModels = undefined;
        cachedContextWindows = undefined;
        json(res, 200, saved);
        return;
      }
      if (pathname === '/api/instructions' && req.method === 'GET') {
        const cfg = await loadConfig(configPath);
        json(res, 200, instructionsResponse(cfg.sharedInstructionsEnabled !== false, await readSharedInstructions(state)));
        return;
      }
      if (pathname === '/api/instructions' && req.method === 'PUT') {
        const body = await readJsonBody(req).catch(error => {
          if (error instanceof SyntaxError) throw Error('invalid_instructions');
          throw error;
        });
        if (!body || typeof body !== 'object' || Array.isArray(body) ||
            Object.keys(body).some(key => key !== 'content' && key !== 'enabled') ||
            typeof body.content !== 'string' || (body.enabled !== undefined && typeof body.enabled !== 'boolean'))
          throw Error('invalid_instructions');
        const result = await updateConfig(async () => {
          const cfg = await loadConfig(configPath);
          const saved = await writeSharedInstructions(state, body.content);
          if (body.enabled !== undefined) await saveConfig({...cfg, sharedInstructionsEnabled: body.enabled}, configPath);
          cachedDoctor = undefined;
          return instructionsResponse((body.enabled ?? cfg.sharedInstructionsEnabled) !== false, saved);
        });
        json(res, 200, result);
        return;
      }
      if (pathname === '/api/bindings' && req.method === 'GET') {
        const records = await readBindings(state);
        const bindings = Object.values(records).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        json(res, 200, {bindings});
        return;
      }
      if (pathname === '/api/bindings/reset' && req.method === 'POST') {
        const body = await readJsonBody(req).catch(error => {
          if (error instanceof SyntaxError) throw Error('invalid_arguments');
          throw error;
        });
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error('invalid_arguments');
        const provider = body.provider === 'agy' ? 'agy' : 'codex';
        const result = await session({
          action: 'reset',
          conversationId: body.conversationId,
          projectDir: body.projectDir,
          scope: body.scope
        }, {state}, provider);
        json(res, result.status === 'ok' ? 200 : 400, result);
        return;
      }
      if (pathname === '/api/bindings/overrides' && req.method === 'POST') {
        const body = await readJsonBody(req).catch(error => {
          if (error instanceof SyntaxError) throw Error('invalid_arguments');
          throw error;
        });
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw Error('invalid_arguments');
        const provider = body.provider === 'agy' ? 'agy' : 'codex';
        const result = await session({
          action: 'set_overrides',
          conversationId: body.conversationId,
          projectDir: body.projectDir,
          scope: body.scope,
          model: body.model,
          effort: body.effort
        }, {state}, provider);
        json(res, result.status === 'ok' ? 200 : 400, result);
        return;
      }
      if (pathname === '/api/logs' && req.method === 'GET') {
        json(res, 200, {logs: await readRecentLogs(state)});
        return;
      }
      if (pathname === '/api/maintenance/clear-lock' && req.method === 'POST') {
        json(res, 200, await clearStaleLock(state));
        return;
      }
      if (pathname === '/api/transcripts' && req.method === 'GET') {
        const providerParam = parsedUrl.searchParams.get('provider');
        const provider = providerParam === 'codex' || providerParam === 'agy' ? providerParam : 'all';
        const query = parsedUrl.searchParams.get('q') ?? '';
        const roots = await currentTranscriptRoots();
        const [items, activeRuns] = await Promise.all([
          listTranscripts({provider, query, roots}),
          readActiveRuns(roots.state ?? state)
        ]);
        const runningCount = provider === 'all'
          ? activeRuns.length
          : activeRuns.filter(run => run.provider === provider).length;
        json(res, 200, {items, runningCount});
        return;
      }
      const txMatch = pathname.match(/^\/api\/transcripts\/(codex|agy)\/([^/]+)$/);
      if (txMatch && req.method === 'GET') {
        const provider = txMatch[1] as TranscriptProvider;
        let sessionId: string;
        try { sessionId = decodeURIComponent(txMatch[2]); }
        catch { throw Error('invalid_session'); }
        const includeSystem = parsedUrl.searchParams.get('includeSystem') === '1';
        const includeTools = parsedUrl.searchParams.get('includeTools') !== '0';
        const detail = await readTranscript(provider, sessionId, {includeSystem, includeTools, roots: await currentTranscriptRoots(provider)});
        if (!detail) {
          json(res, 404, {error: 'transcript_not_found'});
          return;
        }
        json(res, 200, detail);
        return;
      }
      json(res, 404, {error: 'not_found'});
    } catch (error) {
      const code = error.message === 'payload_too_large' ? 413 :
        ['invalid_config', 'invalid_arguments', 'invalid_session', 'invalid_instructions', 'invalid_shared_instructions',
          'executable_path_readonly'].includes(error.message) ? 400 : 500;
      json(res, code, {error: /^[a-z_]+$/.test(error.message ?? '') ? error.message : 'server_error'});
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') actualPort = addr.port;
      resolve();
    });
  });

  const origin = `http://127.0.0.1:${actualPort}`;
  function issueLaunchUrl() {
    const now = Date.now();
    for (const [ticket, expiresAt] of launchTickets) {
      if (expiresAt <= now) launchTickets.delete(ticket);
    }
    if (launchTickets.size >= maxLaunchTickets) {
      const oldest = launchTickets.keys().next();
      if (!oldest.done) launchTickets.delete(oldest.value);
    }
    const ticket = randomBytes(32).toString('hex');
    launchTickets.set(ticket, now + launchLifetimeMs);
    return `${origin}${dashboardPath}?launch=${ticket}`;
  }

  return {
    origin,
    port: actualPort,
    token,
    url: issueLaunchUrl(),
    issueLaunchUrl,
    close: () => {
      appServerSetup?.abort();
      return new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      });
    }
  };
}
