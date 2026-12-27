// 版本目录：每次部署构建到 releases/<版本>，服务始终从 current 链接启动。
// 新版本起不来就自动退回上一版；开发目录里的构建不影响正在运行的服务。
import { execFileSync } from 'node:child_process';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 最多留几个版本。正在运行的和上一版总会留下。 */
const KEEP = 3;
const BUILDING = '.build-';

export interface ReleaseHost {
  /** 把可运行的程序构建到 dir。 */
  build(dir: string): Promise<void>;
  /** 让服务从 current 启动，返回撤销函数。 */
  pointService(): () => void;
  restart(): void;
  healthy(): Promise<boolean>;
}

type Link = 'current' | 'previous';

function linked(base: string, name: Link): string | null {
  try {
    return basename(readlinkSync(join(base, name)));
  } catch {
    return null;
  }
}

/** 先建临时链接再改名，任何时刻 current 都指向一个完整的版本。 */
function link(base: string, name: Link, id: string | null): void {
  const path = join(base, name);
  if (id === null) return rmSync(path, { force: true });
  const next = `${path}.next`;
  rmSync(next, { force: true });
  symlinkSync(join('releases', id), next);
  renameSync(next, path);
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function locked<T>(base: string, run: () => Promise<T>): Promise<T> {
  mkdirSync(join(base, 'releases'), { recursive: true, mode: 0o700 });
  const lock = join(base, 'deploy.lock');
  // 上次部署中途被杀掉时，锁里的进程已经不在了
  if (existsSync(lock) && !alive(Number(readFileSync(lock, 'utf8')))) rmSync(lock, { force: true });
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('另一个部署正在进行，请稍后再试');
    throw err;
  }
  try {
    return await run();
  } finally {
    rmSync(lock, { force: true });
  }
}

async function switchTo(base: string, id: string, host: ReleaseHost): Promise<void> {
  const current = linked(base, 'current');
  const previous = linked(base, 'previous');
  link(base, 'current', id);
  if (current) link(base, 'previous', current);
  let undo = () => {};
  let reason = '新版本没有通过健康检查';
  try {
    undo = host.pointService();
    host.restart();
    if (await host.healthy()) return;
  } catch (err) {
    reason = (err as Error).message;
  }
  link(base, 'current', current);
  link(base, 'previous', previous);
  undo();
  host.restart();
  throw new Error(`${reason}，已恢复到原来的版本`);
}

function prune(base: string): void {
  const dir = join(base, 'releases');
  const keep = new Set([linked(base, 'current'), linked(base, 'previous')].filter((id) => id !== null));
  const all = readdirSync(dir).sort().reverse();
  for (const id of all) {
    if (!id.startsWith(BUILDING) && keep.size < KEEP) keep.add(id);
  }
  for (const id of all) if (!keep.has(id)) rmSync(join(dir, id), { recursive: true, force: true });
}

/** id 按字典序递增，越新越大。 */
export function deployRelease(base: string, id: string, host: ReleaseHost): Promise<void> {
  return locked(base, async () => {
    const building = join(base, 'releases', BUILDING + id);
    try {
      await host.build(building);
      renameSync(building, join(base, 'releases', id));
    } catch (err) {
      rmSync(building, { recursive: true, force: true });
      throw err;
    }
    await switchTo(base, id, host);
    prune(base);
  });
}

export function rollbackRelease(base: string, host: ReleaseHost): Promise<string> {
  return locked(base, async () => {
    const id = linked(base, 'previous');
    if (!id || !existsSync(join(base, 'releases', id))) throw new Error('没有可以回退的版本');
    await switchTo(base, id, host);
    return id;
  });
}

export type RunStep = (cmd: string, args: string[], cwd: string) => Promise<void>;

/** 运行时需要的文件。源码、测试和构建工具用完就删。 */
const SHIPPED = new Set(['dist', 'deploy', 'node_modules', 'package.json', 'config.example.toml']);

/** 只构建已提交的代码（HEAD），工作区里改到一半的内容不会上线。 */
export async function buildRelease(checkout: string, dir: string, run: RunStep): Promise<void> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tar = join(dir, 'source.tar');
  execFileSync('git', ['-C', checkout, 'archive', '--format=tar', `--output=${tar}`, 'HEAD']);
  execFileSync('tar', ['-xf', tar, '-C', dir]);
  await run('npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund', '--loglevel=error'], dir);
  await run('npm', ['run', 'build', '--silent'], dir);
  await run('npm', ['prune', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'], dir);
  for (const name of readdirSync(dir)) if (!SHIPPED.has(name)) rmSync(join(dir, name), { recursive: true, force: true });
  // 切换之前先确认去掉构建工具后程序仍能加载
  await run(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(join(dir, 'dist/server/main.js')).href)})`], dir);
}
