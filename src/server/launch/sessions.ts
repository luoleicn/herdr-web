import { UNTITLED_SESSION } from '../../shared/generated-copy.js';
import { lstat, realpath, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Config } from '../config.js';
import { isIdentity, opaqueIdentity } from '../identity.js';
import { parseClaudeRecords } from '../transcripts/claude.js';
import { stateQuery } from '../transcripts/codex.js';
import { directoryEntries, mapLimited, PROJECT_ENTRIES, READ_CONCURRENCY } from '../bounded-fs.js';
import { openTranscript, resolveTranscriptFile } from '../transcripts/file.js';
import { FORMATS, lastAssistantLine } from '../transcripts/paging.js';

const SESSION_WINDOW_DAYS = 30;
const CLAUDE_MAX_FILES = 500;
const CODEX_MAX_ROWS = 500;
const HEAD_TAIL_BYTES = 64 * 1024;
const CATALOG_TTL_MS = 30_000;
const RECENT_DIRS_MAX = 30;
const TITLE_MAX = 120;
const LAST_MESSAGE_MAX = 200;
const SESSION_ENTRIES = 8192;
const PER_PROJECT_ENTRIES = 2048;
const DAY_MS = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SessionRecord {
  agent: 'claude' | 'codex';
  id: string;
  /** 对话记录文件的真实路径。 */
  path: string;
  cwd: string;
  title: string;
  untitled?: true;
  lastActiveAt: number;
}

function titleLine(text: unknown): string {
  if (typeof text !== 'string') return '';
  const line = text.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX)}…` : line;
}

function parseLines(text: string): unknown[] {
  return text.split('\n').flatMap((l) => {
    if (!l.trim()) return [];
    try {
      return [JSON.parse(l) as unknown];
    } catch {
      return [];
    }
  });
}

/** 只读文件开头和结尾各 HEAD_TAIL_BYTES；截断处不完整的那一行丢掉。 */
async function headAndTail(path: string, root: string): Promise<{ head: unknown[]; tail: unknown[] }> {
  const { file, size } = await openTranscript({ path, root });
  try {
    const read = async (start: number, length: number) => {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await file.read(buf, 0, length, start);
      return buf.subarray(0, bytesRead).toString('utf8');
    };
    const headText = await read(0, Math.min(size, HEAD_TAIL_BYTES));
    const head = size > HEAD_TAIL_BYTES ? headText.slice(0, headText.lastIndexOf('\n') + 1) : headText;
    if (size <= HEAD_TAIL_BYTES) {
      const all = parseLines(head);
      return { head: all, tail: all };
    }
    const tailText = await read(size - HEAD_TAIL_BYTES, HEAD_TAIL_BYTES);
    return { head: parseLines(head), tail: parseLines(tailText.slice(tailText.indexOf('\n') + 1)) };
  } finally {
    await file.close();
  }
}

async function claudeRecord(root: string, file: { path: string; id: string; mtimeMs: number }): Promise<SessionRecord | null> {
  try {
    const { head, tail } = await headAndTail(file.path, root);
    const cwd = head.map((r) => (r as { cwd?: unknown } | null)?.cwd).find((c): c is string => typeof c === 'string' && c.length > 0);
    if (!cwd) return null;
    let custom = '';
    let ai = '';
    for (const r of tail as Array<{ type?: unknown; customTitle?: unknown; aiTitle?: unknown } | null>) {
      if (r?.type === 'custom-title' && typeof r.customTitle === 'string' && r.customTitle.trim()) custom = r.customTitle;
      if (r?.type === 'ai-title' && typeof r.aiTitle === 'string' && r.aiTitle.trim()) ai = r.aiTitle;
    }
    const firstPrompt = parseClaudeRecords(head).find((i) => i.kind === 'user');
    const title = titleLine(custom) || titleLine(ai) || titleLine(firstPrompt?.kind === 'user' ? firstPrompt.text : '');
    return { agent: 'claude', id: file.id, path: file.path, cwd, title: title || UNTITLED_SESSION, untitled: title ? undefined : true, lastActiveAt: file.mtimeMs };
  } catch {
    return null;
  }
}

interface CatalogScan { truncated: boolean; codexBusy?: boolean }

/** 最近 30 天的 Claude 会话。先限制目录枚举和 stat，再读取候选中最新的 500 份。 */
export async function listClaudeSessions(projectsDir: string, now: number, scan: CatalogScan = { truncated: false }): Promise<SessionRecord[]> {
  const root = await realpath(projectsDir).catch(() => null);
  if (!root) return [];
  const since = now - SESSION_WINDOW_DAYS * DAY_MS;
  const files: Array<{ path: string; id: string; mtimeMs: number }> = [];
  const dirs = await directoryEntries(root, PROJECT_ENTRIES).catch(() => null);
  if (!dirs) return [];
  scan.truncated ||= dirs.truncated;
  let left = SESSION_ENTRIES;
  for (const dir of dirs.entries) {
    if (!dir.isDirectory()) continue;
    if (left <= 0) { scan.truncated = true; break; }
    const path = join(root, dir.name);
    const batch = await directoryEntries(path, Math.min(left, PER_PROJECT_ENTRIES)).catch(() => null);
    if (!batch) continue;
    left -= batch.entries.length;
    scan.truncated ||= batch.truncated;
    await mapLimited(batch.entries, READ_CONCURRENCY, async (entry) => {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) return;
      const id = entry.name.slice(0, -'.jsonl'.length);
      if (!UUID.test(id)) return;
      const candidate = join(path, entry.name);
      const info = await lstat(candidate).catch(() => null);
      if (info?.isFile() && info.mtimeMs >= since) files.push({ path: candidate, id, mtimeMs: info.mtimeMs });
    });
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
  scan.truncated ||= files.length > CLAUDE_MAX_FILES;
  const records = await mapLimited(files.slice(0, CLAUDE_MAX_FILES), READ_CONCURRENCY, (file) => claudeRecord(root, file));
  return records.filter((r): r is SessionRecord => r !== null);
}

/** 最近 30 天的 Codex 用户线程：读版本号最大的状态库；读不了就当没有。 */
export async function listCodexSessions(sessionsDir: string, now: number, scan: CatalogScan = { truncated: false }): Promise<SessionRecord[]> {
  const root = await realpath(sessionsDir).catch(() => null);
  if (!root) return [];
  const rows = await stateQuery(root, (db) => db.prepare(
    `SELECT id, rollout_path, cwd, substr(name, 1, 4096) AS name, substr(title, 1, 4096) AS title,
      substr(first_user_message, 1, 4096) AS first_user_message, recency_at_ms FROM threads
      WHERE archived = 0 AND thread_source = 'user' AND recency_at_ms >= ? ORDER BY recency_at_ms DESC LIMIT ${CODEX_MAX_ROWS + 1}`,
  ).all(now - SESSION_WINDOW_DAYS * DAY_MS));
  if (rows === 'busy') {
    scan.codexBusy = true;
    return [];
  }
  if (!rows) return [];
  scan.truncated ||= rows.length > CODEX_MAX_ROWS;
  const records = await mapLimited(rows.slice(0, CODEX_MAX_ROWS), READ_CONCURRENCY, async (row): Promise<SessionRecord | null> => {
    if (typeof row.id !== 'string' || !UUID.test(row.id) || typeof row.rollout_path !== 'string' || typeof row.cwd !== 'string' || !row.cwd) return null;
    const path = await resolveTranscriptFile(row.rollout_path, root);
    if (!path) return null;
    const title = titleLine(row.name) || titleLine(row.title) || titleLine(row.first_user_message);
    return { agent: 'codex', id: row.id, path, cwd: row.cwd, title: title || UNTITLED_SESSION, untitled: title ? undefined : true, lastActiveAt: Number(row.recency_at_ms) };
  });
  return records.filter((r): r is SessionRecord => r !== null);
}

const CODEX_BUSY_TTL_MS = 2000;

export class SessionCatalog {
  get truncated() { return this.cached?.truncated ?? false; }
  private cached: { at: number; until: number; list: SessionRecord[]; truncated: boolean } | null = null;
  private loading: Promise<SessionRecord[]> | null = null;
  private readonly now: () => number;

  constructor(private readonly opts: { config: Config; now?: () => number }) {
    this.now = opts.now ?? Date.now;
  }

  /** Claude 和 Codex 的会话合在一起，按最后活动时间倒序；缓存 CATALOG_TTL_MS（Codex 状态库忙时保留旧记录并缩短缓存）。 */
  all(force = false): Promise<SessionRecord[]> {
    if (!force && this.cached && this.now() < this.cached.until) return Promise.resolve(this.cached.list);
    const scan: CatalogScan = { truncated: false };
    const previousCodex = this.cached?.list.filter((r) => r.agent === 'codex') ?? [];
    this.loading ??= Promise.all([
      listClaudeSessions(this.opts.config.paths.claudeProjects, this.now(), scan),
      listCodexSessions(this.opts.config.paths.codexSessions, this.now(), scan),
    ]).then(([claude, codex]) => {
      const mergedCodex = scan.codexBusy ? previousCodex : codex;
      const list = [...claude, ...mergedCodex].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
      const at = this.now();
      this.cached = { at, until: at + (scan.codexBusy ? CODEX_BUSY_TTL_MS : CATALOG_TTL_MS), list, truncated: scan.truncated };
      return list;
    }).finally(() => { this.loading = null; });
    return this.loading;
  }

  /** 发给手机的不透明标识，不含真实会话 ID。 */
  token(r: SessionRecord): string {
    return opaqueIdentity('session', [r.agent, r.id, r.path]);
  }

  async find(token: string): Promise<SessionRecord | null> {
    if (!isIdentity(token)) return null;
    const hit = (await this.all()).find((r) => this.token(r) === token);
    if (hit) return hit;
    // 请求携带无效或过期标识时，短时间内不反复触发全量目录扫描。
    if (this.cached && this.now() - this.cached.at < 5000) return null;
    return (await this.all(true)).find((r) => this.token(r) === token) ?? null;
  }

  async lastMessage(r: SessionRecord): Promise<string> {
    const dir = r.agent === 'claude' ? this.opts.config.paths.claudeProjects : this.opts.config.paths.codexSessions;
    try {
      const root = await realpath(dir);
      const line = (await lastAssistantLine({ path: r.path, root }, FORMATS[r.agent])) ?? '';
      return line.length > LAST_MESSAGE_MAX ? `${line.slice(0, LAST_MESSAGE_MAX)}…` : line;
    } catch {
      return '';
    }
  }

  /** 最近用过的目录：窗格目录算"现在"，会话目录取最近一次活动；只保留还存在的目录。 */
  async recentDirs(paneCwds: string[]): Promise<Array<{ path: string; lastUsedAt: number }>> {
    const used = new Map<string, number>();
    const add = (path: string, at: number) => used.set(path, Math.max(used.get(path) ?? 0, at));
    for (const cwd of paneCwds) if (cwd) add(cwd, this.now());
    for (const r of await this.all()) add(r.cwd, r.lastActiveAt);
    const resolved = new Map<string, number>();
    const ordered = [...used].sort((a, b) => b[1] - a[1]);
    await mapLimited(ordered, READ_CONCURRENCY, async ([path, at]) => {
      if (resolved.size >= RECENT_DIRS_MAX) return;
      const real = await realpath(path).catch(() => null);
      if (!real || !(await stat(real).then((s) => s.isDirectory(), () => false))) return;
      resolved.set(real, Math.max(resolved.get(real) ?? 0, at));
    });
    return [...resolved]
      .map(([path, lastUsedAt]) => ({ path, lastUsedAt }))
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt || basename(a.path).localeCompare(basename(b.path)))
      .slice(0, RECENT_DIRS_MAX);
  }
}
