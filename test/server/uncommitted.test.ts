import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseGitDiff, parseStatus, readUncommitted } from '../../src/server/uncommitted.js';
import type { Uncommitted } from '../../src/shared/types.js';

const HOME = '/home/fixture';
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

function repo(files: Record<string, string | Buffer> | null = { 'a.txt': 'one\ntwo\nthree\n' }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hw-git-')));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const write = (path: string, content: string | Buffer) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'fixture@example.com');
  git('config', 'user.name', 'fixture');
  if (files) {
    for (const [path, content] of Object.entries(files)) write(path, content);
    git('add', '-A');
    git('commit', '-qm', 'first');
  }
  return { root, git, write };
}

async function read(cwd: string): Promise<Uncommitted> {
  const r = await readUncommitted(cwd, HOME);
  if (r.mode !== 'uncommitted') throw new Error('expected a repository');
  return r;
}

const short = (r: Uncommitted) => r.edits.map((e) => [(e.to ?? e.path).slice(r.root.length + 1), e.op, e.added, e.removed, e.hidden ?? null]);

afterEach(() => vi.unstubAllEnvs());

describe('uncommitted changes', () => {
  it('lists every change in the repository, however it was made', async () => {
    const { root, git, write } = repo({
      'a.txt': 'one\ntwo\nthree\n', 'gone.txt': 'bye\n', 'old name.txt': 'a\nb\nc\nd\ne\nf\n', 'logo.bin': Buffer.from([0, 1, 2]),
      'touched.txt': 'same\n', 'run.sh': 'x\n', 'both.sh': 'x\n', 'package.json': '{}\n', '.gitignore': 'dist/\n', 'we"ird.txt': 'q\n', 'src/deep/中文.ts': 'x\n',
    });
    write('a.txt', 'one\nTWO\nthree\n');
    rmSync(join(root, 'gone.txt'));
    renameSync(join(root, 'old name.txt'), join(root, 'new name.txt'));
    git('add', '-A', '--', 'old name.txt', 'new name.txt');
    write('logo.bin', Buffer.from([0, 9, 9]));
    utimesSync(join(root, 'touched.txt'), 1, 1);
    write('package.json', '{"x":1}\n');
    chmodSync(join(root, 'run.sh'), 0o755);
    write('both.sh', 'y\n');
    chmodSync(join(root, 'both.sh'), 0o755);
    write('we"ird.txt', 'r\n');
    write('src/deep/中文.ts', 'y\n');
    write('notes/new.md', 'hello\nworld\n');
    write('dist/out.js', 'ignored\n');
    write('staged.txt', 's\n');
    git('add', 'staged.txt');

    // agent 在子目录里工作时，看到的也是整个仓库
    const r = await read(join(root, 'src'));
    expect(r).toMatchObject({ root, branch: 'main', files: 11, cut: false, more: false });
    expect(short(r)).toEqual([
      ['a.txt', 'edit', 1, 1, null],
      ['both.sh', 'edit', 1, 1, null],
      ['gone.txt', 'delete', 0, 1, null],
      ['logo.bin', 'edit', 0, 0, 'binary'],
      ['new name.txt', 'move', 0, 0, null],
      ['notes/new.md', 'add', 2, 0, null],
      ['package.json', 'edit', 1, 1, null],
      ['run.sh', 'edit', 0, 0, 'mode'],
      ['src/deep/中文.ts', 'edit', 1, 1, null],
      ['staged.txt', 'add', 1, 0, null],
      ['we"ird.txt', 'edit', 1, 1, null],
    ]);
    expect(r.edits[0]!.hunks).toEqual([{ oldStart: 1, newStart: 1, lines: [' one', '-two', '+TWO', ' three'] }]);
    expect(r.edits.at(-1)!.hunks).toEqual([{ oldStart: 1, newStart: 1, lines: ['-q', '+r'] }]);
    expect(r.edits.find((e) => e.op === 'move')).toMatchObject({ path: join(root, 'old name.txt'), to: join(root, 'new name.txt') });
    expect(r.edits.find((e) => e.op === 'delete')!.risks).toEqual(['delete']);
    expect(r.edits.find((e) => e.path.endsWith('package.json'))!.risks).toEqual(['deps']);
    expect([r.added, r.removed]).toEqual([8, 6]);
  });

  it('names files that may hold secrets, are not text or are too large, without their contents', async () => {
    const { root, write } = repo({ 'deploy/server.pem': 'OLD-KEY\n', '.env.example': 'A=\n', 'model.dat': 'x\n' });
    write('deploy/server.pem', 'NEW-KEY\n');
    write('.env', 'TOKEN=synthetic\n');
    write('.env.example', 'A=\nB=\n');
    write('raw.bin', Buffer.from([1, 0, 2]));
    write('big.log', 'x\n'.repeat(200_000));
    write('model.dat', 'y\n'.repeat(3_000_000));
    symlinkSync('/etc/hostname', join(root, 'link'));
    const r = await read(root);
    expect(r.edits.map((e) => [e.path.slice(root.length + 1), e.hidden ?? null, e.hunks.length])).toEqual([
      ['.env', 'secret', 0], ['.env.example', null, 1], ['big.log', 'large', 0], ['deploy/server.pem', 'secret', 0], ['link', 'binary', 0], ['model.dat', 'large', 0], ['raw.bin', 'binary', 0],
    ]);
    expect(r.edits[0]!.risks).toEqual(['secretFile']);
    expect(JSON.stringify(r)).not.toMatch(/synthetic|NEW-KEY|OLD-KEY/);
  });

  it('does not write to the repository or start programs its settings name', async () => {
    const { root, git, write } = repo({ 'a.txt': 'one\n', 'touched.txt': 'same\n' });
    const ran = join(root, '..', `ran-${process.pid}`);
    const trap = join(root, '.git', 'trap.sh');
    writeFileSync(trap, `#!/bin/sh\ntouch '${ran}'\n`);
    chmodSync(trap, 0o755);
    for (const key of ['diff.external', 'diff.evil.command', 'diff.evil.textconv', 'core.fsmonitor', 'core.pager']) git('config', key, trap);
    git('config', 'diff.noprefix', 'true');
    git('config', 'color.ui', 'always');
    write('.git/info/attributes', '* diff=evil\n');
    write('a.txt', 'two\n');
    utimesSync(join(root, 'touched.txt'), 1, 1);
    // 网关自己的环境里有这些变量时也不能带过去
    vi.stubEnv('GIT_DIR', '/nowhere');
    vi.stubEnv('GIT_EXTERNAL_DIFF', trap);
    const before = readFileSync(join(root, '.git', 'index'));
    expect(short(await read(root))).toEqual([['a.txt', 'edit', 1, 1, null]]);
    expect(readFileSync(join(root, '.git', 'index')).equals(before)).toBe(true);
    expect(existsSync(ran)).toBe(false);
  });

  it('handles a clean repository, one without commits, a detached head and folders outside git', async () => {
    const clean = repo();
    expect(await read(clean.root)).toMatchObject({ branch: 'main', edits: [], files: 0, added: 0, removed: 0 });
    clean.git('checkout', '-q', '--detach');
    expect((await read(clean.root)).branch).toBeNull();

    const empty = repo(null);
    empty.write('first.txt', 'a\n');
    empty.git('add', 'first.txt');
    empty.write('second.txt', 'b\n');
    expect(short(await read(empty.root))).toEqual([['first.txt', 'add', 1, 0, null], ['second.txt', 'add', 1, 0, null]]);

    const plain = mkdtempSync(join(tmpdir(), 'hw-plain-'));
    for (const cwd of [plain, join(plain, 'missing'), '', 'relative']) expect(await readUncommitted(cwd, HOME)).toEqual({ mode: 'none' });
  });

  it('limits how much of a large change it returns and says so', async () => {
    const { root, write } = repo({ 'lock.txt': 'x\n', 'z.txt': 'x\n' });
    write('lock.txt', `${'changed line\n'.repeat(5000)}`);
    write('z.txt', 'y\n');
    const r = await read(root);
    expect(r).toMatchObject({ cut: true, more: false });
    // 一个很长的文件不会把后面的都挤掉
    expect(r.edits.map((e) => [e.added, e.cut ?? false])).toEqual([[5000, true], [1, false]]);
    expect(JSON.stringify(r).length).toBeLessThan(60_000);

    for (let i = 0; i < 305; i++) write(`many/${i}.txt`, '1\n');
    const many = await read(root);
    expect(many).toMatchObject({ files: 307, more: true });
    expect(many.edits).toHaveLength(300);
  });

  it('shows merge conflicts and treats odd names literally', async () => {
    const { root, git, write } = repo({ 'a.txt': 'one\n', '*.txt': 'star\n', 'b.txt': 'b\n' });
    git('checkout', '-qb', 'other');
    write('a.txt', 'theirs\n');
    git('commit', '-qam', 'theirs');
    git('checkout', '-q', 'main');
    write('a.txt', 'ours\n');
    git('commit', '-qam', 'ours');
    expect(() => git('merge', 'other')).toThrow();
    write('*.txt', 'STAR\n');
    const r = await read(root);
    expect(short(r)).toEqual([['*.txt', 'edit', 1, 1, null], ['a.txt', 'edit', 4, 0, null]]);
    expect(r.edits[1]!.hunks[0]!.lines).toContain('+>>>>>>> other');
  });

  it('leaves out the last entry when the file list stops early', () => {
    const text = '# branch.oid (initial)\0# branch.head a b\x001 A. N... 000000 100644 100644 0 1 with space.txt\x002 R. N... 1 1 1 a b R100 new.txt\0old.txt\0? un tracked.txt\0? cut.t';
    expect(parseStatus(text)).toEqual({ branch: 'a b', born: false, tracked: [{ path: 'with space.txt', op: 'add' }, { path: 'new.txt', from: 'old.txt', op: 'move' }], untracked: ['un tracked.txt'] });
  });

  it('marks the files whose patch did not arrive when the output stops early', () => {
    const list = ':100644 100644 a b M\0a.txt\0:100644 100644 a b M\0b.txt\0:100644 100644 a b M\0c.txt\0001\t1\ta.txt\0001\t1\tb.txt\0001\t1\tc.txt\0\0';
    const patch = (f: string) => `diff --git a/${f} b/${f}\nindex a..b 100644\n--- a/${f}\n+++ b/${f}\n@@ -1 +1 @@\n-x\n+y\n`;
    const r = parseGitDiff(`${list}${patch('a.txt')}${patch('b.txt').slice(0, -3)}`, true);
    expect(r.map((f) => [f.path, f.cut ?? false, f.hunks.length])).toEqual([['a.txt', false, 1], ['b.txt', true, 1], ['c.txt', true, 0]]);
  });
});
