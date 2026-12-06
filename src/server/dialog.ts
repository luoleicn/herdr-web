// 从终端画面文字里识别 agent 的确认/提问对话框。
import { DEFAULT_DIALOG_TITLE } from '../shared/generated-copy.js';
import type { Dialog, DialogOption } from '../shared/types.js';

const OPTION_RE = /^([❯›>]\s*)?(\d)\.\s+(.+?)\s*$/;
const BOX_EDGES = /^[\s│┃|╭╮╰╯─━]+|[\s│┃|╭╮╰╯─━]+$/g;
const KEY_HINT = /\s*\((?:esc|enter|tab|shift\+tab|ctrl\+\w+|[a-z])\)$/i;
const MAX_GAP = 6;
const MAX_DETAIL_LINES = 6;
// Claude 带预览的单选题（Claude Code 2.1）：选项在左、预览框在右，数字键只移动光标，回车才选中。
// 按键提示在画面最底部；只看最后几行，对话里提到同样的文字不算。
const PREVIEW_HINT = /\bn to add notes\b/;
const HINT_LINES = 3;
const PREVIEW_COLUMN = /\s{2,}[│┌└├].*$/;
export const DEFAULT_TITLE = DEFAULT_DIALOG_TITLE;

function normalize(line: string): string {
  return line.replace(/\r$/, '').replace(BOX_EDGES, '');
}

function matchOption(line: string): { num: number; text: string; focused: boolean } | null {
  const m = OPTION_RE.exec(line);
  return m ? { num: Number(m[2]), text: m[3]!, focused: m[1] !== undefined } : null;
}

function classify(label: string): Pick<DialogOption, 'role' | 'labelZh'> {
  if (/^Yes, (and don't ask again|allow all|and always)/i.test(label)) {
    return { role: 'allow_session', labelZh: '本会话都允许' };
  }
  if (/^Yes\b/i.test(label)) return { role: 'allow', labelZh: '允许' };
  if (/^No\b/i.test(label)) return { role: 'deny', labelZh: '拒绝' };
  if (/^Type something\.?$/i.test(label)) return { role: 'input', labelZh: '自己输入回答' };
  return { role: 'other', labelZh: null };
}

function cleanDetail(lines: string[]): string {
  return lines
    .map((l) => l.replace(/^\$\s+/, '').trim())
    .filter((l) => l.length > 0)
    .join('\n');
}

export interface ScreenDialog {
  dialog: Dialog;
  /** 光标所在的选项（没有光标标记时为 null）。 */
  focused: string | null;
  /** 数字键只把光标移到那一项，还要按回车才选中。 */
  digitOnlyFocuses: boolean;
}

export function parseDialog(screen: string): Dialog | null {
  return readDialog(screen)?.dialog ?? null;
}

export function readDialog(screen: string): ScreenDialog | null {
  const rows = screen.split('\n');
  const digitOnlyFocuses = rows.filter((l) => l.trim()).slice(-HINT_LINES).some((l) => PREVIEW_HINT.test(l));
  // 去掉右侧的预览框：框里的编号列表不是选项，也不能拼进选项文字
  const lines = (digitOnlyFocuses ? rows.map((l) => l.replace(PREVIEW_COLUMN, '')) : rows).map(normalize);

  let last = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (matchOption(lines[i]!)) {
      last = i;
      break;
    }
  }
  if (last < 0) return null;

  // 自下而上按编号连续地找回 1..n，选项之间的非空行视为上一个选项的续行。
  const found: Array<{ num: number; index: number; text: string; focused: boolean }> = [];
  const first = matchOption(lines[last]!)!;
  found.push({ num: first.num, index: last, text: first.text, focused: first.focused });
  let cursor = last;
  for (let k = first.num - 1; k >= 1; k--) {
    let hit = -1;
    for (let j = cursor - 1; j >= Math.max(0, cursor - MAX_GAP); j--) {
      const m = matchOption(lines[j]!);
      if (m && m.num === k) {
        hit = j;
        break;
      }
    }
    if (hit < 0) return null;
    const cont = lines
      .slice(hit + 1, cursor)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !matchOption(l));
    const m = matchOption(lines[hit]!)!;
    found.unshift({ num: k, index: hit, text: [m.text, ...cont].join(' '), focused: m.focused });
    cursor = hit;
  }
  if (found.length < 2) return null;

  const options: DialogOption[] = found.map((f) => {
    const label = f.text.replace(KEY_HINT, '').trim();
    return { key: String(f.num), label, ...classify(label) };
  });

  const result = (dialog: Dialog): ScreenDialog => ({
    dialog,
    focused: found.find((f) => f.focused)?.num.toString() ?? null,
    digitOnlyFocuses,
  });
  const optStart = found[0]!.index;
  let titleIndex = -1;
  for (let j = optStart - 1; j >= Math.max(0, optStart - 8); j--) {
    const t = lines[j]!.trim();
    if (t.endsWith('?') || t.endsWith('？')) {
      titleIndex = j;
      break;
    }
  }
  if (titleIndex < 0) return result({ title: DEFAULT_TITLE, detail: '', options });

  const between = cleanDetail(lines.slice(titleIndex + 1, optStart));
  if (between) return result({ title: lines[titleIndex]!.trim(), detail: between, options });

  const above: string[] = [];
  for (let j = titleIndex - 1; j >= 0 && above.length < MAX_DETAIL_LINES; j--) {
    const t = lines[j]!.trim();
    if (!t) {
      if (above.length > 0) break;
      continue;
    }
    above.unshift(t);
  }
  return result({ title: lines[titleIndex]!.trim(), detail: cleanDetail(above), options });
}
