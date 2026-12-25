import { codexEmptyInputIndex, codexInputVisible, codexModelMenu } from '../../shared/slash-command.js';

export function codexScreen(screen: string): 'input' | 'model' | 'hooks' | 'hook-detail' | 'other' {
  const lines = screen.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const footer = lines.at(-1);
  if (codexModelMenu(screen)) return 'model';
  if (footer === 'enter details · esc close' && lines.includes('Lifecycle hooks from config and enabled plugins.')) return 'hooks';
  if (footer === 'esc back' && lines.includes('Turn hooks on or off. Your changes are saved automatically.')) return 'hook-detail';
  if (codexInputVisible(screen)) return 'input';
  return 'other';
}

// Ctrl+/ 切换焦点，Ctrl+C 在侧边对话里会停止任务甚至归档。切换绝不发送中断键。
const MAIN_HINT = /(?:^|·\s*)(?:\^\/|ctrl\+\/) for side\b/im;
const SIDE_HINT = /(?:^|·\s*)Side(?: (\d+)\/(\d+))? from main(?: thread)?\s*·\s*(?:main [^·\n]{1,64}·\s*)?(?:\^\/|ctrl\+\/) to (?:cycle|switch)\b/im;
const SIDE_HEADER = /^\s*Side chat\s+×\s*\+/im;

export type CodexSwitchAction = 'open' | 'toggle' | 'cycle';

/** 彩色主题用背景色标出输入框；纯文本画面里只有中间的竖线，没有上下横线。
 * 两侧的提示符可能在不同的行。只取底部连续分栏区，不把上方的表格当成输入框。 */
function composerColumn(tail: string[], inSide: boolean): string[] | null {
  const panel = tail.slice(tail.findLastIndex((line) => !line.includes('│')) + 1);
  if (panel.length < 3) return null;
  const rows = panel.map((line) => line.split('│').map((cell) => cell.trim()));
  const left = rows.map((cells) => cells.at(-2)!);
  const right = rows.map((cells) => cells.at(-1)!);
  const active = inSide ? right : left;
  const other = inSide ? left : right;
  const isPrompt = (cell: string) => /^[›»](?:\s|$)/.test(cell);
  const i = active.findLastIndex(isPrompt);
  if (i < 0) return null;
  const framed = /^─{8,}$/.test(active[i + 1] ?? '');
  const paired = other.some((line, j) => Math.abs(i - j) <= 5 && isPrompt(line));
  if (!framed && !paired && (inSide || !MAIN_HINT.test(active.slice(i + 1).join('\n')))) return null;
  return active.filter(Boolean);
}

/** 线程身份由调用方核对。这里区分首次打开、切换焦点和轮换多个侧边对话。 */
export function codexSwitchAction(screen: string, inSide: boolean): CodexSwitchAction | null {
  if (codexModelMenu(screen)) return null;
  const text = screen.replace(/\x1b\[[0-9;:?]*[@-~]/g, '').trimEnd();
  const tail = text.split(/\r?\n/).slice(-16);
  const split = composerColumn(tail, inSide);
  const column = split ?? tail.map((line) => line.trim()).filter(Boolean);
  const i = codexEmptyInputIndex(column, split !== null);
  if (i < 0) return null;
  const prompt = column[i]!;
  const footer = column.slice(i + 1).join('\n');
  if (inSide) {
    if (!/^[›»](?:\s+Ask a follow-up question)?$/.test(prompt)) return null;
    const hint = SIDE_HINT.exec(footer);
    if (hint) return Number(hint[2]) > 1 ? 'cycle' : 'toggle';
    // 分栏或很窄的窗口里，仍要确认是侧边输入框，不能把旧版的关闭提示当成切换提示。
    const framed = /^─{8,}$/.test(column[i + 1] ?? '');
    const narrow = framed && /(?:← for agents|\? for shortcuts)/.test(footer);
    return (split || narrow || SIDE_HEADER.test(text)) && (framed || prompt.includes('Ask a follow-up question') ||
      (split && /(?:← for agents|\? for shortcuts)/.test(footer))) &&
      !/\bSide(?: \d+\/\d+)? from\b|(?:\^c|ctrl\+c) to /i.test(footer) ? 'toggle' : null;
  }
  if (!/^[›»](?:\s+Ask Codex to do anything)?$/.test(prompt)) return null;
  if (MAIN_HINT.test(footer) || (split && prompt.includes('Ask Codex to do anything'))) return 'toggle';
  if (split) return null;
  // 没有已打开的侧边对话时，只有确认空输入框后才可以输入 /side。
  return codexScreen(text) === 'input' && !/\bSide(?: \d+\/\d+)? from\b/i.test(footer) ? 'open' : null;
}
