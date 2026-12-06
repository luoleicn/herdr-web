import { t } from '../locale';
import { useState } from 'preact/hooks';
import type { ChatItem } from '../../shared/types';
import { ChatImages } from './ChatImages';

type Tool = Extract<ChatItem, { kind: 'tool' }>;

const MARK: Record<Tool['status'], string> = { ok: '✓', error: '✗', pending: '', unavailable: '—' };

export function ToolRow(props: { item: Tool; paneId: string }) {
  const [open, setOpen] = useState(false);
  const item = props.item;
  return (
    <div class={`tool ${item.status} ${open ? 'open' : ''}${item.images?.length ? ' with-images' : ''}`} data-item-id={item.id}>
      <button class="tool-head" onClick={() => setOpen(!open)}>
        <span class="tool-caret">{open ? '▾' : '▸'}</span>
        <span class="tool-sum mono">{item.resultOnly ? t('toolResult') : item.summary}</span>
        {item.status === 'pending'
          ? <span class="spin" aria-label={t('running')} />
          : <span class={`tool-mark ${item.status}`} aria-label={item.status === 'unavailable' ? t('toolUnavailable') : undefined}>{MARK[item.status]}</span>}
      </button>
      <ChatImages images={item.images} paneId={props.paneId} />
      {open && (
        <div class="tool-body">
          {item.resultOnly ? <div class="label">{t('toolEarlier')}</div> : (
            <>
              <div class="label">{t('toolInput')}</div>
              <pre>{item.input}</pre>
            </>
          )}
          {item.output !== null && (
            <>
              <div class="label">{t('toolOutput')}</div>
              <pre>{item.output || t('toolNoOutput')}</pre>
            </>
          )}
          {item.status === 'unavailable' && <div class="label">{t('toolUnavailable')}</div>}
        </div>
      )}
    </div>
  );
}
