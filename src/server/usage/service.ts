import type { RawAgent } from '../herdr/types.js';
import type { QuotaGroup, QuotaWindow, UsageSnapshot } from '../../shared/types.js';
import { queryCli, type UsageKind } from './cli.js';
import { readClaudeUsage } from './claude.js';
import type { UsageStore } from './last.js';

const HOUR = 3600_000;
/** 超过这么久的数，在手机上标成「上次」。 */
const FRESH_MS = 5 * 60_000;
const SAME_RESET_MS = 5 * 60_000;
const WINDOWS = [['fiveHour', 5 * HOUR], ['weekly', 7 * 24 * HOUR]] as const;
const unavailable: UsageSnapshot = { groups: [], updatedAt: null };

/** 一项额度，以及它是什么时候的数。 */
type Dated = QuotaWindow & { at: number };
type DatedGroup = Pick<QuotaGroup, 'label' | 'notIncluded'> & { fiveHour?: Dated; weekly?: Dated };

/** 过了重置时间的数不再算数，只留下「有这一项」。没给重置时间的（还没开始用），最多算到存下之后的一个周期。 */
function dated(snapshot: UsageSnapshot, now: number): DatedGroup[] {
  const at = snapshot.updatedAt ?? 0;
  const groups = snapshot.groups.map(({ label, notIncluded, ...windows }) => {
    const group: DatedGroup = { label, ...(notIncluded && { notIncluded }) };
    for (const [name, period] of WINDOWS) {
      const value = windows[name];
      if (value) group[name] = { ...value, ...((value.resetsAt ?? at + period) <= now && { remaining: null, resetsAt: null }), at };
    }
    return group;
  });
  return known(groups) ? groups : [];
}

const known = (groups: QuotaGroup[]) => groups.some((g) => WINDOWS.some(([name]) => typeof g[name]?.remaining === 'number'));
const weeklyReset = (groups: QuotaGroup[]) => groups.find((g) => !g.label)?.weekly?.resetsAt ?? null;

/** 每周重置时间对不上，就不是同一个账号。有一边不知道时算作同一个。 */
function sameAccount(a: QuotaGroup[], b: QuotaGroup[]): boolean {
  const [x, y] = [weeklyReset(a), weeklyReset(b)];
  return !x || !y || Math.abs(x - y) < SAME_RESET_MS;
}

/**
 * 同一个周期里用量只会变多，剩余少的那份才是新的；周期不同时取后重置的。
 * 不能只看时间：状态栏重画时会把旧数再存一遍。
 */
function newer(a: Dated | undefined, b: Dated | undefined): Dated | undefined {
  if (!a || !b) return a ?? b;
  if (a.remaining === null || b.remaining === null) return a.remaining === null ? b : a;
  if (a.resetsAt === null || b.resetsAt === null) return a.resetsAt === null ? b : a;
  if (Math.abs(a.resetsAt - b.resetsAt) >= SAME_RESET_MS) return a.resetsAt > b.resetsAt ? a : b;
  const less = a.remaining < b.remaining ? a : b;
  // 两处取整不同，会差 1 个点；相互印证时按较新的时间算
  return Math.abs(a.remaining - b.remaining) <= 1 ? { ...less, at: Math.max(a.at, b.at) } : less;
}

/** 把不分模型的那一组换成更新的数，其他组不变。 */
function merge(groups: DatedGroup[], extra: DatedGroup[]): DatedGroup[] {
  const main = extra.find((g) => !g.label);
  if (!main) return groups;
  return groups.map((g) => g.label ? g : { ...g, fiveHour: newer(g.fiveHour, main.fiveHour), weekly: newer(g.weekly, main.weekly) });
}

/**
 * CLI 查询的是工作站默认账号，查一次要几秒。所以先给手上最新的数：上次查到的，加上电脑上现成的
 * （Claude 的状态栏、Codex 的对话记录）；同时在后台查，手机看到 updating 会再带 refresh 来取。
 * 每种工具最多一个在途请求，手动刷新也需间隔 5 秒。
 */
export class UsageService {
  private last = new Map<UsageKind, UsageSnapshot>();
  private checked = new Map<UsageKind, { at: number; ok: boolean }>();
  private active = new Map<UsageKind, Promise<void>>();
  private restored = new Map<UsageKind, Promise<void>>();

  constructor(
    private query = queryCli, private now = Date.now, private claude = readClaudeUsage, private store?: UsageStore,
    /** 这台电脑上各个对话最近留下的额度。 */
    private recent: (kind: UsageKind) => Promise<UsageSnapshot[]> = async () => [],
  ) {}

  async read(agent: RawAgent, refresh: boolean): Promise<UsageSnapshot> {
    const kind = agent.agent;
    if (kind !== 'claude' && kind !== 'agy' && kind !== 'codex') return unavailable;
    const [own, recent] = await Promise.all([
      kind === 'claude' ? this.claude(agent).catch(() => null) : null, this.recent(kind).catch(() => []), this.restore(kind),
    ]);
    const best = () => this.best(kind, own ?? unavailable, recent);
    const found = best();
    const checked = this.checked.get(kind);
    const wait = refresh || !checked?.ok ? 5000 : 30_000;
    if (checked && this.now() - checked.at < wait) return found;
    const lookup = this.lookup(kind);
    if (!refresh && found.groups.length) return { ...found, state: 'updating' };
    await lookup;
    return best();
  }

  private best(kind: UsageKind, session: UsageSnapshot, recent: UsageSnapshot[]): UsageSnapshot {
    const now = this.now();
    const fresh = (s: UsageSnapshot) => now - (s.updatedAt ?? 0) <= 24 * HOUR ? dated(s, now) : [];
    const last = this.last.get(kind) ?? unavailable;
    const account = dated(last, now);
    const own = fresh(session);
    // 这个窗格登录的是另一个账号，或者从没查到过时，用它自己的状态栏快照
    const usable = account.length > 0 && sameAccount(account, own);
    const from = usable ? last : session;
    let groups = usable ? account : own;
    // 其他对话的数要确认是同一个账号的才用
    const reset = weeklyReset(own) ?? weeklyReset(account);
    const others = recent.map((s) => ({ at: s.updatedAt ?? 0, groups: fresh(s) })).filter((s) => {
      const theirs = weeklyReset(s.groups);
      return reset ? !!theirs && Math.abs(theirs - reset) < SAME_RESET_MS : kind === 'codex';
    });
    let added = false;
    for (const extra of [{ at: session.updatedAt ?? 0, groups: own }, ...others]) {
      // 刚查到的最准，只补上比它更晚的
      if (!extra.groups.length || (groups.length && extra.at <= (from.updatedAt ?? 0))) continue;
      groups = groups.length ? merge(groups, extra.groups) : extra.groups;
      added = true;
    }
    if (!known(groups)) return unavailable;

    let updatedAt = 0;
    const shown = groups.map(({ label, notIncluded, ...windows }) => {
      const group: QuotaGroup = { label, ...(notIncluded && { notIncluded }) };
      for (const [name] of WINDOWS) {
        const value = windows[name];
        if (!value) continue;
        const { at, remaining, resetsAt } = value;
        group[name] = { remaining, resetsAt, ...(remaining !== null && now - at > FRESH_MS && { stale: true as const }) };
        if (remaining !== null) updatedAt = Math.max(updatedAt, at);
      }
      return group;
    });
    return {
      groups: shown, updatedAt,
      ...(!usable && kind === 'claude' && { source: 'statusline' as const }),
      ...(usable && !added && this.checked.get(kind)?.ok === false && { state: 'failed' as const }),
    };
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
        const data: UsageSnapshot = { groups, updatedAt: at };
        const ok = dated(data, at).length > 0;
        this.checked.set(kind, { at, ok });
        if (!ok) return;
        this.last.set(kind, data);
        void this.store?.save(kind, data).catch(() => { /* 存不下只影响下次打开的速度 */ });
      }).finally(() => this.active.delete(kind));
      this.active.set(kind, request);
    }
    return request;
  }
}
