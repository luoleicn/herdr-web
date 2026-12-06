import { readJson, writeJsonAtomic } from '../jsonfile.js';

const RETENTION_MS = 5 * 60_000;
const MAX_RECEIPTS = 2048;
const MAX_RECEIPTS_PER_DEVICE = 512;
const MAX_IN_FLIGHT = 16;

export class OperationError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
  }
}

/** 落盘的回执：网关重启后，手机带同一个操作 id 重试时不会把消息再发一遍。 */
type Stored = { fingerprint: string; state: 'started' | 'ok' | 'error'; code?: string; status?: number; value?: unknown; expiresAt: number };

const device = (key: string) => key.slice(0, key.indexOf(':'));

export class OperationReceipts {
  private readonly inFlight = new Set<string>();
  private readonly receipts = new Map<string, { fingerprint: string; result: Promise<unknown>; expiresAt: number }>();
  private readonly stored = new Map<string, Stored>();
  private readonly file: string | null;

  constructor(opts: { file?: string } = {}) {
    this.file = opts.file ?? null;
    if (!this.file) return;
    const now = Date.now();
    const data = readJson<{ receipts?: Record<string, Stored> }>(this.file, {});
    const valid = Object.entries(data.receipts ?? {}).filter(
      ([, r]) => r && typeof r.fingerprint === 'string' && typeof r.expiresAt === 'number' && r.expiresAt > now,
    );
    valid.sort(([, a], [, b]) => a.expiresAt - b.expiresAt);
    for (const [key, r] of valid.slice(-MAX_RECEIPTS)) {
      this.stored.set(key, r);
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

  /**
   * 同一个 lockKey 同时只允许一个操作（窗格 ID，或新建时的 `ws:<工作区>`）。
   * 成功结果会随回执落盘，重试或网关重启后原样返回。
   */
  run<T extends object = { ok: true }>(lockKey: string, key: string | null, fingerprint: string, action: () => Promise<T>): Promise<T> {
    const now = Date.now();
    for (const [id, receipt] of this.receipts) if (receipt.expiresAt <= now) this.receipts.delete(id);
    for (const [id, r] of this.stored) if (r.expiresAt <= now) this.stored.delete(id);
    const existing = key ? this.receipts.get(key) : undefined;
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new OperationError('operation_id_reused', 409);
      return existing.result as Promise<T>;
    }
    const previous = key && !this.receipts.has(key) ? this.stored.get(key) : undefined;
    if (previous) {
      // 上一个网关进程留下的回执：照原结果答复，绝不重新执行
      if (previous.fingerprint !== fingerprint) throw new OperationError('operation_id_reused', 409);
      if (previous.state === 'ok') return Promise.resolve((previous.value ?? { ok: true }) as T);
      if (previous.state === 'error') return Promise.reject(new OperationError(previous.code ?? 'agent_outcome_unknown', previous.status ?? 504));
      return Promise.reject(new OperationError('agent_outcome_unknown', 504));
    }
    if (this.inFlight.has(lockKey)) throw new OperationError('operation_busy', 409);
    if (this.inFlight.size >= MAX_IN_FLIGHT) throw new OperationError('operation_capacity', 503);
    if (key) {
      const activeKeys = new Set([...this.receipts.keys(), ...this.stored.keys()]);
      const targetDevice = device(key);
      let perDevice = 0;
      for (const id of activeKeys) if (device(id) === targetDevice) perDevice++;
      if (activeKeys.size >= MAX_RECEIPTS || perDevice >= MAX_RECEIPTS_PER_DEVICE) {
        throw new OperationError('operation_capacity', 503);
      }
    }
    this.inFlight.add(lockKey);
    if (key) this.record(key, { fingerprint, state: 'started' });
    let entry: { fingerprint: string; result: Promise<unknown>; expiresAt: number } | undefined;
    const result = Promise.resolve().then(action).then(
      (value) => {
        if (key) this.record(key, { fingerprint, state: 'ok', value });
        return value;
      },
      (err: unknown) => {
        if (key) {
          // OperationError 有明确结论（含已发生终端输入后的失败与"结果未知"），保留回执；尚未触达终端的错误释放回执以允许同 ID 重试
          if (err instanceof OperationError) {
            this.record(key, { fingerprint, state: 'error', code: err.code, status: err.status });
          } else {
            this.receipts.delete(key);
            this.record(key, null);
          }
        }
        throw err;
      },
    ).finally(() => {
      this.inFlight.delete(lockKey);
      if (key && entry && this.receipts.get(key) === entry) entry.expiresAt = Date.now() + RETENTION_MS;
    });
    if (key) {
      entry = { fingerprint, result, expiresAt: Infinity };
      this.receipts.set(key, entry);
    }
    return result;
  }
}
