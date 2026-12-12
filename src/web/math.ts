import { loadKatex } from './lazy-modules';
import { signal } from '@preact/signals';
import type { TokenizerAndRendererExtension, Tokens } from 'marked';

// 只有解析器认出完整公式才下载 KaTeX。加载期间保留转义后的原文。
const renderer = signal<typeof import('katex').renderToString | null>(null);
const retryVersion = signal(0);
const COOLDOWN_MS = 30_000;
let loading: Promise<void> | undefined;
let retryAt = 0;
let cooldown: ReturnType<typeof setTimeout> | undefined;
let retried = false;

function clearRetry() {
  clearTimeout(cooldown);
  window.removeEventListener('online', resumeMath);
  document.removeEventListener('visibilitychange', resumeMath);
}

function resumeMath() {
  if (document.visibilityState === 'hidden') {
    document.addEventListener('visibilitychange', resumeMath);
    return;
  }
  clearRetry();
  retryAt = 0;
  // 只有仍显示公式的气泡会响应。关闭对话后不再自动下载。
  retryVersion.value++;
}

export function loadMath(): Promise<void> {
  if (loading) return loading;
  if (Date.now() < retryAt) return Promise.resolve();
  clearRetry();
  loading = loadKatex().then((m) => { renderer.value = m.renderToString; }).catch(() => {
    loading = undefined;
    retryAt = Date.now() + COOLDOWN_MS;
    window.addEventListener('online', resumeMath, { once: true });
    if (!retried) {
      retried = true;
      cooldown = setTimeout(resumeMath, COOLDOWN_MS);
    }
  });
  return loading;
}

const MAX_TEX_LENGTH = 4096;
// Stop at the first unescaped delimiter. A closing single dollar followed by a
// digit is usually another price, as in "$5–$10".
const dollarInline = /^\$(?![$\s])((?:\\[^\n]|[^\\$\n])+)(?<!\s)\$(?![$\d])/;
const priceWithPunctuation = /^\d[\d.,]*[,.!?;:，。！？；：、]$/;
const parenInline = /^\\\(((?:\\[^)\n]|[^\\\n])+)\\\)/;
const dollarDisplay = /^\$\$(?!\$)((?:\\[\s\S]|[^\\$]|\$(?!\$))+)\$\$(?!\$)/;
const bracketDisplay = /^\\\[((?:\\(?!\])[\s\S]|[^\\])+)\\\]/;
export const mathStart = /\$|\\[()[\]]/;

export function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

interface MathToken {
  type: 'chatMath' | 'chatMathBlock';
  raw: string;
  tex: string;
  display: boolean;
}

function matchDisplay(src: string): RegExpExecArray | null {
  const pattern = src.startsWith('$$') ? dollarDisplay : bracketDisplay;
  return pattern.exec(src.slice(0, MAX_TEX_LENGTH + 5));
}

export function renderMath(token: Tokens.Generic): string {
  const { raw, tex, display } = token as MathToken;
  if (tex && tex.length <= MAX_TEX_LENGTH) {
    const renderToString = renderer.value;
    if (!renderToString) {
      // 订阅网络恢复和冷却结束通知。
      void retryVersion.value;
      void loadMath();
      return escapeHtml(raw);
    }
    try {
      return renderToString(tex, {
        output: 'mathml', displayMode: display, trust: false, strict: 'ignore', maxSize: 20, maxExpand: 500,
      });
    } catch {
      // Keep incomplete or unsupported LaTeX readable in the conversation.
    }
  }
  return escapeHtml(raw);
}

export const mathExtensions: TokenizerAndRendererExtension[] = [
  {
    name: 'chatMath',
    level: 'inline',
    start(src) { return src.search(mathStart); },
    tokenizer(src): MathToken | undefined {
      if (!src.startsWith('$') && !src.startsWith('\\')) return;
      const display = src.startsWith('$$') || src.startsWith('\\[');
      const match = display ? matchDisplay(src)
        : (src.startsWith('$') ? dollarInline : parenInline).exec(src.slice(0, MAX_TEX_LENGTH + 3));
      const tex = match?.[1]?.trim() ?? '';
      if (match && (display || !src.startsWith('$') || !priceWithPunctuation.test(tex))) {
        return { type: 'chatMath', raw: match[0], tex, display };
      }
      // Preserve unfinished delimiters in messages that are still arriving.
      if (/^(?:\$\$|\\[()[\]])/.test(src)) {
        return { type: 'chatMath', raw: src.slice(0, 2), tex: '', display };
      }
    },
    renderer: renderMath,
  },
  {
    name: 'chatMathBlock',
    level: 'block',
    start(src) { return src.search(/(?<=\n) {0,3}(?:\$\$|\\\[)/); },
    tokenizer(src): MathToken | undefined {
      const indent = /^ {0,3}(?=\$\$|\\\[)/.exec(src);
      if (!indent) return;
      const match = matchDisplay(src.slice(indent[0].length));
      if (!match) return;
      const end = /^[\t ]*(?:\n|$)/.exec(src.slice(indent[0].length + match[0].length));
      if (!end) return;
      return { type: 'chatMathBlock', raw: indent[0] + match[0] + end[0], tex: match[1]?.trim() ?? '', display: true };
    },
    renderer: renderMath,
  },
];
