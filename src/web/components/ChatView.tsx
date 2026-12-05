import { Fragment, type ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ChatItem } from '../../shared/types';
import { renderMarkdown } from '../markdown';
import { ToolRow } from './ToolRow';

function timeLabel(ts: number | null): string {
  if (ts === null) return '';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return `${sameDay ? '今天' : `${d.getMonth() + 1}月${d.getDate()}日`} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function ChatView(props: { items: ChatItem[]; before: number | null; footer?: ComponentChildren; onLoadOlder(): Promise<void> }) {
  const box = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(false);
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

  async function loadOlder() {
    const el = box.current;
    if (!el || props.before === null || loading) return;
    setLoading(true);
    anchor.current = { height: el.scrollHeight, top: el.scrollTop, before: props.before };
    try {
      await props.onLoadOlder();
    } catch {
      anchor.current = null;
    } finally {
      setLoading(false);
    }
  }

  function onScroll() {
    const el = box.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (el.scrollTop < 200) void loadOlder();
  }

  let lastDivider = '';
  return (
    <div class="msgs" ref={box} onScroll={onScroll}>
      {props.before !== null && <button class="div" disabled={loading} onClick={() => void loadOlder()}>{loading ? '加载中…' : '加载更早的内容'}</button>}
      {props.items.map((it) => {
        const label = it.kind === 'user' ? timeLabel(it.ts) : '';
        const divider = label && label !== lastDivider ? label : '';
        if (divider) lastDivider = divider;
        return (
          <Fragment key={it.id}>
            {divider && <div class="div">{divider}</div>}
            {it.kind === 'user' && <div class="me">{it.text}</div>}
            {it.kind === 'assistant' && <div class="ai" dangerouslySetInnerHTML={{ __html: renderMarkdown(it.markdown) }} />}
            {it.kind === 'tool' && <ToolRow item={it} />}
          </Fragment>
        );
      })}
      {props.items.length === 0 && <div class="div">还没有对话</div>}
      {props.footer}
    </div>
  );
}
