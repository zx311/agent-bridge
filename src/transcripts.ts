import path from 'node:path';
import os from 'node:os';
import {createReadStream, type Stats} from 'node:fs';
import {createInterface} from 'node:readline';
import * as fs from 'node:fs/promises';
import {readActiveRuns, readBindings, stateDir, type ActiveRun, type Binding} from './state.ts';
import {modes} from './adapters/types.ts';

const uuidPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const rolloutUuidPattern = /([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\.jsonl$/i;
const codexBridgeHeader = /^Act as (?:one external (?:Codex )?agent|a single external subagent)\./;
const agyLegacyBridgeHeader = /^(?:Authorized project root \(absolute path\):|This request has no project directory\.)/;
const agyInternalNudge = /^You did not call any tools\.\s+You should continue calling tools/i;
const codexRuntimeWrapper = /^(?:<environment_context>[\s\S]*<\/environment_context>|<permissions instructions>[\s\S]*<\/permissions instructions>|<collaboration_mode>[\s\S]*<\/collaboration_mode>|#{1,6}[\t ]+AGENTS?(?:\.override)?\.md[\t ]+instructions\b[^\r\n]*\s*<INSTRUCTIONS>[\s\S]*<\/INSTRUCTIONS>)$/i;
const codexPreviewBytes = 524289;
const agyPreviewBytes = 131073;
const transcriptReadBytes = 8 * 1024 * 1024;
const requesterFileLimit = 10;
const requesterTailBytes = 2 * 1024 * 1024;
const stateScanLimit = 4096;
const stateFileLimit = 1024;
const stateMetadataBytes = 16 * 1024;

export type TranscriptProvider = 'codex' | 'agy';

interface ModelSettings {
  model?: string;
  effort?: string;
}

export interface TranscriptSideInfo extends ModelSettings {
  agent: TranscriptProvider;
  source?: 'transcript' | 'binding' | 'log' | 'config';
}

export interface TranscriptRunningInfo {
  startedAt: string;
  mode?: string;
  scope?: string;
  model?: string;
  effort?: string;
}

export interface TranscriptSummary {
  provider: TranscriptProvider;
  source: 'codex' | 'agy-cli';
  sessionId: string;
  updatedAt: string;
  sizeBytes: number;
  cwd?: string;
  model?: string;
  effort?: string;
  mode?: string;
  preview?: string;
  binding?: Pick<Binding, 'conversationId' | 'projectRoot' | 'scope' | 'turns'>;
  running?: TranscriptRunningInfo;
}

export interface TranscriptMessageMeta {
  mode?: string;
  projectRoot?: string;
  paths?: string[];
  projectDocs?: string[];
  sharedInstructions?: string;
  gitDelta?: string;
  taskStatus?: string;
  testsRun?: string[];
  untested?: string[];
  thinking?: string;
  tokens?: {input?: number; cached?: number; output?: number};
  internalNudge?: boolean;
  repeatedFrom?: number;
}

export interface TranscriptMessage {
  index: number;
  role: 'user' | 'assistant' | 'tool' | 'system';
  timestamp?: string;
  model?: string;
  effort?: string;
  requesterModel?: string;
  requesterEffort?: string;
  text: string;
  meta?: TranscriptMessageMeta;
  toolName?: string;
  truncated?: boolean;
}

export interface TranscriptTokenBreakdown {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  totalTokens: number;
}

export interface TranscriptUsage {
  contextWindow?: number;
  contextWindowEstimated?: boolean;
  contextTokens: number;
  contextPercent?: number;
  percentBasis?: 'context' | 'used';
  latest: TranscriptTokenBreakdown;
  total?: TranscriptTokenBreakdown;
  inputPercent?: number;
  cacheReadPercent?: number;
  outputPercent?: number;
}

export interface TranscriptDetail {
  provider: TranscriptProvider;
  source: 'codex' | 'agy-cli';
  sessionId: string;
  updatedAt: string;
  sizeBytes: number;
  cwd?: string;
  model?: string;
  effort?: string;
  requester?: TranscriptSideInfo;
  responder?: TranscriptSideInfo;
  usage?: TranscriptUsage;
  running?: TranscriptRunningInfo;
  totalMessages: number;
  truncatedFile: boolean;
  truncatedMessages?: boolean;
  messages: TranscriptMessage[];
}

export interface TranscriptRoots {
  codexDirs?: string[];
  appServerHome?: string;
  agyCliBrainDir?: string;
  agyHostBrainDir?: string;
  allowHostTranscriptScan?: boolean;
  configDefaults?: {codexModel?: string; codexEffort?: string; agyModel?: string; agyEffort?: string};
  modelContextWindows?: Record<string, number>;
  state?: string;
}

function defaultRoots(roots: TranscriptRoots = {}) {
  const home = os.homedir();
  const codexDirs = [...(roots.codexDirs ?? [path.join(home, '.codex', 'sessions')])];
  if (roots.appServerHome && path.isAbsolute(roots.appServerHome)) {
    const sessions = path.join(roots.appServerHome, 'sessions');
    if (!codexDirs.some(dir => !path.relative(dir,sessions))) codexDirs.push(sessions);
  }
  return {
    codexDirs,
    agyCliBrainDir: roots.agyCliBrainDir ?? path.join(home, '.gemini', 'antigravity-cli', 'brain'),
    agyHostBrainDir: roots.agyHostBrainDir ?? (roots.agyCliBrainDir === undefined
      ? path.join(home, '.gemini', 'antigravity', 'brain') : undefined),
    allowHostTranscriptScan: roots.allowHostTranscriptScan === true,
    configDefaults: roots.configDefaults,
    modelContextWindows: roots.modelContextWindows,
    state: roots.state ?? stateDir()
  };
}

function clip(text: string, max = 24000): {text: string; truncated: boolean} {
  if (text.length <= max) return {text, truncated: false};
  return {text: text.slice(0, max) + '\n… [truncated]', truncated: true};
}

function extractText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map(item => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        if (typeof obj.text === 'string') return obj.text;
        if (typeof obj.content === 'string') return obj.content;
      }
      return '';
    }).filter(Boolean).join('\n');
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (typeof obj.content === 'string') return obj.content;
  }
  return '';
}

function finishOutcome(calls: unknown) {
  if (!Array.isArray(calls)) return '';
  const args = calls.find(call => call?.name === 'finish')?.args;
  if (!args) return '';
  try {
    const get = key => {
      const value = args[key];
      if (typeof value !== 'string' || !String(args.taskStatus).startsWith('"')) return value;
      return JSON.parse(value);
    };
    const body = {taskStatus:get('taskStatus'),answer:get('answer'),testsRun:get('testsRun'),untested:get('untested')};
    if (!['completed','partial','blocked'].includes(body.taskStatus) || typeof body.answer !== 'string' ||
        ![body.testsRun,body.untested].every(list=>Array.isArray(list) && list.every(item=>typeof item === 'string'))) return '';
    return JSON.stringify(body);
  } catch {return '';}
}
function unwrapUserPrompt(raw: string) {
  let body = raw.trim();
  const wrapped = body.match(/^<USER_REQUEST>\s*([\s\S]*?)(?:\s*<\/USER_REQUEST>(?=\s*(?:<ADDITIONAL_METADATA>|<USER_SETTINGS_CHANGE>|$))|$)/);
  if (wrapped) body = wrapped[1].trim();
  return body.replace(/^\/plan\s+/, '').trim();
}

function parseBridgeUserPrompt(raw: string): {role: 'user' | 'system'; text: string; meta: TranscriptMessageMeta} {
  let body = unwrapUserPrompt(raw);
  if (agyInternalNudge.test(body)) {
    return {role: 'system', text: body, meta: {internalNudge: true}};
  }
  if (codexRuntimeWrapper.test(body)) {
    return {role: 'system', text: body, meta: {}};
  }

  const meta: TranscriptMessageMeta = {};
  body = body.replace(/^Bridge cross-project instructions \([^\r\n]*\):[\t ]*\r?\n<BRIDGE_SHARED_INSTRUCTIONS>\r?\n([\s\S]*?)\r?\n<\/BRIDGE_SHARED_INSTRUCTIONS>[\t ]*(?=\r?$)/m,
    (_, content: string) => {
      meta.sharedInstructions = content.trim();
      return '';
    });
  const blocks = body.split(/\r?\n\r?\n+/);
  const kept: string[] = [];

  for (const rawBlock of blocks) {
    const block = rawBlock.trim();
    if (!block) continue;

    if (/^Authorized project root \(absolute path\):/.test(block)) {
      const m = block.match(/^Authorized project root \(absolute path\):\s*("(?:\\.|[^"\\])*")/);
      if (m) {
        try { meta.projectRoot = JSON.parse(m[1]); } catch { /* ignore */ }
      }
      continue;
    }
    if (/^This request has no project directory\./.test(block)) continue;
    if (block === 'Use supplied evidence first. Read only to resolve material gaps. Report findings with evidence and uncertainties.') continue;
    if (/^(?:Return one JSON object with taskStatus|Use the native finish tool once with the requested structured outcome)/.test(block)) continue;
    if (/^Act as (?:one external (?:Codex )?agent|a single external subagent)\./.test(block)) continue;
    if (/^Verification: (?:Do not run tests in read-only modes\.|Run only targeted regression checks for changed behavior\.)/.test(block)) continue;

    if (/^Git changes since previous turn:\s*/.test(block)) {
      meta.gitDelta = block.replace(/^Git changes since previous turn:\s*/, '').trim();
      continue;
    }
    if (/^Mode:\s*([a-z-]+)$/i.test(block)) {
      meta.mode = block.replace(/^Mode:\s*/i, '').trim();
      continue;
    }
    const pathList = block.match(/^(Priority paths|Approved snapshot files|Project instruction files \([^\r\n]*\)):[\t ]*(\[[^\r\n]*\])$/);
    if (pathList) {
      try {
        const parsed = JSON.parse(pathList[2]);
        if (Array.isArray(parsed)) {
          const names = parsed.filter((x): x is string => typeof x === 'string');
          if (pathList[1].startsWith('Project instruction files')) meta.projectDocs = names;
          else meta.paths = names;
        }
      } catch { /* ignore */ }
      continue;
    }
    kept.push(block);
  }

  const cleaned = kept.join('\n\n').trim() || (meta.projectDocs ? '' : body.trim());
  const normalizedBody = body.replace(/\r\n/g, '\n');
  const request = normalizedBody.match(/(?:^|\n\n)Host request \((\d+) UTF-16 units\):\n/);
  return {role: 'user', text: request ? normalizedBody.slice(request.index! + request[0].length).slice(0, Number(request[1])) : cleaned, meta};
}

function validOutcome(doc: any) {
  return doc && typeof doc === 'object' &&
    ['completed', 'partial', 'blocked'].includes(doc.taskStatus) &&
    typeof doc.answer === 'string' &&
    Array.isArray(doc.testsRun) && Array.isArray(doc.untested);
}

function parseBridgeOutcome(raw: string): {text: string; meta?: Partial<TranscriptMessageMeta>} {
  const source = raw.replace(/^\s*```(?:json)?\s*$/gim, '').trim();
  if (!source.startsWith('{')) return {text: raw};
  let depth = 0, start = 0, quoted = false, escaped = false;
  const docs: any[] = [];
  try {
    for (let i = 0; i < source.length; i++) {
      const ch = source[i];
      if (!depth) {
        if (/\s/.test(ch)) continue;
        if (ch !== '{') return {text: raw};
        start = i;
      }
      if (quoted) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') quoted = false;
      } else if (ch === '"') quoted = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) docs.push(JSON.parse(source.slice(start, i + 1)));
    }
  } catch {
    return {text: raw};
  }
  if (depth || !docs.length || docs.some(d => !validOutcome(d))) return {text: raw};
  const last = docs[docs.length - 1];
  return {
    text: last.answer || '(无正文回答)',
    meta: {
      taskStatus: last.taskStatus,
      testsRun: last.testsRun.filter((x: unknown): x is string => typeof x === 'string'),
      untested: last.untested.filter((x: unknown): x is string => typeof x === 'string')
    }
  };
}

async function isInside(root: string, target: string) {
  const realRoot = await fs.realpath(root).catch(() => null);
  const realTarget = await fs.realpath(target).catch(() => null);
  if (!realRoot || !realTarget) return false;
  const rel = path.relative(realRoot, realTarget);
  return !!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function eventSettings(provider: TranscriptProvider, event: any): ModelSettings {
  if (provider === 'codex' && event?.type === 'turn_context') {
    const payload = event.payload;
    const settings = payload?.collaboration_mode?.settings;
    const model = payload?.model ?? settings?.model;
    const effort = payload?.effort ?? payload?.reasoning_effort ?? settings?.reasoning_effort;
    return {model: typeof model === 'string' ? model : undefined, effort: typeof effort === 'string' ? effort : undefined};
  }
  if (provider === 'agy' && event?.type === 'PLANNER_RESPONSE') {
    const model = typeof event.model === 'string' ? event.model : undefined;
    const effort = event.effort ?? event.reasoning_effort ?? event.thinking_level ??
      model?.match(/-(minimal|low|medium|high|xhigh|max)$/)?.[1];
    return {model, effort: typeof effort === 'string' ? effort : undefined};
  }
  return {};
}

function nonnegativeCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : undefined;
}

function positiveWindow(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function estimateAgyContextWindow(model: string | undefined): number | undefined {
  if (!model) return undefined;
  // Antigravity enforces automatic compaction well below raw 1M Gemini windows:
  // Gemini 4 / Orchestrator compact at 512k; legacy Gemini 3.x and earlier compact at 256k.
  if (/^gemini-[123](?:$|[.-])/i.test(model)) return 256_000;
  if (/^gemini(?:$|-)/i.test(model)) return 512_000;
  if (/^claude(?:-[a-z]+)*-(?:[5-9]|[1-9]\d)(?:$|[.-])/i.test(model)) return 1_000_000;
  if (/^claude(?:$|-)/i.test(model)) return 200_000;
  return undefined;
}

function codexTokenInfo(event: any) {
  if (event?.type === 'event_msg' && event.payload?.type === 'token_count') return event.payload.info;
  return undefined;
}

interface RawTokenCounts {
  input_tokens?: unknown;
  cached_input_tokens?: unknown;
  cache_read_tokens?: unknown;
  output_tokens?: unknown;
  reasoning_output_tokens?: unknown;
  total_tokens?: unknown;
}

function tokenBreakdown(counts: RawTokenCounts | undefined, provider: TranscriptProvider): TranscriptTokenBreakdown | undefined {
  if (!counts) return undefined;
  const codex = provider === 'codex';
  const rawInput = nonnegativeCount(counts.input_tokens);
  const rawCache = nonnegativeCount(codex ? counts.cached_input_tokens : counts.cache_read_tokens);
  const rawOutput = nonnegativeCount(counts.output_tokens);
  const reasoningTokens = codex ? nonnegativeCount(counts.reasoning_output_tokens) : undefined;
  const reportedTotal = codex ? nonnegativeCount(counts.total_tokens) : undefined;
  if ([rawInput, rawCache, rawOutput, reasoningTokens, reportedTotal].every(count => count === undefined)) return undefined;

  const cacheReadTokens = rawCache ?? 0;
  const outputTokens = rawOutput ?? 0;
  // Codex includes cached tokens in its input count. AGY reports them separately.
  const inputTokens = Math.max(0, (rawInput ?? 0) - (codex ? cacheReadTokens : 0));
  const totalTokens = reportedTotal ?? inputTokens + cacheReadTokens + outputTokens;
  return {inputTokens, cacheReadTokens, outputTokens, totalTokens, ...(reasoningTokens === undefined ? {} : {reasoningTokens})};
}

function transcriptUsageTracker(provider: TranscriptProvider, modelContextWindows?: Record<string, number>) {
  let model: string | undefined;
  let modelWindow: number | undefined;
  let latest: TranscriptTokenBreakdown | undefined;
  let latestWindow: number | undefined;
  let latestWindowEstimated = false;
  let total: TranscriptTokenBreakdown | undefined;

  function record(event: any) {
    const nextModel = eventSettings(provider, event).model;
    if (nextModel !== undefined && nextModel !== model) {
      model = nextModel;
      modelWindow = undefined;
    }

    let turn: TranscriptTokenBreakdown | undefined;
    if (provider === 'codex') {
      const info = codexTokenInfo(event);
      if (!info) return;
      modelWindow = positiveWindow(info.model_context_window) ?? modelWindow;
      turn = tokenBreakdown(info.last_token_usage, provider);
      total = tokenBreakdown(info.total_token_usage, provider) ?? total;
    } else {
      if (event?.type !== 'PLANNER_RESPONSE') return;
      modelWindow = positiveWindow(event.model_context_window) ?? positiveWindow(event.context_window) ?? modelWindow;
      turn = tokenBreakdown(event, provider);
      if (turn) {
        total = total ? {
          inputTokens: total.inputTokens + turn.inputTokens,
          cacheReadTokens: total.cacheReadTokens + turn.cacheReadTokens,
          outputTokens: total.outputTokens + turn.outputTokens,
          totalTokens: total.totalTokens + turn.totalTokens
        } : turn;
      }
    }

    if (turn) {
      latest = turn;
      latestWindow = modelWindow ?? (provider === 'codex' && model ? positiveWindow(modelContextWindows?.[model]) : undefined);
      const estimate = provider === 'agy' && latestWindow === undefined ? estimateAgyContextWindow(model) : undefined;
      latestWindow ??= estimate;
      latestWindowEstimated = estimate !== undefined;
    }
  }

  function result(): TranscriptUsage | undefined {
    if (!latest) return undefined;
    const percent = (part: number, whole: number) => Math.round((part / whole) * 1000) / 10;
    const contextTokens = latest.totalTokens;
    const percentDenominator = latestWindow ?? (latest.inputTokens + latest.cacheReadTokens + latest.outputTokens);
    return {
      latest, contextTokens, ...(total ? {total} : {}),
      ...(latestWindow === undefined ? {} : {contextWindow: latestWindow, contextPercent: percent(contextTokens, latestWindow)}),
      ...(latestWindowEstimated ? {contextWindowEstimated: true} : {}),
      percentBasis: latestWindow === undefined ? 'used' : 'context',
      ...(percentDenominator > 0 ? {
        inputPercent: percent(latest.inputTokens, percentDenominator),
        cacheReadPercent: percent(latest.cacheReadTokens, percentDenominator),
        outputPercent: percent(latest.outputTokens, percentDenominator)
      } : {})
    };
  }

  return {record, result};
}

async function trackFullTranscriptUsage(file: string, size: number, record: (event: unknown) => void) {
  const stream = createReadStream(file, {encoding: 'utf8', end: size - 1});
  const lines = createInterface({input: stream, crlfDelay: Infinity});
  try {
    for await (const line of lines) {
      let event: unknown;
      try { event = JSON.parse(line); } catch { continue; }
      record(event);
    }
  } finally {
    lines.close();
    stream.destroy();
  }
}

// Search backwards to find recent settings without parsing earlier conversation history.
async function sniffLatestSettings(provider: TranscriptProvider, file: string, maxBytes = Infinity): Promise<ModelSettings> {
  const handle = await fs.open(file, 'r').catch(() => undefined);
  if (!handle) return {};
  const latest: ModelSettings = {};
  const suffix: Buffer[] = [];
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return latest;
    let position = stat.size;
    const start = Math.max(0, position - maxBytes);
    while (position > start) {
      const chunk = Buffer.alloc(Math.min(position - start, 64 * 1024));
      position -= chunk.length;
      const {bytesRead} = await handle.read(chunk, 0, chunk.length, position);
      let end = bytesRead;
      while (end > 0 || suffix.length) {
        const separator = end > 0 ? chunk.lastIndexOf(0x0a, end - 1) : -1;
        const prefix = chunk.subarray(separator + 1, end);
        if (separator < 0 && position > 0) {
          suffix.push(prefix);
          break;
        }
        const line = suffix.length ? Buffer.concat([prefix, ...suffix.reverse()]) : prefix;
        suffix.length = 0;
        end = Math.max(separator, 0);
        if (line.length === 0) continue;
        try {
          const {model, effort} = eventSettings(provider, JSON.parse(line.toString('utf8')));
          latest.model ??= model;
          latest.effort ??= effort;
          if (latest.model !== undefined && latest.effort !== undefined) return latest;
        } catch { /* Ignore incomplete JSONL records. */ }
      }
    }
  } catch { /* The transcript may have been moved or rotated. */ }
  finally { await handle.close(); }
  return latest;
}

interface BridgeLogMeta extends ModelSettings {
  mode?: string;
  projectRoot?: string;
  conversationId?: string;
  modelTime?: number;
  effortTime?: number;
}

interface BridgeIndex {
  bySession: Map<string, Binding>;
  knownIds: Set<string>;
  logMeta: Map<string, BridgeLogMeta>;
  requestKeys: Map<string, Set<string>>;
  activeBySession: Map<string, ActiveRun>;
}

function toRunningInfo(run: ActiveRun): TranscriptRunningInfo {
  return {
    startedAt: run.startedAt,
    ...(run.mode ? {mode: run.mode} : {}),
    ...(run.scope ? {scope: run.scope} : {}),
    ...(run.model ? {model: run.model} : {}),
    ...(run.effort ? {effort: run.effort} : {})
  };
}

interface CachedLogEntry {
  mtimeMs: number;
  size: number;
  ino: number;
  sessionKey?: string;
  mode?: string;
  projectRoot?: string;
  conversationId?: string;
  model?: string;
  effort?: string;
}

interface CachedLegacyEntry {
  mtimeMs: number;
  size: number;
  ino: number;
  sessionKey: string;
  mode?: string;
  projectRoot?: string;
}

interface CachedReceipt {
  mtimeMs: number;
  size: number;
  ino: number;
  provider: TranscriptProvider;
  key: string;
  sessionId?: string;
}

interface StateFileCaches {
  logs: Map<string, CachedLogEntry>;
  sessions: Map<string, CachedLegacyEntry>;
  requests: Map<string, CachedReceipt>;
}

const stateCaches = new Map<string, StateFileCaches>();
const requesterCallCache = new Map<string, {mtimeMs: number; size: number; calls: RequesterCall[]}>();

function getStateCache(state: string): StateFileCaches {
  let cache = stateCaches.get(state);
  if (!cache) {
    if (stateCaches.size >= 16) stateCaches.delete(stateCaches.keys().next().value!);
    cache = {logs: new Map(), sessions: new Map(), requests: new Map()};
    stateCaches.set(state, cache);
  }
  return cache;
}

async function stateMetadataFiles(state: string, subdir: string, pattern: RegExp) {
  const dir = path.join(state, subdir);
  const files: {name: string; file: string; stat: Stats}[] = [];
  if (!(await fs.lstat(dir).catch(() => undefined))?.isDirectory()) return files;
  const entries = await fs.opendir(dir).catch(() => undefined);
  if (!entries) return files;
  try {
    let scanned = 0;
    for await (const entry of entries) {
      if (++scanned > stateScanLimit) break;
      if (!entry.isFile() || !pattern.test(entry.name)) continue;
      const file = path.join(dir, entry.name);
      const stat = await fs.lstat(file).catch(() => undefined);
      if (stat?.isFile() && stat.size <= stateMetadataBytes) files.push({name: entry.name, file, stat});
    }
  } catch { /* The state directory may disappear during a scan. */ }
  return files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs).slice(0, stateFileLimit);
}

async function readStateMetadata(file: string, stat: Stats) {
  const handle = await fs.open(file, 'r');
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size !== stat.size) return undefined;
    const bytes = Buffer.alloc(stat.size + 1);
    const {bytesRead} = await handle.read(bytes, 0, bytes.length, 0);
    const current = await fs.lstat(file);
    if (bytesRead === stat.size && current.isFile() && current.ino === stat.ino &&
        current.size === stat.size && current.mtimeMs === stat.mtimeMs) {
      return JSON.parse(bytes.toString('utf8', 0, bytesRead));
    }
  } finally {
    await handle.close();
  }
}

async function syncDoneReceipts(state: string) {
  const cache = getStateCache(state);
  const next = new Map<string, CachedReceipt>();
  for (const {name, file, stat} of await stateMetadataFiles(state, 'requests', /^(codex|agy)-[\da-f-]{36}\.done$/i)) {
    const provider = name.slice(0, name.indexOf('-'));
    if (provider !== 'codex' && provider !== 'agy') continue;
    const key = normalizedUuid(name.slice(provider.length + 1, -5));
    if (!key) continue;
    let cached = cache.requests.get(name);
    if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size || cached.ino !== stat.ino) {
      cached = {mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, provider, key};
      try {
        const receipt = await readStateMetadata(file, stat);
        cached.sessionId = normalizedUuid(receipt?.sessionId);
      } catch { /* A receipt may have disappeared or be unreadable. */ }
    }
    next.set(name, cached);
  }
  cache.requests = next;
  return next;
}

async function loadBridgeIndex(state: string): Promise<BridgeIndex> {
  const bySession = new Map<string, Binding>();
  const knownIds = new Set<string>();
  const logMeta = new Map<string, BridgeLogMeta>();
  const requestKeys = new Map<string, Set<string>>();
  const cache = getStateCache(state);

  const bindings = await readBindings(state).catch(() => ({}));
  for (const b of Object.values(bindings)) {
    if (b.sessionId) {
      const k = (b.provider ?? 'codex') + ':' + b.sessionId.toLowerCase();
      bySession.set(k, b);
      knownIds.add(k);
    }
  }

  // Historical bridge run logs (metadata only, cached per file mtime/size/ino)
  const nextLogs = new Map<string, CachedLogEntry>();
  for (const {name, file, stat} of await stateMetadataFiles(state, 'logs', /\.json$/)) {
    let cached = cache.logs.get(name);
    if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size || cached.ino !== stat.ino) {
      cached = {mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino};
      try {
        const data = await readStateMetadata(file, stat);
        if (typeof data?.sessionId === 'string' && uuidPattern.test(data.sessionId)) {
          const prov: TranscriptProvider = data.provider === 'agy' ? 'agy' : 'codex';
          cached.sessionKey = prov + ':' + data.sessionId.toLowerCase();
          if (typeof data.mode === 'string') cached.mode = data.mode;
          if (typeof data.projectRoot === 'string') cached.projectRoot = data.projectRoot;
          if (typeof data.conversationId === 'string') cached.conversationId = data.conversationId;
          if (typeof data.model === 'string') cached.model = data.model;
          if (typeof data.effort === 'string') cached.effort = data.effort;
        }
      } catch { /* ignore unreadable log */ }
    }
    nextLogs.set(name, cached);
    if (cached.sessionKey) {
      knownIds.add(cached.sessionKey);
      const meta = logMeta.get(cached.sessionKey) ?? {mode: cached.mode, projectRoot: cached.projectRoot, conversationId: cached.conversationId};
      logMeta.set(cached.sessionKey, meta);
      if (cached.model !== undefined && cached.mtimeMs >= (meta.modelTime ?? -Infinity)) {
        meta.model = cached.model;
        meta.modelTime = cached.mtimeMs;
      }
      if (cached.effort !== undefined && cached.mtimeMs >= (meta.effortTime ?? -Infinity)) {
        meta.effort = cached.effort;
        meta.effortTime = cached.mtimeMs;
      }
    }
  }
  cache.logs = nextLogs;

  // Legacy bridge session files (%LOCALAPPDATA%/LocalAgentBridge/sessions/<uuid>.json)
  const nextSessions = new Map<string, CachedLegacyEntry>();
  for (const {name, file, stat} of await stateMetadataFiles(state, 'sessions', /^[\da-f-]{36}\.json$/i)) {
    const id = name.slice(0, -5);
    if (!uuidPattern.test(id)) continue;
    let cached = cache.sessions.get(name);
    if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size || cached.ino !== stat.ino) {
      cached = {mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, sessionKey: 'codex:' + id.toLowerCase()};
      try {
        const data = await readStateMetadata(file, stat);
        const prov: TranscriptProvider = data?.binding?.target === 'antigravity' ? 'agy' : 'codex';
        cached.sessionKey = prov + ':' + id.toLowerCase();
        if (typeof data?.binding?.mode === 'string') cached.mode = data.binding.mode;
        if (typeof data?.binding?.root === 'string') cached.projectRoot = data.binding.root;
      } catch { /* fallback codex key */ }
    }
    nextSessions.set(name, cached);
    knownIds.add(cached.sessionKey);
    if (!logMeta.has(cached.sessionKey) && (cached.mode !== undefined || cached.projectRoot !== undefined)) {
      logMeta.set(cached.sessionKey, {mode: cached.mode, projectRoot: cached.projectRoot});
    }
  }
  cache.sessions = nextSessions;

  for (const item of (await syncDoneReceipts(state)).values()) {
    if (!item.sessionId) continue;
    const session = item.provider + ':' + item.sessionId;
    knownIds.add(session);
    const keys = requestKeys.get(session) ?? new Set<string>();
    keys.add(item.key);
    requestKeys.set(session, keys);
  }

  const activeBySession = new Map<string, ActiveRun>();
  for (const run of await readActiveRuns(state).catch(() => [])) {
    if (!run.sessionId) continue;
    const session = run.provider + ':' + run.sessionId.toLowerCase();
    knownIds.add(session);
    const existing = activeBySession.get(session);
    if (!existing || run.startedAt >= existing.startedAt) activeBySession.set(session, run);
  }

  return {bySession, knownIds, logMeta, requestKeys, activeBySession};
}

async function collectCodexFiles(dirs: string[]) {
  const found: {sessionId: string; root: string; file: string; mtimeMs: number; size: number}[] = [];
  const walk = async (root: string, dir: string, depth: number) => {
    if (depth > 4) return;
    const entries = await fs.readdir(dir, {withFileTypes: true}).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(root, full, depth + 1);
      } else if (entry.isFile()) {
        const match = entry.name.match(rolloutUuidPattern);
        if (!match) continue;
        const stat = await fs.stat(full).catch(() => null);
        if (stat) found.push({sessionId: match[1], root, file: full, mtimeMs: stat.mtimeMs, size: stat.size});
      }
    }
  };
  for (const dir of dirs) await walk(dir, dir, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found;
}

async function collectAgyCliFiles(brainDir: string) {
  const found: {sessionId: string; file: string; mtimeMs: number; size: number}[] = [];
  const entries = await fs.readdir(brainDir, {withFileTypes: true}).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !uuidPattern.test(entry.name)) continue;
    const file = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    const stat = await fs.stat(file).catch(() => null);
    if (stat?.isFile()) {
      found.push({sessionId: entry.name, file, mtimeMs: stat.mtimeMs, size: stat.size});
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found;
}

async function sniffCodexMeta(file: string) {
  let isBridge = false, isGuardian = false, hasUserPrompt = false;
  let cwd: string | undefined, model: string | undefined, effort: string | undefined, mode: string | undefined, preview: string | undefined;
  const stream = createReadStream(file, {encoding: 'utf8', start: 0, end: codexPreviewBytes - 1});
  const rl = createInterface({input: stream, crlfDelay: Infinity});
  let count = 0;
  try {
    for await (const line of rl) {
      if (++count > 120) break;
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (event.type === 'turn_context' && event.payload) {
          if (!cwd && typeof event.payload.cwd === 'string') cwd = event.payload.cwd;
          const settings = eventSettings('codex', event);
          model ??= settings.model;
          effort = settings.effort ?? effort;
        }
        if (event.type === 'session_meta' && event.payload) {
          if (!cwd && typeof event.payload.cwd === 'string') cwd = event.payload.cwd;
          if (event.payload.thread_source === 'guardian_review' || event.payload.source?.subagent?.other === 'guardian') isGuardian = true;
        }
        if (!hasUserPrompt && event.type === 'response_item' && event.payload?.type === 'message' && event.payload?.role === 'user') {
          const raw = extractText(event.payload.content).trim();
          if (raw) {
            const parsed = parseBridgeUserPrompt(raw);
            if (parsed.role === 'user') {
              hasUserPrompt = true;
              isBridge = codexBridgeHeader.test(raw) && modes.some(m => m === parsed.meta.mode);
              mode = parsed.meta.mode;
              cwd ??= parsed.meta.projectRoot;
              preview = parsed.text.replace(/\s+/g, ' ').slice(0, 140);
            }
          }
        }
      } catch { /* Partial tail line ignored. */ }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return {isBridge, isGuardian, cwd, model, effort, mode, preview, hitLineLimit: count > 120};
}

async function sniffAgyMeta(file: string) {
  let isBridge = false, hasUserInput = false;
  let cwd: string | undefined, model: string | undefined, effort: string | undefined, mode: string | undefined, preview: string | undefined;
  const stream = createReadStream(file, {encoding: 'utf8', start: 0, end: agyPreviewBytes - 1});
  const rl = createInterface({input: stream, crlfDelay: Infinity});
  let count = 0;
  try {
    for await (const line of rl) {
      if (++count > 40) break;
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line);
        if (!hasUserInput && event.type === 'USER_INPUT') {
          const raw = extractText(event.content);
          const parsed = parseBridgeUserPrompt(raw);
          if (parsed.role === 'user') {
            hasUserInput = true;
            const prompt = unwrapUserPrompt(raw);
            isBridge = (codexBridgeHeader.test(prompt) || agyLegacyBridgeHeader.test(prompt)) && modes.some(m => m === parsed.meta.mode);
            mode = parsed.meta.mode;
            cwd = parsed.meta.projectRoot;
            preview = parsed.text.replace(/\s+/g, ' ').slice(0, 140);
          }
        }
        if (event.type === 'PLANNER_RESPONSE') {
          const settings = eventSettings('agy', event);
          model ??= settings.model;
          effort = settings.effort ?? effort;
        }
      } catch { /* Partial tail line ignored. */ }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return {isBridge, hasUserInput, cwd, model, effort, mode, preview, hitLineLimit: count > 40};
}

export async function listTranscripts(options: {
  provider?: TranscriptProvider | 'all';
  limit?: number;
  query?: string;
  bridgeOnly?: boolean;
  roots?: TranscriptRoots;
} = {}): Promise<TranscriptSummary[]> {
  const cfg = defaultRoots(options.roots);
  const provider = options.provider ?? 'all';
  const limit = Math.min(Math.max(1, options.limit ?? 80), 200);
  const query = (options.query ?? '').trim().toLowerCase();
  const bridgeOnly = options.bridgeOnly ?? true;

  const index = await loadBridgeIndex(cfg.state);
  const summaries: TranscriptSummary[] = [];
  const matchesQuery = (item: TranscriptSummary) => !query || (
    item.sessionId.toLowerCase().includes(query) ||
    (item.cwd ?? '').toLowerCase().includes(query) ||
    (item.mode ?? '').toLowerCase().includes(query) ||
    (item.preview ?? '').toLowerCase().includes(query) ||
    (item.binding?.conversationId ?? '').toLowerCase().includes(query)
  );

  const seenKeys = new Set<string>();

  if (provider === 'all' || provider === 'codex') {
    const files = await collectCodexFiles(cfg.codexDirs);
    let scanned = 0, matched = 0;
    for (const item of files) {
      if (matched >= limit || scanned >= 250) break;
      const key = 'codex:' + item.sessionId.toLowerCase();
      const known = index.knownIds.has(key);
      scanned++;
      if (!(await isInside(item.root, item.file))) continue;
      const meta = await sniffCodexMeta(item.file);
      if (bridgeOnly && (meta.isGuardian || (!known && !meta.isBridge))) continue;
      const binding = index.bySession.get(key);
      const lm = index.logMeta.get(key);
      const active = index.activeBySession.get(key);
      const latest = meta.hitLineLimit || item.size > codexPreviewBytes ? await sniffLatestSettings('codex', item.file) : meta;
      const summary: TranscriptSummary = {
        provider: 'codex',
        source: 'codex',
        sessionId: item.sessionId,
        updatedAt: new Date(item.mtimeMs).toISOString(),
        sizeBytes: item.size,
        cwd: binding?.projectRoot ?? active?.projectRoot ?? lm?.projectRoot ?? meta.cwd,
        model: latest.model ?? active?.model ?? meta.model,
        effort: latest.effort ?? active?.effort ?? meta.effort,
        mode: active?.mode ?? meta.mode ?? lm?.mode,
        preview: meta.preview,
        ...(binding ? {binding: {conversationId: binding.conversationId, projectRoot: binding.projectRoot, scope: binding.scope, turns: binding.turns}} : {}),
        ...(active ? {running: toRunningInfo(active)} : {})
      };
      seenKeys.add(key);
      if (!matchesQuery(summary)) continue;
      summaries.push(summary);
      matched++;
    }
  }

  if (provider === 'all' || provider === 'agy') {
    const files = await collectAgyCliFiles(cfg.agyCliBrainDir);
    let scanned = 0, matched = 0;
    for (const item of files) {
      if (matched >= limit || scanned >= 250) break;
      const key = 'agy:' + item.sessionId.toLowerCase();
      const known = index.knownIds.has(key);
      scanned++;
      if (!(await isInside(cfg.agyCliBrainDir, item.file))) continue;
      const meta = await sniffAgyMeta(item.file);
      if (bridgeOnly && !known && !meta.isBridge) continue;
      const binding = index.bySession.get(key);
      const lm = index.logMeta.get(key);
      const active = index.activeBySession.get(key);
      const latest = meta.hitLineLimit || item.size > agyPreviewBytes ? await sniffLatestSettings('agy', item.file) : meta;
      const summary: TranscriptSummary = {
        provider: 'agy',
        source: 'agy-cli',
        sessionId: item.sessionId,
        updatedAt: new Date(item.mtimeMs).toISOString(),
        sizeBytes: item.size,
        cwd: binding?.projectRoot ?? active?.projectRoot ?? lm?.projectRoot ?? meta.cwd,
        model: latest.model ?? active?.model ?? meta.model,
        effort: latest.effort ?? active?.effort ?? meta.effort,
        mode: active?.mode ?? meta.mode ?? lm?.mode,
        preview: meta.preview,
        ...(binding ? {binding: {conversationId: binding.conversationId, projectRoot: binding.projectRoot, scope: binding.scope, turns: binding.turns}} : {}),
        ...(active ? {running: toRunningInfo(active)} : {})
      };
      seenKeys.add(key);
      if (!matchesQuery(summary)) continue;
      summaries.push(summary);
      matched++;
    }
  }

  for (const [key, active] of index.activeBySession) {
    if (seenKeys.has(key) || !active.sessionId) continue;
    if (provider !== 'all' && active.provider !== provider) continue;
    const binding = index.bySession.get(key);
    const summary: TranscriptSummary = {
      provider: active.provider,
      source: active.provider === 'codex' ? 'codex' : 'agy-cli',
      sessionId: active.sessionId,
      updatedAt: active.startedAt,
      sizeBytes: 0,
      cwd: binding?.projectRoot ?? active.projectRoot,
      model: active.model,
      effort: active.effort,
      mode: active.mode,
      ...(binding ? {binding: {conversationId: binding.conversationId, projectRoot: binding.projectRoot, scope: binding.scope, turns: binding.turns}} : {}),
      running: toRunningInfo(active)
    };
    if (!matchesQuery(summary)) continue;
    summaries.push(summary);
  }

  const activityTime = (item: TranscriptSummary) =>
    item.running && item.running.startedAt > item.updatedAt ? item.running.startedAt : item.updatedAt;
  summaries.sort((a, b) => activityTime(b).localeCompare(activityTime(a)));
  return summaries.slice(0, limit);
}

function resolveSide(agent: TranscriptProvider, candidates: [NonNullable<TranscriptSideInfo['source']>, ModelSettings][]): TranscriptSideInfo {
  const side: TranscriptSideInfo = {agent};
  for (const [source, settings] of candidates) {
    if (typeof settings.model === 'string') {
      side.model ??= settings.model;
      side.source ??= source;
    }
    if (typeof settings.effort === 'string') {
      side.effort ??= settings.effort;
      side.source ??= source;
    }
  }
  return side;
}

function configuredSettings(provider: TranscriptProvider, defaults: TranscriptRoots['configDefaults']): ModelSettings {
  return provider === 'codex'
    ? {model: defaults?.codexModel, effort: defaults?.codexEffort}
    : {model: defaults?.agyModel, effort: defaults?.agyEffort};
}

function jsonValue(value: unknown) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return undefined; }
}

function normalizedUuid(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.startsWith('"') ? jsonValue(value) : value;
  return typeof id === 'string' && uuidPattern.test(id) ? id.toLowerCase() : undefined;
}

function timestampMs(value: unknown): number | undefined {
  const ms = typeof value === 'string' ? Date.parse(value) :
    typeof value === 'number' ? (value < 1e12 ? value * 1000 : value) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

function safeRequesterSettings(settings: ModelSettings): ModelSettings {
  return {
    model: settings.model && /^[\w][\w. ():/-]{0,100}$/.test(settings.model) ? settings.model : undefined,
    effort: settings.effort && /^[a-z][a-z_-]{0,31}$/i.test(settings.effort) ? settings.effort : undefined
  };
}

interface ToolReceipt {
  requestKey?: string;
  sessionId?: string;
  startedAt?: number;
}

interface RequesterCall extends ModelSettings {
  requestKey?: string;
  sessionId?: string;
  timestamp?: number;
  callId?: string;
  job: boolean;
}

// Only identifiers and timing leave the structured tool result, including MCP text blocks.
function toolReceipt(value: unknown, depth = 0): ToolReceipt {
  const data = jsonValue(value);
  if (depth >= 6 || !data || typeof data !== 'object') return {};
  const receipt: ToolReceipt = {
    requestKey: normalizedUuid(data.requestKey ?? data.jobId),
    sessionId: normalizedUuid(data.sessionId),
    startedAt: timestampMs(data.startedAt)
  };
  const children = Array.isArray(data) ? data : [
    data.result, data.structuredContent, data.output, data.content, data.type === 'text' ? data.text : undefined
  ];
  for (const child of children) {
    if (child == null) continue;
    const nested = toolReceipt(child, depth + 1);
    receipt.requestKey ??= nested.requestKey;
    receipt.sessionId ??= nested.sessionId;
    receipt.startedAt ??= nested.startedAt;
  }
  return receipt;
}

function mergeToolReceipt(call: RequesterCall, value: unknown) {
  const receipt = toolReceipt(value);
  if ((call.requestKey && receipt.requestKey && call.requestKey !== receipt.requestKey) ||
      (call.sessionId && receipt.sessionId && call.sessionId !== receipt.sessionId)) return;
  call.requestKey ??= receipt.requestKey;
  call.sessionId ??= receipt.sessionId;
  if (call.job && receipt.startedAt !== undefined) call.timestamp = receipt.startedAt;
}

function requesterCall(provider: TranscriptProvider, value: any, timestamp: number | undefined, settings: ModelSettings): RequesterCall | undefined {
  let name = value?.name ?? value?.function?.name ?? value?.tool ?? value?.tool_name;
  if (typeof name !== 'string') return undefined;
  let args = jsonValue(value.args ?? value.arguments ?? value.input ?? value.function?.arguments);
  if (name === 'call_mcp_tool') {
    const toolName = args?.ToolName;
    name = jsonValue(toolName) ?? toolName;
    args = jsonValue(args?.Arguments);
    if (typeof name !== 'string') return undefined;
  }
  const tool = name.match(/(?:^|[_.:/-])(ask_codex|review_codex|codex_job|ask_agy|agy_job)$/)?.[1];
  if (!tool || (!tool.endsWith('_' + provider) && tool !== provider + '_job')) return undefined;
  const job = tool.endsWith('_job');
  if (job && (args?.action === 'list' || jsonValue(args?.action) === 'list')) return undefined;
  const id = value.call_id ?? value.tool_call_id ?? value.id;
  const call: RequesterCall = {
    ...settings, job, timestamp, callId: typeof id === 'string' ? id : undefined,
    requestKey: normalizedUuid(args?.requestKey ?? args?.jobId ?? value.requestKey),
    sessionId: normalizedUuid(args?.sessionId ?? value.sessionId)
  };
  mergeToolReceipt(call, value.result ?? value.output ?? value.response);
  return call;
}

interface HostTranscriptFile {
  file: string;
  size: number;
  mtimeMs: number;
}

async function checkedHostFile(root: string, candidate: string): Promise<HostTranscriptFile | undefined> {
  const file = await fs.realpath(candidate).catch(() => undefined);
  if (!file || !(await isInside(root, file))) return undefined;
  const stat = await fs.stat(file).catch(() => undefined);
  return stat?.isFile() ? {file, size: stat.size, mtimeMs: stat.mtimeMs} : undefined;
}

async function readRequesterCalls(agent: TranscriptProvider, provider: TranscriptProvider, file: HostTranscriptFile) {
  const cacheKey = `${agent}:${provider}:${file.file}`;
  const cached = requesterCallCache.get(cacheKey);
  if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) {
    return cached.calls.map(call => ({...call}));
  }
  const calls: RequesterCall[] = [];
  const byId = new Map<string, RequesterCall>();
  const start = Math.max(0, file.size - requesterTailBytes);
  let skipPartial = start > 0;
  let settings: ModelSettings = {};
  let precedingPlannerCall: RequesterCall | undefined;
  if (file.size === 0) return calls;
  const stream = createReadStream(file.file, {encoding: 'utf8', start, end: file.size - 1});
  const lines = createInterface({input: stream, crlfDelay: Infinity});
  try {
    for await (const line of lines) {
      if (skipPartial) { skipPartial = false; continue; }
      const event = jsonValue(line);
      if (!event || typeof event !== 'object') continue;
      if ((agent === 'codex' && event.type === 'turn_context') || (agent === 'agy' && event.type === 'PLANNER_RESPONSE')) {
        const current = safeRequesterSettings(eventSettings(agent, event));
        const model = current.model ?? settings.model;
        const priorEffort = agent === 'agy' && model === settings.model ? settings.effort : undefined;
        settings = {model, effort: current.effort ?? priorEffort};
      }
      const payload = agent === 'codex' ? event.payload : event;
      if (!payload) continue;
      const type = agent === 'codex' ? payload.type : event.type;
      if (agent === 'agy' && (type === 'PLANNER_RESPONSE' || type === 'USER_INPUT')) precedingPlannerCall = undefined;
      const timestamp = timestampMs(event.timestamp ?? event.created_at);
      let toolCalls: unknown[] = [];
      if (agent === 'codex' && event.type === 'response_item' && (type === 'function_call' || type === 'custom_tool_call')) {
        toolCalls = [payload];
      } else if (agent === 'agy' && type === 'PLANNER_RESPONSE' && Array.isArray(event.tool_calls)) {
        toolCalls = event.tool_calls;
      } else if (agent === 'agy' && type === 'TOOL_CALL') {
        toolCalls = [event];
      }
      for (const value of toolCalls) {
        const call = requesterCall(provider, value, timestamp, settings);
        if (agent === 'agy' && type === 'PLANNER_RESPONSE') precedingPlannerCall = call;
        if (!call) continue;
        calls.push(call);
        if (call.callId) byId.set(call.callId, call);
      }
      const id = payload.call_id ?? payload.tool_call_id;
      const isOutput = agent === 'codex' ? event.type === 'response_item' && (type === 'function_call_output' || type === 'custom_tool_call_output') :
        ['TOOL_RESULT', 'TOOL_RESPONSE', 'TOOL_OUTPUT', 'GENERIC'].includes(type);
      if (isOutput) {
        const call = typeof id === 'string' ? byId.get(id) :
          agent === 'agy' && type === 'GENERIC' ? precedingPlannerCall : undefined;
        if (call) mergeToolReceipt(call, payload);
      }
    }
  } catch { /* Keep complete records if the transcript disappears during the read. */ }
  finally {
    lines.close();
    stream.destroy();
  }
  if (requesterCallCache.size >= 64) requesterCallCache.delete(requesterCallCache.keys().next().value!);
  requesterCallCache.set(cacheKey, {mtimeMs: file.mtimeMs, size: file.size, calls: calls.map(call => ({...call}))});
  return calls;
}

async function collectAgyHostFiles(root: string) {
  const entries = await fs.readdir(root, {withFileTypes: true}).catch(() => []);
  const sessions: {primary?: HostTranscriptFile; full?: HostTranscriptFile; mtimeMs: number}[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !uuidPattern.test(entry.name)) continue;
    const logs = path.join(root, entry.name, '.system_generated', 'logs');
    const [primary, full] = await Promise.all([
      checkedHostFile(root, path.join(logs, 'transcript.jsonl')),
      checkedHostFile(root, path.join(logs, 'transcript_full.jsonl'))
    ]);
    if (primary || full) sessions.push({primary, full, mtimeMs: Math.max(primary?.mtimeMs ?? 0, full?.mtimeMs ?? 0)});
  }
  return sessions.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, requesterFileLimit);
}

async function findRequesterCalls(provider: TranscriptProvider, sessionId: string, roots: ReturnType<typeof defaultRoots>,
  index: BridgeIndex, turnCount: number): Promise<RequesterCall[]> {
  if (!roots.allowHostTranscriptScan) return [];
  const keys = new Set(index.requestKeys.get(provider + ':' + sessionId));
  const candidates: RequesterCall[] = [];
  const matches = (call: RequesterCall) => call.sessionId !== undefined
    ? call.sessionId === sessionId : call.requestKey !== undefined && keys.has(call.requestKey);
  const completeKeys = new Set<string>();
  const addCalls = (calls: RequesterCall[]) => {
    for (const call of calls) {
      candidates.push(call);
      if (!call.job && call.model && call.effort && call.requestKey && keys.has(call.requestKey) && matches(call)) {
        completeKeys.add(call.requestKey);
      }
    }
  };
  const complete = () => keys.size >= turnCount && completeKeys.size === keys.size;

  if (provider === 'codex' && roots.agyHostBrainDir) {
    let scanned = 0;
    for (const {primary, full} of await collectAgyHostFiles(roots.agyHostBrainDir)) {
      const calls = primary ? await readRequesterCalls('agy', provider, primary) : [];
      if (primary) scanned++;
      addCalls(calls);
      if (scanned >= requesterFileLimit || complete()) break;
      const found = calls.filter(call => !call.job && matches(call) && call.model && call.effort);
      const foundKeys = new Set(found.map(call => call.requestKey));
      if (full && full.file !== primary?.file && (found.length < turnCount || [...keys].some(key => !foundKeys.has(key)))) {
        addCalls(await readRequesterCalls('agy', provider, full));
        if (++scanned >= requesterFileLimit || complete()) break;
      }
    }
  } else if (provider === 'agy') {
    const scanned = new Set<string>();
    for (const item of await collectCodexFiles(roots.codexDirs)) {
      const id = item.sessionId.toLowerCase();
      if (scanned.has(id) || index.knownIds.has('codex:' + id)) continue;
      const file = await checkedHostFile(item.root, item.file);
      if (!file) continue;
      scanned.add(id);
      const meta = await sniffCodexMeta(file.file).catch(() => undefined);
      if (meta && !meta.isBridge && !meta.isGuardian) addCalls(await readRequesterCalls('codex', provider, file));
      if (scanned.size >= requesterFileLimit || complete()) break;
    }
  }

  // A job result can identify the session for an earlier call with the same key.
  for (const call of candidates) {
    if (call.sessionId === sessionId && call.requestKey) keys.add(call.requestKey);
  }
  const byRequest = new Map<string, RequesterCall>();
  const unkeyed: RequesterCall[] = [];
  for (const call of candidates) {
    if (!matches(call)) continue;
    const key = call.requestKey ?? call.callId ?? (call.timestamp === undefined ? undefined : String(call.timestamp));
    if (!key) {
      unkeyed.push(call);
      continue;
    }
    const prior = byRequest.get(key);
    if (!prior || (prior.job && !call.job) ||
        (prior.job === call.job && call.timestamp !== undefined && (prior.timestamp === undefined || call.timestamp < prior.timestamp))) {
      byRequest.set(key, call);
    } else if (prior.job === call.job && prior.timestamp === call.timestamp) {
      prior.model ??= call.model;
      prior.effort ??= call.effort;
    }
  }
  return [...byRequest.values(), ...unkeyed];
}

interface RequesterTurn {
  index: number;
  timestamp?: number;
}

function correlateRequesterTurns(turns: RequesterTurn[], calls: RequesterCall[], truncated: boolean) {
  const correlated = new Map<number, RequesterCall>();
  const timed = calls.filter(call => call.timestamp !== undefined)
    .sort((a, b) => a.timestamp! - b.timestamp!);
  if (!truncated && turns.length === calls.length) {
    const ordered = timed.length === calls.length ? timed : calls;
    turns.forEach((turn, index) => correlated.set(turn.index, ordered[index]));
    return correlated;
  }

  // With partial history, match to the first responder user turn after a host call.
  let cursor = 0;
  for (const turn of turns) {
    if (turn.timestamp === undefined) continue;
    let matched: RequesterCall | undefined;
    while (cursor < timed.length && timed[cursor].timestamp! <= turn.timestamp) matched = timed[cursor++];
    if (matched) correlated.set(turn.index, matched);
  }
  return correlated;
}

async function requesterSettings(agent: TranscriptProvider, conversationId: string | undefined, roots: ReturnType<typeof defaultRoots>): Promise<ModelSettings> {
  if (!roots.allowHostTranscriptScan || typeof conversationId !== 'string' || !uuidPattern.test(conversationId)) return {};
  if (agent === 'codex') {
    const files = await collectCodexFiles(roots.codexDirs);
    for (const item of files) {
      if (item.sessionId.toLowerCase() === conversationId.toLowerCase() && await isInside(item.root, item.file)) {
        return safeRequesterSettings(await sniffLatestSettings(agent, item.file, requesterTailBytes));
      }
    }
  } else if (roots.agyHostBrainDir) {
    const logs = path.join(roots.agyHostBrainDir, conversationId, '.system_generated', 'logs');
    const file = await checkedHostFile(roots.agyHostBrainDir, path.join(logs, 'transcript.jsonl')) ??
      await checkedHostFile(roots.agyHostBrainDir, path.join(logs, 'transcript_full.jsonl'));
    if (file) return safeRequesterSettings(await sniffLatestSettings(agent, file.file, requesterTailBytes));
  }
  return {};
}

export async function readTranscript(
  provider: TranscriptProvider,
  sessionId: string,
  options: {includeSystem?: boolean; includeTools?: boolean; limit?: number; roots?: TranscriptRoots} = {}
): Promise<TranscriptDetail | null> {
  if (!uuidPattern.test(sessionId)) throw Error('invalid_session');
  const cfg = defaultRoots(options.roots);
  const key = provider + ':' + sessionId.toLowerCase();
  const includeSystem = options.includeSystem ?? false;
  const includeTools = options.includeTools ?? true;
  const limit = Math.min(Math.max(1, options.limit ?? 200), 500);

  let targetFile: string | undefined;
  let agyPrimaryFile: string | undefined;
  let isBridge = false;
  const source: 'codex' | 'agy-cli' = provider === 'codex' ? 'codex' : 'agy-cli';
  let stat: {mtimeMs: number; size: number} | undefined;

  const index = await loadBridgeIndex(cfg.state);
  const active = index.activeBySession.get(key);
  const livePendingDetail = (): TranscriptDetail | null => {
    if (!active) return null;
    const binding = index.bySession.get(key);
    const requesterAgent: TranscriptProvider = provider === 'codex' ? 'agy' : 'codex';
    return {
      provider,
      source,
      sessionId,
      updatedAt: active.startedAt,
      sizeBytes: 0,
      cwd: binding?.projectRoot ?? active.projectRoot,
      model: active.model,
      effort: active.effort,
      requester: resolveSide(requesterAgent, [['config', configuredSettings(requesterAgent, cfg.configDefaults)]]),
      responder: resolveSide(provider, [
        ['binding', {model: active.model ?? binding?.modelOverride, effort: active.effort ?? binding?.effortOverride}],
        ['config', configuredSettings(provider, cfg.configDefaults)]
      ]),
      running: toRunningInfo(active),
      totalMessages: 0,
      truncatedFile: false,
      messages: []
    };
  };

  if (provider === 'codex') {
    const files = await collectCodexFiles(cfg.codexDirs);
    const match = files.find(f => f.sessionId.toLowerCase() === sessionId.toLowerCase());
    if (!match) return livePendingDetail();
    if (!(await isInside(match.root, match.file))) throw Error('unsafe_path');
    const meta = await sniffCodexMeta(match.file);
    if (meta.isGuardian) return null;
    isBridge = meta.isBridge;
    targetFile = match.file;
    stat = {mtimeMs: match.mtimeMs, size: match.size};
  } else {
    const candidate = path.join(cfg.agyCliBrainDir, sessionId, '.system_generated', 'logs', 'transcript.jsonl');
    const s = await fs.stat(candidate).catch(() => null);
    if (!s?.isFile() || !(await isInside(cfg.agyCliBrainDir, candidate))) return livePendingDetail();
    agyPrimaryFile = candidate;
    const full = await checkedHostFile(path.dirname(candidate), path.join(path.dirname(candidate),'transcript_full.jsonl'));
    targetFile = full?.file ?? candidate;
    if (!(await isInside(cfg.agyCliBrainDir,targetFile))) throw Error('unsafe_path');
    stat = full ?? {mtimeMs: s.mtimeMs, size: s.size};
  }

  if (provider === 'codex' && !index.knownIds.has(key) && !isBridge) return null;
  if (provider === 'agy' && !index.knownIds.has(key)) {
    const meta = await sniffAgyMeta(agyPrimaryFile!);
    isBridge = meta.isBridge;
    if (!meta.hasUserInput && targetFile !== agyPrimaryFile) {
      isBridge = (await sniffAgyMeta(targetFile)).isBridge;
    }
    if (!isBridge) return null;
  }
  const truncatedFile = stat.size > transcriptReadBytes;
  const stream = createReadStream(targetFile, {
    encoding: 'utf8',
    start: truncatedFile ? stat.size - transcriptReadBytes : 0
  });
  const rl = createInterface({input: stream, crlfDelay: Infinity});

  const messages: TranscriptMessage[] = [];
  const pushMessage = (message: TranscriptMessage) => {
    messages.push(message);
    if (messages.length >= limit * 2) messages.splice(0, messages.length - limit);
  };
  const requesterTurns: RequesterTurn[] = [];
  const tokenUsage = transcriptUsageTracker(provider, cfg.modelContextWindows);
  let cwd: string | undefined, model: string | undefined, effort: string | undefined;
  let turnEffort: string | undefined;
  let totalMessages = 0;
  let firstSkipped = truncatedFile;
  let pendingAssistant: TranscriptMessage | undefined;
  let previousAnswer: {raw:string; index:number; model?:string} | undefined;
  let afterNudge = false;

  try {
    for await (const line of rl) {
      if (firstSkipped) { firstSkipped = false; continue; }
      if (!line.trim()) continue;
      let event: any;
      try { event = JSON.parse(line); } catch { continue; }
      if (!truncatedFile) tokenUsage.record(event);

      if (provider === 'codex') {
        if (pendingAssistant) {
          const latest = tokenBreakdown(codexTokenInfo(event)?.last_token_usage, provider);
          if (latest) {
            pendingAssistant.meta = {
              ...pendingAssistant.meta,
              tokens: {input: latest.inputTokens, cached: latest.cacheReadTokens, output: latest.outputTokens}
            };
            pendingAssistant = undefined;
          }
        }
        if (event.type === 'turn_context') {
          pendingAssistant = undefined;
          if (!event.payload) continue;
          if (typeof event.payload.cwd === 'string') cwd = event.payload.cwd;
          const settings = eventSettings(provider, event);
          model = settings.model ?? model;
          turnEffort = settings.effort;
          effort = turnEffort ?? effort;
          continue;
        }
        if (event.type === 'session_meta' && event.payload?.cwd) {
          cwd = event.payload.cwd;
          continue;
        }
        if (event.type === 'response_item' && event.payload) {
          const p = event.payload;
          if (p.type === 'message') {
            if (p.role === 'user') pendingAssistant = undefined;
            if (p.role !== 'user' && p.role !== 'assistant') {
              if (!includeSystem) continue;
              const rawSys = extractText(p.content).trim();
              if (!rawSys) continue;
              totalMessages++;
              const {text, truncated} = clip(rawSys, 6000);
              pushMessage({index: totalMessages, role: 'system', timestamp: event.timestamp, effort: turnEffort, text, truncated});
              continue;
            }
            const raw = extractText(p.content).trim();
            if (!raw) continue;
            if (p.role === 'user') {
              const parsed = parseBridgeUserPrompt(raw);
              if (parsed.meta.projectRoot && !cwd) cwd = parsed.meta.projectRoot;
              if (parsed.role === 'system' && !includeSystem) continue;
              totalMessages++;
              if (parsed.role === 'user') requesterTurns.push({index: totalMessages, timestamp: timestampMs(event.timestamp)});
              const {text, truncated} = clip(parsed.text);
              pushMessage({
                index: totalMessages, role: parsed.role, timestamp: event.timestamp, model, effort: turnEffort, text,
                ...(Object.keys(parsed.meta).length ? {meta: parsed.meta} : {}), truncated
              });
            } else {
              const outcome = parseBridgeOutcome(raw);
              totalMessages++;
              const text = outcome.text, truncated = false;
              pendingAssistant = {
                index: totalMessages, role: 'assistant', timestamp: event.timestamp, model, effort: turnEffort, text,
                ...(outcome.meta ? {meta: outcome.meta} : {}), truncated
              };
              pushMessage(pendingAssistant);
            }
          } else if (includeTools && (p.type === 'custom_tool_call' || p.type === 'function_call')) {
            totalMessages++;
            const rawInput = typeof p.input === 'string' ? p.input : typeof p.arguments === 'string' ? p.arguments : JSON.stringify(p.input ?? p.arguments ?? '', null, 2);
            const {text, truncated} = clip(rawInput, 4000);
            pushMessage({index: totalMessages, role: 'tool', timestamp: event.timestamp, effort: turnEffort, toolName: String(p.name ?? 'tool'), text, truncated});
          } else if (includeTools && (p.type === 'custom_tool_call_output' || p.type === 'function_call_output')) {
            totalMessages++;
            const rawOut = typeof p.output === 'string' ? p.output : JSON.stringify(p.output ?? '', null, 2);
            const {text, truncated} = clip(rawOut, 4000);
            pushMessage({index: totalMessages, role: 'tool', timestamp: event.timestamp, effort: turnEffort, toolName: 'tool_output', text, truncated});
          }
        }
      } else {
        if (event.type !== 'USER_INPUT' && event.type !== 'PLANNER_RESPONSE') {previousAnswer = undefined; afterNudge = false;}
        if (event.type === 'USER_INPUT') {
          const raw = extractText(event.content).trim();
          if (!raw) continue;
          const parsed = parseBridgeUserPrompt(raw);
          afterNudge = parsed.meta.internalNudge === true;
          if (!afterNudge) previousAnswer = undefined;
          if (parsed.meta.projectRoot && !cwd) cwd = parsed.meta.projectRoot;
          if (parsed.role === 'system' && !includeSystem) continue;
          totalMessages++;
          if (parsed.role === 'user') requesterTurns.push({index: totalMessages, timestamp: timestampMs(event.created_at)});
          const {text, truncated} = clip(parsed.text);
          pushMessage({
            index: totalMessages, role: parsed.role, timestamp: event.created_at, text,
            ...(Object.keys(parsed.meta).length ? {meta: parsed.meta} : {}), truncated
          });
        } else if (event.type === 'PLANNER_RESPONSE') {
          const settings = eventSettings(provider, event);
          model = settings.model ?? model;
          effort = settings.effort ?? effort;
          const rawBody = finishOutcome(event.tool_calls) || extractText(event.content ?? event.response ?? event.text).trim();
          const thinking = typeof event.thinking === 'string' ? event.thinking.trim() : '';
          const tokens = (event.input_tokens != null || event.output_tokens != null)
            ? {input: event.input_tokens, cached: event.cache_read_tokens, output: event.output_tokens}
            : undefined;
          const toolCalls = Array.isArray(event.tool_calls) ? event.tool_calls : [];
          const nonFinishTools = toolCalls.filter((tc: any) => tc?.name !== 'finish');

          if (!rawBody || nonFinishTools.length) previousAnswer = undefined;
          if (rawBody) {
            const outcome = parseBridgeOutcome(rawBody);
            const meta: TranscriptMessageMeta = {
              ...(outcome.meta ?? {}),
              ...(afterNudge && previousAnswer?.raw === rawBody && previousAnswer.model === event.model ? {repeatedFrom:previousAnswer.index} : {}),
              ...(thinking ? {thinking: clip(thinking, 6000).text} : {}),
              ...(tokens ? {tokens} : {})
            };
            totalMessages++;
            const text = outcome.text, truncated = false;
            pushMessage({
              index: totalMessages, role: 'assistant', timestamp: event.created_at, model: event.model, effort: settings.effort, text,
              ...(Object.keys(meta).length ? {meta} : {}), truncated
            });
          }
          if (rawBody && !nonFinishTools.length && (!afterNudge || previousAnswer?.raw !== rawBody || previousAnswer.model !== event.model)) previousAnswer = {raw:rawBody,index:totalMessages,model:event.model};
          afterNudge = false;
          if (includeTools && toolCalls.length) {
            for (const tc of toolCalls) {
              totalMessages++;
              const name = String(tc?.name ?? tc?.tool ?? 'tool');
              const argsText = tc?.arguments ?? tc?.args ?? tc?.input ?? tc;
              const formatted = typeof argsText === 'string' ? argsText : JSON.stringify(argsText, null, 2);
              const {text, truncated} = clip(formatted, 4000);
              pushMessage({index: totalMessages, role: 'tool', timestamp: event.created_at, effort: settings.effort, toolName: name, text, truncated});
            }
          }
        } else if (includeTools && event.type === 'GENERIC') {
          const raw = extractText(event.content).trim();
          if (!raw) continue;
          totalMessages++;
          const {text, truncated} = clip(raw, 4000);
          pushMessage({index: totalMessages, role: 'tool', timestamp: event.created_at, toolName: String(event.source ?? 'tool_output'), text, truncated});
        }
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  if (messages.length > limit) messages.splice(0, messages.length - limit);
  const truncatedMessages = totalMessages > messages.length;

  // Usage includes earlier turns even when only recent messages are rendered.
  if (truncatedFile) await trackFullTranscriptUsage(targetFile, stat.size, tokenUsage.record);
  const usage = tokenUsage.result();
  const earlierSettings = truncatedFile && (model === undefined || effort === undefined)
    ? await sniffLatestSettings(provider, targetFile) : {};
  effort ??= earlierSettings.effort;
  const binding = index.bySession.get(key);
  const responder = resolveSide(provider, [
    ['transcript', {model: model ?? earlierSettings.model, effort}],
    ['binding', {model: binding?.modelOverride, effort: binding?.effortOverride}],
    ['log', index.logMeta.get(key) ?? {}],
    ['config', configuredSettings(provider, cfg.configDefaults)]
  ]);
  const requesterAgent = provider === 'codex' ? 'agy' : 'codex';
  const calls = requesterTurns.length
    ? await findRequesterCalls(provider, sessionId.toLowerCase(), cfg, index, requesterTurns.length) : [];
  const correlated = correlateRequesterTurns(requesterTurns, calls, truncatedFile);
  const needsFallback = !requesterTurns.length || requesterTurns.some(({index}) => {
    const match = correlated.get(index);
    return !match?.model || !match.effort;
  });
  const uuidSettings = needsFallback ? await requesterSettings(requesterAgent, binding?.conversationId, cfg) : {};
  const defaults = configuredSettings(requesterAgent, cfg.configDefaults);
  const resolveRequester = (turnIndex?: number) => resolveSide(requesterAgent, [
    ['transcript', (turnIndex === undefined ? undefined : correlated.get(turnIndex)) ?? {}],
    ['transcript', uuidSettings],
    ['config', defaults]
  ]);
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const side = resolveRequester(message.index);
    if (side.model !== undefined) message.requesterModel = side.model;
    if (side.effort !== undefined) message.requesterEffort = side.effort;
  }
  const requester = resolveRequester(requesterTurns.at(-1)?.index);

  return {
    provider,
    source,
    sessionId,
    updatedAt: new Date(stat.mtimeMs).toISOString(),
    sizeBytes: stat.size,
    cwd,
    model,
    effort,
    requester,
    responder,
    ...(usage ? {usage} : {}),
    ...(active ? {running: toRunningInfo(active)} : {}),
    totalMessages,
    truncatedFile,
    ...(truncatedMessages ? {truncatedMessages: true} : {}),
    messages
  };
}
