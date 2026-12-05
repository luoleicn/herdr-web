import { useState } from 'preact/hooks';
import type { ChatItem } from '../../shared/types';

type Tool = Extract<ChatItem, { kind: 'tool' }>;

const MARK: Record<Tool['status'], string> = { ok: '✓', error: '✗', pending: '' };

export function ToolRow(props: { item: Tool }) {
  const [open, setOpen] = useState(false);
  const t = props.item;
  return (
    <div class={`tool ${t.status} ${open ? 'open' : ''}`}>
      <button class="tool-head" onClick={() => setOpen(!open)}>
        <span class="tool-caret">{open ? '▾' : '▸'}</span>
        <span class="tool-sum mono">{t.summary}</span>
        {t.status === 'pending' ? <span class="spin" aria-label="进行中" /> : <span class={`tool-mark ${t.status}`}>{MARK[t.status]}</span>}
      </button>
      {open && (
        <div class="tool-body">
          <div class="label">输入</div>
          <pre>{t.input}</pre>
          {t.output !== null && (
            <>
              <div class="label">输出</div>
              <pre>{t.output || '（无输出）'}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}
