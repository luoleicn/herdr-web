// 终端 ANSI 文本 → DOM。颜色用 CSSOM 设置（严格 CSP 下内联 style 属性会被拦，CSSOM 不会）；
// 文本一律以 textContent 写入，不会被当成 HTML。

interface Style {
  fg: string | null;
  bg: string | null;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
}

const BASE16 = [
  '#1f1f24', '#e5484d', '#3ddc97', '#f5b041', '#60a5fa', '#c084fc', '#22d3ee', '#d4d4dc',
  '#6b6b78', '#ff6b70', '#5eeaa8', '#fcd34d', '#93c5fd', '#d8b4fe', '#67e8f9', '#ffffff',
];

function color256(n: number): string {
  if (n < 16) return BASE16[n]!;
  if (n < 232) {
    const i = n - 16;
    const v = (x: number) => (x === 0 ? 0 : 55 + x * 40);
    return `rgb(${v(Math.floor(i / 36))}, ${v(Math.floor(i / 6) % 6)}, ${v(i % 6)})`;
  }
  const g = 8 + (n - 232) * 10;
  return `rgb(${g}, ${g}, ${g})`;
}

const fresh = (): Style => ({ fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, inverse: false });

function applySgr(s: Style, params: number[]): void {
  if (params.length === 0) params = [0];
  for (let i = 0; i < params.length; i++) {
    const p = params[i]!;
    if (p === 0) Object.assign(s, fresh());
    else if (p === 1) s.bold = true;
    else if (p === 2) s.dim = true;
    else if (p === 3) s.italic = true;
    else if (p === 4) s.underline = true;
    else if (p === 7) s.inverse = true;
    else if (p === 22) s.bold = s.dim = false;
    else if (p === 23) s.italic = false;
    else if (p === 24) s.underline = false;
    else if (p === 27) s.inverse = false;
    else if (p >= 30 && p <= 37) s.fg = BASE16[p - 30]!;
    else if (p >= 90 && p <= 97) s.fg = BASE16[p - 90 + 8]!;
    else if (p === 39) s.fg = null;
    else if (p >= 40 && p <= 47) s.bg = BASE16[p - 40]!;
    else if (p >= 100 && p <= 107) s.bg = BASE16[p - 100 + 8]!;
    else if (p === 49) s.bg = null;
    else if (p === 38 || p === 48) {
      const mode = params[i + 1];
      let c: string | null = null;
      if (mode === 5 && params[i + 2] !== undefined) {
        c = color256(params[i + 2]!);
        i += 2;
      } else if (mode === 2 && params[i + 4] !== undefined) {
        c = `rgb(${params[i + 2]}, ${params[i + 3]}, ${params[i + 4]})`;
        i += 4;
      }
      if (p === 38) s.fg = c;
      else s.bg = c;
    }
  }
}

function span(doc: Document, text: string, s: Style): Node {
  const plain = !s.fg && !s.bg && !s.bold && !s.dim && !s.italic && !s.underline && !s.inverse;
  if (plain) return doc.createTextNode(text);
  const el = doc.createElement('span');
  el.textContent = text;
  const fg = s.inverse ? s.bg ?? 'var(--term-bg)' : s.fg;
  const bg = s.inverse ? s.fg ?? 'var(--term-fg)' : s.bg;
  if (fg) el.style.color = fg;
  if (bg) el.style.backgroundColor = bg;
  if (s.bold) el.style.fontWeight = '700';
  if (s.dim) el.style.opacity = '0.6';
  if (s.italic) el.style.fontStyle = 'italic';
  if (s.underline) el.style.textDecoration = 'underline';
  return el;
}

function applyColonSgr(s: Style, raw: string): void {
  const sub = raw.split(':').map((x) => (x === '' ? null : Number(x)));
  const head = sub[0];
  if (head === 4) {
    s.underline = sub[1] !== 0;
  } else if (head === 38 || head === 48) {
    const mode = sub[1];
    let c: string | null = null;
    if (mode === 5 && sub[2] != null) {
      c = color256(sub[2]);
    } else if (mode === 2) {
      // ITU T.416 支持 38:2:cs:r:g:b（6 段）及常见的 38:2:r:g:b（5 段）
      const offset = sub.length >= 6 ? 3 : 2;
      const r = sub[offset];
      const g = sub[offset + 1];
      const b = sub[offset + 2];
      if (r != null && g != null && b != null) c = `rgb(${r}, ${g}, ${b})`;
    }
    if (head === 38) s.fg = c;
    else s.bg = c;
  }
}

function applySgrString(s: Style, raw: string): void {
  if (!raw) {
    Object.assign(s, fresh());
    return;
  }
  const numeric: number[] = [];
  const flush = () => {
    if (numeric.length > 0) {
      applySgr(s, numeric);
      numeric.length = 0;
    }
  };
  for (const part of raw.split(';')) {
    if (part.includes(':')) {
      flush();
      applyColonSgr(s, part);
    } else {
      numeric.push(part === '' ? 0 : Number(part));
    }
  }
  flush();
}

// CSI ... final byte（含 ITU 冒号子参数） | OSC ... BEL/ST | 其他两字节 ESC 序列
// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b\[([0-9;:?]*)([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function renderAnsi(text: string, target: HTMLElement): void {
  const doc = target.ownerDocument;
  const frag = doc.createDocumentFragment();
  const style = fresh();
  let last = 0;
  for (const m of text.matchAll(ESCAPES)) {
    if (m.index! > last) frag.appendChild(span(doc, text.slice(last, m.index), style));
    if (m[2] === 'm') {
      applySgrString(style, m[1] ?? '');
    }
    last = m.index! + m[0].length;
  }
  if (last < text.length) frag.appendChild(span(doc, text.slice(last), style));
  target.replaceChildren(frag);
}
