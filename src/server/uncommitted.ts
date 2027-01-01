// 「未提交」：agent 所在的 git 仓库里还没提交的全部改动，包括用命令改的文件和新文件。
// 目录取自窗格，不由手机指定。只读：不写索引、不联网、不启动仓库里配置的外部 diff 程序。
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { FileDiff, UncommittedFile, UncommittedResponse } from '../shared/types.js';
import { mapLimited } from './bounded-fs.js';
import { isSecretFile, risksOf } from './transcripts/changes.js';
import { clipDiffs, newFileDiff, unifiedHunks } from './transcripts/diffs.js';

/** 手机等 12 秒。整次读取都要在这之前结束。 */
const TIMEOUT_MS = 10_000;
const PATCH_BYTES = 4 * 1024 * 1024;
const LIST_BYTES = 1024 * 1024;
const NEW_FILE_BYTES = 256 * 1024;
/** git diff 会把改过的文件整个读一遍，哪怕只改了权限。太大的不取 diff，只列名字。 */
const DIFF_FILE_BYTES = 5 * 1024 * 1024;
const DIFF_TOTAL_BYTES = 64 * 1024 * 1024;
/** git 判断是不是二进制文件时看的长度。 */
const BINARY_PROBE = 8000;
const MAX_FILES = 300;
const FILE_DIFF_CHARS = 30_000;
const TOTAL_DIFF_CHARS = 300_000;
const READ_FILES = 8;

/** git 没能给出结果：超时、没有安装，或者仓库读不了。 */
export class GitReadError extends Error {}

// git status 遵守 GIT_OPTIONAL_LOCKS=0，不写索引。git diff 不遵守，要关掉 diff.autoRefreshIndex；
// 关掉后它会把只碰过时间戳的文件也算进来，所以先用 status 拿清单，再只对清单里的文件取 diff。
const SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', '-c', 'diff.autoRefreshIndex=false', '-c', `core.bigFileThreshold=${DIFF_FILE_BYTES}`];
const STATUS = ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--no-ahead-behind', '--find-renames', '--ignore-submodules=dirty'];
const DIFF = [
  'diff', '--raw', '--numstat', '-p', '-z', '-M', '-U3', '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative',
  '--submodule=short', '--ignore-submodules=dirty', '--src-prefix=a/', '--dst-prefix=b/',
];

function gitEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  return { ...env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' };
}

/** 读到 maxBytes 就停下，cut 表示后面还有。 */
function git(cwd: string, args: string[], deadline: number, maxBytes = LIST_BYTES): Promise<{ ok: boolean; cut: boolean; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', cwd, ...SAFE, ...args], { stdio: ['ignore', 'pipe', 'ignore'], env: gitEnv() });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let cut = false;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new GitReadError('git timed out'));
    }, Math.max(0, deadline - Date.now()));
    child.stdout.on('data', (chunk: Buffer) => {
      if (cut) return;
      chunks.push(chunk.subarray(0, maxBytes - bytes));
      bytes += chunk.length;
      if (bytes > maxBytes) {
        cut = true;
        child.kill('SIGKILL');
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new GitReadError(`git did not start: ${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, cut, out: Buffer.concat(chunks).toString('utf8') });
    });
  });
}

const OPS: Record<string, FileDiff['op']> = { A: 'add', D: 'delete', R: 'move' };

interface Tracked extends FileDiff {
  hidden?: 'binary' | 'mode';
}

interface Status {
  branch: string | null;
  /** 仓库里有没有提交。 */
  born: boolean;
  /** git 已经在管的文件；from 是改名前的名字。 */
  tracked: Array<{ path: string; from?: string; op: FileDiff['op'] }>;
  untracked: string[];
}

/** `git status --porcelain=v2 --branch -z` 的输出。截断时最后半条不要。 */
export function parseStatus(text: string): Status {
  const status: Status = { branch: null, born: true, tracked: [], untracked: [] };
  const tokens = text.split('\0').slice(0, -1);
  for (let i = 0; i < tokens.length; i++) {
    const line = tokens[i]!;
    // 路径前面的字段数：普通改动 8 个，改名 9 个，合并冲突 10 个
    const path = (fields: number) => line.split(' ').slice(fields).join(' ');
    if (line === '# branch.oid (initial)') status.born = false;
    else if (line.startsWith('# branch.head ')) status.branch = line.endsWith(' (detached)') ? null : path(2);
    else if (line[0] === '1') status.tracked.push({ path: path(8), op: line[2] === 'A' ? 'add' : line.slice(2, 4).includes('D') ? 'delete' : 'edit' });
    else if (line[0] === '2') {
      const from = tokens[++i];
      if (from !== undefined) status.tracked.push({ path: path(9), from, op: 'move' });
    } else if (line[0] === 'u') status.tracked.push({ path: path(10), op: 'edit' });
    else if (line[0] === '?') status.untracked.push(path(1));
  }
  return status;
}

/** `git diff --raw --numstat -p -z` 的输出：先是文件清单，再是增删行数，空一项之后是补丁。 */
export function parseGitDiff(text: string, cut = false): Tracked[] {
  let at = 0;
  const token = () => {
    const end = text.indexOf('\0', at);
    const value = text.slice(at, end < 0 ? text.length : end);
    at = end < 0 ? text.length : end + 1;
    return value;
  };
  const files: Tracked[] = [];
  while (text[at] === ':') {
    const [from, mode, , , letter] = token().slice(1).split(' ');
    const status = letter![0]!;
    const path = token();
    const to = status === 'R' ? token() : undefined;
    files.push({ path, op: OPS[status] ?? 'edit', ...(to ? { to } : {}), added: 0, removed: 0, hunks: [], ...(status === 'M' && from !== mode ? { hidden: 'mode' as const } : {}) });
  }
  const counts = new Map<string, [string, string]>();
  while (at < text.length && text[at] !== '\0') {
    const [added = '', removed = '', path = ''] = token().split('\t');
    if (path) counts.set(path, [added, removed]);
    else {
      token();
      counts.set(token(), [added, removed]);
    }
  }
  // 只改了权限的文件没有增删行数
  for (const f of files) {
    const n = counts.get(f.to ?? f.path);
    if (!n) continue;
    f.added = Number(n[0]) || 0;
    f.removed = Number(n[1]) || 0;
    if (n[0] === '-') f.hidden = 'binary';
    else if (f.added || f.removed) delete f.hidden;
  }

  const sections = text.slice(at + 1).split(/^(?=diff --git )/m).filter((s) => s.startsWith('diff --git '));
  let next = 0;
  for (const section of sections) {
    const header = section.slice(0, section.indexOf('\n'));
    // 名字里有引号、反斜杠或控制字符时 git 会转义，这时按顺序对上
    const odd = header.includes(' "');
    const i = files.findIndex((f, n) => n >= next && (odd
      ? /["\\\u0000-\u001f\u007f]/.test(f.path + (f.to ?? ''))
      : header === `diff --git a/${f.path} b/${f.to ?? f.path}`));
    if (i < 0) continue;
    files[i]!.hunks = unifiedHunks(section);
    next = i + 1;
  }
  // 输出太长被截断：停下的那个文件和它后面的都没给全
  if (cut) for (const f of files.slice(Math.max(0, next - 1))) f.cut = true;
  return files;
}

/** 还没加进 git 的新文件。只读普通文件，不跟随符号链接。 */
async function newFile(root: string, path: string): Promise<UncommittedFile | null> {
  const none = (hidden: UncommittedFile['hidden']): UncommittedFile => ({ path, op: 'add', added: 0, removed: 0, hunks: [], risks: [], hidden });
  if (isSecretFile(path)) return none('secret');
  let file;
  try {
    file = await open(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : none('binary');
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) return none('binary');
    if (info.size > NEW_FILE_BYTES) return none('large');
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(buffer, 0, info.size, 0);
    const content = buffer.subarray(0, bytesRead);
    if (content.subarray(0, BINARY_PROBE).includes(0)) return none('binary');
    return { ...newFileDiff(path, content.toString('utf8')), risks: [] };
  } finally {
    await file.close();
  }
}

export async function readUncommitted(cwd: string, home: string): Promise<UncommittedResponse> {
  if (!isAbsolute(cwd)) return { mode: 'none' };
  const deadline = Date.now() + TIMEOUT_MS;
  const [top, listed] = await Promise.all([git(cwd, ['rev-parse', '--show-toplevel'], deadline), git(cwd, STATUS, deadline)]);
  const root = top.out.replace(/\n$/, '');
  if (!top.ok || !isAbsolute(root)) return { mode: 'none' };
  if (!listed.ok && !listed.cut) throw new GitReadError('git status failed');
  const status = parseStatus(listed.out);

  const listedFiles = status.tracked.slice(0, MAX_FILES);
  const sizes = await mapLimited(listedFiles, READ_FILES, (f) => lstat(join(root, f.path)).then((i) => (i.isFile() ? i.size : 0), () => 0));
  let budget = DIFF_TOTAL_BYTES;
  const small = listedFiles.filter((_, i) => sizes[i]! <= DIFF_FILE_BYTES && (budget -= sizes[i]!) >= 0);
  const large = listedFiles.filter((f) => !small.includes(f)).map(({ path, from, op }): UncommittedFile => ({
    ...(from === undefined ? { path } : { path: from, to: path }), op, added: 0, removed: 0, hunks: [], risks: [], hidden: 'large',
  }));
  const names = small.flatMap((f) => (f.from === undefined ? [f.path] : [f.path, f.from]));
  let tracked: Tracked[] = [];
  if (names.length) {
    const base = status.born ? 'HEAD' : (await git(root, ['hash-object', '-t', 'tree', '/dev/null'], deadline)).out.trim();
    const patch = await git(root, ['--literal-pathspecs', ...DIFF, base, '--', ...names], deadline, PATCH_BYTES);
    if (!patch.ok && !patch.cut) throw new GitReadError('git diff failed');
    tracked = parseGitDiff(patch.out, patch.cut);
  }
  const room = Math.max(0, MAX_FILES - status.tracked.length);
  const added = await mapLimited(status.untracked.slice(0, room), READ_FILES, (name) => newFile(root, name));

  const all = [
    ...tracked.map((f): UncommittedFile => {
      if (!isSecretFile(f.path) && !(f.to !== undefined && isSecretFile(f.to))) return { ...f, risks: [] };
      const { cut: _, ...rest } = f;
      return { ...rest, hunks: [], risks: [], hidden: 'secret' };
    }),
    ...large,
    ...added.filter((f) => f !== null),
  ].map((f) => ({ ...f, path: join(root, f.path), ...(f.to ? { to: join(root, f.to) } : {}) }))
    .sort((a, b) => ((a.to ?? a.path) < (b.to ?? b.path) ? -1 : 1));
  const more = listed.cut || status.tracked.length + status.untracked.length > MAX_FILES;
  const scope = { cwd: root, home };
  const risks = all.map((f) => risksOf(f, scope));
  const clipped = clipDiffs(all.map((f) => clipDiffs([f], FILE_DIFF_CHARS)[0]!), TOTAL_DIFF_CHARS);
  return {
    mode: 'uncommitted',
    root,
    branch: status.branch,
    edits: all.map((f, i) => ({ ...f, ...clipped[i]!, risks: risks[i]! })),
    files: more ? status.tracked.length + status.untracked.length : all.length,
    added: all.reduce((n, f) => n + f.added, 0),
    removed: all.reduce((n, f) => n + f.removed, 0),
    cut: clipped.some((f) => f.cut === true),
    more,
  };
}
