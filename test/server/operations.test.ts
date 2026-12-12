import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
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

  it('persists concurrent panes without replacing a newer result with an older snapshot', async () => {
    const path = file();
    const ops = new OperationReceipts({ file: path });
    const panes = Array.from({ length: 16 }, (_, i) => 'pane' + i);
    await Promise.all(panes.map((p) => ops.run(p, 'dev:' + p, 'fp', async () => ({ pane: p }))));
    const restored = new OperationReceipts({ file: path });
    for (const p of panes) {
      await expect(restored.run(p, 'dev:' + p, 'fp', async () => { throw new Error('duplicate'); })).resolves.toEqual({ pane: p });
    }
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
    // 真正开始操作后模拟进程退出。此时开始回执必须已持久化。
    await new Promise<void>((started) => {
      void new OperationReceipts({ file: path }).run('w1:p1', 'dev:op-3', 'fp', () => {
        started();
        return new Promise<never>(() => {});
      });
    });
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
    await expect(receipts.run('w1:p0', 'busy:op-0', 'fp', async () => {
      throw new Error('should replay without running');
    })).resolves.toEqual({ ok: true });
    await expect(receipts.run('w1:other', 'quiet:op-1', 'fp', ok)).resolves.toEqual({ ok: true });
  });

  it('releases in-memory and persisted receipts when a pre-input check fails', async () => {
    const path = file();
    const receipts = new OperationReceipts({ file: path });
    let attempts = 0;
    await expect(receipts.run('w1:p1', 'dev:op-pre', 'fp', async () => {
      attempts++;
      throw new Error('pre-input failure');
    })).rejects.toThrow('pre-input failure');
    const retry = await receipts.run('w1:p1', 'dev:op-pre', 'fp', async () => {
      attempts++;
      return { ok: true };
    });
    expect(retry).toEqual({ ok: true });
    expect(attempts).toBe(2);
  });

  it('shares the pre-input failure until the durable receipt and lock are released together', async () => {
    const ops = new OperationReceipts({ file: file() });
    let during!: Promise<unknown>;
    const original = ops.run('p', 'dev:id', 'fp', async () => {
      during = new Promise((resolve) => setImmediate(() => {
        try { resolve(ops.run('p', 'dev:id', 'fp', ok).catch((err) => err)); }
        catch (err) { resolve(err); }
      }));
      throw new Error('precheck');
    });
    await expect(original).rejects.toThrow('precheck');
    expect(await during).toMatchObject({ message: 'precheck' });
    await expect(ops.run('p', 'dev:id', 'fp', ok)).resolves.toEqual({ ok: true });
  });

  it('counts persisted receipts toward per-device capacity after a restart', async () => {
    const path = file();
    const first = new OperationReceipts({ file: path });
    for (let i = 0; i < 512; i++) {
      await first.run(`w1:p${i}`, `dev:persisted-${i}`, 'fp', ok);
    }
    const restarted = new OperationReceipts({ file: path });
    expect(() => restarted.run('w1:new', 'dev:extra', 'fp', ok)).toThrow(
      expect.objectContaining({ code: 'operation_capacity', status: 503 }),
    );
    await expect(restarted.run('w1:p0', 'dev:persisted-0', 'fp', async () => {
      throw new Error('should replay');
    })).resolves.toEqual({ ok: true });
  });

  it('replays the recorded value of a completed operation after a restart', async () => {
    const path = file();
    await new OperationReceipts({ file: path }).run('ws:w1', 'dev:op-9', 'fp', async () => ({ paneId: 'w1:p7', state: 'ready' }));
    let runs = 0;
    const again = await new OperationReceipts({ file: path }).run('ws:w1', 'dev:op-9', 'fp', async () => {
      runs++;
      return { paneId: 'x', state: 'ready' };
    });
    expect(again).toEqual({ paneId: 'w1:p7', state: 'ready' });
    expect(runs).toBe(0);
  });

  it('still replays ok receipts written without a value', async () => {
    const path = file();
    writeFileSync(path, JSON.stringify({ receipts: { 'dev:op-1': { fingerprint: 'fp', state: 'ok', expiresAt: Date.now() + 60_000 } } }));
    await expect(new OperationReceipts({ file: path }).run('w1:p1', 'dev:op-1', 'fp', ok)).resolves.toEqual({ ok: true });
  });
});
