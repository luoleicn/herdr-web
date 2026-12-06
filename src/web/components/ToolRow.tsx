import { useState } from 'preact/hooks';
import type { ChatItem } from '../../shared/types';

type Tool = Extract<ChatItem, { kind: 'tool' }>;

const MARK: Record<Tool['status'], string> = { ok: '✓', error: '✗', pending: '', unavailable: '—' };

export function ToolRow(props: { item: Tool }) {
  const [open, setOpen] = useState(false);
  const t = props.item;
  return (
    <div class={`tool ${t.status} ${open ? 'open' : ''}`} data-item-id={t.id}>
      <button class="tool-head" onClick={() => setOpen(!open)}>
        <span class="tool-caret">{open ? '▾' : '▸'}</span>
        <span class="tool-sum mono">{t.summary}</span>
        {t.status === 'pending'
          ? <span class="spin" aria-label="进行中" />
          : <span class={`tool-mark ${t.status}`} aria-label={t.status === 'unavailable' ? '本页缺少工具结果' : undefined}>{MARK[t.status]}</span>}
      </button>
      {open && (
        <div class="tool-body">
          {t.resultOnly ? <div class="label">对应的工具调用在更早的记录中</div> : (
            <>
              <div class="label">输入</div>
              <pre>{t.input}</pre>
            </>
          )}
          {t.output !== null && (
            <>
              <div class="label">输出</div>
              <pre>{t.output || '（无输出）'}</pre>
            </>
          )}
          {t.status === 'unavailable' && <div class="label">本页缺少工具结果</div>}
        </div>
      )}
    </div>
  );
}
