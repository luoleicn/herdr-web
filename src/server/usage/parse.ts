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

function named(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
}

function groups(group: QuotaGroup): QuotaGroup[] {
  return group.fiveHour || group.weekly ? [group] : [];
}

/** Claude Code 状态栏输入里的额度：只有 5 小时和每周两项。 */
export function claudeGroups(limits: unknown): QuotaGroup[] {
  const five = record(record(limits).five_hour);
  const week = record(record(limits).seven_day);
  return groups({
    label: '',
    fiveHour: consumed(five.used_percentage, five.resets_at),
    weekly: consumed(week.used_percentage, week.resets_at),
  });
}

/**
 * Claude Code 自己查到的账号额度（get_usage）。单独计算每周额度的模型（如 Fable）各成一组，
 * 名称用它返回的。Pro 套餐不含 Fable，要另购用量，所以没有数值可列，标明不含。
 * https://support.claude.com/en/articles/15424964-claude-fable-models-on-your-plan
 */
export function claudeAccountGroups(result: unknown): QuotaGroup[] {
  const limits = record(record(result).rate_limits);
  function used(value: unknown) {
    const { utilization, resets_at } = record(value);
    // 用超了也是「剩余 0%」，不能让这一行在用完时消失
    return consumed(typeof utilization === 'number' ? Math.min(utilization, 100) : undefined, resets_at);
  }
  const account = groups({ label: '', fiveHour: used(limits.five_hour), weekly: used(limits.seven_day) });
  const scoped = Array.isArray(limits.model_scoped) ? limits.model_scoped.slice(0, 10) : [];
  const models = scoped.flatMap((value) => {
    const label = named(record(value).display_name);
    return label ? groups({ label, weekly: used(value) }) : [];
  });
  if (account.length && record(result).subscription_type === 'pro' && !models.some((m) => m.label.startsWith('Fable'))) {
    models.push({ label: 'Fable', notIncluded: true });
  }
  return [...account, ...models];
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

/** Codex 对话记录里随每次回复写下的额度，字段名和 app-server 的不同。 */
export function codexLogGroups(value: unknown): QuotaGroup[] {
  const limits = record(value);
  const [primary, secondary] = [limits.primary, limits.secondary].map((w) => {
    const { used_percent, window_minutes, resets_at } = record(w);
    return { usedPercent: used_percent, windowDurationMins: window_minutes, resetsAt: resets_at };
  });
  return codexGroups({ rateLimits: { limitId: limits.limit_id, primary, secondary } });
}

export function agyGroups(result: unknown): QuotaGroup[] {
  const models = record(record(record(result).command).data).groups;
  if (!Array.isArray(models)) return [];
  return models.slice(0, 12).flatMap((value) => {
    const { name, buckets } = record(value);
    if (!Array.isArray(buckets)) return [];
    const group: QuotaGroup = { label: named(name) };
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
