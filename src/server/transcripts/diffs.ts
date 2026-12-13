// agent 编辑文件的记录转成 diff：Claude 的工具结果自带补丁，Codex 有 FileChange 事件和 apply_patch 文本。
// 只用对话记录里已有的内容，不读磁盘上的文件。
import type { DiffHunk, FileDiff } from '../../shared/types.js';

type Obj = Record<string, unknown>;

const LINE_CHARS = 500;
/** 对话里每个编辑步骤最多带的 diff 字符数和文件数；完整的在「改动」页看。 */
export const INLINE_DIFF_CHARS = 6000;
export const MAX_INLINE_DIFF_FILES = 64;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function shorten(line: string): string {
  return line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS)}…` : line;
}

/** diff 行只保留 ' '、'+'、'-' 开头的；「\ No newline at end of file」这类说明行去掉。 */
function diffLines(lines: unknown[]): string[] {
  return lines.filter((l): l is string => typeof l === 'string' && /^[ +-]/.test(l)).map(shorten);
}

function contentLines(content: string, mark: '+' | '-'): string[] {
  const lines = content.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.map((l) => shorten(mark + l));
}

function counted(path: string, op: FileDiff['op'], hunks: DiffHunk[], to?: string): FileDiff {
  let added = 0;
  let removed = 0;
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l[0] === '+') added++;
      else if (l[0] === '-') removed++;
    }
  }
  return { path, op, ...(to ? { to } : {}), added, removed, hunks };
}

/** Claude 的 Edit / Write / MultiEdit 结果（记录上的 toolUseResult）。不是文件改动时为 null。 */
export function claudeFileDiff(result: unknown): FileDiff | null {
  if (!isObj(result) || typeof result.filePath !== 'string') return null;
  const path = result.filePath;
  if (result.type === 'create' && typeof result.content === 'string') {
    return counted(path, 'add', [{ oldStart: 0, newStart: 1, lines: contentLines(result.content, '+') }]);
  }
  if (!Array.isArray(result.structuredPatch)) return null;
  const hunks = result.structuredPatch.flatMap((h): DiffHunk[] => {
    if (!isObj(h) || !Array.isArray(h.lines)) return [];
    const lines = diffLines(h.lines);
    return lines.length ? [{ oldStart: typeof h.oldStart === 'number' ? h.oldStart : null, newStart: typeof h.newStart === 'number' ? h.newStart : null, lines }] : [];
  });
  return hunks.length ? counted(path, 'edit', hunks) : null;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function unifiedHunks(text: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  for (const line of text.split('\n')) {
    const m = HUNK_HEADER.exec(line);
    if (m) {
      current = { oldStart: Number(m[1]), newStart: Number(m[2]), lines: [] };
      hunks.push(current);
    } else if (current && /^[ +-]/.test(line)) {
      current.lines.push(shorten(line));
    }
  }
  return hunks.filter((h) => h.lines.length > 0);
}

/** Codex 的 FileChange 事件（event_msg / item_completed 里的 item）。 */
export function codexFileChanges(item: unknown): FileDiff[] {
  if (!isObj(item) || item.type !== 'FileChange' || item.status !== 'completed' || !isObj(item.changes)) return [];
  const out: FileDiff[] = [];
  for (const [path, change] of Object.entries(item.changes)) {
    if (!isObj(change)) continue;
    if (change.type === 'add' && typeof change.content === 'string') {
      out.push(counted(path, 'add', [{ oldStart: 0, newStart: 1, lines: contentLines(change.content, '+') }]));
    } else if (change.type === 'delete') {
      const lines = typeof change.content === 'string' ? contentLines(change.content, '-') : [];
      out.push(counted(path, 'delete', lines.length ? [{ oldStart: 1, newStart: 0, lines }] : []));
    } else if (change.type === 'update' && typeof change.unified_diff === 'string') {
      const to = typeof change.move_path === 'string' && change.move_path ? change.move_path : undefined;
      out.push(counted(path, to ? 'move' : 'edit', unifiedHunks(change.unified_diff), to));
    }
  }
  return out;
}

const FILE_HEADER = /^\*\*\* (Add|Update|Delete) File: (.+)$/;
const MOVE_TO = /^\*\*\* Move to: (.+)$/;

/** apply_patch 的补丁文本（*** Begin Patch … *** End Patch）。这种格式不带行号。 */
export function applyPatchDiffs(patch: string): FileDiff[] {
  const files: Array<{ path: string; op: FileDiff['op']; to?: string; hunks: DiffHunk[] }> = [];
  let file: (typeof files)[number] | null = null;
  let hunk: DiffHunk | null = null;
  for (const line of patch.split('\n')) {
    const header = FILE_HEADER.exec(line);
    if (header) {
      const op = header[1] === 'Add' ? 'add' : header[1] === 'Delete' ? 'delete' : 'edit';
      file = { path: header[2]!.trim(), op, hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;
    const move = MOVE_TO.exec(line);
    if (move) {
      file.op = 'move';
      file.to = move[1]!.trim();
    } else if (line.startsWith('@@')) {
      hunk = { oldStart: null, newStart: null, lines: [] };
      file.hunks.push(hunk);
    } else if (line.trim() === '*** End Patch') {
      file = null;
      hunk = null;
    } else if (line.startsWith('***')) {
      hunk = null;
    } else if (/^[ +-]/.test(line) && file.op !== 'delete') {
      if (!hunk) {
        hunk = { oldStart: null, newStart: null, lines: [] };
        file.hunks.push(hunk);
      }
      hunk.lines.push(shorten(line));
    }
  }
  return files.map((f) => counted(f.path, f.op, f.hunks.filter((h) => h.lines.length > 0), f.to));
}

/** 按字符数（以及可选的文件数）限制 diff 大小：超出的行不给，增删行数照旧，没给全的文件标 cut。 */
export function clipDiffs(diffs: FileDiff[], maxChars: number, maxFiles?: number): FileDiff[] {
  const dropped = maxFiles !== undefined && diffs.length > maxFiles;
  const kept = dropped ? diffs.slice(0, maxFiles) : diffs;
  let left = maxChars;
  const clipped = kept.map((d) => {
    if (left <= 0) return d.hunks.length ? { ...d, hunks: [], cut: true as const } : d;
    let cut = false;
    const hunks: DiffHunk[] = [];
    for (const h of d.hunks) {
      if (left <= 0) {
        cut = true;
        break;
      }
      const lines: string[] = [];
      for (const l of h.lines) {
        if (left - l.length - 1 < 0) {
          cut = true;
          break;
        }
        left -= l.length + 1;
        lines.push(l);
      }
      if (lines.length) hunks.push({ ...h, lines });
      if (cut) {
        left = 0;
        break;
      }
    }
    return cut ? { ...d, hunks, cut: true as const } : d;
  });
  if (dropped && clipped.length > 0) {
    const last = clipped[clipped.length - 1]!;
    clipped[clipped.length - 1] = { ...last, cut: true };
  }
  return clipped;
}
