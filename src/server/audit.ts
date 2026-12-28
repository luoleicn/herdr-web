import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { withFileLock } from './jsonfile.js';

export interface AuditEntry {
  deviceId: string | null;
  action: string;
  paneId?: string;
  workspaceId?: string;
  /** 转给远程机器处理的操作：机器名。那台机器自己的审计日志里另有一条。 */
  machine?: string;
  kind?: string;
  resume?: boolean;
  /** 上传的字节数；不记录文件名和内容。 */
  size?: number;
  /** 带了几个附件。 */
  attachments?: number;
  outcome?: 'done' | 'skipped' | 'partial' | 'unknown' | 'failed';
}

/** 审计日志：JSONL，每行带 ts；目录 0700、文件 0600。 */
export class AuditLog {
  private warnedAt = -Infinity;

  constructor(private readonly file: string, private readonly maxBytes = 1024 * 1024) {}

  write(e: AuditEntry): void {
    try {
      const dir = dirname(this.file);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      const line = JSON.stringify({
        ts: new Date().toISOString(), deviceId: e.deviceId, action: e.action, paneId: e.paneId,
        workspaceId: e.workspaceId, machine: e.machine, kind: e.kind, resume: e.resume, size: e.size, attachments: e.attachments, outcome: e.outcome,
      }) + '\n';
      withFileLock(this.file, () => {
        const st = statSync(this.file, { throwIfNoEntry: false });
        if (st && st.size + Buffer.byteLength(line) > this.maxBytes) {
          try {
            renameSync(this.file, `${this.file}.1`);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          }
        }
        appendFileSync(this.file, line, { mode: 0o600 });
        chmodSync(this.file, 0o600);
      });
    } catch {
      if (Date.now() - this.warnedAt >= 60_000) {
        this.warnedAt = Date.now();
        console.warn('herdr-web: audit log unavailable');
      }
    }
  }
}
