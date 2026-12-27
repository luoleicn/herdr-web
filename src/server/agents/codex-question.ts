import type { CodexQuestion } from '../../shared/types.js';
import { opaqueIdentity } from '../identity.js';
import { codexSwitchAction } from './codex-screen.js';

const QUEUE = /^(?:[•●·]\s*)?Queued follow-up inputs$/i;
const OPTION = /^([›»❯>])?\s*([1-9])\.\s+(.+)$/;
const OTHER = /^Other(?: \(write an answer\))?$/i;
const MAX_LINES = 80;

// 只检查当前窗格底部的 Codex 提问区。正在生成的回复、用时和另一栏不能参与操作校验。
function questionArea(screen: string, side: boolean): string[] | null {
  const tail = screen.trimEnd().slice(-48 * 1024).split(/\r?\n/).slice(-MAX_LINES)
    .map((line) => line.replace(/\x1b\[[0-9;:?]*[@-~]/g, ''));
  // 另一栏的输出可能包含表格。按底部的分隔位置切分，不能取最后两个单元格。
  const separators = tail.slice(-6).map((line) => line.indexOf('│')).filter((i) => i >= 0);
  const split = separators.length >= 3;
  const divider = Math.max(...separators);
  const lines = tail.map((line) => {
    if (!split) return line.trim();
    let at = line.indexOf('│');
    if (at < 0) return '';
    if (at < divider && line.includes('│', at + 1)) {
      // 中文字符通常占两格，只有存在多条竖线时才需要按显示宽度定位。
      for (let i = 0, column = 0; i < line.length && column <= divider; i++, column++) {
        if (line[i] === '│' && column === divider) at = i;
        if (/[\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff01-\uff60]/.test(line[i]!)) column++;
      }
    }
    return (side ? line.slice(at + 1) : line.slice(0, at)).trim();
  });
  const header = lines.findLastIndex((line) => QUEUE.test(line));
  if (header < 0) return null;
  return lines.slice(header + 1);
}

function wrap(lines: string[]): string {
  return lines.join('\n').trim();
}

function pin(data: Omit<CodexQuestion, 'id'>): CodexQuestion {
  return { ...data, id: opaqueIdentity('codex-question', [data]) };
}

export function readCodexQuestion(screen: string, side = false): CodexQuestion | null {
  if (!/Queued follow-up inputs/i.test(screen)) return null;
  const area = questionArea(screen, side);
  if (!area) return null;
  const rows = area.filter(Boolean);
  const prompt = rows.findLastIndex((line) => /^[›»](?:\s|$)/.test(line));
  if (prompt > 0) {
    const hints = rows.slice(Math.max(0, prompt - 6), prompt).filter((s) => !/^[─━═]+$/.test(s)).join('\n');
    const count = /^\?\s*([1-9]\d{0,2})\s+questions?\s+(?:shift\s*\+\s*|⇧\s*)(?:←|left)\s+to\s+answer$/im.exec(hints);
    if (count) return pin({ current: 0, total: Number(count[1]), title: '', options: [] });
  }

  // 标题可以不带问号，快捷键也可能折到第二行。不能把历史回复里的编号列表当成审批。
  const footerAt = area.findLastIndex((line) => /^enter\s+submit\b/i.test(line));
  if (footerAt < 0) return null;
  const footer = area.slice(footerAt).filter(Boolean).join(' ').toLowerCase()
    .replace(/(?:shift\s*\+\s*|⇧\s*)(←|left)/g, 'shift+left')
    .replace(/(?:shift\s*\+\s*|⇧\s*)(→|right)/g, 'shift+right');
  if (!/shift\+right\s+(?:main prompt|prev question)/.test(footer) || /[›»❯]/.test(footer)) return null;

  const body = area.slice(0, footerAt);
  while (body.length && !body.at(-1)) body.pop();
  // 选项上方空一行，追问区与排队的普通消息之间空两行。
  const gap = body.lastIndexOf('');
  if (gap < 1) return null;
  const answer = body.slice(gap + 1);
  let start = 0;
  for (let j = gap - 1; j >= 1; j--) {
    if (!body[j] && !body[j - 1]) { start = j + 1; break; }
  }
  const question = body.slice(start, gap).filter(Boolean);
  const progress = /^(\d{1,3}) of (\d{1,3})$/.exec(question[0] ?? '');
  const current = progress ? Number(progress[1]) : 1;
  const total = progress ? Number(progress[2]) : 1;
  if (progress) question.shift();
  if (!current || current > total || !question.length || !answer.length) return null;
  if ((current > 1) !== footer.includes('prev question') ||
      (current < total) !== footer.includes('next question')) return null;
  const data: Omit<CodexQuestion, 'id'> = { current, total, title: wrap(question), options: [] };
  if (/(?:\^\]|ctrl\+\])\s+skip/.test(footer)) data.canSkip = true;
  for (const line of answer) {
    const m = OPTION.exec(line);
    if (!m) {
      const previous = data.options.at(-1);
      if (previous) previous.label += '\n' + line;
      continue;
    }
    if (Number(m[2]) !== data.options.length + 1) return null;
    if (m[1]) {
      if (data.focused) return null;
      data.focused = m[2];
    }
    data.options.push({ key: m[2]!, label: m[3]! });
  }
  if (data.options.length) {
    // Codex 总会在列表末尾添加自由回答项；在此项编辑时占位文字会被草稿替换。
    const last = data.options.pop()!;
    if (!data.focused || !data.options.length || (!OTHER.test(last.label) && last.key !== data.focused)) return null;
    data.otherKey = last.key;
    if (data.focused === last.key) data.draft = OTHER.test(last.label) ? '' : last.label;
  } else {
    if (answer.some((s) => /^[›»❯]/.test(s))) return null;
    data.draft = answer[0] === 'Type your answer' ? '' : wrap(answer);
  }
  return pin(data);
}

/** 等待确认时若只剩空输入框，允许用户显式尝试展开追问。此凭据不能提交答案。 */
export function questionShortcutId(screen: string, side: boolean): string | undefined {
  const action = codexSwitchAction(screen.slice(-48 * 1024), side);
  return action ? opaqueIdentity('codex-question-shortcut', [side, action]) : undefined;
}
