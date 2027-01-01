// 从终端画面文字里识别 agent 的确认/提问对话框。
import { mainScreen } from './agents/claude-side.js';
import { opaqueIdentity } from './identity.js';
import { DEFAULT_DIALOG_TITLE } from '../shared/generated-copy.js';
import type { Dialog, DialogOption } from '../shared/types.js';

const OPTION_RE = /^([❯›>]\s*)?([1-9])\.\s+(.+?)\s*$/;
const BOX_EDGES = /^[\s│┃|╭╮╰╯─━]+|[\s│┃|╭╮╰╯─━]+$/g;
const KEY_HINT = /\s*\((?:esc|enter|tab|shift\+tab|ctrl\+\w+|[a-z])\)$/i;
const MAX_GAP = 6;
const MAX_FORM_ROWS = 128;
const MAX_DETAIL_LINES = 6;
// Claude 带预览的单选题（Claude Code 2.1）：选项在左、预览框在右，数字键只移动光标，回车才选中。
// 按键提示在画面最底部；只看最后几行，对话里提到同样的文字不算。
const PREVIEW_HINT = /\bn to add notes\b/;
const HINT_LINES = 3;
const PREVIEW_COLUMN = /\s{2,}[│┌└├].*$/;
// Claude 多选题（Claude Code 2.1）：选项前有勾选框 [ ] / [✔]，最后一个选项下面是不带编号的 Submit 行
const CHECKBOX = /^\[(.)\]\s+/u;
const SUBMIT_ROW = /^(?:❯\s*)?Submit$/;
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
    // 只有原文写明是本会话时才这么说；「don't ask again for …」会存成长期规则
    return { role: 'allow_session', labelZh: /\bsession\b/i.test(label) ? '本会话都允许' : '允许，以后不再问' };
  }
  if (/^Yes\b/i.test(label)) return { role: 'allow', labelZh: '允许' };
  if (/^No\b/i.test(label)) return { role: 'deny', labelZh: '拒绝' };
  if (/^Type something\.?$/i.test(label)) return { role: 'input', labelZh: '自己输入回答' };
  return { role: 'other', labelZh: null };
}

function cleanDetail(lines: string[]): string {
  return lines
    // 多选题标题栏里的 ☒ 只表示「这一题已经勾了」：统一成 ☐，勾选前后仍算同一道题
    .map((l) => l.replace(/^\$\s+/, '').replace(/☒/g, '☐').trim())
    .filter((l) => l.length > 0)
    .join('\n');
}

export interface ScreenDialog {
  dialog: Dialog;
  /** 光标所在的选项（没有光标标记时为 null）。 */
  focused: string | null;
  /** 数字键只把光标移到那一项，还要按回车才选中。 */
  digitOnlyFocuses: boolean;
  /** 多选题的光标停在 Submit 行上。 */
  submitFocused: boolean;
  /** 仅供网关核对输入和复核页，不进入手机卡片。 */
  inputRows?: string[];
  reviewQuestions?: string[];
  reviewId?: string;
}

// 忽略光标和终端重绘版本。勾选状态会改变提交内容，也必须和手机看到的一致。
export function dialogId({ dialog, digitOnlyFocuses, reviewId }: ScreenDialog): string {
  return opaqueIdentity('dialog', [
    dialog.title, dialog.detail, !!dialog.multiSelect, digitOnlyFocuses,
    dialog.options.map((o) => [o.key, o.label, o.role, o.checked]),
    ...(reviewId ? [reviewId] : []),
  ]);
}

export function parseDialog(screen: string): Dialog | null {
  return readDialog(screen)?.dialog ?? null;
}

// 对输入行保留用户写的快捷键样式后缀和标点。只去掉确定属于框架的部分。
function answerRows(rows: string[], start: number, end: number, multi: boolean): string[] {
  if (end - start > MAX_FORM_ROWS) return [];
  const result: string[] = [];
  for (let i = start; i < end; i++) {
    let part = rows[i]!.trim();
    if (i > start && /^(?:Enter to select\s+·.*Esc to cancel|Press enter to confirm.*|Esc to cancel|Enter to (?:confirm|submit).*)$/i.test(part)) break;
    if (i > start && (!part || /^[╭╮╰╯─━]+$/.test(part) || (multi && SUBMIT_ROW.test(part)))) continue;
    const border = /^([│┃|])\s*(.*?)\s*\1$/u.exec(part);
    if (border) part = border[2]!;
    if (i === start) {
      const first = matchOption(part);
      if (!first) return [];
      part = multi ? first.text.replace(CHECKBOX, '') : first.text;
    }
    if (part) result.push(part);
  }
  return result;
}

/** 只容许在终端行边界插入或省略空白，不接受仅前缀相同的输入。 */
export function matchesAnswer(screen: ScreenDialog, text: string): boolean {
  const parts = screen.inputRows;
  let rest = text.trim();
  if (!parts?.length || !rest) return false;
  for (const part of parts) {
    if (!rest.startsWith(part)) return false;
    rest = rest.slice(part.length).trimStart();
  }
  return !rest;
}

// 复核页单独识别标题、问题和答案分隔符。普通确认框仍只向上看 8 行。
function reviewContext(lines: string[], end: number) {
  const review = lines.slice(Math.max(0, end - MAX_FORM_ROWS), end);
  const heading = review.findLastIndex((line) => /^Review your answers$/i.test(line));
  if (heading < 0) return undefined;
  const questions: string[] = [];
  let question: string[] | null = null;
  for (const line of review.slice(heading + 1)) {
    if (/^[●•]\s+/.test(line)) question = [line.slice(1).trim()];
    else if (question && /^→/.test(line)) {
      questions.push(question.join(' '));
      question = null;
    } else if (question && line) question.push(line);
  }
  return { reviewQuestions: questions, reviewId: opaqueIdentity('review', review.slice(heading)) };
}

export function readDialog(text: string, inputKey?: string): ScreenDialog | null {
  const screen = mainScreen(text);
  const rows = screen.split('\n');
  const digitOnlyFocuses = rows.filter((l) => l.trim()).slice(-HINT_LINES).some((l) => PREVIEW_HINT.test(l));
  // 去掉右侧的预览框：框里的编号列表不是选项，也不能拼进选项文字
  const visible = digitOnlyFocuses ? rows.map((l) => l.replace(PREVIEW_COLUMN, '')) : rows;
  const lines = visible.map(normalize);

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
  let submitFocused = false;
  for (let k = first.num - 1; k >= 1; k--) {
    let hit = -1;
    const gap = String(k) === inputKey ? MAX_FORM_ROWS : MAX_GAP;
    for (let j = cursor - 1; j >= Math.max(0, cursor - gap); j--) {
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
    // 多选题的 Submit 行不是选项说明
    const rows = CHECKBOX.test(m.text) ? cont.filter((l) => !SUBMIT_ROW.test(l)) : cont;
    if (rows.length < cont.length) submitFocused ||= cont.some((l) => SUBMIT_ROW.test(l) && l.startsWith('❯'));
    found.unshift({ num: k, index: hit, text: [m.text, ...rows].join(' '), focused: m.focused });
    cursor = hit;
  }
  if (found.length < 2) return null;

  const options: DialogOption[] = found.map((f) => {
    const box = CHECKBOX.exec(f.text);
    const label = f.text.slice(box?.[0].length ?? 0).replace(KEY_HINT, '').trim();
    return { key: String(f.num), label, ...classify(label), ...(box ? { checked: box[1] !== ' ' } : {}) };
  });
  const multiSelect = options.filter((o) => o.checked !== undefined).length >= 2;
  if (multiSelect && !submitFocused) {
    const afterGap = String(first.num) === inputKey ? MAX_FORM_ROWS : MAX_GAP;
    for (let j = last + 1; j <= Math.min(lines.length - 1, last + afterGap); j++) {
      const line = lines[j]!.trim();
      if (SUBMIT_ROW.test(line)) {
        submitFocused = line.startsWith('❯');
        break;
      }
    }
  }

  const optStart = found[0]!.index;
  const inputAt = inputKey ? found.findIndex((o) => String(o.num) === inputKey) : -1;
  const inputRows = inputAt < 0 ? undefined : answerRows(visible, found[inputAt]!.index, found[inputAt + 1]?.index ?? visible.length, multiSelect);
  const review = options.some((o) => /^Submit answers$/i.test(o.label)) ? reviewContext(lines, optStart) : undefined;
  const result = (dialog: Dialog): ScreenDialog => ({
    dialog: multiSelect ? { ...dialog, multiSelect: true } : dialog,
    focused: found.find((f) => f.focused)?.num.toString() ?? null,
    digitOnlyFocuses,
    submitFocused: multiSelect && submitFocused,
    ...(inputRows ? { inputRows } : {}),
    ...review,
  });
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
