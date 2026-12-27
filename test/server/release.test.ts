import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildRelease, deployRelease, rollbackRelease, type ReleaseHost } from '../../src/server/deploy/release.js';

let base: string;
beforeEach(() => { base = mkdtempSync(join(tmpdir(), 'hw-release-')); });
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

const running = (link = 'current') => readFileSync(join(realpathSync(join(base, link)), 'app'), 'utf8');
const releases = () => readdirSync(join(base, 'releases')).sort();

/** 记录服务每次重启时 current 指向的版本。broken 里的版本启动后不健康。 */
function host(content: string, broken: string[] = [], unit = 'old') {
  const starts: string[] = [];
  const h: ReleaseHost = {
    build: async (dir) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'app'), content); },
    pointService: () => { const before = unit; unit = 'current'; return () => { unit = before; }; },
    restart: () => { starts.push(unit === 'current' ? running() : unit); },
    healthy: async () => !broken.includes(starts.at(-1)!),
  };
  return { h, starts, unit: () => unit };
}

describe('releases', () => {
  it('starts the service from a new version directory and keeps the one before it', async () => {
    const first = host('v1');
    await deployRelease(base, 'a1', first.h);
    expect(first.starts).toEqual(['v1']);
    const second = host('v2');
    await deployRelease(base, 'a2', second.h);
    expect(second.starts).toEqual(['v2']);
    expect(running()).toBe('v2');
    expect(running('previous')).toBe('v1');
  });

  it('leaves the running version alone when the build fails', async () => {
    await deployRelease(base, 'a1', host('v1').h);
    const next = host('v2');
    next.h.build = async (dir) => { mkdirSync(dir, { recursive: true }); throw new Error('type error'); };
    await expect(deployRelease(base, 'a2', next.h)).rejects.toThrow('type error');
    expect(next.starts).toEqual([]);
    expect(running()).toBe('v1');
    expect(releases()).toEqual(['a1']);
  });

  it('returns to the previous version when the new one does not answer', async () => {
    await deployRelease(base, 'a1', host('v1').h);
    await deployRelease(base, 'a2', host('v2').h);
    const next = host('v3', ['v3'], 'current');
    await expect(deployRelease(base, 'a3', next.h)).rejects.toThrow('已恢复');
    expect(next.starts).toEqual(['v3', 'v2']);
    expect(running()).toBe('v2');
    expect(running('previous')).toBe('v1');
  });

  it('puts the original service back when the very first release does not answer', async () => {
    const first = host('v1', ['v1']);
    await expect(deployRelease(base, 'a1', first.h)).rejects.toThrow('已恢复');
    expect(first.starts).toEqual(['v1', 'old']);
    expect(first.unit()).toBe('old');
    expect(existsSync(join(base, 'current'))).toBe(false);
  });

  it('rolls back to the previous version and can return again', async () => {
    await expect(rollbackRelease(base, host('').h)).rejects.toThrow('没有可以回退的版本');
    await deployRelease(base, 'a1', host('v1').h);
    await deployRelease(base, 'a2', host('v2').h);
    const back = host('');
    await rollbackRelease(base, back.h);
    expect(back.starts).toEqual(['v1']);
    expect(running('previous')).toBe('v2');
    await rollbackRelease(base, host('').h);
    expect(running()).toBe('v2');
  });

  it('removes old versions but never the running or previous one', async () => {
    for (const n of [1, 2, 3, 4, 5]) await deployRelease(base, `a${n}`, host(`v${n}`).h);
    expect(releases()).toEqual(['a3', 'a4', 'a5']);
    await rollbackRelease(base, host('').h);
    await deployRelease(base, 'a6', host('v6').h);
    await deployRelease(base, 'a7', host('v7').h);
    await rollbackRelease(base, host('').h);
    expect(running()).toBe('v6');
    expect(releases()).toEqual(expect.arrayContaining(['a6', 'a7']));
    expect(releases()).toHaveLength(3);
  });

  it('refuses to run while another deployment is in progress, but not after one has crashed', async () => {
    let second: Promise<unknown> | undefined;
    const outer = host('v1');
    const build = outer.h.build;
    outer.h.build = async (dir) => {
      second = deployRelease(base, 'b1', host('x').h).catch((e: Error) => e.message);
      await second;
      await build(dir);
    };
    await deployRelease(base, 'a1', outer.h);
    expect(await second).toContain('另一个部署正在进行');
    expect(running()).toBe('v1');
    writeFileSync(join(base, 'deploy.lock'), '999999999');
    await deployRelease(base, 'a2', host('v2').h);
    expect(running()).toBe('v2');
  });
});

describe('buildRelease', () => {
  it('builds the committed code and keeps only what the service needs', async () => {
    const repo = join(base, 'repo');
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    mkdirSync(join(repo, 'src'), { recursive: true });
    mkdirSync(join(repo, 'deploy'));
    writeFileSync(join(repo, 'src/app'), 'committed');
    writeFileSync(join(repo, 'deploy/unit'), 'template');
    writeFileSync(join(repo, 'package.json'), '{}');
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'fixture');
    writeFileSync(join(repo, 'src/app'), 'work in progress');

    const calls: string[] = [];
    const out = join(base, 'out');
    await buildRelease(repo, out, async (cmd, args, cwd) => {
      calls.push([cmd, ...args.slice(0, 2)].join(' '));
      if (args[0] === 'run') {
        mkdirSync(join(cwd, 'dist'));
        writeFileSync(join(cwd, 'dist/app'), readFileSync(join(cwd, 'src/app')));
      }
    });
    expect(readFileSync(join(out, 'dist/app'), 'utf8')).toBe('committed');
    expect(readdirSync(out).sort()).toEqual(['deploy', 'dist', 'package.json']);
    expect(calls.map((c) => c.split(' ').slice(0, 2).join(' '))).toEqual(['npm ci', 'npm run', 'npm prune', `${process.execPath} --input-type=module`]);
  });
});
