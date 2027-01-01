// Claude Code 答完一轮后，会在空着的输入框里用暗色字显示一句「接下来可以说什么」。
// 它只在终端画面上，不写进对话记录，所以从画面里读。认不准时一律当作没有。
import { screenSide } from './claude-side.js';

const MAX_ROWS = 6;
const MAX_CHARS = 500;
const ESCAPES = /\x1b\[([0-9;:?]*)([@-~])/g;
/** 输入框的上下边线，可能带会话名。 */
const BORDER = /^─{3,}/;
const PROMPT = /^\s*❯(?=\s|$)/;
/** 输入框里其他的暗色提示，不是针对当前对话的建议。 */
const HINTS = /^(?:Try "|Message @|Press )/;
const WIDE = /[\u2e80-\u9fff\uac00-\ud7a3\uf900-\ufaff\uff00-\uffef]/;

interface Cell { ch: string; dim: boolean; cursor: boolean }

/** 把一行拆成字，带上是不是暗色、是不是光标所在的反色块。样式会延续到下一行。 */
function cells(line: string, style: { dim: boolean; inverse: boolean }): Cell[] {
  const out: Cell[] = [];
  const add = (text: string) => { for (const ch of text) out.push({ ch, dim: style.dim, cursor: style.inverse }); };
  let at = 0;
  for (const m of line.matchAll(ESCAPES)) {
    add(line.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[2] !== 'm') continue;
    const codes = m[1]!.split(';').map(Number);
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      if (code === 0) style.dim = style.inverse = false;
      else if (code === 2) style.dim = true;
      else if (code === 22) style.dim = false;
      else if (code === 7) style.inverse = true;
      else if (code === 27) style.inverse = false;
      // 颜色后面跟着的是参数（38;2;r;g;b 或 38;5;n），其中的 2 不是暗色
      else if (code === 38 || code === 48 || code === 58) i += codes[i + 1] === 2 ? 4 : 2;
    }
  }
  add(line.slice(at));
  return out;
}

const textOf = (row: Cell[]) => row.map((c) => c.ch).join('');

/** ansi 是带颜色的当前画面。没有建议、输入框里有草稿，或开着侧边对话时为 null。 */
export function readClaudeSuggestion(ansi: string): string | null {
  const style = { dim: false, inverse: false };
  const rows = ansi.split('\n').map((line) => cells(line.replace(/\r$/, ''), style));
  const plain = rows.map(textOf);
  const bottom = plain.findLastIndex((line) => BORDER.test(line.trim()));
  const top = plain.slice(0, Math.max(0, bottom)).findLastIndex((line) => BORDER.test(line.trim()));
  if (top < 0 || bottom - top < 2 || bottom - top > MAX_ROWS + 1) return null;
  const first = PROMPT.exec(plain[top + 1]!);
  if (!first || screenSide(plain.join('\n'))) return null;
  const input = rows.slice(top + 1, bottom);
  input[0] = input[0]!.slice([...first[0]].length);

  // 草稿只有一个字、光标又停在它上面时也没有暗色字
  if (!input.some((row) => row.some((c) => c.dim && c.ch.trim() !== ''))) return null;
  let text = '';
  for (const row of input) {
    const shown = row.filter((c) => c.ch.trim() !== '');
    // 光标停在第一个字上时，那个字是反色的
    if (shown.some((c, i) => !c.dim && !(c.cursor && i === 0 && text === ''))) return null;
    const line = textOf(row).trim();
    if (!line) continue;
    // 换行处原来有没有空格看不出来：中文直接相连，其他文字补一个空格
    text += text && !WIDE.test(text.at(-1)!) && !WIDE.test(line[0]!) ? ` ${line}` : line;
  }
  return text && text.length <= MAX_CHARS && !HINTS.test(text) ? text : null;
}
