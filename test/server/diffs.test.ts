import { describe, it, expect } from 'vitest';
import { applyPatchDiffs, claudeFileDiff, clipDiffs, codexFileChanges } from '../../src/server/transcripts/diffs.js';

const ROOT = '/repo/my-project';

describe('Claude edit results', () => {
  it('reads an Edit result as hunks with line numbers and counts', () => {
    const diff = claudeFileDiff({
      filePath: `${ROOT}/src/app.ts`, oldString: 'a', newString: 'b', originalFile: 'x\na\ny\n', replaceAll: false, userModified: false,
      structuredPatch: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 4, lines: [' x', '-a', '+b', '+c', ' y', '\\ No newline at end of file'] }],
    });
    expect(diff).toEqual({
      path: `${ROOT}/src/app.ts`, op: 'edit', added: 2, removed: 1,
      hunks: [{ oldStart: 1, newStart: 1, lines: [' x', '-a', '+b', '+c', ' y'] }],
    });
  });

  it('reads a new file from Write as added lines', () => {
    const diff = claudeFileDiff({ type: 'create', filePath: `${ROOT}/new.md`, content: '第一行\n第二行\n', structuredPatch: [], originalFile: null });
    expect(diff).toEqual({ path: `${ROOT}/new.md`, op: 'add', added: 2, removed: 0, hunks: [{ oldStart: 0, newStart: 1, lines: ['+第一行', '+第二行'] }] });
  });

  it('reads an overwrite from Write as an edit', () => {
    const diff = claudeFileDiff({
      type: 'update', filePath: `${ROOT}/a.txt`, content: 'n\n', originalFile: 'o\n',
      structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-o', '+n'] }],
    });
    expect(diff).toMatchObject({ op: 'edit', added: 1, removed: 1 });
  });

  it('ignores results that are not file edits', () => {
    expect(claudeFileDiff('Error: file not found')).toBeNull();
    expect(claudeFileDiff({ stdout: 'ok', stderr: '' })).toBeNull();
    expect(claudeFileDiff({ filePath: `${ROOT}/a.txt`, structuredPatch: [] })).toBeNull();
    expect(claudeFileDiff({ filePath: 3, structuredPatch: [{ lines: ['+a'] }] })).toBeNull();
  });

  it('shortens very long lines', () => {
    const diff = claudeFileDiff({ type: 'create', filePath: `${ROOT}/min.js`, content: 'x'.repeat(2000), structuredPatch: [] });
    expect(diff!.hunks[0]!.lines[0]!.length).toBeLessThan(600);
    expect(diff!.hunks[0]!.lines[0]!.endsWith('…')).toBe(true);
  });
});

describe('Codex file changes', () => {
  it('reads updates, new files, deletions and moves', () => {
    const diffs = codexFileChanges({
      type: 'FileChange', id: 'exec-1', status: 'completed',
      changes: {
        [`${ROOT}/src/app.ts`]: { type: 'update', move_path: null, unified_diff: '@@ -2,3 +2,3 @@ function main\n a\n-b\n+B\n c\n@@ -10 +10,2 @@\n x\n+y\n' },
        [`${ROOT}/docs/new.md`]: { type: 'add', content: '# 标题\n' },
        [`${ROOT}/old.txt`]: { type: 'delete', content: '旧内容\n' },
        [`${ROOT}/a.ts`]: { type: 'update', move_path: `${ROOT}/b.ts`, unified_diff: '@@ -1 +1 @@\n-a\n+b\n' },
      },
    });
    expect(diffs).toEqual([
      { path: `${ROOT}/src/app.ts`, op: 'edit', added: 2, removed: 1, hunks: [
        { oldStart: 2, newStart: 2, lines: [' a', '-b', '+B', ' c'] },
        { oldStart: 10, newStart: 10, lines: [' x', '+y'] },
      ] },
      { path: `${ROOT}/docs/new.md`, op: 'add', added: 1, removed: 0, hunks: [{ oldStart: 0, newStart: 1, lines: ['+# 标题'] }] },
      { path: `${ROOT}/old.txt`, op: 'delete', added: 0, removed: 1, hunks: [{ oldStart: 1, newStart: 0, lines: ['-旧内容'] }] },
      { path: `${ROOT}/a.ts`, op: 'move', to: `${ROOT}/b.ts`, added: 1, removed: 1, hunks: [{ oldStart: 1, newStart: 1, lines: ['-a', '+b'] }] },
    ]);
  });

  it('ignores anything that is not a completed file change', () => {
    expect(codexFileChanges({ type: 'CommandExecution', changes: {} })).toEqual([]);
    expect(codexFileChanges({ type: 'FileChange', status: 'failed', changes: { [`${ROOT}/a`]: { type: 'add', content: 'x' } } })).toEqual([]);
    expect(codexFileChanges({ type: 'FileChange', status: 'completed', changes: { [`${ROOT}/a`]: 'odd' } })).toEqual([]);
  });
});

describe('apply_patch text', () => {
  it('reads every file in a patch without line numbers', () => {
    const patch = [
      '*** Begin Patch',
      `*** Add File: ${ROOT}/n.md`,
      '+新文件',
      `*** Update File: ${ROOT}/src/app.ts`,
      `*** Move to: ${ROOT}/src/main.ts`,
      '@@ function main',
      ' a',
      '-b',
      '+B',
      '@@',
      '-c',
      '*** End of File',
      `*** Delete File: ${ROOT}/old.txt`,
      '*** End Patch',
    ].join('\n');
    expect(applyPatchDiffs(patch)).toEqual([
      { path: `${ROOT}/n.md`, op: 'add', added: 1, removed: 0, hunks: [{ oldStart: null, newStart: null, lines: ['+新文件'] }] },
      { path: `${ROOT}/src/app.ts`, op: 'move', to: `${ROOT}/src/main.ts`, added: 1, removed: 2, hunks: [
        { oldStart: null, newStart: null, lines: [' a', '-b', '+B'] },
        { oldStart: null, newStart: null, lines: ['-c'] },
      ] },
      { path: `${ROOT}/old.txt`, op: 'delete', added: 0, removed: 0, hunks: [] },
    ]);
  });

  it('reads nothing from text that is not a patch and stops after End Patch', () => {
    expect(applyPatchDiffs('ls -la')).toEqual([]);
    const patch = '*** Begin Patch\n*** Add File: /a.ts\n+one\n*** End Patch\n+trailing outside patch\n';
    expect(applyPatchDiffs(patch)).toEqual([
      { path: '/a.ts', op: 'add', added: 1, removed: 0, hunks: [{ oldStart: null, newStart: null, lines: ['+one'] }] },
    ]);
  });
});

describe('diff size limit', () => {
  const big = (path: string, n: number) => ({ path, op: 'add' as const, added: n, removed: 0, hunks: [{ oldStart: 0, newStart: 1, lines: Array.from({ length: n }, (_, i) => `+line ${i}`) }] });

  it('keeps diffs under the limit as they are', () => {
    const diffs = [big('/a', 3)];
    expect(clipDiffs(diffs, 1000)).toEqual(diffs);
  });

  it('cuts lines past the limit but keeps the counts', () => {
    const out = clipDiffs([big('/a', 50), big('/b', 50)], 400);
    expect(out[0]).toMatchObject({ path: '/a', added: 50, cut: true });
    expect(out[0]!.hunks[0]!.lines.length).toBeGreaterThan(0);
    expect(out[0]!.hunks[0]!.lines.length).toBeLessThan(50);
    expect(out[1]).toEqual({ path: '/b', op: 'add', added: 50, removed: 0, hunks: [], cut: true });
  });

  it('caps the file count when maxFiles is provided and marks the last kept entry cut', () => {
    const out = clipDiffs([big('/a', 1), big('/b', 1), big('/c', 1)], 1000, 2);
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({ path: '/b', cut: true });
  });
});
