import { opendir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { openTranscript, resolveTranscriptFile } from './file.js';

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 读取文件第一行（session_meta 可能很长，最多读 1 MiB）。 */
async function firstLine(path: string, root: string): Promise<string | null> {
  const { file: fh } = await openTranscript({ path, root });
  try {
    const chunk = Buffer.alloc(64 * 1024);
    const parts: Buffer[] = [];
    let total = 0;
    let pos = 0;
    while (total < 1024 * 1024) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, pos);
      if (bytesRead === 0) break;
      const slice = chunk.subarray(0, bytesRead);
      const nl = slice.indexOf(0x0a);
      if (nl >= 0) {
        parts.push(Buffer.from(slice.subarray(0, nl)));
        return Buffer.concat(parts).toString('utf8');
      }
      parts.push(Buffer.from(slice));
      total += bytesRead;
      pos += bytesRead;
    }
    return parts.length ? Buffer.concat(parts).toString('utf8') : null;
  } finally {
    await fh.close();
  }
}

export async function metadata(path: string, root: string): Promise<Obj | null> {
  try {
    const line = await firstLine(path, root);
    const rec = line ? JSON.parse(line) as unknown : null;
    return isObj(rec) && rec.type === 'session_meta' && isObj(rec.payload) ? rec.payload : null;
  } catch {
    return null;
  }
}

let stateWarned = false;

/** 测试用：允许再次打印"读不到 Codex 状态库"的警告。 */
export function resetCodexStateWarning(): void {
  stateWarned = false;
}

/** Codex 的线程状态库（state_<版本>.sqlite）；Codex 升级迁移后可能同时留着旧版本，取版本号最大的。 */
export async function codexStateDb(root: string): Promise<string | null> {
  const home = dirname(root);
  const dir = await opendir(home).catch(() => null);
  if (!dir) return null;
  let count = 0;
  let best: { file: string; version: number } | null = null;
  for await (const { name } of dir) {
    // 超预算时无法确认最高版本，避免误用旧库。
    if (++count > 4096) return null;
    const m = /^state_(\d+)\.sqlite$/.exec(name);
    if (m && (!best || Number(m[1]) > best.version)) best = { file: join(home, name), version: Number(m[1]) };
  }
  return best?.file ?? null;
}

const SQLITE_BUSY_TIMEOUT_MS = 40;

function isSqliteBusy(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { errcode?: unknown }).errcode;
  if (typeof code === 'number' && ((code & 0xff) === 5 || (code & 0xff) === 6)) return true;
  const msg = (err as { message?: unknown }).message;
  return typeof msg === 'string' && /database (?:table )?is locked|database is busy/i.test(msg);
}

/**
 * 在 Codex 状态库的只读快照里执行查询。库不存在或结构不对时返回 null（只警告一次），被写锁占着时返回 'busy'。
 * DatabaseSync 是同步调用，忙等时间保持极短。
 */
export async function stateQuery<T>(root: string, query: (db: import('node:sqlite').DatabaseSync) => T): Promise<T | 'busy' | null> {
  const file = await codexStateDb(root);
  if (!file) return null;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    let inTx = false;
    try {
      // PRAGMA busy_timeout 兼容 Node 22 全系列（构造参数 timeout 需 Node 22.16+）
      db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
      db.exec('BEGIN');
      inTx = true;
      return query(db);
    } finally {
      if (inTx) {
        try { db.exec('ROLLBACK'); } catch { /* 读事务可能已自动结束 */ }
      }
      db.close();
    }
  } catch (err) {
    if (isSqliteBusy(err)) return 'busy';
    if (!stateWarned) {
      stateWarned = true;
      console.warn(`herdr-web: 读不到 Codex 状态库，无法确认 Codex 对话：${(err as Error).message}`);
    }
    return null;
  }
}

/** Codex 0.174 把标题里的线程 ID 显示为前 29 个字符加 "..."；至少要有前四组才算数。 */
const TITLE_THREAD_ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-)([0-9a-f]{0,12})(\.\.\.|…)?$/i;
const TITLE_SPINNER = /^[\s●⠀-⣿]+/u;

function titleThreadId(part: string): string | null {
  const m = TITLE_THREAD_ID.exec(part.replace(TITLE_SPINNER, '').trim());
  if (!m || (!m[3] && m[2]!.length !== 12)) return null;
  return (m[1]! + m[2]!).toLowerCase();
}

/**
 * 终端标题里 thread-id 项显示的线程 ID（完整或截短的前缀）。标题各项以 " | " 分隔；
 * 只认单独成段的 ID，出现两个不同的 ID 时不采用。
 */
export function codexTitleThreadId(title: string | undefined): string | null {
  if (!title || title.length > 1024) return null;
  const ids = new Set(title.split(' | ').map(titleThreadId).filter((id): id is string => id !== null));
  return ids.size === 1 ? [...ids][0]! : null;
}

/** 去掉标题里的线程 ID 段：ID 只留在工作站，不发到手机。 */
export function stripCodexThreadId(title: string): string {
  return title.split(' | ').filter((part) => titleThreadId(part) === null).join(' | ');
}

type Rows = Record<string, unknown>[];
type QueryResult = Rows | 'busy' | null;
const BY_ID = 'SELECT id, cwd, rollout_path, thread_source FROM threads WHERE id >= ? AND id < ? LIMIT 2';
const BY_CWD = "SELECT id, cwd, rollout_path FROM threads WHERE cwd = ? AND archived = 0 AND thread_source = 'user' ORDER BY recency_at_ms DESC LIMIT 20";

// 每个子查询保留独立的 LIMIT，短前缀冲突不会占用其他窗格的候选名额。
// 批次大小同时限制 SQL 长度、绑定参数数量和同步查询占用时间。
const SQL_BATCH_SIZE = 32;

// 只有侧边对话需要回查父线程。旧版状态库没有关联列，仍能正常查主对话。
function attachParents(db: import('node:sqlite').DatabaseSync, rows: Rows): Rows {
  const sides = rows.filter((row) => row.thread_source === 'tui_side_chat' && typeof row.id === 'string');
  if (!sides.length) return rows;
  try {
    const lookup = db.prepare(`SELECT p.id, p.rollout_path FROM threads s
      JOIN threads p ON p.id = s.attached_thread_parent_id AND p.cwd = s.cwd
      WHERE s.id = ? AND p.thread_source = 'user' AND p.archived = 0 LIMIT 2`);
    for (const side of sides) {
      const matches = lookup.all(side.id as string);
      if (matches.length === 1) side.parent = matches[0];
    }
  } catch (err) {
    if (!(err instanceof Error && /no such column/i.test(err.message))) throw err;
  }
  return rows;
}

function queryGroups(db: import('node:sqlite').DatabaseSync, keys: Set<string>, sql: string) {
  const rowsByKey = new Map<string, Rows>();
  const all = [...keys];
  for (let start = 0; start < all.length; start += SQL_BATCH_SIZE) {
    const batch = all.slice(start, start + SQL_BATCH_SIZE);
    const query = batch.map(() => 'SELECT ? AS lookup_key, * FROM (' + sql + ')').join(' UNION ALL ');
    const params = batch.flatMap((key) => sql === BY_ID ? [key, key, key + '~'] : [key, key]);
    for (const key of batch) rowsByKey.set(key, []);
    const rows = db.prepare(query).all(...params);
    if (sql === BY_ID) attachParents(db, rows);
    for (const row of rows) {
      if (typeof row.lookup_key === 'string') rowsByKey.get(row.lookup_key)?.push(row);
    }
  }
  return rowsByKey;
}

/** 一批窗格共用一次只读快照。按前缀和旧窗格目录去重，文件头校验仍由各窗格独立完成。 */
export class CodexBatch {
  private reading?: Promise<{ ids: Map<string, Rows>; dirs: Map<string, Rows> } | null | 'busy'>;
  private root?: string;

  constructor(private readonly prefixes: Set<string>, private readonly directories: Set<string>) {}

  async query(root: string, kind: 'ids' | 'dirs', key: string): Promise<QueryResult> {
    this.root ??= root;
    // 目录在刷新期间被替换、或单个窗格刚好在批次中途过期，不能使用另一份快照。
    if (root !== this.root || !(kind === 'ids' ? this.prefixes : this.directories).has(key)) {
      return singleQuery(root, kind, key);
    }
    this.reading ??= stateQuery(root, (db) => {
      const ids = queryGroups(db, this.prefixes, BY_ID);
      let dirs = new Map<string, Rows>();
      try {
        dirs = queryGroups(db, this.directories, BY_CWD);
      } catch (err) {
        // 旧库缺少屏幕匹配需要的列时，仍能验证带标题 ID 的会话。
        if (!(err instanceof Error && /no such column/i.test(err.message))) throw err;
      }
      return { ids, dirs };
    });
    const result = await this.reading;
    if (result === 'busy' || !result) return result;
    return result[kind].get(key) ?? null;
  }
}

function singleQuery(root: string, kind: 'ids' | 'dirs', key: string): Promise<QueryResult> {
  return stateQuery(root, (db) => kind === 'ids' ? attachParents(db, db.prepare(BY_ID).all(key, key + '~')) : db.prepare(BY_CWD).all(key));
}

export function screenCandidates(root: string, cwd: string, batch?: CodexBatch) {
  return batch ? batch.query(root, 'dirs', cwd) : singleQuery(root, 'dirs', cwd);
}

export type CodexThreadMatch =
  | { status: 'found'; path: string; id: string; sideParentPath?: string }
  | { status: 'review' }
  | { status: 'pending' }
  | { status: 'ambiguous' }
  | { status: 'busy' };

/**
 * 标题前缀必须唯一。侧边对话只读它自己的文件，父线程只用于确认归属和避免重复恢复。
 * 审批线程只报告状态，不返回记录路径、ID 或正文。
 */
export async function findCodexThread(prefix: string, cwd: string, root: string, batch?: CodexBatch): Promise<CodexThreadMatch> {
  const id = prefix.toLowerCase();
  const rows = await (batch ? batch.query(root, 'ids', id) : singleQuery(root, 'ids', id));
  if (rows === 'busy') return { status: 'busy' };
  if (rows === null || rows.length > 1) return { status: 'ambiguous' };
  const [row] = rows;
  if (!row) return { status: 'pending' };
  if (row.thread_source === 'guardian_review') return { status: 'review' };
  const side = row.thread_source === 'tui_side_chat';
  if (typeof row.id !== 'string' || typeof row.rollout_path !== 'string' || row.cwd !== cwd || (!side && row.thread_source !== 'user')) {
    return { status: 'ambiguous' };
  }
  const path = await resolveTranscriptFile(row.rollout_path, root);
  const meta = path && await metadata(path, root);
  if (!path || !meta || meta.id !== row.id || meta.cwd !== cwd) return { status: 'ambiguous' };
  if (!side) return { status: 'found', path, id: row.id };
  const parent = row.parent;
  if (meta.thread_source !== 'tui_side_chat' || !isObj(parent) || typeof parent.rollout_path !== 'string' ||
      typeof parent.id !== 'string' || parent.id === row.id) return { status: 'ambiguous' };
  const sideParentPath = await resolveTranscriptFile(parent.rollout_path, root);
  const parentMeta = sideParentPath && await metadata(sideParentPath, root);
  if (!sideParentPath || !parentMeta || parentMeta.id !== parent.id || parentMeta.cwd !== cwd) return { status: 'ambiguous' };
  return { status: 'found', path, id: row.id, sideParentPath };
}
