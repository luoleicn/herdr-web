// 从终端画面文字里识别 agent 的确认/提问对话框。
import { DEFAULT_DIALOG_TITLE } from '../shared/generated-copy.js';
import type { Dialog, DialogOption } from '../shared/types.js';

const OPTION_RE = /^(?:[❯›>]\s*)?(\d)\.\s+(.+?)\s*$/;
const BOX_EDGES = /^[\s│┃|╭╮╰╯─━]+|[\s│┃|╭╮╰╯─━]+$/g;
const KEY_HINT = /\s*\((?:esc|enter|tab|shift\+tab|ctrl\+\w+|[a-z])\)$/i;
const MAX_GAP = 6;
const MAX_DETAIL_LINES = 6;
export const DEFAULT_TITLE = DEFAULT_DIALOG_TITLE;

function normalize(line: string): string {
  return line.replace(/\r$/, '').replace(BOX_EDGES, '');
}

function matchOption(line: string): { num: number; text: string } | null {
  const m = OPTION_RE.exec(line);
  return m ? { num: Number(m[1]), text: m[2]! } : null;
}

function classify(label: string): Pick<DialogOption, 'role' | 'labelZh'> {
  if (/^Yes, (and don't ask again|allow all|and always)/i.test(label)) {
    return { role: 'allow_session', labelZh: '本会话都允许' };
  }
  if (/^Yes\b/i.test(label)) return { role: 'allow', labelZh: '允许' };
  if (/^No\b/i.test(label)) return { role: 'deny', labelZh: '拒绝' };
  return { role: 'other', labelZh: null };
}

function cleanDetail(lines: string[]): string {
  return lines
    .map((l) => l.replace(/^\$\s+/, '').trim())
    .filter((l) => l.length > 0)
    .join('\n');
}

export function parseDialog(screen: string): Dialog | null {
  const lines = screen.split('\n').map(normalize);

  let last = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (matchOption(lines[i]!)) {
      last = i;
      break;
    }
  }
  if (last < 0) return null;

  // 自下而上按编号连续地找回 1..n，选项之间的非空行视为上一个选项的续行。
  const found: Array<{ num: number; index: number; text: string }> = [];
  const first = matchOption(lines[last]!)!;
  found.push({ num: first.num, index: last, text: first.text });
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
    found.unshift({ num: k, index: hit, text: [m.text, ...cont].join(' ') });
    cursor = hit;
  }
  if (found.length < 2) return null;

  const options: DialogOption[] = found.map((f) => {
    const label = f.text.replace(KEY_HINT, '').trim();
    return { key: String(f.num), label, ...classify(label) };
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
  if (titleIndex < 0) return { title: DEFAULT_TITLE, detail: '', options };

  const between = cleanDetail(lines.slice(titleIndex + 1, optStart));
  if (between) return { title: lines[titleIndex]!.trim(), detail: between, options };

  const above: string[] = [];
  for (let j = titleIndex - 1; j >= 0 && above.length < MAX_DETAIL_LINES; j--) {
    const t = lines[j]!.trim();
    if (!t) {
      if (above.length > 0) break;
      continue;
    }
    above.unshift(t);
  }
  return { title: lines[titleIndex]!.trim(), detail: cleanDetail(above), options };
}
