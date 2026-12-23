import type { RawAgent } from '../herdr/types.js';
import type { UsageSnapshot } from '../../shared/types.js';
import { queryCli } from './cli.js';
import { readClaudeUsage } from './claude.js';

const unavailable: UsageSnapshot = { groups: [], updatedAt: null };

function current(snapshot: UsageSnapshot, now: number): UsageSnapshot {
  const groups = snapshot.groups.map(({ label, fiveHour, weekly }) => ({
    label,
    fiveHour: fiveHour?.resetsAt && fiveHour.resetsAt <= now ? undefined : fiveHour,
    weekly: weekly?.resetsAt && weekly.resetsAt <= now ? undefined : weekly,
  })).filter((g) => g.fiveHour || g.weekly);
  return groups.length ? { groups, updatedAt: snapshot.updatedAt } : unavailable;
}

/** CLI 查询的是工作站默认账号。每种工具最多一个在途请求和一份缓存，手动刷新也需间隔 5 秒。 */
export class UsageService {
  private cache = new Map<string, { checked: number; data: UsageSnapshot }>();
  private active = new Map<string, Promise<UsageSnapshot>>();

  constructor(private query = queryCli, private now = Date.now, private claude = readClaudeUsage) {}

  async read(agent: RawAgent, refresh: boolean): Promise<UsageSnapshot> {
    const kind = agent.agent;
    if (kind === 'claude') {
      const snapshot = await this.claude(agent).catch(() => null);
      if (!snapshot?.updatedAt || this.now() - snapshot.updatedAt > 24 * 3600_000) return unavailable;
      return current(snapshot, this.now());
    }
    if (kind !== 'agy' && kind !== 'codex') return unavailable;
    const cached = this.cache.get(kind);
    const now = this.now();
    if (cached) {
      const result = current(cached.data, now);
      const expiry = refresh || result.groups.length === 0 ? 5000 : 30_000;
      if (now - cached.checked < expiry) return result;
    }
    const pending = this.active.get(kind);
    if (pending) return pending;
    const request = this.query(kind).catch(() => []).then((groups) => {
      const checked = this.now();
      const data = current({ groups, updatedAt: checked }, checked);
      this.cache.set(kind, { checked, data });
      return data;
    }).finally(() => this.active.delete(kind));
    this.active.set(kind, request);
    return request;
  }
}
