import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexScreenPrompts, matchCodexScreen } from '../../src/server/transcripts/codex.js';

const SCREEN = [
  '  >_ OpenAI Codex (v0.174.0)',
  '',
  '› Explain the fixture parser in plain words',
  '',
  '• The parser reads one record per line.',
  '',
  '› Now add a test for the empty file case and',
  '  keep it short',
  '',
  '▸ Worked for 12s',
  '',
  '• Added.',
  '',
  '› [Pasted Content 2048 chars]',
  '',
  '• Done.',
  '',
  '› Rename the helper to something clearer please',
  '',
  '• Renamed.',
  '',
  '› Unsent draft sitting in the input box',
  '',
  '  fixture-model · /w/p · Ready',
].join('\n');

type Thread = { id: string; cwd?: string; source?: string; messages: string[] };

async function codexHome(threads: Thread[]) {
  const { DatabaseSync } = await import('node:sqlite');
  const home = mkdtempSync(join(tmpdir(), 'hw-screen-'));
  const root = join(home, 'sessions');
  const day = join(root, '2026', '12', '06');
  mkdirSync(day, { recursive: true });
  const db = new DatabaseSync(join(home, 'state_9.sqlite'));
  db.exec('CREATE TABLE threads (id, cwd, name, rollout_path, archived, thread_source, recency_at_ms)');
  const paths: Record<string, string> = {};
  threads.forEach((t, i) => {
    const path = join(day, `rollout-2026-12-06T10-00-0${i}-${t.id}.jsonl`);
    const lines = [{ type: 'session_meta', payload: { id: t.id, cwd: t.cwd ?? '/w/p', thread_source: t.source ?? 'user' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>fixture</environment_context>' }] } },
      ...t.messages.map((text) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } }))];
    writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, 0, ?, ?)').run(t.id, t.cwd ?? '/w/p', 'Task', path, t.source ?? 'user', 100 - i);
    paths[t.id] = path;
  });
  db.close();
  return { root, paths };
}

const SENT = [
  'Explain the fixture parser in plain words',
  'Now add a test for the empty file case and keep it short',
  'Rename the helper to something clearer please',
];

describe('Codex messages on the screen', () => {
  it('keeps sent messages, joins wrapped lines and skips the input box and pasted placeholders', () => {
    expect(codexScreenPrompts(SCREEN)).toEqual([
      'Explainthefixtureparserinplainwords',
      'Nowaddatestfortheemptyfilecaseandkeepitshort',
      'Renamethehelpertosomethingclearerplease',
    ]);
  });

  it('ignores a screen that only shows the input box', () => {
    expect(codexScreenPrompts('› Ask Codex to do anything\n\n  fixture-model · Ready')).toEqual([]);
  });
});

describe('matching a Codex screen to a thread', () => {
  it('binds the one user thread that contains the latest messages on screen', async () => {
    const { root, paths } = await codexHome([
      { id: 'thread-a', messages: ['Earlier question', ...SENT] },
      { id: 'thread-b', messages: [SENT[0]!] },
      { id: 'review', source: 'guardian_review', messages: SENT },
      { id: 'other-dir', cwd: '/w/other', messages: SENT },
    ]);
    expect(await matchCodexScreen(SCREEN, '/w/p', root)).toEqual({ status: 'found', path: paths['thread-a'], id: 'thread-a' });
  });

  it('refuses when two user threads contain the same messages, such as a fork', async () => {
    const { root } = await codexHome([{ id: 'original', messages: SENT }, { id: 'fork', messages: SENT }]);
    expect(await matchCodexScreen(SCREEN, '/w/p', root)).toEqual({ status: 'none' });
  });

  it('needs at least two sent messages on screen', async () => {
    const { root } = await codexHome([{ id: 'thread-a', messages: SENT }]);
    const one = '› Rename the helper to something clearer please\n\n• Renamed.\n\n› draft\n';
    expect(await matchCodexScreen(one, '/w/p', root)).toEqual({ status: 'none' });
  });
});
