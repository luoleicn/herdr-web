import { appendFileSync, chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface AuditEntry {
  deviceId: string | null;
  action: string;
  paneId?: string;
  detail?: string;
}

/** 审计日志：JSONL，每行带 ts；目录 0700、文件 0600。 */
export class AuditLog {
  constructor(private readonly file: string) {}

  write(e: AuditEntry): void {
    const dir = dirname(this.file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(this.file, JSON.stringify({ ts: new Date().toISOString(), ...e }) + '\n', { mode: 0o600 });
    chmodSync(this.file, 0o600);
  }
}
