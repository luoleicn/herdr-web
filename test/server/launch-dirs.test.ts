import { describe, it, expect, beforeEach } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { directoryEntries, mapLimited } from '../../src/server/bounded-fs.js';
import { browseDir, gitRoot, inspectDir, mainDirectory } from '../../src/server/launch/dirs.js';
import type { RawPane } from '../../src/server/herdr/types.js';

let home: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'hw-home-')));
  mkdirSync(join(home, 'code/demo/.git'), { recursive: true });
  mkdirSync(join(home, 'code/demo/src'), { recursive: true });
  writeFileSync(join(home, 'code/demo/README.md'), '# demo\n');
  mkdirSync(join(home, 'code/plain'), { recursive: true });
  mkdirSync(join(home, '.hidden'));
  writeFileSync(join(home, 'notes.txt'), 'x');
  symlinkSync(join(home, 'code/demo'), join(home, 'link'));
});

describe('directory helpers', () => {
  it('resolves a directory and flags home, root and non-projects', async () => {
    expect(await inspectDir('~/code/demo', home)).toEqual({ path: join(home, 'code/demo'), name: 'demo', isGitRepo: true, warning: null });
    expect((await inspectDir(join(home, 'code/demo/src'), home)).warning).toBeNull();
    expect((await inspectDir(join(home, 'code/plain'), home)).warning).toBe('not_project');
    expect((await inspectDir('~', home)).warning).toBe('home');
    expect((await inspectDir('/', home)).warning).toBe('root');
    expect((await inspectDir(join(home, 'link'), home)).path).toBe(join(home, 'code/demo'));
  });

  it('rejects bad input', async () => {
    await expect(inspectDir('code/demo', home)).rejects.toMatchObject({ code: 'bad_path' });
    await expect(inspectDir('/x\0y', home)).rejects.toMatchObject({ code: 'bad_path' });
    await expect(inspectDir(`/${'a'.repeat(5000)}`, home)).rejects.toMatchObject({ code: 'bad_path' });
    await expect(inspectDir(join(home, 'nope'), home)).rejects.toMatchObject({ code: 'dir_not_found' });
    await expect(inspectDir(join(home, 'code/demo/README.md'), home)).rejects.toMatchObject({ code: 'not_a_directory' });
  });

  it('finds the enclosing git repository', async () => {
    expect(await gitRoot(join(home, 'code/demo/src'), home)).toBe(join(home, 'code/demo'));
    expect(await gitRoot(join(home, 'code/plain'), home)).toBeNull();
  });

  it('lists visible subdirectories only, at most 200', async () => {
    for (let i = 0; i < 205; i++) mkdirSync(join(home, 'many', `d${String(i).padStart(3, '0')}`), { recursive: true });
    const many = await browseDir(join(home, 'many'), home);
    expect(many.entries).toHaveLength(200);
    expect(many.entries[0]!.name).toBe('d000');
    expect(many.truncated).toBe(true);
    const top = await browseDir('~', home);
    expect(top.entries.map((e) => e.name)).toEqual(['code', 'link', 'many']);
    expect(top.entries.find((e) => e.name === 'link')).toEqual({ name: 'link', path: join(home, 'link'), isGitRepo: true });
    expect(top).toMatchObject({ path: home, warning: 'home', truncated: false, parent: dirname(home) });
    expect((await browseDir('/', home)).parent).toBeNull();
    if (process.getuid?.() !== 0) {
      const secret = join(home, 'no-read');
      mkdirSync(secret);
      chmodSync(secret, 0o000);
      try {
        await expect(browseDir(secret, home)).rejects.toMatchObject({ code: 'dir_unreadable' });
      } finally {
        chmodSync(secret, 0o700);
      }
    }
  });

  it('bounds actual enumeration and concurrent IO, preserving input order', async () => {
    const dir = await directoryEntries(home, 2);
    expect(dir.entries).toHaveLength(2);
    expect(dir.truncated).toBe(true);
    let active = 0;
    let peak = 0;
    const out = await mapLimited([3, 2, 1, 0], 2, async (n) => {
      peak = Math.max(peak, ++active);
      await new Promise((r) => setTimeout(r, n));
      active--;
      return n;
    });
    expect(out).toEqual([3, 2, 1, 0]);
    expect(peak).toBe(2);
  });

  it('picks the most common pane directory of a workspace', () => {
    const p = (pane_id: string, cwd: string, focused = false, workspace_id = 'w1'): RawPane => ({ pane_id, workspace_id, tab_id: 't', cwd, focused });
    expect(mainDirectory([p('w1:p1', '/a'), p('w1:p2', '/b'), p('w1:p3', '/b'), p('w2:p1', '/a', false, 'w2'), p('w2:p2', '/a', false, 'w2')], 'w1')).toBe('/b');
    expect(mainDirectory([p('w1:p1', '/a'), p('w1:p2', '/b', true)], 'w1')).toBe('/b');
    expect(mainDirectory([p('w1:p12', '/b'), p('w1:p3', '/a')], 'w1')).toBe('/a');
    // herdr 从 10 起用字母写窗格号（36 进制）：pB 比 pA 新，p10 比 pZ 新
    expect(mainDirectory([p('w1:pB', '/b'), p('w1:pA', '/a')], 'w1')).toBe('/a');
    expect(mainDirectory([p('w1:p10', '/b'), p('w1:pZ', '/a')], 'w1')).toBe('/a');
    expect(mainDirectory([p('w1:p1', '')], 'w1')).toBeNull();
    expect(mainDirectory([], 'w1')).toBeNull();
  });
});
