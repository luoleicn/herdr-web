import { readJson, writeJsonAtomic } from '../jsonfile.js';

export const MAX_SEEN_PANES = 256;

interface SeenEntry {
  seq: number;
  terminalId?: string;
}

type RawSeenData = Record<string, number | SeenEntry>;

/** 手机端"已读"：记录每个 pane 已看过的 completion_seq（与 herdr 自己的已读状态无关，容量有界）。 */
export class SeenStore {
  private readonly entries = new Map<string, SeenEntry>();

  constructor(private readonly file: string, private readonly limit = MAX_SEEN_PANES) {
    const raw = readJson<RawSeenData>(file, {});
    for (const [paneId, v] of Object.entries(raw)) {
      if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) {
        this.entries.set(paneId, { seq: v });
      } else if (v && typeof v === 'object' && typeof v.seq === 'number' && Number.isSafeInteger(v.seq) && v.seq >= 0) {
        this.entries.set(paneId, {
          seq: v.seq,
          ...(typeof v.terminalId === 'string' && v.terminalId ? { terminalId: v.terminalId } : {}),
        });
      }
    }
    this.trim();
  }

  private trim(): void {
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  private persist(): void {
    writeJsonAtomic(this.file, Object.fromEntries(this.entries));
  }

  get(paneId: string): number {
    return this.entries.get(paneId)?.seq ?? 0;
  }

  /**
   * 对齐当前窗格实例并返回未读判定的基准序号：
   * 当 terminal_id 改变或 completion_seq 回退（例如窗格复用或 Herdr 重启）时重置旧高水位。
   */
  baseline(paneId: string, currentSeq: number, terminalId?: string): number {
    const entry = this.entries.get(paneId);
    if (!entry) return 0;
    const terminalChanged = Boolean(terminalId && entry.terminalId && terminalId !== entry.terminalId);
    const seqRolledBack = currentSeq < entry.seq;
    if (terminalChanged || seqRolledBack) {
      const next: SeenEntry = { seq: 0, ...(terminalId ? { terminalId } : {}) };
      this.entries.delete(paneId);
      this.entries.set(paneId, next);
      this.persist();
      return 0;
    }
    if (terminalId && !entry.terminalId) {
      entry.terminalId = terminalId;
      this.persist();
    }
    return entry.seq;
  }

  set(paneId: string, seq: number, terminalId?: string): void {
    const existing = this.entries.get(paneId);
    const resolvedTerminal = terminalId ?? existing?.terminalId;
    if (existing && existing.seq === seq && existing.terminalId === resolvedTerminal) return;
    this.entries.delete(paneId);
    this.entries.set(paneId, { seq, ...(resolvedTerminal ? { terminalId: resolvedTerminal } : {}) });
    this.trim();
    this.persist();
  }
}
