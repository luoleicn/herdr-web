import { CHAT_EXCERPT_SUFFIX } from '../../shared/generated-copy';
import { language, t } from '../locale';
import { Fragment, type ComponentChildren } from 'preact';
import { memo } from 'preact/compat';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ChatItem } from '../../shared/types';
import { api, ApiError } from '../api';
import { renderMarkdown, renderMessageText } from '../markdown';
import { turnEnds, type TurnEnd } from '../turn-ends';
import { ToolDetailCache, ToolRow, ToolSequence, groupTools } from './ToolRow';
import { ChatImages } from './ChatImages';
import { MessageBody } from './MessageBody';

/** 超过这么多行或字的消息（多半是贴的日志）先折叠，只露出开头几行。 */
const FOLD_LINES = 12;
const FOLD_CHARS = 600;

/** stale：对话记录已经换了，这条消息的位置失效，要重新加载整页。 */
type FullTextState = 'idle' | 'loading' | 'failed' | 'stale';

/** 网关只发了开头的长消息：点开时读全文，读到后留在这条消息里。 */
function useFullText(paneId: string, token: string | undefined) {
  const [full, setFull] = useState<string | null>(null);
  const [state, setState] = useState<FullTextState>('idle');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    setFull(null);
    setState('idle');
    return () => pending.current?.abort();
  }, [paneId, token]);
  async function load(): Promise<boolean> {
    if (!token || full !== null) return true;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const timeout = setTimeout(() => controller.abort(), 12_000);
    setState('loading');
    try {
      const { text } = await api.message(paneId, token, controller.signal);
      if (pending.current !== controller) return false;
      setFull(text);
      setState('idle');
      return true;
    } catch (err) {
      if (pending.current === controller) setState(err instanceof ApiError && err.code === 'transcript_changed' ? 'stale' : 'failed');
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }
  return { full, state, load };
}

interface FullTextProps {
  /** 这条消息所在的窗格，以及读全文用的标识；消息是整段发来的时候没有标识。 */
  paneId?: string;
  token?: string;
  onReload?(): void;
}

const UserMessage = memo(({ id, text: head, userPrompt, flash, paneId = '', token, onReload }: {
  id?: string; text: string; userPrompt?: boolean; flash?: boolean;
} & FullTextProps) => {
  const full = useFullText(paneId, token);
  const text = full.full ?? head;
  const long = Boolean(token) || text.length > FOLD_CHARS || text.split('\n').length > FOLD_LINES;
  const [open, setOpen] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const toggled = useRef(false);
  // 收起后把按钮留在眼前，不让页面跳到后面去
  useLayoutEffect(() => {
    if (!toggled.current) return;
    toggled.current = false;
    if (!open) more.current?.scrollIntoView?.({ block: 'nearest' });
  }, [open]);
  const cls = [long && !open ? 'me folded' : 'me', flash ? 'prompt-flash' : ''].filter(Boolean).join(' ');
  const bubble = (
    <div
      class={cls}
      data-item-id={id}
      data-user-prompt={userPrompt ? '1' : undefined}
      dangerouslySetInnerHTML={{ __html: renderMessageText(text) }}
    />
  );
  if (!long) return bubble;
  return (
    <>
      {bubble}
      <button ref={more} class="me-more" aria-expanded={open} disabled={full.state === 'loading'} onClick={() => {
        toggled.current = true;
        if (open) setOpen(false);
        else if (full.state === 'stale') onReload?.();
        else if (!token || full.full !== null) setOpen(true);
        else void full.load().then((ok) => { if (ok) setOpen(true); });
      }}>
        {open ? t('showLess') : t(({ idle: 'showAll', loading: 'loading', failed: 'loadRetry', stale: 'toolStale' } as const)[full.state])}
      </button>
    </>
  );
});

/** 进度小结一般一两句话，直接显示；超过这么多字的先折叠。 */
const NOTE_FOLD_CHARS = 400;

const ProgressNote = memo(({ id, text }: { id: string; text: string }) => {
  const [open, setOpen] = useState(false);
  const long = text.length > NOTE_FOLD_CHARS;
  return (
    <div class="progress-note" data-item-id={id}>
      <div class={long && !open ? 'ai folded' : 'ai'} dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} />
      {long && <button aria-expanded={open} onClick={() => setOpen(!open)}>{open ? t('showLess') : t('showAll')}</button>}
    </div>
  );
});

/** 压缩上下文留下的摘要很长：只占一行，点开才显示。 */
function CompactNote({ id, text, paneId = '', token, onReload }: { id: string; text: string } & FullTextProps) {
  const [open, setOpen] = useState(false);
  const full = useFullText(paneId, token);
  // 只发来开头的摘要不显示半截：读到全文再显示
  const body = token ? full.full : text;
  return (
    <div class="compact" data-item-id={id}>
      <button class="div" aria-expanded={open} onClick={() => {
        if (!open) void full.load();
        setOpen(!open);
      }}>
        {t('compacted')}<span aria-hidden="true">{open ? ' ▾' : ' ▸'}</span>
      </button>
      {open && (body !== null
        ? <div class="ai compact-body" dangerouslySetInnerHTML={{ __html: renderMarkdown(body) }} />
        : full.state === 'stale'
          ? <button class="div" onClick={onReload}>{t('toolStale')}</button>
          : full.state === 'failed'
            ? <button class="div" onClick={() => void full.load()}>{t('loadRetry')}</button>
            : <div class="div" role="status">{t('loading')}</div>)}
    </div>
  );
}

/** 没有人往上翻时，最多自动加载几页更早的内容。 */
const AUTO_LOADS = 3;
/** 离顶部不到这么多屏就去取上一页：一次往返约 0.3 秒，到顶再取会停住。 */
const AHEAD_SCREENS = 3;
const NEAR_TOP_PX = 200;
/** 连续往上翻过这么多像素才算在翻历史，排除贴底时的小幅位移。 */
const REVIEW_PX = 40;
/** 浏览器不会自己保持位置时（iOS 26 及以前），滑动中改 scrollTop 会打断惯性，停下这么久才插入。 */
const SETTLE_MS = 150;

/** 上方插入内容时浏览器会自己保持位置，滑动也不受影响。停在最顶上时它不管，仍要靠脚本补。 */
function keepsPosition(): boolean {
  return typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('overflow-anchor', 'auto');
}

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

function sameDay(a: number, b: number): boolean {
  return new Date(a).toDateString() === new Date(b).toDateString();
}

function clock(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function timeLabel(ts: number | null): string {
  if (ts === null) return '';
  const d = new Date(ts);
  const day = sameDay(ts, Date.now()) ? t('today') : t('monthDay', {
    month: language.value === 'en' ? monthName.format(d) : d.getMonth() + 1,
    day: d.getDate(),
  });
  return `${day} ${clock(ts)}`;
}

/** 提问上方已有日期，同一天结束的只写时刻。看不到提问时，不是今天的要带上日期。 */
function endLabel(end: TurnEnd, startTimesOnly: boolean): string {
  const time = sameDay(end.at, end.startedAt ?? Date.now()) ? clock(end.at) : timeLabel(end.at);
  return t(startTimesOnly || end.startOnly ? 'turnEndedAround' : 'turnEnded', { time });
}

function messageExcerpt(text: string, excerpt: true | undefined): string {
  return excerpt && text.endsWith(CHAT_EXCERPT_SUFFIX)
    ? text.slice(0, -CHAT_EXCERPT_SUFFIX.length) + t('excerpt')
    : text;
}

/** 正在等人确认的那一步。这一轮有好几步没结束时分不清是哪一步，不标。 */
export function waitingTool(items: ChatItem[]): string | null {
  let found: string | null = null;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.kind === 'user' && !it.midTurn) break;
    if (it.kind !== 'tool' || it.status !== 'pending') continue;
    if (found) return null;
    found = it.id;
  }
  return found;
}

export function ChatView(props: {
  paneId: string;
  items: ChatItem[];
  pinnedQuestion?: string;
  before: number | null;
  /** 正在等人确认；对话里那一步还没有执行 */
  needsInput?: boolean;
  footer?: ComponentChildren;
  /** agent 已停下来：最后一轮也可以标出结束时间。 */
  settled?: boolean;
  /** 记录里只有每一步开始的时间（AGY），结束时间写成「约」。 */
  startTimesOnly?: boolean;
  trimmed?: boolean;
  transcriptLimited?: boolean;
  /** 有新消息因窗口已满没能显示：停在底部时自动重新加载最新一页，否则给出按钮。 */
  newer?: boolean;
  /** 当前展示的是历史片段（末尾已被截断），在底部给出回到最新按钮。 */
  tailDropped?: boolean;
  /** 索引跳转目标：seq 递增后滚动定位并短暂高亮对应气泡。 */
  jumpTarget?: { id: string; seq: number } | null;
  /** 注册一个只读函数，供打开索引时即时计算当前视口最接近的用户提问 ID。 */
  onRegisterActivePrompt?(getter: (() => string | null) | null): void;
  onReload?(): void;
  onAtBottom?(): void;
  /** 取上一页。返回的函数把它放进列表；返回 false 表示这一页已经作废。 */
  onLoadOlder(): Promise<(() => boolean) | null | void>;
}) {
  const reloadRef = useRef(props.onReload);
  reloadRef.current = props.onReload;
  const reload = useCallback(() => reloadRef.current?.(), []);
  const detailCache = useMemo(() => new ToolDetailCache(), [props.paneId]);
  // 窗口末尾还有没显示的消息时，看到的最后一条不是这一轮的结尾
  const lastSettled = Boolean(props.settled && !props.newer && !props.tailDropped);
  const ends = useMemo(() => turnEnds(props.items, lastSettled), [props.items, lastSettled]);
  const rows = useMemo(() => groupTools(props.items), [props.items]);
  const waitingId = props.needsInput && !props.newer && !props.tailDropped ? waitingTool(props.items) : null;
  const box = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [flashId, setFlashId] = useState<string | null>(null);
  const pending = useRef(false);
  const anchor = useRef<ScrollAnchor | null>(null);
  const stick = useRef(true);
  const first = useRef(true);
  const autoLoads = useRef(0);
  const lastJumpSeq = useRef(0);
  const suppressTopLoad = useRef(false);
  const latest = useRef(props);
  latest.current = props;
  /** 取回来还没放进列表的一页。 */
  const held = useRef<{ insert(): boolean; before: number } | null>(null);
  const retry = useRef<ReturnType<typeof setTimeout>>(undefined);
  const inserted = useRef(false);
  const touched = useRef(false);
  const touching = useRef(false);
  const scrolledAt = useRef(0);
  /** 上次的位置，以及这一段连续往上翻的起点。 */
  const lastTop = useRef(0);
  const upFrom = useRef(0);

  useEffect(() => {
    if (!props.onRegisterActivePrompt) return;
    props.onRegisterActivePrompt(() => {
      const el = box.current;
      if (!el) return null;
      const boxRect = el.getBoundingClientRect();
      let current: string | null = null;
      let firstVisible: string | null = null;
      for (const node of el.querySelectorAll<HTMLElement>('[data-user-prompt="1"]')) {
        const id = node.dataset.itemId ?? null;
        if (!id) continue;
        const rect = node.getBoundingClientRect();
        if (rect.top <= boxRect.top + 80) current = id;
        else if (!firstVisible && rect.top < boxRect.bottom) firstVisible = id;
      }
      return current ?? firstVisible;
    });
    return () => props.onRegisterActivePrompt?.(null);
  }, [props.onRegisterActivePrompt]);

  useEffect(() => {
    if (!flashId) return;
    const timer = setTimeout(() => setFlashId(null), 1300);
    return () => clearTimeout(timer);
  }, [flashId]);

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
    const jump = props.jumpTarget;
    if (jump && jump.seq !== lastJumpSeq.current) {
      const node = findItemNode(el, jump.id);
      if (node) {
        lastJumpSeq.current = jump.seq;
        anchor.current = null;
        stick.current = false;
        first.current = false;
        suppressTopLoad.current = true;
        const boxRect = el.getBoundingClientRect();
        const nodeRect = node.getBoundingClientRect();
        if (nodeRect.height > 0 || nodeRect.top !== boxRect.top) {
          el.scrollTop = Math.max(0, el.scrollTop + (nodeRect.top - boxRect.top) - 10);
        } else if (typeof node.scrollIntoView === 'function') {
          node.scrollIntoView({ block: 'start' });
        }
        setFlashId(jump.id);
        return;
      }
    }
    if (anchor.current) {
      if (props.before !== anchor.current.before) {
        const node = anchor.current.id ? findItemNode(el, anchor.current.id) : null;
        const rect = node?.getBoundingClientRect();
        const boxRect = el.getBoundingClientRect();
        if (node && rect && (anchor.current.hasRect || rect.height > 0 || rect.top !== boxRect.top)) {
          const drift = (rect.top - boxRect.top) - anchor.current.visualTop;
          if (Math.abs(drift) >= 1) el.scrollTop += drift;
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
  }, [props.items, props.before, props.footer, props.pinnedQuestion, props.jumpTarget, lastSettled]);

  useEffect(() => {
    if (props.newer && stick.current) props.onReload?.();
  }, [props.newer]);

  function release() {
    clearTimeout(retry.current);
    held.current = null;
    pending.current = false;
    setLoading(false);
  }

  // 等待期间换了一页（重新加载、索引跳转、记录被裁掉），留着的这一页接不上了
  useEffect(() => {
    if (held.current && held.current.before !== props.before) release();
  }, [props.before]);
  useEffect(() => () => clearTimeout(retry.current), []);

  function insertHeld() {
    const el = box.current;
    const page = held.current;
    if (!el || !page) return;
    clearTimeout(retry.current);
    if (latest.current.before !== page.before) return release();
    // 已经滑回下面就先留着，等再翻上来：窗口满时插入会裁掉末尾，可能正是在看的消息
    if (el.scrollTop > el.clientHeight * AHEAD_SCREENS) return;
    const moving = touching.current || performance.now() - scrolledAt.current < SETTLE_MS;
    if (el.scrollTop < 0 || (moving && !keepsPosition())) {
      retry.current = setTimeout(insertHeld, SETTLE_MS);
      return;
    }
    anchor.current = captureAnchor(el, page.before);
    inserted.current = page.insert();
    if (!inserted.current) anchor.current = null;
    release();
  }

  async function loadOlder() {
    const before = latest.current.before;
    if (!box.current || before === null || pending.current) return;
    pending.current = true;
    setLoading(true);
    setLoadError('');
    try {
      const insert = await latest.current.onLoadOlder();
      if (!insert) return release();
      held.current = { insert, before };
      insertHeld();
    } catch {
      release();
      setLoadError(t('loadHistoryFailed'));
    }
  }

  // 两种情况等不到往上翻的滚动事件，自动接着取：内容不足一屏；刚插入的一页太小，人还停在最顶上。
  useEffect(() => {
    const el = box.current;
    const again = inserted.current;
    inserted.current = false;
    if (!el || props.before === null || pending.current || loadError || suppressTopLoad.current || autoLoads.current >= AUTO_LOADS) return;
    if (el.clientHeight === 0) return;
    if (el.scrollHeight > el.clientHeight && !(again && el.scrollTop < NEAR_TOP_PX)) return;
    autoLoads.current++;
    void loadOlder();
  }, [props.items, props.before, loading]);

  function onUserInteract() {
    suppressTopLoad.current = false;
    touched.current = true;
  }

  function onTouch(event: TouchEvent) {
    touching.current = event.touches.length > 0;
    if (touching.current) onUserInteract();
  }

  function onScroll() {
    const el = box.current;
    if (!el) return;
    scrolledAt.current = performance.now();
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (stick.current) props.onAtBottom?.();
    if (anchor.current) anchor.current = captureAnchor(el, anchor.current.before);
    // 顶部和底部的回弹不算翻动
    const top = Math.max(0, Math.min(el.scrollTop, el.scrollHeight - el.clientHeight));
    const down = top > lastTop.current;
    if (down) upFrom.current = top;
    lastTop.current = top;
    if (suppressTopLoad.current) {
      upFrom.current = top;
      if (el.scrollTop >= NEAR_TOP_PX) suppressTopLoad.current = false;
      return;
    }
    if (held.current) return insertHeld();
    if (loadError || down) return;
    // 贴着底部时只有很短的对话才会离顶部这么近，到顶再取
    const reach = stick.current ? NEAR_TOP_PX : Math.max(NEAR_TOP_PX, el.clientHeight * AHEAD_SCREENS);
    const reviewing = upFrom.current - top >= REVIEW_PX || (touched.current && top < NEAR_TOP_PX);
    if (top >= reach || !reviewing || pending.current) return;
    autoLoads.current = 0;
    void loadOlder();
  }

  let lastDivider = '';
  return (
    <div class="msgs" ref={box} onScroll={onScroll} onTouchStart={onTouch} onTouchEnd={onTouch} onTouchCancel={onTouch} onWheel={onUserInteract} onPointerDown={onUserInteract}>
      {props.before !== null && <button class="div" disabled={loading} onClick={() => void loadOlder()}>{loading ? t('loading') : t('loadEarlier')}</button>}
      {loadError && <div class="div" role="alert">{loadError}</div>}
      {props.transcriptLimited && <div class="div">{t('transcriptLimited')}</div>}
      {props.trimmed && <button class="div" onClick={props.onReload}>{t('chatTrimmed')}</button>}
      {rows.map((it) => {
        if (it.id === props.pinnedQuestion) return null;
        const label = it.kind === 'user' ? timeLabel(it.ts) : '';
        const divider = label && label !== lastDivider ? label : '';
        if (divider) lastDivider = divider;
        const isUserPrompt = it.kind === 'user' && !it.midTurn;
        const isFlashing = flashId === it.id;
        const end = ends.get(it.kind === 'sequence' ? it.steps.at(-1)!.id : it.id);
        return (
          <Fragment key={it.id}>
            {divider && <div class="div">{divider}</div>}
            {it.kind === 'user' && (it.images?.length || it.files?.length ? (
              <div class={isFlashing ? 'me-group prompt-flash' : 'me-group'} data-item-id={it.id} data-user-prompt={isUserPrompt ? '1' : undefined}>
                {it.text && <UserMessage text={messageExcerpt(it.text, it.excerpt)} paneId={props.paneId} token={it.textToken} onReload={reload} />}
                <ChatImages images={it.images} paneId={props.paneId} />
                {it.files?.length ? (
                  <div class="attach-files">
                    {it.files.map((file, i) => <span key={i} class="attach-file"><span aria-hidden="true">📄 </span>{file.name}</span>)}
                  </div>
                ) : null}
              </div>
            ) : (
              <UserMessage id={it.id} userPrompt={isUserPrompt} flash={isFlashing} text={messageExcerpt(it.text, it.excerpt)}
                paneId={props.paneId} token={it.textToken} onReload={reload} />
            ))}
            {it.kind === 'assistant' && it.followUp && (
              <section class="question-history" data-item-id={it.id}>
                <div class="question-label"><span aria-hidden="true">?</span>{t('codexFollowUp')}</div>
                <MessageBody markdown={messageExcerpt(it.markdown, it.excerpt)} />
              </section>
            )}
            {it.kind === 'assistant' && !it.followUp && (
              it.images?.length ? <div data-item-id={it.id}>
                {it.markdown && <MessageBody markdown={messageExcerpt(it.markdown, it.excerpt)} />}
                <ChatImages images={it.images} paneId={props.paneId} />
              </div> : <MessageBody id={it.id} markdown={messageExcerpt(it.markdown, it.excerpt)} />
            )}
            {it.kind === 'note' && <ProgressNote id={it.id} text={it.text} />}
            {it.kind === 'compact' && (
              <CompactNote id={it.id} text={messageExcerpt(it.text, it.excerpt)} paneId={props.paneId} token={it.textToken} onReload={reload} />
            )}
            {it.kind === 'sequence' && <ToolSequence steps={it.steps} paneId={props.paneId} cache={detailCache} onReload={reload} />}
            {it.kind === 'tool' && <ToolRow item={it} waiting={it.id === waitingId} paneId={props.paneId} cache={detailCache} onReload={reload} />}
            {end && <div class="div turn-end">{endLabel(end, props.startTimesOnly === true)}</div>}
          </Fragment>
        );
      })}
      {props.items.length === 0 && <div class="div">{props.transcriptLimited ? t('emptyPage') : t('emptyChat')}</div>}
      {props.footer}
      {(props.newer || props.tailDropped) && (
        <button class="div newer" onClick={props.onReload}>
          {props.newer ? t('jumpLatest') : t('backToLatest')}
        </button>
      )}
    </div>
  );
}
