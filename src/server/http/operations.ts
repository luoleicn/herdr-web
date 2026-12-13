import { errorLog } from '../errlog.js';
import { readJson, writeJsonAtomicAsync } from '../jsonfile.js';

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
  private activeOps = 0;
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

  private writing = Promise.resolve();
  private queued: Promise<void> | null = null;

  // 同一批更新只写一次。开始动作前等待 started，响应前等待结论，避免旧快照晚到覆盖新回执。
  private persist(): Promise<void> {
    const file = this.file;
    if (!file) return Promise.resolve();
    if (this.queued) return this.queued;
    this.queued = this.writing.then(async () => {
      this.queued = null;
      try {
        await writeJsonAtomicAsync(file, { receipts: Object.fromEntries(this.stored) });
      } catch (err) {
        // 和原来一样保留进程内去重，重启后的去重会退化。
        errorLog.report('operation receipts', err);
      }
    });
    this.writing = this.queued;
    return this.queued;
  }

  private record(key: string, entry: Omit<Stored, 'expiresAt'> | null): Promise<void> {
    if (entry) this.stored.set(key, { ...entry, expiresAt: Date.now() + RETENTION_MS });
    else this.stored.delete(key);
    return this.persist();
  }

  /** 等待正在排队的异步回执落盘完成，供网关优雅退出使用。 */
  flush(): Promise<void> {
    return this.writing;
  }

  /**
   * 同一个 lockKey 同时只允许一个操作（窗格 ID，或新建时的 `ws:<工作区>` 及恢复时的会话路径）。
   * 成功结果会随回执落盘，重试或网关重启后原样返回。
   */
  run<T extends object = { ok: true }>(lockKey: string | string[], key: string | null, fingerprint: string, action: () => Promise<T>): Promise<T> {
    const locks = Array.isArray(lockKey) ? lockKey : [lockKey];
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
    if (locks.some((l) => this.inFlight.has(l))) throw new OperationError('operation_busy', 409);
    if (this.activeOps >= MAX_IN_FLIGHT) throw new OperationError('operation_capacity', 503);
    if (key) {
      const activeKeys = new Set([...this.receipts.keys(), ...this.stored.keys()]);
      const targetDevice = device(key);
      let perDevice = 0;
      for (const id of activeKeys) if (device(id) === targetDevice) perDevice++;
      if (activeKeys.size >= MAX_RECEIPTS || perDevice >= MAX_RECEIPTS_PER_DEVICE) {
        throw new OperationError('operation_capacity', 503);
      }
    }
    for (const l of locks) this.inFlight.add(l);
    this.activeOps++;
    const started = key ? this.record(key, { fingerprint, state: 'started' }) : Promise.resolve();
    let entry: { fingerprint: string; result: Promise<unknown>; expiresAt: number } | undefined;
    let releaseReceipt = false;
    const result = started.then(action).then(
      async (value) => {
        if (key) await this.record(key, { fingerprint, state: 'ok', value });
        return value;
      },
      async (err: unknown) => {
        if (key) {
          // OperationError 有明确结论（含已发生终端输入后的失败与"结果未知"），保留回执；尚未触达终端的错误释放回执以允许同 ID 重试
          if (err instanceof OperationError) {
            await this.record(key, { fingerprint, state: 'error', code: err.code, status: err.status });
          } else {
            releaseReceipt = true;
            await this.record(key, null);
          }
        }
        throw err;
      },
    ).finally(() => {
      for (const l of locks) this.inFlight.delete(l);
      this.activeOps--;
      if (key && entry && this.receipts.get(key) === entry) {
        if (releaseReceipt) this.receipts.delete(key);
        else entry.expiresAt = Date.now() + RETENTION_MS;
      }
    });
    if (key) {
      entry = { fingerprint, result, expiresAt: Infinity };
      this.receipts.set(key, entry);
    }
    return result;
  }
}
