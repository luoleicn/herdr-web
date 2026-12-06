import { Fragment, type ComponentChildren } from 'preact';
import { memo } from 'preact/compat';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ChatItem } from '../../shared/types';
import { renderMarkdown } from '../markdown';
import { ToolRow } from './ToolRow';

const AssistantMessage = memo(({ markdown }: { markdown: string }) => (
  <div class="ai" dangerouslySetInnerHTML={{ __html: renderMarkdown(markdown) }} />
));

function timeLabel(ts: number | null): string {
  if (ts === null) return '';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return `${sameDay ? '今天' : `${d.getMonth() + 1}月${d.getDate()}日`} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function ChatView(props: {
  items: ChatItem[];
  before: number | null;
  footer?: ComponentChildren;
  trimmed?: boolean;
  transcriptLimited?: boolean;
  /** 有新消息因窗口已满没能显示：停在底部时自动重新加载最新一页，否则给出按钮。 */
  newer?: boolean;
  onReload?(): void;
  onLoadOlder(): Promise<void>;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const pending = useRef(false);
  const anchor = useRef<{ height: number; top: number; before: number } | null>(null);
  const stick = useRef(true);
  const first = useRef(true);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (anchor.current) {
      if (props.before !== anchor.current.before) {
        el.scrollTop = anchor.current.top + (el.scrollHeight - anchor.current.height);
        anchor.current = null;
      } else {
        anchor.current = { ...anchor.current, height: el.scrollHeight, top: el.scrollTop };
      }
    } else if (stick.current || first.current) {
      el.scrollTop = el.scrollHeight;
    }
    first.current = false;
  }, [props.items, props.before, props.footer]);

  useEffect(() => {
    if (props.newer && stick.current) props.onReload?.();
  }, [props.newer]);

  async function loadOlder() {
    const el = box.current;
    if (!el || props.before === null || pending.current) return;
    pending.current = true;
    setLoading(true);
    setLoadError('');
    anchor.current = { height: el.scrollHeight, top: el.scrollTop, before: props.before };
    try {
      await props.onLoadOlder();
    } catch {
      anchor.current = null;
      setLoadError('加载历史失败，点上方按钮重试');
    } finally {
      pending.current = false;
      setLoading(false);
    }
  }

  function onScroll() {
    const el = box.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (el.scrollTop < 200 && !loadError) void loadOlder();
  }

  let lastDivider = '';
  return (
    <div class="msgs" ref={box} onScroll={onScroll}>
      {props.before !== null && <button class="div" disabled={loading} onClick={() => void loadOlder()}>{loading ? '加载中…' : '加载更早的内容'}</button>}
      {loadError && <div class="div" role="alert">{loadError}</div>}
      {props.transcriptLimited && <div class="div">部分较长的记录已截断、分开显示或跳过</div>}
      {props.trimmed && <button class="div" onClick={props.onReload}>当前仅显示部分对话 · 重新加载最新一页</button>}
      {props.items.map((it) => {
        const label = it.kind === 'user' ? timeLabel(it.ts) : '';
        const divider = label && label !== lastDivider ? label : '';
        if (divider) lastDivider = divider;
        return (
          <Fragment key={it.id}>
            {divider && <div class="div">{divider}</div>}
            {it.kind === 'user' && <div class="me">{it.text}</div>}
            {it.kind === 'assistant' && <AssistantMessage markdown={it.markdown} />}
            {it.kind === 'tool' && <ToolRow item={it} />}
          </Fragment>
        );
      })}
      {props.items.length === 0 && <div class="div">{props.transcriptLimited ? '本页没有可显示的消息' : '还没有对话'}</div>}
      {props.footer}
      {props.newer && <button class="div newer" onClick={props.onReload}>有新消息 · 回到最新</button>}
    </div>
  );
}
