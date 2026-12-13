import { directoryEntries, mapLimited, READ_CONCURRENCY } from '../bounded-fs.js';
import { realpath, stat } from 'node:fs/promises';
import { paneOrdinal } from '../herdr/pane-order.js';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { DirInfo, DirListing, DirWarning } from '../../shared/types.js';
import type { RawPane } from '../herdr/types.js';

const BROWSE_MAX = 200;
const PATH_MAX = 4096;
const GIT_ROOT_DEPTH = 64;

export class DirError extends Error {
  constructor(readonly code: 'bad_path' | 'dir_not_found' | 'not_a_directory' | 'dir_unreadable') {
    super(code);
  }
}

function errnoCode(e: unknown): string | undefined {
  return e && typeof e === 'object' && 'code' in e ? String((e as { code?: unknown }).code) : undefined;
}

const exists = (path: string) => stat(path).then(() => true, () => false);

function expand(input: string, home: string): string {
  if (typeof input !== 'string' || input.length === 0 || input.length > PATH_MAX || input.includes('\0')) throw new DirError('bad_path');
  const path = input === '~' ? home : input.startsWith('~/') ? join(home, input.slice(2)) : input;
  if (!isAbsolute(path)) throw new DirError('bad_path');
  return path;
}

/** 按真实路径解析一个目录；不存在或不是目录时抛 DirError。 */
async function resolveDir(input: string, home: string): Promise<string> {
  const path = expand(input, home);
  let real: string;
  try {
    real = await realpath(path);
  } catch (e) {
    const code = errnoCode(e);
    if (code === 'EACCES' || code === 'EPERM') throw new DirError('dir_unreadable');
    if (code === 'ENOTDIR') throw new DirError('not_a_directory');
    throw new DirError('dir_not_found');
  }
  let st;
  try {
    st = await stat(real);
  } catch (e) {
    const code = errnoCode(e);
    if (code === 'EACCES' || code === 'EPERM') throw new DirError('dir_unreadable');
    throw new DirError('dir_not_found');
  }
  if (!st.isDirectory()) throw new DirError('not_a_directory');
  return real;
}

/** 从目录往上找 `.git`（目录或文件都算），到 / 为止。 */
export async function gitRoot(path: string, _home: string): Promise<string | null> {
  let dir = path;
  for (let i = 0; i < GIT_ROOT_DEPTH; i++) {
    if (await exists(join(dir, '.git'))) return dir;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

async function describe(path: string, home: string): Promise<DirInfo> {
  const isGitRepo = await exists(join(path, '.git'));
  let warning: DirWarning = null;
  if (path === '/') warning = 'root';
  else if (path === home) warning = 'home';
  else if (!isGitRepo && !(await gitRoot(path, home))) warning = 'not_project';
  return { path, name: basename(path) || path, isGitRepo, warning };
}

export async function inspectDir(input: string, home: string): Promise<DirInfo> {
  return describe(await resolveDir(input, home), await realpath(home).catch(() => home));
}

/** 列出一层子目录：不列文件和隐藏目录，最多 BROWSE_MAX 个；指向目录的符号链接照常列出。 */
export async function browseDir(input: string, home: string): Promise<DirListing> {
  const realHome = await realpath(home).catch(() => home);
  const path = await resolveDir(input, home);
  const names: string[] = [];
  let dir;
  try {
    dir = await directoryEntries(path, 4096);
  } catch (e) {
    const code = errnoCode(e);
    if (code === 'EACCES' || code === 'EPERM') throw new DirError('dir_unreadable');
    if (code === 'ENOTDIR') throw new DirError('not_a_directory');
    if (code === 'ENOENT') throw new DirError('dir_not_found');
    throw e;
  }
  for (const entry of dir.entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory() || (entry.isSymbolicLink() && (await stat(join(path, entry.name)).then((s) => s.isDirectory(), () => false)))) {
      names.push(entry.name);
    }
  }
  names.sort((a, b) => a.localeCompare(b));
  const shown = names.slice(0, BROWSE_MAX);
  const entries = await mapLimited(shown, READ_CONCURRENCY, async (name) => ({
    name, path: join(path, name), isGitRepo: await exists(join(path, name, '.git')),
  }));
  const parent = path === '/' ? null : dirname(path);
  return { ...(await describe(path, realHome)), parent, entries, truncated: dir.truncated || names.length > BROWSE_MAX };
}

/** 工作区最常用的目录：窗格 cwd 出现最多的；并列时取焦点窗格的，再并列取窗格号最小的。 */
export function mainDirectory(panes: RawPane[], workspaceId: string): string | null {
  const own = panes.filter((p) => p.workspace_id === workspaceId && p.cwd);
  if (own.length === 0) return null;
  const counts = new Map<string, number>();
  for (const p of own) counts.set(p.cwd, (counts.get(p.cwd) ?? 0) + 1);
  const best = Math.max(...counts.values());
  const tied = own.filter((p) => counts.get(p.cwd) === best);
  const focused = tied.find((p) => p.focused);
  if (focused) return focused.cwd;
  return tied.reduce((a, b) => (paneOrdinal(b.pane_id) < paneOrdinal(a.pane_id) ? b : a)).cwd;
}
