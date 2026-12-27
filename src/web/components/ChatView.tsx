import { CHAT_EXCERPT_SUFFIX } from '../../shared/generated-copy';
import { language, t } from '../locale';
import { Fragment, type ComponentChildren } from 'preact';
import { memo } from 'preact/compat';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ChatItem } from '../../shared/types';
import { renderMarkdown, renderMessageText } from '../markdown';
import { ToolDetailCache, ToolRow } from './ToolRow';
import { ChatImages } from './ChatImages';

const AssistantMessage = memo(({ id, markdown }: { id?: string; markdown: string }) => (
  <div class="ai" data-item-id={id} dangerouslySetInnerHTML={{ __html: renderMarkdown(markdown) }} />
));

/** 超过这么多行或字的消息（多半是贴的日志）先折叠，只露出开头几行。 */
const FOLD_LINES = 12;
const FOLD_CHARS = 600;

const UserMessage = memo(({ id, text }: { id?: string; text: string }) => {
  const long = text.length > FOLD_CHARS || text.split('\n').length > FOLD_LINES;
  const [open, setOpen] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const toggled = useRef(false);
  // 收起后把按钮留在眼前，不让页面跳到后面去
  useLayoutEffect(() => {
    if (!toggled.current) return;
    toggled.current = false;
    if (!open) more.current?.scrollIntoView?.({ block: 'nearest' });
  }, [open]);
  const bubble = <div class={long && !open ? 'me folded' : 'me'} data-item-id={id} dangerouslySetInnerHTML={{ __html: renderMessageText(text) }} />;
  if (!long) return bubble;
  return (
    <>
      {bubble}
      <button ref={more} class="me-more" aria-expanded={open} onClick={() => { toggled.current = true; setOpen(!open); }}>
        {open ? t('showLess') : t('showAll')}
      </button>
    </>
  );
});

/** 压缩上下文留下的摘要很长：只占一行，点开才显示。 */
function CompactNote({ id, text }: { id: string; text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div class="compact" data-item-id={id}>
      <button class="div" aria-expanded={open} onClick={() => setOpen(!open)}>
        {t('compacted')}<span aria-hidden="true">{open ? ' ▾' : ' ▸'}</span>
      </button>
      {open && <div class="ai compact-body" dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} />}
    </div>
  );
}

/** 每次打开对话最多自动加载几页更早的内容。 */
const AUTO_LOADS = 3;

interface ScrollAnchor {
  id: string | null;
  visualTop: number;
  hasRect: boolean;
  height: number;
  top: number;
  before: number;
}

function findItemNode(box: HTMLElement, id: string): HTMLElement | null {
  for (const node of box.querySelectorAll<HTMLElement>('[data-item-id]')) {
    if (node.dataset.itemId === id) return node;
  }
  return null;
}

function captureAnchor(box: HTMLElement, before: number): ScrollAnchor {
  const boxRect = box.getBoundingClientRect();
  let chosen: HTMLElement | null = null;
  for (const node of box.querySelectorAll<HTMLElement>('[data-item-id]')) {
    const rect = node.getBoundingClientRect();
    if (!chosen) chosen = node;
    if (rect.height > 0 && rect.bottom >= boxRect.top) {
      chosen = node;
      break;
    }
  }
  const rect = chosen?.getBoundingClientRect();
  const hasRect = Boolean(chosen && rect && (rect.height > 0 || rect.top !== boxRect.top));
  return {
    id: chosen?.dataset.itemId ?? null,
    visualTop: rect ? rect.top - boxRect.top : 0,
    hasRect,
    height: box.scrollHeight,
    top: box.scrollTop,
    before,
  };
}

const monthName = new Intl.DateTimeFormat('en', { month: 'short' });

function timeLabel(ts: number | null): string {
  if (ts === null) return '';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const day = sameDay ? t('today') : t('monthDay', {
    month: language.value === 'en' ? monthName.format(d) : d.getMonth() + 1,
    day: d.getDate(),
  });
  return `${day} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function messageExcerpt(text: string, excerpt: true | undefined): string {
  return excerpt && text.endsWith(CHAT_EXCERPT_SUFFIX)
    ? text.slice(0, -CHAT_EXCERPT_SUFFIX.length) + t('excerpt')
    : text;
}

export function ChatView(props: {
  paneId: string;
  items: ChatItem[];
  pinnedQuestion?: string;
  before: number | null;
  footer?: ComponentChildren;
  trimmed?: boolean;
  transcriptLimited?: boolean;
  /** 有新消息因窗口已满没能显示：停在底部时自动重新加载最新一页，否则给出按钮。 */
  newer?: boolean;
  onReload?(): void;
  onAtBottom?(): void;
  onLoadOlder(): Promise<boolean | void>;
}) {
  const reloadRef = useRef(props.onReload);
  reloadRef.current = props.onReload;
  const reload = useCallback(() => reloadRef.current?.(), []);
  const detailCache = useMemo(() => new ToolDetailCache(), [props.paneId]);
  const box = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const pending = useRef(false);
  const anchor = useRef<ScrollAnchor | null>(null);
  const stick = useRef(true);
  const first = useRef(true);
  const autoLoads = useRef(0);

  // 确认卡展开、键盘升起时保持最新回复可见。正在翻历史时不改变阅读位置。
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (stick.current && !anchor.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (anchor.current) {
      if (props.before !== anchor.current.before) {
        const node = anchor.current.id ? findItemNode(el, anchor.current.id) : null;
        const rect = node?.getBoundingClientRect();
        const boxRect = el.getBoundingClientRect();
        if (node && rect && (anchor.current.hasRect || rect.height > 0 || rect.top !== boxRect.top)) {
          el.scrollTop += (rect.top - boxRect.top) - anchor.current.visualTop;
        } else {
          el.scrollTop = Math.max(0, anchor.current.top + (el.scrollHeight - anchor.current.height));
        }
        anchor.current = null;
      } else {
        anchor.current = captureAnchor(el, anchor.current.before);
      }
    } else if (stick.current || first.current) {
      el.scrollTop = el.scrollHeight;
    }
    first.current = false;
  }, [props.items, props.before, props.footer, props.pinnedQuestion]);

  useEffect(() => {
    if (props.newer && stick.current) props.onReload?.();
  }, [props.newer]);

  async function loadOlder() {
    const el = box.current;
    if (!el || props.before === null || pending.current) return;
    pending.current = true;
    setLoading(true);
    setLoadError('');
    anchor.current = captureAnchor(el, props.before);
    try {
      const changed = await props.onLoadOlder();
      if (changed === false) anchor.current = null;
    } catch {
      anchor.current = null;
      setLoadError(t('loadHistoryFailed'));
    } finally {
      pending.current = false;
      setLoading(false);
    }
  }

  // 内容不足一屏时没法往上滚动触发加载：自动补几页，之后仍可手动加载。
  useEffect(() => {
    const el = box.current;
    if (!el || props.before === null || pending.current || loadError || autoLoads.current >= AUTO_LOADS) return;
    if (el.clientHeight === 0 || el.scrollHeight > el.clientHeight) return;
    autoLoads.current++;
    void loadOlder();
  }, [props.items, props.before, loading]);

  function onScroll() {
    const el = box.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (stick.current) props.onAtBottom?.();
    if (anchor.current) anchor.current = captureAnchor(el, anchor.current.before);
    if (el.scrollTop < 200 && !loadError) void loadOlder();
  }

  let lastDivider = '';
  return (
    <div class="msgs" ref={box} onScroll={onScroll}>
      {props.before !== null && <button class="div" disabled={loading} onClick={() => void loadOlder()}>{loading ? t('loading') : t('loadEarlier')}</button>}
      {loadError && <div class="div" role="alert">{loadError}</div>}
      {props.transcriptLimited && <div class="div">{t('transcriptLimited')}</div>}
      {props.trimmed && <button class="div" onClick={props.onReload}>{t('chatTrimmed')}</button>}
      {props.items.map((it) => {
        if (it.id === props.pinnedQuestion) return null;
        const label = it.kind === 'user' ? timeLabel(it.ts) : '';
        const divider = label && label !== lastDivider ? label : '';
        if (divider) lastDivider = divider;
        return (
          <Fragment key={it.id}>
            {divider && <div class="div">{divider}</div>}
            {it.kind === 'user' && (it.images?.length || it.files?.length ? (
              <div class="me-group" data-item-id={it.id}>
                {it.text && <UserMessage text={messageExcerpt(it.text, it.excerpt)} />}
                <ChatImages images={it.images} paneId={props.paneId} />
                {it.files?.length ? (
                  <div class="attach-files">
                    {it.files.map((file, i) => <span key={i} class="attach-file"><span aria-hidden="true">📄 </span>{file.name}</span>)}
                  </div>
                ) : null}
              </div>
            ) : <UserMessage id={it.id} text={messageExcerpt(it.text, it.excerpt)} />)}
            {it.kind === 'assistant' && it.followUp && (
              <section class="question-history" data-item-id={it.id}>
                <div class="question-label"><span aria-hidden="true">?</span>{t('codexFollowUp')}</div>
                <AssistantMessage markdown={messageExcerpt(it.markdown, it.excerpt)} />
              </section>
            )}
            {it.kind === 'assistant' && !it.followUp && (
              it.images?.length ? <div data-item-id={it.id}>
                {it.markdown && <AssistantMessage markdown={messageExcerpt(it.markdown, it.excerpt)} />}
                <ChatImages images={it.images} paneId={props.paneId} />
              </div> : <AssistantMessage id={it.id} markdown={messageExcerpt(it.markdown, it.excerpt)} />
            )}
            {it.kind === 'compact' && <CompactNote id={it.id} text={messageExcerpt(it.text, it.excerpt)} />}
            {it.kind === 'tool' && <ToolRow item={it} paneId={props.paneId} cache={detailCache} onReload={reload} />}
          </Fragment>
        );
      })}
      {props.items.length === 0 && <div class="div">{props.transcriptLimited ? t('emptyPage') : t('emptyChat')}</div>}
      {props.footer}
      {props.newer && <button class="div newer" onClick={props.onReload}>{t('jumpLatest')}</button>}
    </div>
  );
}
