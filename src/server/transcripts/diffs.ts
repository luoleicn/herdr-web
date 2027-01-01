// agent 编辑文件的记录转成 diff：Claude 的工具结果自带补丁，Codex 有 FileChange 事件和 apply_patch 文本，
// Antigravity 记的是原文和替换文字。只用对话记录里已有的内容，不读磁盘上的文件。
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

/** 整个文件都是新写的内容。 */
export function newFileDiff(path: string, content: string, op: FileDiff['op'] = 'add'): FileDiff {
  const lines = contentLines(content, '+');
  return counted(path, op, lines.length ? [{ oldStart: 0, newStart: 1, lines }] : []);
}

/** Claude 的 Edit / Write / MultiEdit 结果（记录上的 toolUseResult）。不是文件改动时为 null。 */
export function claudeFileDiff(result: unknown): FileDiff | null {
  if (!isObj(result) || typeof result.filePath !== 'string') return null;
  const path = result.filePath;
  if (result.type === 'create' && typeof result.content === 'string') {
    return newFileDiff(path, result.content);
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

/** unified diff 里的各处改动。第一个 @@ 之前的内容不看。 */
export function unifiedHunks(text: string): DiffHunk[] {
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
      out.push(newFileDiff(path, change.content));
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

const CONTEXT_LINES = 3;
/** 逐行比对的上限（两段行数之积），超出时整段先删后加。 */
const COMPARE_CELLS = 250_000;

/** 两段文字逐行比对：没变的行留作上下文。 */
function compareLines(before: string[], after: string[]): string[] {
  const width = after.length + 1;
  if (before.length * after.length > COMPARE_CELLS) return [...before.map((l) => `-${l}`), ...after.map((l) => `+${l}`)];
  // same[i * width + j]：从 before[i]、after[j] 起最多有几行能对上
  const same = new Uint32Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      same[i * width + j] = before[i] === after[j]
        ? same[(i + 1) * width + j + 1]! + 1
        : Math.max(same[(i + 1) * width + j]!, same[i * width + j + 1]!);
    }
  }
  const lines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      lines.push(` ${before[i++]}`);
      j++;
    } else if (same[(i + 1) * width + j]! >= same[i * width + j + 1]!) lines.push(`-${before[i++]}`);
    else lines.push(`+${after[j++]}`);
  }
  return [...lines, ...before.slice(i).map((l) => `-${l}`), ...after.slice(j).map((l) => `+${l}`)];
}

/** 一段原文换成另一段：相同的开头和结尾当上下文，最多各留 3 行。start 是原文所在的行号。 */
function replacementHunk(target: string, replacement: string, start: number | null): DiffHunk | null {
  const before = contentLines(target, '-').map((l) => l.slice(1));
  const after = contentLines(replacement, '+').map((l) => l.slice(1));
  const shared = Math.min(before.length, after.length);
  let head = 0;
  while (head < shared && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < shared - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  if (head + tail === before.length && head + tail === after.length) return null;
  const from = Math.max(0, head - CONTEXT_LINES);
  const at = start === null ? null : start + from;
  return {
    oldStart: at,
    newStart: at,
    lines: [
      ...before.slice(from, head).map((l) => ` ${l}`),
      ...compareLines(before.slice(head, before.length - tail), after.slice(head, after.length - tail)),
      ...before.slice(before.length - tail, before.length - tail + Math.min(tail, CONTEXT_LINES)).map((l) => ` ${l}`),
    ],
  };
}

/** Antigravity 的 edit_file / write_file 和它们成功后的结果文字。其他工具为 null。 */
export function agyFileDiff(name: string, args: Obj, result: string): FileDiff | null {
  const path = args.Path;
  if (typeof path !== 'string' || !path) return null;
  if (name === 'write_file') {
    return typeof args.Content === 'string' ? newFileDiff(path, args.Content, /^Created file\b/m.test(result) ? 'add' : 'edit') : null;
  }
  if (name !== 'edit_file') return null;
  const line = /^Made 1 replacement .* starting at line (\d+)\b/m.exec(result);
  const edits = Array.isArray(args.Edits) ? args.Edits : [args];
  const hunks = edits.flatMap((e): DiffHunk[] => {
    if (!isObj(e) || typeof e.Target !== 'string' || typeof e.Replacement !== 'string') return [];
    const hunk = replacementHunk(e.Target, e.Replacement, line && edits.length === 1 ? Number(line[1]) : null);
    return hunk ? [hunk] : [];
  });
  const diff = counted(path, 'edit', hunks);
  // 同一段文字可能替换了好几处，增删行数以工具自己报的为准
  const total = /\(\+(\d+)\/-(\d+) lines\)\.?\s*$/m.exec(result);
  return total ? { ...diff, added: Number(total[1]), removed: Number(total[2]) } : diff;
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
