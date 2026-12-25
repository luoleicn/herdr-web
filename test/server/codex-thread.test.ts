import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexBatch, codexTitleThreadId, findCodexThread, stripCodexThreadId } from '../../src/server/transcripts/codex.js';

const ID = '0190aaaa-bbbb-7ccc-8ddd-eeeeeeee0001';
const SIBLING = '0190aaaa-bbbb-7ccc-8ddd-ffffffff0002';
const SHOWN = `${ID.slice(0, 29)}...`;

type Row = { id: string; cwd?: string; source?: string; file?: string; meta?: object };

/** 合成的 Codex 主目录：sessions/ 下的对话文件，加上状态库 state_9.sqlite。 */
async function codexHome(rows: Row[]) {
  const { DatabaseSync } = await import('node:sqlite');
  const home = mkdtempSync(join(tmpdir(), 'hw-thread-'));
  const root = join(home, 'sessions');
  const day = join(root, '2026', '12', '06');
  mkdirSync(day, { recursive: true });
  const db = new DatabaseSync(join(home, 'state_9.sqlite'));
  db.exec('CREATE TABLE threads (id, cwd, name, rollout_path, archived, thread_source, recency_at_ms)');
  const paths: Record<string, string> = {};
  for (const r of rows) {
    const path = join(day, r.file ?? `rollout-2026-12-06T10-00-00-${r.id}.jsonl`);
    const meta = r.meta ?? { id: r.id, cwd: r.cwd ?? '/w/p', thread_source: r.source ?? 'user' };
    writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: meta }) + '\n');
    db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, 0, ?, 1)').run(r.id, r.cwd ?? '/w/p', 'Task', path, r.source ?? 'user');
    paths[r.id] = path;
  }
  db.close();
  return { root, paths, db: join(home, 'state_9.sqlite') };
}

describe('Codex thread ID in the terminal title', () => {
  it('reads a full or shortened thread ID from its own title segment', () => {
    expect(codexTitleThreadId(`Task | p | ${SHOWN}`)).toBe(ID.slice(0, 29));
    expect(codexTitleThreadId(`p | ${ID.slice(0, 29)}…`)).toBe(ID.slice(0, 29));
    expect(codexTitleThreadId(`Task | p | ${ID}`)).toBe(ID);
    expect(codexTitleThreadId(`⠋ ${ID.toUpperCase()} | p`)).toBe(ID);
  });

  it('ignores titles without a usable thread ID', () => {
    expect(codexTitleThreadId(undefined)).toBeNull();
    expect(codexTitleThreadId('Task | p')).toBeNull();
    expect(codexTitleThreadId('Task | p | 0190aaaa-bbbb...')).toBeNull();
    expect(codexTitleThreadId(`Fix ${ID} handling | p`)).toBeNull();
    expect(codexTitleThreadId(`${SHOWN} | ${SIBLING.slice(0, 29)}...`)).toBeNull();
  });

  it('removes the thread ID before a title is shown to the phone', () => {
    expect(stripCodexThreadId(`Task | p | ${SHOWN}`)).toBe('Task | p');
    expect(stripCodexThreadId(`⠋ Task | p | ${ID}`)).toBe('⠋ Task | p');
    expect(stripCodexThreadId(`p | ${SHOWN}`)).toBe('p');
    expect(stripCodexThreadId(SHOWN)).toBe('');
    expect(stripCodexThreadId('Task | p')).toBe('Task | p');
  });
});

describe('finding a Codex thread by the ID in its title', () => {
  it('follows the state database to the file Codex is writing, including a continuation file', async () => {
    const { root, paths } = await codexHome([{ id: ID, file: `rollout-2026-12-06T11-00-00-${ID}_0190cccc-dddd-7eee-8fff-000000000003.jsonl` }]);
    expect(await findCodexThread(ID.slice(0, 29), '/w/p', root)).toEqual({ status: 'found', path: paths[ID], id: ID });
    expect(await findCodexThread(ID, '/w/p', root)).toEqual({ status: 'found', path: paths[ID], id: ID });
  });

  it('reports a thread that is not written yet as pending', async () => {
    const { root } = await codexHome([{ id: SIBLING }]);
    expect(await findCodexThread(ID.slice(0, 29), '/w/p', root)).toEqual({ status: 'pending' });
  });

  it('rejects ambiguous prefixes, wrong directories, background threads and mismatched headers', async () => {
    const shared = await codexHome([{ id: ID }, { id: `${ID.slice(0, 29)}9999999` }]);
    expect(await findCodexThread(ID.slice(0, 29), '/w/p', shared.root)).toEqual({ status: 'ambiguous' });
    const elsewhere = await codexHome([{ id: ID, cwd: '/w/other' }]);
    expect(await findCodexThread(ID, '/w/p', elsewhere.root)).toEqual({ status: 'ambiguous' });
    const unknown = await codexHome([{ id: ID, source: 'subagent' }]);
    expect(await findCodexThread(ID, '/w/p', unknown.root)).toEqual({ status: 'ambiguous' });
    const header = await codexHome([{ id: ID, meta: { id: SIBLING, cwd: '/w/p', thread_source: 'user' } }]);
    expect(await findCodexThread(ID, '/w/p', header.root)).toEqual({ status: 'ambiguous' });
  });

  it('reports only review state, never an internal review transcript', async () => {
    const review = await codexHome([{ id: ID, source: 'guardian_review' }]);
    expect(await findCodexThread(ID, '/w/p', review.root)).toEqual({ status: 'review' });
  });

  it('verifies a side chat and its user parent on individual and batched lookups', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const { root, db, paths } = await codexHome([{ id: ID }, { id: SIBLING, source: 'tui_side_chat' }]);
    const prefix = SIBLING.slice(0, 29);
    const lookup = () => findCodexThread(prefix, '/w/p', root);
    expect(await lookup()).toEqual({ status: 'ambiguous' });
    const writer = new DatabaseSync(db);
    try {
      writer.exec('ALTER TABLE threads ADD COLUMN attached_thread_parent_id TEXT');
      writer.prepare('UPDATE threads SET attached_thread_parent_id = ? WHERE id = ?').run(ID, SIBLING);
      const expected = { status: 'found', id: SIBLING, path: paths[SIBLING], sideParentPath: paths[ID] };
      expect(await lookup()).toEqual(expected);
      const batch = new CodexBatch(new Set([prefix, ID]), new Set());
      expect(await findCodexThread(prefix, '/w/p', root, batch)).toEqual(expected);
      expect(await findCodexThread(ID, '/w/p', root, batch)).toEqual({ status: 'found', id: ID, path: paths[ID] });
      writer.prepare('UPDATE threads SET cwd = ? WHERE id = ?').run('/w/other', ID);
      expect(await lookup()).toEqual({ status: 'ambiguous' });
      writer.prepare("UPDATE threads SET cwd = ?, thread_source = 'guardian_review' WHERE id = ?").run('/w/p', ID);
      expect(await lookup()).toEqual({ status: 'ambiguous' });
      writer.prepare("UPDATE threads SET thread_source = 'user' WHERE id = ?").run(ID);
      writeFileSync(paths[SIBLING]!, JSON.stringify({ type: 'session_meta', payload: { id: SIBLING, cwd: '/w/p', thread_source: 'user' } }));
      expect(await lookup()).toEqual({ status: 'ambiguous' });
    } finally {
      writer.close();
    }
  });

  it('reports a locked state database as busy', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const { root, db } = await codexHome([{ id: ID }]);
    const writer = new DatabaseSync(db);
    writer.exec('BEGIN EXCLUSIVE');
    try {
      expect(await findCodexThread(ID, '/w/p', root)).toEqual({ status: 'busy' });
    } finally {
      writer.exec('ROLLBACK');
      writer.close();
    }
  });
});
