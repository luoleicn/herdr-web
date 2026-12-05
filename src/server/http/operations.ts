const RETENTION_MS = 5 * 60_000;
const MAX_RECEIPTS = 512;
const MAX_IN_FLIGHT = 16;

export class OperationError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
  }
}

export class OperationReceipts {
  private readonly inFlight = new Set<string>();
  private readonly receipts = new Map<string, { fingerprint: string; result: Promise<{ ok: true }>; expiresAt: number }>();

  run(paneId: string, key: string | null, fingerprint: string, action: () => Promise<{ ok: true }>) {
    const now = Date.now();
    for (const [id, receipt] of this.receipts) if (receipt.expiresAt <= now) this.receipts.delete(id);
    const existing = key ? this.receipts.get(key) : undefined;
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new OperationError('operation_id_reused', 409);
      return existing.result;
    }
    if (this.inFlight.has(paneId)) throw new OperationError('operation_busy', 409);
    if (this.inFlight.size >= MAX_IN_FLIGHT || (key && this.receipts.size >= MAX_RECEIPTS)) {
      throw new OperationError('operation_capacity', 503);
    }
    this.inFlight.add(paneId);
    const result = Promise.resolve().then(action).finally(() => {
      this.inFlight.delete(paneId);
      const receipt = key ? this.receipts.get(key) : undefined;
      if (receipt) receipt.expiresAt = Date.now() + RETENTION_MS;
    });
    if (key) this.receipts.set(key, { fingerprint, result, expiresAt: Infinity });
    return result;
  }
}
