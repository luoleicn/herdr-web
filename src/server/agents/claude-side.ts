// Claude Code 的侧边对话（/btw）在终端里的样子。宽窗口分在右栏，窄一些时是输入框上方的框，
// 更窄时是盖住输入框的旧浮层。这里只读画面，不决定按什么键。

export interface ScreenSide {
  layout: 'column' | 'box' | 'overlay';
  /** 同时开着几个侧边对话，这里是其中一个。 */
  tabs: boolean;
  /** 键盘输入会进侧边对话，而不是主对话。 */
  focused: boolean;
  answering: boolean;
  /** 侧边输入框里没有草稿。 */
  empty: boolean;
  /** 最后一条回答有一部分在屏幕外。 */
  cut: boolean;
  entries: ScreenEntry[];
}

export interface ScreenEntry {
  /** 提问已滚出屏幕时为 null。 */
  question: string | null;
  /** 还没回答时为 null。 */
  answer: string | null;
}

const PANEL_HINT = /^(ctrl\+x tab to type here|esc to go back|esc to stop)\b/;
const RULE = /^─{8,}$/;
/** 主输入框的上下边线，可能带会话名。 */
const BORDER = /^─{3,}/;
const MORE = /^[↑↓] \d+ more(?: · [↑↓] \d+ more)*$/;
const SPINNER = /^[·✢✳✶✻✽*] \S.*…$/;
const TOOL_CALL = /^[A-Z]\w*\(.*\)?$/;
const WIDE = /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Emoji_Presentation}|[\u{20000}-\u{3fffd}]/u;
const ZERO = /[\p{Mn}\p{Me}\p{Cf}]/u;

function charWidth(ch: string): number {
  return ZERO.test(ch) ? 0 : WIDE.test(ch) ? 2 : 1;
}

function textWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += charWidth(ch);
  return width;
}

/** 这一行的分栏线在第几个字。左边有表情等宽度算不准的字时，容许差几列。 */
function dividerIn(line: string, column: number): number {
  let width = 0;
  let index = 0;
  let best = { off: 5, at: -1 };
  for (const ch of line) {
    if (ch === '│') {
      const off = Math.abs(width - column);
      if (off < best.off) best = { off, at: index };
    }
    width += charWidth(ch);
    index += ch.length;
    if (width > column + 4) break;
  }
  return best.at;
}

interface Found { layout: 'column' | 'box'; rows: string[]; hint: string; tabs: boolean; divider?: number }

/** 右栏：分栏线从第一行连到提示行，右上角是关闭按钮。 */
function column(lines: string[]): Found | null {
  for (let i = lines.length - 1; i > 3; i--) {
    const at = lines[i]!.lastIndexOf('│');
    if (at < 0) continue;
    const hint = lines[i]!.slice(at + 1).trim();
    if (!PANEL_HINT.test(hint)) continue;
    const divider = textWidth(lines[i]!.slice(0, at));
    const cuts = lines.slice(0, i).map((line) => dividerIn(line, divider));
    if (cuts.includes(-1)) return null;
    const rows = cuts.map((cut, n) => lines[n]!.slice(cut + 1));
    // 第一行是标签和关闭按钮，最后一行是输入框的下边线
    if (!rows[0]!.trimEnd().endsWith('✕') || !RULE.test(rows.at(-1)!.trim())) return null;
    return { layout: 'column', rows: rows.slice(1, -1), hint, tabs: rows[0]!.trim() !== '✕', divider };
  }
  return null;
}

/** 框：四边都在，下面紧接着主输入框。对话内容里照抄的框有缩进，不会从第一列开始。 */
function box(lines: string[]): Found | null {
  const end = lines.findLastIndex((line) => /^╰─{8,}╯$/.test(line.trimEnd()));
  const start = lines.slice(0, Math.max(0, end)).findLastIndex((line) => /^╭─{8,}✕─╮$/.test(line.trimEnd()));
  if (start < 0 || !lines.slice(end + 1, end + 4).some((line) => BORDER.test(line))) return null;
  const rows = lines.slice(start + 1, end).map((line) => /^│(.*)│$/.exec(line.trimEnd())?.[1] ?? null);
  if (rows.some((row) => row === null)) return null;
  const hint = rows.at(-1)?.trim() ?? '';
  // 标签行比正文少缩进一格，又没有「❯」「●」这样的标记
  return PANEL_HINT.test(hint) ? { layout: 'box', rows: (rows as string[]).slice(0, -1), hint, tabs: /^ {2}[^ ]/.test(rows[0]!) } : null;
}

/** 终端按宽度折的行接回一段。表格等用线画的内容保持原样。 */
function unwrap(lines: string[], width: number): string {
  let text = '';
  let last = 0;
  for (const [i, line] of lines.entries()) {
    const previous = lines[i - 1];
    const word = /^\S+/.exec(line)?.[0] ?? '';
    const joins = previous !== undefined && previous !== '' && word !== '' && !/[─│┌├└]/.test(previous + line)
      && last + 1 + textWidth(word) > width;
    if (i > 0) text += !joins ? '\n' : WIDE.test(previous.at(-1)!) && WIDE.test(word[0]!) ? '' : ' ';
    text += line;
    last = textWidth(line);
  }
  return text.trim();
}

function parsePanel({ layout, rows, hint, tabs }: Found, width: number): ScreenSide {
  // 分栏线或边框和内容之间空一格
  const lines = rows.map((row) => row.replace(/^ /, '').trimEnd());
  const rule = lines.findLastIndex((line) => RULE.test(line));
  const input = lines.slice(rule + 1).join('\n').replace(/^❯/, '').replace(/⏎\s*$/, '').trim();
  const entries: Array<{ question: string[] | null; answer: string[] | null }> = [];
  let into: string[] | null = null;
  let waiting = false;
  let below = false;
  for (const line of lines.slice(0, Math.max(0, rule))) {
    const mark = line.slice(0, 2);
    if (MORE.test(line.trim())) {
      below ||= line.includes('↓');
    } else if (mark === '❯ ') {
      into = [line.slice(2)];
      entries.push({ question: into, answer: null });
      waiting = false;
    } else if (mark === '● ') {
      waiting = false;
      if (TOOL_CALL.test(line.slice(2))) {
        into = null;
        continue;
      }
      if (!entries.length) entries.push({ question: null, answer: null });
      const entry = entries.at(-1)!;
      if (entry.answer) entry.answer.push('', line.slice(2));
      else entry.answer = [line.slice(2)];
      into = entry.answer;
    } else if (SPINNER.test(line)) {
      waiting = true;
      into = null;
    } else if (/^ {2}|^$/.test(line)) {
      if (!entries.length && line) {
        into = [];
        entries.push({ question: null, answer: into });
      }
      into?.push(line.slice(2));
    }
    // 其余是多个侧边对话的标签行，不属于对话内容
  }
  const last = entries.at(-1);
  return {
    layout,
    tabs,
    focused: !hint.startsWith('ctrl+x'),
    answering: waiting || hint.startsWith('esc to stop'),
    empty: input === '' || input === 'Ask a side question',
    cut: below || last?.question === null,
    entries: entries.map((e) => ({
      question: e.question && unwrap(e.question, width - 7),
      answer: e.answer && unwrap(e.answer, width - 7),
    })),
  };
}

/** 旧浮层：盖住输入框，最后一条提问下面是回答，更早的只剩提问。 */
function overlay(lines: string[]): ScreenSide | null {
  const end = lines.findLastIndex((line) => line.trim() !== '');
  if (end < 0) return null;
  let first = end;
  while (first > 0 && lines[first - 1]!.trim() !== '') first--;
  const hint = lines.slice(first, end + 1).map((line) => line.trim()).join(' ');
  const bar = lines.findLastIndex((line) => /^▔{8,}/.test(line));
  if (bar < 0 || bar >= first || !/(?:^|· )esc to close$/.test(hint)) return null;
  const width = textWidth(lines[bar]!.trimEnd());
  const questions: string[][] = [];
  const answer: string[] = [];
  let answering = false;
  let asking = false;
  for (const line of lines.slice(bar + 1, first)) {
    const question = /^ {2}\/btw (.*)$/.exec(line);
    if (question) {
      questions.push([question[1]!.trimEnd()]);
      asking = true;
    } else if (!line.trim()) {
      asking = false;
      if (answer.length) answer.push('');
    } else if (asking) questions.at(-1)!.push(line.trim());
    else if (SPINNER.test(line.trim())) answering = true;
    else answer.push(line.slice(4).trimEnd());
  }
  if (!questions.length) return null;
  return {
    layout: 'overlay', tabs: false, focused: true, answering, empty: true, cut: /to scroll/.test(hint),
    entries: [{ question: unwrap(questions.at(-1)!, width - 8), answer: answer.length ? unwrap(answer, width - 7) : null }],
  };
}

const screenLines = (screen: string) => screen.replace(/\x1b\[[0-9;:?]*[@-~]/g, '').split(/\r?\n/);

/** 去掉右栏的侧边对话，免得它混进主对话的确认框和运行状态里。没有右栏时原样返回。 */
export function mainScreen(screen: string): string {
  if (!screen.includes('✕')) return screen;
  const lines = screenLines(screen);
  const divider = column(lines)?.divider;
  if (divider === undefined) return screen;
  return lines.map((line) => {
    const at = dividerIn(line, divider);
    return at < 0 ? line : line.slice(0, at).trimEnd();
  }).join('\n');
}

export function screenSide(screen: string): ScreenSide | null {
  const lines = screenLines(screen);
  const found = column(lines) ?? box(lines);
  if (!found) return overlay(lines);
  const rule = found.rows.findLast((row) => RULE.test(row.trim()));
  return rule ? parsePanel(found, textWidth(rule.trim())) : null;
}

/** 主输入框里只有刚打进去的 command。用来确认电脑上没有没发出的草稿，两段文字不会连在一起。 */
export function mainInputIs(screen: string, command: string): boolean {
  const lines = screen.split(/\r?\n/).map((line) => line.trimEnd());
  const at = lines.findLastIndex((line) => line.startsWith('❯'));
  if (at < 1 || !BORDER.test(lines[at - 1]!) || !BORDER.test(lines[at + 1] ?? '')) return false;
  return lines[at]!.slice(1).replace(/\s*\[question\]$/, '').trim() === command;
}
