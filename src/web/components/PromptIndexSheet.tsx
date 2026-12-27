import { language, t } from '../locale';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { PromptIndexItem, PromptsResponse } from '../../shared/types';
import { api } from '../api';

const FILTER_THRESHOLD = 10;
const monthName = new Intl.DateTimeFormat('en', { month: 'short' });

function promptTime(ts: number | null): string {
  if (ts === null) return '';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return `${p(d.getHours())}:${p(d.getMinutes())}`;
  const day = t('monthDay', {
    month: language.value === 'en' ? monthName.format(d) : d.getMonth() + 1,
    day: d.getDate(),
  });
  return `${day} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function attachmentSummary(item: PromptIndexItem): string {
  const parts: string[] = [];
  if (item.images) parts.push(t('promptImages', { count: item.images }));
  if (item.files) parts.push(t('promptFiles', { count: item.files }));
  return parts.join(' · ');
}

export function PromptIndexSheet(props: {
  paneId: string;
  activePromptId: string | null;
  onClose(): void;
  onSelect(item: PromptIndexItem, transcriptId: string): void;
}) {
  const [data, setData] = useState<PromptsResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLButtonElement>(null);
  const scrolled = useRef(false);

  useEffect(() => {
    let live = true;
    setFailed(false);
    setData(null);
    scrolled.current = false;
    api.prompts(props.paneId).then(
      (r) => { if (live) setData(r); },
      () => { if (live) setFailed(true); },
    );
    return () => { live = false; };
  }, [props.paneId, attempt]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') props.onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.onClose]);

  const index = data?.mode === 'prompts' ? data : null;
  const items = index?.items ?? [];
  const trimmedQuery = query.trim().toLowerCase();

  const rows = useMemo(() => {
    const numbered = items.map((item, i) => ({ item, num: i + 1 }));
    if (!trimmedQuery) return numbered;
    return numbered.filter(({ item }) => {
      const att = attachmentSummary(item).toLowerCase();
      return item.preview.toLowerCase().includes(trimmedQuery) || att.includes(trimmedQuery);
    });
  }, [items, trimmedQuery]);

  // 首次打开自动定位到当前阅读的那条提问；没有匹配时滚到最新一条（列表底部）。
  // 直接设置 list.scrollTop，避免 scrollIntoView 带动底层文档滚动。
  useLayoutEffect(() => {
    if (!index || scrolled.current || trimmedQuery) return;
    const list = listRef.current;
    if (!list) return;
    scrolled.current = true;
    const active = activeRef.current;
    if (active) {
      const targetTop = active.offsetTop - Math.max(0, (list.clientHeight - active.offsetHeight) / 2);
      list.scrollTop = Math.max(0, targetTop);
    } else {
      list.scrollTop = list.scrollHeight;
    }
  }, [index, trimmedQuery]);

  return (
    <div
      class="changes prompt-index"
      role="dialog"
      aria-modal="true"
      aria-label={t('promptIndex')}
    >
      <div class="changes-h">
        <b>{t('promptIndex')}</b>
        <span class="sum">
          {index && items.length > 0 ? t('promptCount', { count: items.length }) : ''}
        </span>
        <button type="button" class="x" aria-label={t('closeIndex')} onClick={props.onClose}>×</button>
      </div>
      {index && items.length >= FILTER_THRESHOLD && (
        <div class="prompt-filter">
          <input
            type="search"
            value={query}
            placeholder={t('promptFilter')}
            aria-label={t('promptFilter')}
            onInput={(e) => setQuery((e.currentTarget as HTMLInputElement).value)}
          />
          {query && (
            <button type="button" aria-label={t('promptClearFilter')} onClick={() => setQuery('')}>×</button>
          )}
        </div>
      )}
      <div class="changes-body prompt-list" ref={listRef}>
        {failed ? (
          <button type="button" class="changes-note retry" onClick={() => setAttempt((n) => n + 1)}>
            {t('promptFailed')}
          </button>
        ) : !data ? (
          <div class="changes-note">{t('promptLoading')}</div>
        ) : !index ? (
          <div class="changes-note">{t('promptUnsupported')}</div>
        ) : items.length === 0 ? (
          <div class="changes-note">{t('promptEmpty')}</div>
        ) : (
          <>
            {index.truncated && (
              <div class="changes-note">{t('promptTruncated', { count: items.length })}</div>
            )}
            {rows.length === 0 ? (
              <div class="changes-note">{t('promptNoMatches')}</div>
            ) : (
              rows.map(({ item, num }) => {
                const isActive = item.id === props.activePromptId;
                const att = attachmentSummary(item);
                const when = promptTime(item.ts);
                return (
                  <button
                    key={`${item.offset}:${item.id}`}
                    ref={isActive ? activeRef : undefined}
                    type="button"
                    class={isActive ? 'prompt-row active' : 'prompt-row'}
                    aria-current={isActive ? 'location' : undefined}
                    onClick={() => props.onSelect(item, index.transcriptId)}
                  >
                    <span class="prompt-num mono">#{num}</span>
                    <span class="prompt-main">
                      <span class="prompt-text">{item.preview || att}</span>
                      {(when || (item.preview && att) || isActive) && (
                        <span class="prompt-meta">
                          {when && <span>{when}</span>}
                          {item.preview && att && <span class="badge">{att}</span>}
                          {isActive && <span class="badge current">{t('promptCurrent')}</span>}
                        </span>
                      )}
                    </span>
                    <span class="prompt-go" aria-hidden="true">›</span>
                  </button>
                );
              })
            )}
          </>
        )}
      </div>
    </div>
  );
}
