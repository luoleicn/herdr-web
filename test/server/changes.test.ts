import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agyFullTranscript, checkKinds, readChanges, risksOf, testCounts } from '../../src/server/transcripts/changes.js';
import { edit, hidden, prompt, reply, toolResult, toolUse } from '../helpers/claudeGen.js';
import type { FileDiff } from '../../src/shared/types.js';

const ROOT = '/repo/my-project';
const scope = { cwd: ROOT, home: '/home/fixture' };

function file(...records: string[]): string {
  const f = join(mkdtempSync(join(tmpdir(), 'hw-changes-')), 't.jsonl');
  writeFileSync(f, records.map((r) => `${r}\n`).join(''));
  return f;
}

describe('a turn of Claude edits', () => {
  it('groups edits under the explanation the agent wrote before them, for this turn only', async () => {
    const f = file(
      prompt('上一轮'),
      ...edit('old', `${ROOT}/old.ts`, ['+旧改动']),
      prompt('这一轮'),
      ...edit('e0', `${ROOT}/src/first.ts`, ['+a']),
      reply('**新增草稿模块。** 存在手机上。\n其余说明'),
      ...edit('e1', `${ROOT}/src/drafts.ts`, ['+b', '+c']),
      toolUse('r1', 'cat src/drafts.ts'),
      toolResult('r1', 'b\nc'),
      ...edit('e2', `${ROOT}/src/drafts.ts`, [' b', '-c', '+C'], 2),
      reply('接入输入框'),
      ...edit('e3', `${ROOT}/src/Composer.tsx`, ['+d']),
    );
    const r = await readChanges(f, 'claude', scope);
    expect(r).toMatchObject({ mode: 'changes', complete: true, cut: false, files: 3, added: 5, removed: 1 });
    expect(r.groups.map((g) => [g.why, g.edits.map((e) => e.path.slice(ROOT.length + 1))])).toEqual([
      [null, ['src/first.ts']],
      ['新增草稿模块。', ['src/drafts.ts', 'src/drafts.ts']],
      ['接入输入框', ['src/Composer.tsx']],
    ]);
    expect(r.groups[1]!.edits[1]).toMatchObject({ hunks: [{ oldStart: 2, newStart: 2, lines: [' b', '-c', '+C'] }], risks: [] });
  });

  it('reports the last test and build of the turn with their counts', async () => {
    const f = file(
      prompt('跑一下'),
      toolUse('t1', 'npm test'),
      toolResult('t1', ' Tests  2 failed | 577 passed (579)', true),
      toolUse('t2', 'export PATH=/x:$PATH; npx vitest run > log; tail -3 log; npm run build'),
      toolResult('t2', ' Test Files  59 passed (59)\n      Tests  579 passed (579)\nbuild ok'),
      toolUse('g1', 'grep -n "npm test" README.md'),
      toolResult('g1', '1: npm test'),
    );
    const r = await readChanges(f, 'claude', scope);
    expect(r.checks).toEqual([
      { kind: 'test', command: 'export PATH=/x:$PATH; npx vitest run > log; tail -3 log; npm run build', ok: true, passed: 579, failed: null },
      { kind: 'build', command: 'export PATH=/x:$PATH; npx vitest run > log; tail -3 log; npm run build', ok: true, passed: null, failed: null },
    ]);
    expect(r.groups).toEqual([]);
  });

  it('marks a test run failed when the output counts failures even if the command exited cleanly', async () => {
    const f = file(prompt('跑一下'), toolUse('t1', 'npm test 2>&1 | tail -3'), toolResult('t1', 'Tests  1 failed | 9 passed (10)'));
    expect((await readChanges(f, 'claude', scope)).checks).toEqual([
      { kind: 'test', command: 'npm test 2>&1 | tail -3', ok: false, passed: 9, failed: 1 },
    ]);
  });

  it('starts an interrupted turn at the prompt that was interrupted', async () => {
    const f = file(
      prompt('原来的问题'),
      ...edit('e1', `${ROOT}/a.ts`, ['+a']),
      prompt('[Request interrupted by user]'),
      ...edit('e2', `${ROOT}/b.ts`, ['+b']),
    );
    expect((await readChanges(f, 'claude', scope)).groups.flatMap((g) => g.edits.map((e) => e.path))).toEqual([`${ROOT}/a.ts`, `${ROOT}/b.ts`]);
  });

  it('says when the start of the turn was too far back to read', async () => {
    const f = file(prompt('很长的一轮'), hidden(9 * 1024 * 1024), ...edit('e1', `${ROOT}/a.ts`, ['+a']));
    const r = await readChanges(f, 'claude', scope);
    expect(r.complete).toBe(false);
    expect(r.files).toBe(1);
  });

  it('cuts the diffs of a very large turn but keeps the counts', async () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `+${'x'.repeat(200)} ${i}`);
    const f = file(prompt('大改'), ...edit('e1', `${ROOT}/a.ts`, lines), ...edit('e2', `${ROOT}/b.ts`, lines));
    const r = await readChanges(f, 'claude', scope);
    expect(r).toMatchObject({ cut: true, files: 2, added: 4000 });
    expect(JSON.stringify(r).length).toBeLessThan(400 * 1024);
  });
});

describe('a turn of Codex edits', () => {
  const codex = (payload: object, type = 'response_item') => JSON.stringify({ timestamp: '2026-12-05T06:10:00.000Z', type, payload });
  const user = (text: string) => codex({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  const say = (text: string) => codex({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
  const done = (item: object) => codex({ type: 'item_completed', item }, 'event_msg');

  it('reads file changes and command runs', async () => {
    const f = file(
      user('补充文档'),
      say('先改文档。'),
      done({ type: 'FileChange', id: 'exec-1', status: 'completed', changes: { [`${ROOT}/docs/api.md`]: { type: 'update', move_path: null, unified_diff: '@@ -1 +1,2 @@\n a\n+b\n' } } }),
      done({ type: 'CommandExecution', id: 'x1', command: ['/bin/bash', '-lc', 'pytest -q'], exit_code: 0, aggregated_output: '12 passed in 0.5s' }),
      done({ type: 'FileChange', id: 'exec-2', status: 'completed', changes: { [`${ROOT}/old.md`]: { type: 'delete', content: 'x\n' } } }),
    );
    const r = await readChanges(f, 'codex', scope);
    expect(r).toMatchObject({ complete: true, files: 2, added: 1, removed: 1 });
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0]!.why).toBe('先改文档。');
    expect(r.groups[0]!.edits.map((e) => [e.op, e.risks])).toEqual([['edit', []], ['delete', ['delete']]]);
    expect(r.checks).toEqual([{ kind: 'test', command: 'pytest -q', ok: true, passed: 12, failed: null }]);
  });

  it('clips oversized check commands', async () => {
    const cmd = `npm test # ${'x'.repeat(500)}`;
    const f = file(prompt('跑测试'), toolUse('t1', cmd), toolResult('t1', '1 passed'));
    const r = await readChanges(f, 'claude', scope);
    expect(r.checks[0]!.command.length).toBeLessThanOrEqual(301);
    expect(r.checks[0]!.command.endsWith('…')).toBe(true);
  });
});

describe('risk flags', () => {
  const d = (path: string, lines: string[], op: FileDiff['op'] = 'edit'): FileDiff =>
    ({ path, op, added: lines.filter((l) => l[0] === '+').length, removed: lines.filter((l) => l[0] === '-').length, hunks: [{ oldStart: 1, newStart: 1, lines }] });

  it('flags deletions, files outside the project, dependencies, secret files and deploy files', () => {
    expect(risksOf(d(`${ROOT}/a.ts`, ['-a'], 'delete'), scope)).toEqual(['delete']);
    expect(risksOf(d('/etc/hosts', ['+a']), scope)).toEqual(['outside']);
    expect(risksOf(d('../other/a.ts', ['+a']), scope)).toEqual(['outside']);
    expect(risksOf(d('src/local.ts', ['+a']), scope)).toEqual([]);
    expect(risksOf(d(`${ROOT}/package.json`, ['+a']), scope)).toEqual(['deps']);
    expect(risksOf(d(`${ROOT}/web/pnpm-lock.yaml`, ['+a']), scope)).toEqual(['deps']);
    expect(risksOf(d(`${ROOT}/.env.local`, ['+a']), scope)).toEqual(['secretFile']);
    expect(risksOf(d(`${ROOT}/.github/workflows/ci.yml`, ['+a']), scope)).toEqual(['ops']);
    expect(risksOf(d(`${ROOT}/deploy/herdr-web.service`, ['+a']), scope)).toEqual(['ops']);
  });

  it('does not flag the agent\'s own notes or temporary files', () => {
    expect(risksOf(d('/home/fixture/.claude/projects/x/memory/a.md', ['+a']), scope)).toEqual([]);
    expect(risksOf(d('/tmp/scratch/a.sh', ['+a']), scope)).toEqual([]);
    expect(risksOf(d(`${ROOT}/.env.example`, ['+a']), scope)).toEqual([]);
  });

  it('flags added lines that look like secrets', () => {
    expect(risksOf(d(`${ROOT}/a.ts`, ['+const key = "sk-' + 'a'.repeat(30) + '";']), scope)).toEqual(['secret']);
    expect(risksOf(d(`${ROOT}/a.ts`, ['+-----BEGIN OPENSSH ' + 'PRIVATE KEY-----']), scope)).toEqual(['secret']);
    expect(risksOf(d(`${ROOT}/a.ts`, ['+password: "hunter2hunter2"']), scope)).toEqual(['secret']);
    expect(risksOf(d(`${ROOT}/a.ts`, ['-password: "hunter2hunter2"']), scope)).toEqual([]);
  });

  it('flags removed or skipped tests', () => {
    expect(risksOf(d(`${ROOT}/test/a.test.ts`, ["-  it('works', () => {"]), scope)).toEqual(['tests']);
    expect(risksOf(d(`${ROOT}/test/a.test.ts`, ["+  it.skip('works', () => {"]), scope)).toEqual(['tests']);
    expect(risksOf(d(`${ROOT}/tests/test_api.py`, ['+@pytest.mark.skip']), scope)).toEqual(['tests']);
    expect(risksOf(d(`${ROOT}/test/a.test.ts`, ["-  it('a', () => {", "+  it('b', () => {"]), scope)).toEqual([]);
    expect(risksOf(d(`${ROOT}/src/a.ts`, ["-  it('works', () => {"]), scope)).toEqual([]);
  });
});

describe('command recognition', () => {
  it('tells test and build commands apart', () => {
    expect(checkKinds('npm test')).toEqual(['test']);
    expect(checkKinds('cd web && pnpm run test -- --run')).toEqual(['test']);
    expect(checkKinds('cargo test && cargo build --release')).toEqual(['test', 'build']);
    expect(checkKinds('npm run typecheck')).toEqual(['build']);
    expect(checkKinds('grep -rn "npm test" docs')).toEqual([]);
    expect(checkKinds('git log --oneline')).toEqual([]);
  });

  it('reads pass and fail counts from common runners', () => {
    expect(testCounts(' Test Files  59 passed (59)\n      Tests  566 passed (566)')).toEqual({ passed: 566, failed: null });
    expect(testCounts('Tests:       1 failed, 5 passed, 6 total')).toEqual({ passed: 5, failed: 1 });
    expect(testCounts('==== 2 failed, 10 passed in 1.20s ====')).toEqual({ passed: 10, failed: 2 });
    expect(testCounts('test result: ok. 7 passed; 0 failed; 0 ignored')).toEqual({ passed: 7, failed: 0 });
    expect(testCounts('ok  example.com/pkg 0.01s')).toEqual({ passed: null, failed: null });
  });
});

describe('a turn of Antigravity edits', () => {
  const at = (step: number, row: object) => JSON.stringify({ step_index: step, source: 'MODEL', status: 'DONE', ...row });
  const ask = (step: number, text: string) => JSON.stringify({ step_index: step, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
  const plan = (step: number, content: string, ...calls: Array<[string, object]>) =>
    at(step, { type: 'PLANNER_RESPONSE', content, tool_calls: calls.map(([name, args]) => ({ name, args })) });
  const done = (step: number, content: string, status = 'DONE') => at(step, { type: 'GENERIC', status, content: `Created At: 2027-01-01\nCompleted At: 2027-01-01\n${content}` });

  it('pairs each edit with its result and leaves out the ones that failed', async () => {
    const path = `${ROOT}/src/a.ts`;
    const f = file(
      ask(0, '上一轮'),
      plan(1, '', ['write_file', { Path: `${ROOT}/old.ts`, Content: 'x\n' }]), done(2, 'Created file.'),
      ask(3, '这一轮'),
      plan(4, '先改解析。', ['edit_file', { Path: path, Target: 'k\na\nb\nc\nd\nold\ne\n', Replacement: 'k\na\nb\nc\nd\nnew\nmore\ne\n' }], ['write_file', { Path: `${ROOT}/src/b.ts`, Content: 'one\ntwo\n', Overwrite: true }]),
      done(5, `Made 1 replacement in ${path} starting at line 10 (+2/-1 lines).`),
      done(6, 'Created file.'),
      plan(7, '再改两处。', ['edit_file', { Path: path, Edits: [{ Target: 'p', Replacement: 'q' }, { Target: 'gone\n', Replacement: '' }, { Target: 'a\nkeep\nb\n', Replacement: 'A\nkeep\nB\n' }] }]),
      done(8, `Applied 3 edits (4 replacements) in ${path} (+3/-5 lines).`),
      plan(9, '', ['edit_file', { Path: path, Target: 'missing', Replacement: 'x' }]),
      done(10, 'target content not found', 'ERROR'),
      plan(11, '', ['run_command', { CommandLine: 'npm test' }], ['run_command', { CommandLine: 'npm run build' }]),
      done(12, 'Command exited with code 0.\nOutput:\n Tests  12 passed (12)'),
      done(13, 'Command exited with code 2.\nOutput:\nerror'),
    );
    const r = await readChanges(f, 'agy', scope);
    expect(r).toMatchObject({ complete: true, files: 2, added: 7, removed: 6, cut: false });
    expect(r.groups.map((g) => [g.why, g.edits.map((e) => [e.path.slice(ROOT.length + 1), e.op, e.added, e.removed])])).toEqual([
      ['先改解析。', [['src/a.ts', 'edit', 2, 1], ['src/b.ts', 'add', 2, 0]]],
      ['再改两处。', [['src/a.ts', 'edit', 3, 5]]],
    ]);
    // 原文里相同的部分当上下文，行号跟着挪
    expect(r.groups[0]!.edits[0]!.hunks).toEqual([{ oldStart: 12, newStart: 12, lines: [' b', ' c', ' d', '-old', '+new', '+more', ' e'] }]);
    expect(r.groups[1]!.edits[0]!.hunks).toEqual([{ oldStart: null, newStart: null, lines: ['-p', '+q'] }, { oldStart: null, newStart: null, lines: ['-gone'] },
      { oldStart: null, newStart: null, lines: ['-a', '+A', ' keep', '-b', '+B'] }]);
    expect(r.checks.map((c) => [c.kind, c.ok, c.passed])).toEqual([['test', true, 12], ['build', false, null]]);
  });

  it('reads the complete log that sits next to the one the chat uses', () => {
    expect(agyFullTranscript({ path: '/brain/id/.system_generated/logs/transcript.jsonl', root: '/brain/id' }))
      .toEqual({ path: '/brain/id/.system_generated/logs/transcript_full.jsonl', root: '/brain/id' });
  });
});
