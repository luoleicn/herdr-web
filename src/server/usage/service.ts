import type { RawAgent } from '../herdr/types.js';
import type { QuotaWindow, UsageSnapshot } from '../../shared/types.js';
import { queryCli, type UsageKind } from './cli.js';
import { readClaudeUsage } from './claude.js';
import type { UsageStore } from './last.js';

const HOUR = 3600_000;
const unavailable: UsageSnapshot = { groups: [], updatedAt: null };

function current(snapshot: UsageSnapshot, now: number): UsageSnapshot {
  // 没给重置时间的（还没开始用），最多算到存下之后的一个周期
  function live(value: QuotaWindow | undefined, period: number) {
    return value && (value.resetsAt ?? (snapshot.updatedAt ?? 0) + period) > now ? value : undefined;
  }
  const groups = snapshot.groups.map(({ label, fiveHour, weekly, notIncluded }) => ({
    label,
    fiveHour: live(fiveHour, 5 * HOUR),
    weekly: live(weekly, 7 * 24 * HOUR),
    ...(notIncluded && { notIncluded }),
  })).filter((g) => g.fiveHour || g.weekly || g.notIncluded);
  return groups.some((g) => g.fiveHour || g.weekly) ? { ...snapshot, groups } : unavailable;
}

/** 两份额度的每周重置时间对不上，就不是同一个账号。 */
function sameAccount(a: UsageSnapshot, b: UsageSnapshot): boolean {
  const [x, y] = [a, b].map((s) => s.groups.find((g) => !g.label)?.weekly?.resetsAt);
  return !x || !y || Math.abs(x - y) < 5 * 60_000;
}

/**
 * CLI 查询的是工作站默认账号，查一次要几秒。手上有上次的数就先给，同时在后台查；
 * 手机看到 updating 会再带 refresh 来取新的。每种工具最多一个在途请求，手动刷新也需间隔 5 秒。
 */
export class UsageService {
  private last = new Map<UsageKind, UsageSnapshot>();
  private checked = new Map<UsageKind, { at: number; ok: boolean }>();
  private active = new Map<UsageKind, Promise<void>>();
  private restored = new Map<UsageKind, Promise<void>>();

  constructor(
    private query = queryCli, private now = Date.now, private claude = readClaudeUsage, private store?: UsageStore,
  ) {}

  async read(agent: RawAgent, refresh: boolean): Promise<UsageSnapshot> {
    const kind = agent.agent;
    if (kind !== 'claude' && kind !== 'agy' && kind !== 'codex') return unavailable;
    const [session] = await Promise.all([kind === 'claude' ? this.session(agent) : unavailable, this.restore(kind)]);
    const known = this.best(kind, session);
    const checked = this.checked.get(kind);
    const wait = refresh || !checked?.ok ? 5000 : 30_000;
    if (checked && this.now() - checked.at < wait) return known;
    const lookup = this.lookup(kind);
    if (!refresh && known.groups.length) return { ...known, state: 'updating' };
    await lookup;
    return this.best(kind, session);
  }

  private best(kind: UsageKind, session: UsageSnapshot): UsageSnapshot {
    const failed = this.checked.get(kind)?.ok === false;
    const account = current(this.last.get(kind) ?? unavailable, this.now());
    // 这个窗格登录的是另一个账号，或者查不到而状态栏的数更新时，用它自己的状态栏快照
    const usable = account.groups.length && sameAccount(account, session)
      && !(failed && (session.updatedAt ?? 0) > (account.updatedAt ?? 0));
    if (!usable) return session;
    return failed ? { ...account, state: 'failed' } : account;
  }

  private async session(agent: RawAgent): Promise<UsageSnapshot> {
    const snapshot = await this.claude(agent).catch(() => null);
    if (!snapshot?.updatedAt || this.now() - snapshot.updatedAt > 24 * HOUR) return unavailable;
    return current({ ...snapshot, source: 'statusline' }, this.now());
  }

  private restore(kind: UsageKind): Promise<void> {
    let loading = this.restored.get(kind);
    if (!loading) {
      loading = (async () => {
        const saved = await this.store?.load(kind).catch(() => null);
        if (saved && !this.last.has(kind)) this.last.set(kind, saved);
      })();
      this.restored.set(kind, loading);
    }
    return loading;
  }

  private lookup(kind: UsageKind): Promise<void> {
    let request = this.active.get(kind);
    if (!request) {
      request = this.query(kind).catch(() => []).then((groups) => {
        const at = this.now();
        const data = current({ groups, updatedAt: at }, at);
        this.checked.set(kind, { at, ok: data.groups.length > 0 });
        if (!data.groups.length) return;
        this.last.set(kind, data);
        void this.store?.save(kind, data).catch(() => { /* 存不下只影响下次打开的速度 */ });
      }).finally(() => this.active.delete(kind));
      this.active.set(kind, request);
    }
    return request;
  }
}
