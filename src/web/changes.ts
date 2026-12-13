// 「改动」页和对话里 diff 显示用到的小工具。
import { startsTurnText } from '../shared/turn';
import { t } from './locale';
import type { ChatItem, DiffHunk } from '../shared/types';

/** agent 工作目录里的文件显示相对路径，其他的显示原路径。 */
export function displayPath(path: string, cwd: string): string {
  const root = cwd.replace(/\/+$/, '');
  return root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1) || path;
}

/**
 * 这一轮（最后一条提问之后）编辑工具改到的文件数和增删行数，给入口显示。
 * 提问还没加载进来、开头已被裁掉、或尾部已被历史窗口裁掉时不知道完整数目，返回 null。
 */
export function editCounts(
  items: ChatItem[],
  before: number | null,
  trimmed = false,
  tailDropped = false,
): { files: number; added: number; removed: number } | null {
  if (tailDropped) return null;
  const start = items.findLastIndex((i) => i.kind === 'user' && !i.midTurn && (startsTurnText(i.text) || !!i.images?.length || !!i.files?.length));
  if (start < 0 && (before !== null || trimmed)) return null;
  const files = new Set<string>();
  let added = 0;
  let removed = 0;
  for (const item of items.slice(start + 1)) {
    if (item.kind !== 'tool' || !item.diff) continue;
    for (const d of item.diff) {
      files.add(d.to ?? d.path);
      added += d.added;
      removed += d.removed;
    }
  }
  return { files: files.size, added, removed };
}

function mark(a: string, b: string): [[number, number] | null, [number, number] | null] {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  if (p + s === 0) return [null, null];
  const range = (len: number): [number, number] | null => (len - s > p ? [p, len - s] : null);
  return [range(a.length), range(b.length)];
}

/**
 * 一行里真正变了的那一段（不含开头的 +/-）。只给紧挨着、行数相同的删除块和新增块配对，
 * 两行毫无相同部分时不标。
 */
export function lineMarks(lines: string[]): Array<[number, number] | null> {
  const marks: Array<[number, number] | null> = lines.map(() => null);
  let i = 0;
  while (i < lines.length) {
    if (lines[i]![0] !== '-') {
      i++;
      continue;
    }
    let j = i;
    while (j < lines.length && lines[j]![0] === '-') j++;
    let k = j;
    while (k < lines.length && lines[k]![0] === '+') k++;
    if (j - i === k - j) {
      for (let n = 0; n < j - i; n++) {
        const [a, b] = mark(lines[i + n]!.slice(1), lines[j + n]!.slice(1));
        marks[i + n] = a;
        marks[j + n] = b;
      }
    }
    i = Math.max(k, i + 1);
  }
  return marks;
}

const QUOTE_LINES = 12;

/** 「问 agent」放进输入框的引用：哪个文件第几行，加上改动的行（最多 12 行）。 */
export function hunkQuote(file: string, hunk: DiffHunk): string {
  const changed = hunk.lines.filter((l) => l[0] === '+' || l[0] === '-');
  const shown = changed.slice(0, QUOTE_LINES);
  if (changed.length > QUOTE_LINES) shown.push('…');
  const head = hunk.newStart ? t('askAboutLine', { file, line: hunk.newStart }) : t('askAboutFile', { file });
  return `${head}\n\`\`\`diff\n${shown.join('\n')}\n\`\`\`\n`;
}
