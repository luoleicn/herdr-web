import type { CodexQuestion } from '../../shared/types.js';
import { opaqueIdentity } from '../identity.js';

const QUEUE = /^[•●]\s+Queued follow-up inputs$/i;
const OPTION = /^([›»❯>])?\s*([1-9])\.\s+(.+)$/;
const OTHER = /^Other(?: \(write an answer\))?$/i;
const MAX_LINES = 80;

// 只检查当前窗格底部的 Codex 提问区。正在生成的回复、用时和另一栏不能参与操作校验。
function questionArea(screen: string, side: boolean): string[] | null {
  const tail = screen.trimEnd().slice(-48 * 1024).split(/\r?\n/).slice(-MAX_LINES)
    .map((line) => line.replace(/\x1b\[[0-9;:?]*[@-~]/g, '').trim());
  const split = tail.slice(-6).filter((line) => line.includes('│')).length >= 3;
  const lines = split ? tail.map((line) => {
    const parts = line.split('│');
    return parts.length < 2 ? '' : parts[side ? parts.length - 1 : parts.length - 2]!.trim();
  }) : tail;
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
  const open = rows.findIndex((line) => /^(?:shift\s*\+\s*|⇧\s*)(?:←|left)\s+to answer$/i.test(line));
  if (open > 0 && rows.slice(open + 1).some((line) => /^[›»](?:\s|$)/.test(line))) {
    const count = /^\?\s+([1-9]\d{0,2}) questions?$/i.exec(rows[open - 1]!);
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
