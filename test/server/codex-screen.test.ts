import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexScreenPrompts, matchCodexScreen } from '../../src/server/transcripts/codex.js';
import { codexScreen, codexSwitchAction } from '../../src/server/agents/codex-screen.js';

describe('Codex focus switching', () => {
  const rule = '────────────────────────────';
  const wrapped = ['fixture · /repo/example ·', 'Ask for approval ·', 'Context 12% used ·', 'Working', '← for agents ⚠ 1'];

  it('finds the empty main composer above a wrapped status line and uses the active shortcut', () => {
    const main = [rule, '› Ask Codex to do anything', rule, ...wrapped].join('\n');
    expect(codexScreen(main)).toBe('input');
    expect(codexSwitchAction(main, false)).toBe('open');
    expect(codexSwitchAction(main + '\n^/ for side\n⚠ 2 warnings', false)).toBe('toggle');
    expect(codexSwitchAction(main.replace('example', 'side'), false)).toBe('open');
  });

  it('supports compact footers with only the agent hint, and cycle hints above a warning', () => {
    const side = [rule, '› Ask a follow-up question', rule, ...wrapped].join('\n');
    expect(codexSwitchAction(side, true)).toBe('toggle');
    expect(codexSwitchAction(side.replace('Ask a follow-up question', ''), true)).toBe('toggle');
    expect(codexSwitchAction(side + '\nSide 1/3 from main · ^/ to cycle · ^c to stop & leave\n⚠ 2 warnings', true)).toBe('cycle');
    expect(codexSwitchAction(side + '\nSide from main thread · Ctrl+C to return', true)).toBeNull();
  });

  it('rejects history, menus, multiline drafts and stale placeholders followed by another prompt', () => {
    for (const body of [
      ['› Ask Codex to do anything', 'older response', ...wrapped],
      [rule, '› Ask Codex to do anything', 'draft continuation', rule, ...wrapped],
      [rule, '› Ask Codex to do anything', rule, '› unsent', ...wrapped],
      [rule, '› Ask Codex to do anything', rule, ...wrapped, 'Select Model', '› 1. Example', 'enter select · esc back'],
      [rule, '› Ask Codex to do anything', rule, ...Array(14).fill('other text'), ...wrapped],
    ]) {
      expect(codexSwitchAction(body.join('\n'), false)).toBeNull();
      expect(codexScreen(body.join('\n'))).not.toBe('input');
    }
  });

  it('distinguishes opening from switching even during generation', () => {
    const main = '◦ Working (1s • esc to interrupt)\n› Ask Codex to do anything\n─────────────\n demo\n ? for shortcuts';
    expect(codexSwitchAction(main, false)).toBe('open');
    expect(codexSwitchAction(main + ' · ^/ for side', false)).toBe('toggle');
    const side = '◦ Working (4s • esc to interrupt)\n› Ask a follow-up question\n─────────────\n demo\n ';
    expect(codexSwitchAction(side + 'Side 1/2 from main · main finished · ^/ to cycle · ^c to stop & leave', true)).toBe('cycle');
    expect(codexSwitchAction(side + 'Side from main thread · Ctrl+/ to switch · Ctrl+C to archive', true)).toBe('toggle');
    expect(codexSwitchAction(side + 'Side from main thread · Ctrl+C to return', true)).toBeNull();
    expect(codexSwitchAction(side + '? for shortcuts', true)).toBe('toggle');
  });

  it('checks the active input in a split screen even if only its border is drawn', () => {
    const side = [
      '  │ Sample question × + ›',
      '  │◦ Working (2s • esc to interrupt)',
      '  │──────────────────────',
      '  │› Ask a follow-up question',
      '› │──────────────────────',
      '  │ demo',
      '  │ ? for shortcuts',
    ].join('\n');
    const main = '──────────────│›\n› Ask Codex to do anything │\n─────────────│\n demo │\n ? for shortcuts · ^/ for side │';
    expect(codexSwitchAction(side, true)).toBe('toggle');
    expect(codexSwitchAction(main, false)).toBe('toggle');
    expect(codexSwitchAction(side.replace('Ask a follow-up question', 'draft'), true)).toBeNull();
    expect(codexSwitchAction(main.replace('Ask Codex to do anything', 'draft'), false)).toBeNull();
  });

  it('recognizes both columns when a colored composer has no horizontal rules in plain text', () => {
    const main = [
      '• Working (7s)                         │ • Working (3s)',
      '                                       │',
      '› Ask Codex to do anything             │›',
      '                                       │',
      '  model · /example · Context 12% used  │  model · /example',
      '  Working                              │  Working · Agent',
      '  ← for agents · ^/ for side           │',
    ].join('\n');
    const side = [
      '• Working (8s)                         │ • Working (4s)',
      '                                       │',
      '                                       │› Ask a follow-up question',
      '›                                      │',
      '  model · /example                     │  model · /example',
      '  Working                              │  Context 12% used',
      '                                       │  Working · Agent',
      '                                       │  ← for agents · ? for shortcuts',
    ].join('\n');
    expect(codexSwitchAction(main, false)).toBe('toggle');
    expect(codexSwitchAction(side, true)).toBe('toggle');
    expect(codexSwitchAction(main, true)).toBeNull();
    expect(codexSwitchAction(side, false)).toBeNull();
    expect(codexSwitchAction(main.replace('Ask Codex to do anything', 'my draft'), false)).toBeNull();
    expect(codexSwitchAction(side.replace('Ask a follow-up question', 'my draft'), true)).toBeNull();
    expect(codexSwitchAction(main + '\n› pending draft', false)).toBeNull();
  });
});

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
