import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog } from '../../src/server/audit.js';

describe('audit log', () => {
  it('records launch fields without paths', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'hw-audit-')), 'audit.log');
    const log = new AuditLog(file);
    log.write({ deviceId: 'd1', action: 'start_agent', workspaceId: 'w1', paneId: 'w1:p2', kind: 'codex', resume: true, outcome: 'failed' });
    const last = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1)!);
    expect(last).toMatchObject({ action: 'start_agent', workspaceId: 'w1', paneId: 'w1:p2', kind: 'codex', resume: true, outcome: 'failed' });
    expect(Object.keys(last).sort()).toEqual(['action', 'deviceId', 'kind', 'outcome', 'paneId', 'resume', 'ts', 'workspaceId']);
  });
});
