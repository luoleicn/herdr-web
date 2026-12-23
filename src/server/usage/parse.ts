import type { QuotaGroup, QuotaWindow } from '../../shared/types.js';

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function quota(remaining: number, reset: unknown): QuotaWindow | undefined {
  if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100) return;
  const time = typeof reset === 'number' ? reset * 1000 : typeof reset === 'string' && /^\d{4}-\d\d-\d\dT/.test(reset)
    ? Date.parse(reset) : NaN;
  return {
    remaining: Math.round(remaining * 10) / 10,
    resetsAt: Number.isSafeInteger(time) && time > 0 && time < 8.64e15 ? time : null,
  };
}

function consumed(used: unknown, reset: unknown) {
  return typeof used === 'number' ? quota(100 - used, reset) : undefined;
}

function groups(group: QuotaGroup): QuotaGroup[] {
  return group.fiveHour || group.weekly ? [group] : [];
}

export function claudeGroups(limits: unknown): QuotaGroup[] {
  const five = record(record(limits).five_hour);
  const week = record(record(limits).seven_day);
  return groups({
    label: '',
    fiveHour: consumed(five.used_percentage, five.resets_at),
    weekly: consumed(week.used_percentage, week.resets_at),
  });
}

/** 优先取明确标为 Codex 的桶，按实际周期分配窗口，不猜 primary/secondary 的时长。 */
export function codexGroups(result: unknown): QuotaGroup[] {
  const data = record(result);
  const limits = record(record(data.rateLimitsByLimitId).codex ?? data.rateLimits);
  if (limits.limitId && limits.limitId !== 'codex') return [];
  const group: QuotaGroup = { label: '' };
  for (const value of [limits.primary, limits.secondary]) {
    const w = record(value);
    const item = consumed(w.usedPercent, w.resetsAt);
    if (!item) continue;
    if (w.windowDurationMins === 300) group.fiveHour = item;
    if (w.windowDurationMins === 10080) group.weekly = item;
  }
  return groups(group);
}

export function agyGroups(result: unknown): QuotaGroup[] {
  const models = record(record(record(result).command).data).groups;
  if (!Array.isArray(models)) return [];
  return models.slice(0, 12).flatMap((value) => {
    const { name, buckets } = record(value);
    if (!Array.isArray(buckets)) return [];
    const group: QuotaGroup = { label: typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, 80) : '' };
    for (const bucket of buckets.slice(0, 12)) {
      const { window, remaining_fraction, reset_time } = record(bucket);
      if (typeof remaining_fraction !== 'number') continue;
      const item = quota(remaining_fraction * 100, reset_time);
      if (!item) continue;
      if (window === '5h') group.fiveHour = item;
      if (window === 'weekly') group.weekly = item;
    }
    return groups(group);
  });
}
