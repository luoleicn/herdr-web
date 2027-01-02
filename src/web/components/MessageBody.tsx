import { memo } from 'preact/compat';
import { useMemo, useState } from 'preact/hooks';
import { t } from '../locale';
import { messageParts, renderMarkdown } from '../markdown';
import { linearSkin } from '../theme';
import { CopyButton } from './CopyButton';

const keywords = new Set(('as async await break case catch class const continue default def do elif else enum export extends '
  + 'finally fn for from func function if import in interface let match new of pass pub raise return select static struct '
  + 'switch throw try type var while with yield').split(' '));
const literals = new Set(['true', 'false', 'null', 'undefined', 'True', 'False', 'None']);
const shell = /^(sh|bash|zsh|shell|console)$/i;
const supported = /^(js|jsx|javascript|ts|tsx|typescript|py|python|jsonc?|go|rs|rust|c|cpp|java|yaml|yml)$/i;

// 只给短代码做词法着色。保留原文和缩进，所有片段都作为文本节点输出。
function highlight(code: string, lang: string) {
  const command = shell.test(lang);
  if (code.length > 12_000 || (!command && !supported.test(lang))) return code;
  const hash = command || /^(py|python|ya?ml)$/i.test(lang);
  const pattern = /"(?:\\[^\n]|[^"\\\n])*"|'(?:\\[^\n]|[^'\\\n])*'|\x60(?:\\[^\n]|[^\x60\\\n])*\x60|\/\/|#|[a-zA-Z_$][\w$]*|\b\d+(?:\.\d+)?\b/g;
  const parts = [];
  let start = 0;
  let match;
  while ((match = pattern.exec(code))) {
    let word = match[0];
    let color;
    if (word === (hash ? '#' : '//')) {
      const end = code.indexOf('\n', match.index);
      pattern.lastIndex = end < 0 ? code.length : end;
      word = code.slice(match.index, pattern.lastIndex);
      color = 'comment';
    } else if (/^["'\x60]/.test(word)) color = 'string';
    else if (literals.has(word) || /^\d/.test(word)) color = 'literal';
    else if (keywords.has(word) || (command && word.startsWith('$'))) color = 'keyword';
    else if (code[pattern.lastIndex] === '(') color = 'call';
    if (!color) continue;
    if (parts.length >= 600) return code;
    parts.push(code.slice(start, match.index), <span class={'syntax-' + color}>{word}</span>);
    start = pattern.lastIndex;
  }
  parts.push(code.slice(start));
  return parts;
}

function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const [wrap, setWrap] = useState(false);
  const content = useMemo(() => highlight(code, lang), [code, lang]);
  return (
    <div class="code-block">
      <div class="code-head">
        <span>{lang || t('codeBlock')}</span>
        <button type="button" class="code-wrap" aria-pressed={wrap} aria-label={t('wrapCode')}
          title={t('wrapCode')} onClick={() => setWrap(!wrap)}>
          <svg width="17" height="17" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8" fill="none"
            stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3 5h18M3 10h14a4 4 0 0 1 0 8h-5m3-3-3 3 3 3M3 18h4" />
          </svg>
        </button>
        <CopyButton text={code} label={t('copyCode')} />
      </div>
      <pre class={wrap ? 'wrapped' : undefined}><code>{content}</code></pre>
    </div>
  );
}

export const MessageBody = memo(({ id, markdown }: { id?: string; markdown: string }) => {
  if (!linearSkin.value || !/(?:~{3}|\x60{3})/.test(markdown)) {
    return <div class="ai" data-item-id={id} dangerouslySetInnerHTML={{ __html: renderMarkdown(markdown) }} />;
  }
  return (
    <div class="ai" data-item-id={id}>
      {messageParts(markdown).map((part, i) => 'html' in part
        ? <div key={i} class="prose" dangerouslySetInnerHTML={{ __html: part.html }} />
        : <CodeBlock key={i} code={part.code} lang={part.lang} />)}
    </div>
  );
});
