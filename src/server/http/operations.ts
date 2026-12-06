import { readJson, writeJsonAtomic } from '../jsonfile.js';

const RETENTION_MS = 5 * 60_000;
const MAX_RECEIPTS = 1024;
const MAX_RECEIPTS_PER_DEVICE = 128;
const MAX_IN_FLIGHT = 16;

export class OperationError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
  }
}

/** 落盘的回执：网关重启后，手机带同一个操作 id 重试时不会把消息再发一遍。 */
type Stored = { fingerprint: string; state: 'started' | 'ok' | 'error'; code?: string; status?: number; expiresAt: number };

const device = (key: string) => key.slice(0, key.indexOf(':'));

export class OperationReceipts {
  private readonly inFlight = new Set<string>();
  private readonly receipts = new Map<string, { fingerprint: string; result: Promise<{ ok: true }>; expiresAt: number }>();
  private readonly stored = new Map<string, Stored>();
  private readonly file: string | null;

  constructor(opts: { file?: string } = {}) {
    this.file = opts.file ?? null;
    if (!this.file) return;
    const now = Date.now();
    const data = readJson<{ receipts?: Record<string, Stored> }>(this.file, {});
    for (const [key, r] of Object.entries(data.receipts ?? {})) {
      if (r && typeof r.fingerprint === 'string' && typeof r.expiresAt === 'number' && r.expiresAt > now) this.stored.set(key, r);
    }
  }

  private persist(): void {
    if (!this.file) return;
    try {
      writeJsonAtomic(this.file, { receipts: Object.fromEntries(this.stored) });
    } catch {
      // 回执落盘失败不影响本次操作；只是重启后的去重会退化
    }
  }

  private record(key: string, entry: Omit<Stored, 'expiresAt'> | null): void {
    if (entry) this.stored.set(key, { ...entry, expiresAt: Date.now() + RETENTION_MS });
    else this.stored.delete(key);
    this.persist();
  }

  run(paneId: string, key: string | null, fingerprint: string, action: () => Promise<{ ok: true }>) {
    const now = Date.now();
    for (const [id, receipt] of this.receipts) if (receipt.expiresAt <= now) this.receipts.delete(id);
    for (const [id, r] of this.stored) if (r.expiresAt <= now) this.stored.delete(id);
    const existing = key ? this.receipts.get(key) : undefined;
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new OperationError('operation_id_reused', 409);
      return existing.result;
    }
    const previous = key && !this.receipts.has(key) ? this.stored.get(key) : undefined;
    if (previous) {
      // 上一个网关进程留下的回执：照原结果答复，绝不重新执行
      if (previous.fingerprint !== fingerprint) throw new OperationError('operation_id_reused', 409);
      if (previous.state === 'ok') return Promise.resolve({ ok: true as const });
      if (previous.state === 'error') return Promise.reject(new OperationError(previous.code ?? 'agent_outcome_unknown', previous.status ?? 504));
      return Promise.reject(new OperationError('agent_outcome_unknown', 504));
    }
    if (this.inFlight.has(paneId)) throw new OperationError('operation_busy', 409);
    const perDevice = key ? [...this.receipts.keys()].filter((id) => device(id) === device(key)).length : 0;
    if (this.inFlight.size >= MAX_IN_FLIGHT || (key && (this.receipts.size >= MAX_RECEIPTS || perDevice >= MAX_RECEIPTS_PER_DEVICE))) {
      throw new OperationError('operation_capacity', 503);
    }
    this.inFlight.add(paneId);
    if (key) this.record(key, { fingerprint, state: 'started' });
    const result = Promise.resolve().then(action).then(
      (value) => {
        if (key) this.record(key, { fingerprint, state: 'ok' });
        return value;
      },
      (err: unknown) => {
        if (key) {
          // OperationError 有明确结论（含"结果未知"），可以重放；其他错误发生在发送之前，允许重新执行
          if (err instanceof OperationError) this.record(key, { fingerprint, state: 'error', code: err.code, status: err.status });
          else this.record(key, null);
        }
        throw err;
      },
    ).finally(() => {
      this.inFlight.delete(paneId);
      const receipt = key ? this.receipts.get(key) : undefined;
      if (receipt) receipt.expiresAt = Date.now() + RETENTION_MS;
    });
    if (key) this.receipts.set(key, { fingerprint, result, expiresAt: Infinity });
    return result;
  }
}
