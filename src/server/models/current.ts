// 对话记录里最近一次回复用的模型和 effort。
import type { LaunchKind, ModelChoice, ModelInfo } from '../../shared/types.js';
import type { OpenTranscript } from '../transcripts/file.js';
import { LOOKBACK_BYTES } from '../transcripts/records.js';
import { scanBackward } from '../transcripts/scan.js';
import { record } from '../usage/parse.js';

export interface UsedModel { model: string; effort: string | null; at: number | null }

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);

function used(kind: LaunchKind, value: unknown): UsedModel | null {
  const rec = record(value);
  let model: string | null = null;
  let effort: string | null = null;
  if (kind === 'claude') {
    // 子 agent 和本地生成的提示不代表当前会话的模型
    if (rec.type !== 'assistant' || rec.isSidechain === true) return null;
    model = str(record(rec.message).model);
    if (!model?.startsWith('claude-')) return null;
    effort = str(rec.effort);
  } else if (kind === 'codex') {
    if (rec.type !== 'turn_context') return null;
    const payload = record(rec.payload);
    model = str(payload.model);
    effort = str(payload.effort);
  } else {
    model = str(rec.model);
  }
  if (!model) return null;
  const at = Date.parse(str(rec.timestamp) ?? str(rec.created_at) ?? '');
  return { model: model.slice(0, 80), effort, at: Number.isNaN(at) ? null : at };
}

export async function readCurrentModel({ file, size }: OpenTranscript, kind: LaunchKind): Promise<UsedModel | null> {
  let found: UsedModel | null = null;
  let checked = 0;
  await scanBackward(file, size, ({ records }) => {
    const fresh = records.length - checked;
    checked = records.length;
    for (let i = fresh - 1; i >= 0 && !found; i--) found = used(kind, records[i]!.value);
    return found !== null;
  }, LOOKBACK_BYTES);
  return found;
}

/** 对应到列表里的一项；旧版本或被隐藏的模型不在列表里，只给名称。 */
export function describeCurrent(kind: LaunchKind, now: UsedModel | null, models: ModelChoice[]): ModelInfo['current'] {
  if (!now) return null;
  const { model, effort } = now;
  if (kind === 'claude') {
    const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(model);
    const choice = m && models.find((c) => c.id === m[1]);
    return choice
      ? { id: choice.id, label: `${choice.label} ${[m[2], m[3]].filter(Boolean).join('.')}`, effort }
      : { id: null, label: model, effort };
  }
  if (kind === 'agy') {
    for (const c of models) {
      if (c.id === model) return { id: c.id, label: c.label, effort: null };
      const level = model.startsWith(`${c.id}-`) ? model.slice(c.id.length + 1) : '';
      if (c.efforts.includes(level)) return { id: c.id, label: c.label, effort: level };
    }
    return { id: null, label: model, effort: null };
  }
  const choice = models.find((c) => c.id === model);
  return { id: choice?.id ?? null, label: choice?.label ?? model, effort };
}
