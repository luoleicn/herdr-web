import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OperationError, OperationReceipts } from '../../src/server/http/operations.js';

const file = () => join(mkdtempSync(join(tmpdir(), 'hw-ops-')), 'receipts.json');
const ok = async () => ({ ok: true as const });

describe('operation receipts', () => {
  it('replays a completed operation after a gateway restart without running it again', async () => {
    const path = file();
    await new OperationReceipts({ file: path }).run('w1:p1', 'dev:op-1', 'fp', ok);
    let runs = 0;
    const result = await new OperationReceipts({ file: path }).run('w1:p1', 'dev:op-1', 'fp', async () => { runs++; return { ok: true }; });
    expect(result).toEqual({ ok: true });
    expect(runs).toBe(0);
  });

  it('replays a recorded refusal after a restart', async () => {
    const path = file();
    await expect(new OperationReceipts({ file: path }).run('w1:p1', 'dev:op-2', 'fp', async () => {
      throw new OperationError('dialog_changed', 409);
    })).rejects.toMatchObject({ code: 'dialog_changed' });
    await expect(new OperationReceipts({ file: path }).run('w1:p1', 'dev:op-2', 'fp', ok)).rejects.toMatchObject({ code: 'dialog_changed', status: 409 });
  });

  it('reports an operation interrupted by a restart as unknown instead of sending it again', async () => {
    const path = file();
    void new OperationReceipts({ file: path }).run('w1:p1', 'dev:op-3', 'fp', () => new Promise(() => {}));
    let runs = 0;
    await expect(new OperationReceipts({ file: path }).run('w1:p1', 'dev:op-3', 'fp', async () => { runs++; return { ok: true }; }))
      .rejects.toMatchObject({ code: 'agent_outcome_unknown', status: 504 });
    expect(runs).toBe(0);
  });

  it('keeps one device from using up every receipt', async () => {
    const receipts = new OperationReceipts({ file: file() });
    let refused: unknown = null;
    for (let i = 0; i < 1000 && !refused; i++) {
      // 额度用完时 run() 同步抛出（与忙碌、id 冲突一致）
      await Promise.resolve().then(() => receipts.run(`w1:p${i}`, `busy:op-${i}`, 'fp', ok)).catch((e: unknown) => { refused = e; });
    }
    expect(refused).toMatchObject({ code: 'operation_capacity' });
    await expect(receipts.run('w1:other', 'quiet:op-1', 'fp', ok)).resolves.toEqual({ ok: true });
  });
});
