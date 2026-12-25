export function slashCommand(text: string): string | null {
  const input = text.trim();
  if (input === '/') return input;
  return /^(\/[a-z][\w.:-]*)(?:[ \t][^\r\n]*)?$/i.exec(input)?.[1] ?? null;
}

const plainLine = (line: string) => line.replace(/\x1b\[[0-9;:?]*[@-~]/g, '').trim();

const RULE = /^[─━═]{8,}$/u;
const EMPTY_PROMPT = /^[›»](?:\s+(?:Ask Codex to do anything|Ask a follow-up question))?$/;

/** 已去颜色和空行的当前列。状态栏可以折行，不能假定输入框一定在最后四行。 */
export function codexEmptyInputIndex(lines: readonly string[], split = false): number {
  const i = lines.findLastIndex((line) => /^[›»]/.test(line));
  if (i < 0 || !EMPTY_PROMPT.test(lines[i]!)) return -1;
  const below = lines.slice(i + 1);
  // 提示符后如果还有草稿续行，或下面另有输入区，不能把较早的占位文字当作空输入框。
  if (below.slice(1).some((line) => RULE.test(line))) return -1;
  if (below.length <= 3) return i;
  if (below.length > 10 || (!split && !RULE.test(below[0]!))) return -1;
  // 长状态栏只在输入框有明确边界且下方仍是 Codex 状态信息时采信。
  const status = below.join(' ');
  if (!/(?:← for agents|\? for shortcuts|\bcontext\b|\b(?:working|idle|ready)\b|(?:\^\/|ctrl\+\/) (?:for side|to (?:cycle|switch)))/i.test(status)) return -1;
  return split || i === 0 || RULE.test(lines[i - 1]!) ? i : -1;
}

export function codexInputVisible(screen: string): boolean {
  const lines = screen.trimEnd().split(/\r?\n/).slice(-16).map(plainLine).filter(Boolean);
  return codexEmptyInputIndex(lines) !== -1;
}

export function codexModelMenu(screen: string): string | null {
  const lines = screen.trimEnd().split(/\r?\n/);
  const plain = lines.map(plainLine);
  const footer = plain.findLast((line) => line !== '');
  if (!footer || !/^(?:press\s+)?enter\s+(?:to\s+)?(?:select|confirm|default)\b.*\besc\b/i.test(footer)) return null;
  const start = plain.findLastIndex((line) => /^(?:Select Model(?: and Effort)?|Select Reasoning Level(?: for .+)?)$/i.test(line));
  return start < 0 ? null : lines.slice(start).join('\n');
}
