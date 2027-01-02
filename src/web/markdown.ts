import { Marked } from 'marked';
import DOMPurify from 'dompurify';
import { escapeHtml, mathExtensions, mathStart, renderMath } from './math';

const markdown = new Marked({ gfm: true, breaks: true, extensions: mathExtensions });

const ALLOWED_TAGS = [
  'p', 'a', 'strong', 'em', 'del', 'code', 'pre', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4',
  'blockquote', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'br', 'hr',
  'span', 'math', 'semantics', 'annotation', 'mi', 'mn', 'mo', 'mtext', 'mspace', 'mrow', 'mfrac',
  'msqrt', 'mroot', 'msub', 'msup', 'msubsup', 'munder', 'mover', 'munderover', 'mmultiscripts',
  'mprescripts', 'none', 'mstyle', 'mpadded', 'mphantom', 'menclose', 'mtable', 'mtr', 'mtd',
];
const ALLOWED_ATTR = [
  'href', 'title', 'target', 'rel', 'xmlns', 'display', 'encoding', 'mathvariant', 'mathsize',
  'mathcolor', 'mathbackground', 'scriptlevel', 'displaystyle', 'accent', 'accentunder', 'largeop',
  'movablelimits', 'stretchy', 'fence', 'separator', 'symmetric', 'minsize', 'maxsize', 'linethickness',
  'width', 'height', 'depth', 'lspace', 'rspace', 'voffset', 'notation', 'rowspacing', 'columnspacing',
  'columnalign', 'rowalign', 'columnlines', 'rowlines', 'columnspan', 'rowspan', 'linebreak',
];
const SAFE_HREF = /^(https?:|mailto:|#)/i;

let hooked = false;
function ensureHooks(): void {
  if (hooked) return;
  hooked = true;
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    const href = node.getAttribute('href') ?? '';
    if (node.tagName !== 'A' || !SAFE_HREF.test(href.trim())) node.removeAttribute('href');
    if (node.tagName !== 'A') return;
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  });
}

function sanitize(html: string): string {
  ensureHooks();
  return DOMPurify.sanitize(html, { ALLOWED_TAGS, ALLOWED_ATTR });
}

/** agent 输出的 Markdown → 消毒后的 HTML，链接一律新窗口打开。 */
export function renderMarkdown(md: string): string {
  return sanitize(markdown.parse(md, { async: false }));
}

type MessagePart = { html: string } | { code: string; lang: string };

/** 复用同一遍词法分析，单独呈现顶层代码块。普通段落、嵌套列表和公式仍过原有消毒流程。 */
export function messageParts(md: string): MessagePart[] {
  const tokens = markdown.lexer(md);
  const parts: MessagePart[] = [];
  let start = 0;
  function flush(end: number) {
    if (end > start) {
      const html = sanitize(markdown.parser(tokens.slice(start, end)));
      if (html.trim()) parts.push({ html });
    }
  }
  // 大量短代码段时限制工具栏数量，余下的交给普通 Markdown 渲染。
  let blocks = 0;
  for (const [i, token] of tokens.entries()) {
    if (token.type !== 'code') continue;
    if (++blocks > 12) break;
    flush(i);
    const lang = token.lang?.match(/^[\w.+#-]{1,24}(?=\s|$)/)?.[0] ?? '';
    parts.push({ code: token.text, lang });
    start = i + 1;
  }
  flush(tokens.length);
  return parts;
}

/** 用户气泡保留纯文本排版，只将公式转换为 MathML。 */
export function renderMessageText(text: string): string {
  if (!mathStart.test(text)) return escapeHtml(text);
  const tokens = new markdown.Lexer(markdown.defaults).inlineTokens(text);
  return sanitize(tokens.map((token) => token.type === 'chatMath' ? renderMath(token) : escapeHtml(token.raw)).join(''));
}
