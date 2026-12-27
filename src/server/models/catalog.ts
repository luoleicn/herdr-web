// 三种 agent 各有哪些模型、每个模型支持哪些 effort。只读本机已有的列表，不请求网络服务。
import { open } from 'node:fs/promises';
import type { LaunchKind, ModelChoice } from '../../shared/types.js';
import { record } from '../usage/parse.js';
import { runAgyModels } from './agy-cli.js';

const MAX_MODELS = 60;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;
const AGY_TTL_MS = 10 * 60_000;
const AGY_RETRY_MS = 5000;
/** 会拼进终端指令，只接受这些字符。 */
const ID = /^[a-z0-9][\w.:-]{0,79}$/i;
const LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** Claude Code 的官方别名，总是指向该系列的最新版本。 */
export const CLAUDE_MODELS: ModelChoice[] = [['fable', 'Fable'], ['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku']]
  .map(([id, label]) => ({ id: id!, label: label!, efforts: CLAUDE_EFFORTS, defaultEffort: 'medium' }));

const text = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 80) : '');

/** Codex 自己缓存的模型列表（models_cache.json）。 */
export function codexModels(json: unknown): ModelChoice[] {
  const { models } = record(json);
  if (!Array.isArray(models)) return [];
  return models.map(record)
    .filter((m) => m.visibility === 'list' && typeof m.slug === 'string' && ID.test(m.slug))
    .sort((a, b) => Number(a.priority ?? 0) - Number(b.priority ?? 0))
    .slice(0, MAX_MODELS)
    .map((m) => {
      const levels = Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [];
      const efforts = levels.map((l) => record(l).effort).filter((e): e is string => typeof e === 'string' && ID.test(e));
      const byDefault = m.default_reasoning_level;
      return {
        id: m.slug as string,
        label: text(m.display_name) || (m.slug as string),
        efforts,
        ...(typeof byDefault === 'string' && efforts.includes(byDefault) ? { defaultEffort: byDefault } : {}),
      };
    });
}

/** `agy models` 每行是「slug<Tab>名称 (级别)」，同一模型的各个级别合成一项。 */
export function agyModels(output: string): ModelChoice[] {
  const found = new Map<string, ModelChoice>();
  for (const line of output.split('\n')) {
    const [slug, name, ...rest] = line.trim().split('\t');
    if (!slug || !name || rest.length || !ID.test(slug)) continue;
    const variant = /^(.+?) \((\w+)\)$/.exec(name);
    const effort = variant?.[2]!.toLowerCase();
    const levelled = effort !== undefined && LEVELS.includes(effort) && slug.endsWith(`-${effort}`);
    const id = levelled ? slug.slice(0, -effort.length - 1) : slug;
    const model = found.get(id) ?? { id, label: text(levelled ? variant![1] : name), efforts: [] };
    if (levelled && !model.efforts.includes(effort)) model.efforts.push(effort);
    if (found.size < MAX_MODELS) found.set(id, model);
  }
  for (const model of found.values()) model.efforts.sort((a, b) => LEVELS.indexOf(a) - LEVELS.indexOf(b));
  return [...found.values()];
}

async function readJsonFile(path: string): Promise<unknown> {
  const file = await open(path, 'r').catch(() => null);
  if (!file) return null;
  try {
    const info = await file.stat();
    return info.isFile() && info.size <= MAX_CACHE_BYTES ? JSON.parse(await file.readFile('utf8')) : null;
  } catch {
    return null;
  } finally {
    await file.close();
  }
}

export class ModelCatalog {
  private agy: { until: number; models: ModelChoice[] } | null = null;
  private asking: Promise<ModelChoice[]> | null = null;
  private readonly now: () => number;

  constructor(private readonly opts: { codexCache: string; queryAgy?: () => Promise<string>; now?: () => number }) {
    this.now = opts.now ?? Date.now;
  }

  async list(kind: LaunchKind): Promise<ModelChoice[]> {
    if (kind === 'claude') return CLAUDE_MODELS;
    if (kind === 'codex') return codexModels(await readJsonFile(this.opts.codexCache));
    if (this.agy && this.now() < this.agy.until) return this.agy.models;
    const known = this.agy?.models ?? [];
    this.asking ??= (this.opts.queryAgy ?? runAgyModels)().then(agyModels, () => []).then((models) => {
      this.agy = { models: models.length ? models : known, until: this.now() + (models.length ? AGY_TTL_MS : AGY_RETRY_MS) };
      return this.agy.models;
    }).finally(() => { this.asking = null; });
    // 查一次要几秒：有旧列表就先用着，后台更新
    if (known.length) return known;
    return this.asking;
  }
}
