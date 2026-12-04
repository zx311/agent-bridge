import os from 'node:os';
import path from 'node:path';
import {lstat, readFile} from 'node:fs/promises';
import {findAgy, type Config} from './config.ts';
import {childEnv, run} from './runner.ts';

interface Model {
  id: string;
  label: string;
  efforts?: string[];
  contextWindow?: number;
}

export interface ProviderModelCatalog {
  models: Model[];
  efforts: string[];
  recommendedModel: string;
  recommendedEffort: string;
  source: 'cache' | 'cli' | 'fallback';
}

interface CodexCacheOptions {
  appServerHome?: string;
  codexHomeDirs?: readonly string[];
}

export interface ModelDiscoveryOptions extends CodexCacheOptions {
  config?: Config;
  runAgyModels?: (config: Config) => Promise<string>;
}

const codexRecommended = 'gpt-6.2-sol';
const agyRecommended = 'gemini-4-neon-high';
const recommendedEffort = 'high';
const codexFallbackEfforts = ['low', 'medium', 'high', 'xhigh'];
const agyEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];

function catalog(models: Model[], efforts: string[], recommendedModel: string, source: ProviderModelCatalog['source']): ProviderModelCatalog {
  const entries = new Map(models.map(model => [model.id, model]));
  if (!entries.has(recommendedModel)) entries.set(recommendedModel, {id: recommendedModel, label: recommendedModel});
  return {models: [...entries.values()], efforts: [...new Set([...efforts, recommendedEffort])], recommendedModel, recommendedEffort, source};
}

async function* readCodexCaches({appServerHome, codexHomeDirs = [path.join(os.homedir(), '.codex')]}: CodexCacheOptions) {
  const dirs = appServerHome ? [appServerHome, ...codexHomeDirs] : codexHomeDirs;
  for (const dir of new Set(dirs)) {
    const file = path.join(dir, 'models_cache.json');
    try {
      if (!(await lstat(file)).isFile()) continue;
      const cache = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
      if (Array.isArray(cache?.models)) yield cache.models;
    } catch { /* Try the next cache if this one is unavailable or invalid. */ }
  }
}

function validContextWindow(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export async function readCodexContextWindows(options: CodexCacheOptions = {}): Promise<Record<string, number>> {
  const windows = new Map<string, number>();
  for await (const entries of readCodexCaches(options)) {
    for (const entry of entries) {
      if (typeof entry?.slug === 'string' && entry.slug.trim() && validContextWindow(entry.context_window) && !windows.has(entry.slug)) {
        windows.set(entry.slug, entry.context_window);
      }
    }
  }
  return Object.fromEntries(windows);
}

async function readCodexModels(options: CodexCacheOptions): Promise<ProviderModelCatalog> {
  for await (const entries of readCodexCaches(options)) {
    const models: Model[] = [];
    for (const entry of entries) {
      if (entry?.visibility === 'hide' || typeof entry?.slug !== 'string' || !entry.slug.trim()) continue;
      const label = typeof entry.display_name === 'string' && entry.display_name.trim() ? entry.display_name : entry.slug;
      const efforts = Array.isArray(entry.supported_reasoning_levels)
        ? [...new Set<string>(entry.supported_reasoning_levels.flatMap(level =>
          typeof level?.effort === 'string' && level.effort ? [level.effort] : []))]
        : [];
      const contextWindow = entry.context_window;
      models.push({id: entry.slug, label, ...(efforts.length ? {efforts} : {}),
        ...(validContextWindow(contextWindow) ? {contextWindow} : {})});
    }
    if (models.length) {
      const efforts = models.flatMap(model => model.efforts ?? []);
      return catalog(models, efforts.length ? efforts : codexFallbackEfforts, codexRecommended, 'cache');
    }
  }
  return catalog([], codexFallbackEfforts, codexRecommended, 'fallback');
}

async function invokeAgyModels(config: Config): Promise<string> {
  const exe = await findAgy(config);
  const result = await run(exe, ['models'], '', os.tmpdir(), childEnv('models'), 8000);
  return result.exitCode === 0 && !result.reason ? result.stdout : '';
}

async function readAgyModels(config: Config, invoke: (config: Config) => Promise<string>): Promise<ProviderModelCatalog> {
  const models: Model[] = [];
  try {
    for (const line of (await invoke(config)).split(/\r?\n/)) {
      if (!line.trim() || /^\s*Fetching\b/i.test(line)) continue;
      const separator = line.indexOf('\t');
      if (separator < 0) continue;
      const id = line.slice(0, separator).trim();
      const label = line.slice(separator + 1).trim();
      if (id) models.push({id, label: label || id});
    }
  } catch { /* A missing CLI or failed listing uses the recommended model. */ }
  return catalog(models, agyEfforts, agyRecommended, models.length ? 'cli' : 'fallback');
}

export async function discoverModels(options: ModelDiscoveryOptions = {}): Promise<{codex: ProviderModelCatalog; agy: ProviderModelCatalog}> {
  const config = options.config ?? {};
  const [codex, agy] = await Promise.all([
    readCodexModels({appServerHome: options.appServerHome ?? config.appServerHome, codexHomeDirs: options.codexHomeDirs}),
    readAgyModels(config, options.runAgyModels ?? invokeAgyModels)
  ]);
  return {codex, agy};
}
