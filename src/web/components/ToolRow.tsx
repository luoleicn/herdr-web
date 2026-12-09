import { t } from '../locale';
import { useState } from 'preact/hooks';
import type { ChatItem } from '../../shared/types';
import { ChatImages } from './ChatImages';
import { DiffView } from './DiffView';

type Tool = Extract<ChatItem, { kind: 'tool' }>;

const MARK: Record<Tool['status'], string> = { ok: '✓', error: '✗', pending: '', unavailable: '—' };

export function ToolRow(props: { item: Tool; paneId: string }) {
  const [open, setOpen] = useState(false);
  const item = props.item;
  const diff = item.diff?.length ? item.diff : null;
  const counts = diff && { added: diff.reduce((n, d) => n + d.added, 0), removed: diff.reduce((n, d) => n + d.removed, 0) };
  return (
    <div class={`tool ${item.status} ${open ? 'open' : ''}${item.images?.length ? ' with-images' : ''}`} data-item-id={item.id}>
      <button class="tool-head" onClick={() => setOpen(!open)}>
        <span class="tool-caret">{open ? '▾' : '▸'}</span>
        <span class="tool-sum mono">{item.resultOnly ? t('toolResult') : item.summary}</span>
        {counts && <span class="tool-diffn mono">{`+${counts.added} −${counts.removed}`}</span>}
        {item.status === 'pending'
          ? <span class="spin" aria-label={t('running')} />
          : <span class={`tool-mark ${item.status}`} aria-label={item.status === 'unavailable' ? t('toolUnavailable') : undefined}>{MARK[item.status]}</span>}
      </button>
      <ChatImages images={item.images} paneId={props.paneId} />
      {open && (
        <div class="tool-body">
          {diff && diff.map((d, i) => <DiffView key={i} diff={d} />)}
          {item.resultOnly ? <div class="label">{t('toolEarlier')}</div> : item.input && (
            <>
              <div class="label">{t('toolInput')}</div>
              <pre>{item.input}</pre>
            </>
          )}
          {item.output !== null && !(diff && item.status === 'ok') && (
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
