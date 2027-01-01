import type { RefObject } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from '../locale';

/** 手指离列表上下边缘这么近时，列表跟着滚动。 */
const EDGE = 56;
const SCROLL_STEP = 8;

/** list 区分同一页上的几个列表。 */
interface Drag<L> { list: L; index: number; to: number; dy: number; shift: number }
interface Grip<L> { list: L; index: number; to: number; y: number; startY: number; startScroll: number; boxes: DOMRect[]; frame: number }

export function moved<T>(items: T[], from: number, to: number): T[] {
  const next = [...items];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

/**
 * 用手柄拖动排序，也可以用上下方向键。每一项是同一个父元素下带 data-order 的元素，展开 place() 的属性；
 * 至少有两项时才画手柄。松手后调用 move，由调用方更新列表。
 */
export function useDragOrder<L>(scroller: RefObject<HTMLElement | null>, move: (list: L, from: number, to: number) => void | Promise<void>) {
  const [drag, setDrag] = useState<Drag<L> | null>(null);
  const grip = useRef<Grip<L> | null>(null);
  useEffect(() => () => { if (grip.current) cancelAnimationFrame(grip.current.frame); }, []);

  function follow() {
    const g = grip.current;
    if (!g) return;
    const own = g.boxes[g.index]!;
    const last = g.boxes.at(-1)!;
    const wanted = g.y - g.startY + scroller.current!.scrollTop - g.startScroll;
    const dy = Math.min(Math.max(wanted, g.boxes[0]!.top - own.top), last.bottom - own.bottom);
    const middle = (box: DOMRect) => box.top + box.height / 2;
    let to = g.index;
    while (to > 0 && own.top + dy < middle(g.boxes[to - 1]!)) to--;
    while (to < g.boxes.length - 1 && own.bottom + dy > middle(g.boxes[to + 1]!)) to++;
    g.to = to;
    const gap = g.boxes[1]!.top - g.boxes[0]!.bottom;
    setDrag({ list: g.list, index: g.index, to, dy, shift: own.height + gap });
  }

  function scrollAtEdge() {
    const g = grip.current;
    const box = scroller.current;
    if (!g || !box) return;
    const { top, bottom } = box.getBoundingClientRect();
    const at = box.scrollTop;
    if (g.y < top + EDGE) box.scrollTop -= SCROLL_STEP;
    else if (g.y > bottom - EDGE) box.scrollTop += SCROLL_STEP;
    if (box.scrollTop !== at) follow();
    g.frame = requestAnimationFrame(scrollAtEdge);
  }

  function release(drop: boolean) {
    const g = grip.current;
    if (!g) return;
    cancelAnimationFrame(g.frame);
    grip.current = null;
    setDrag(null);
    if (drop && g.to !== g.index) void move(g.list, g.index, g.to);
  }

  function handle(list: L, index: number, count: number, name: string, disabled = false) {
    return (
      <button type="button" class="order-grip" aria-label={t('moveItem', { name })} disabled={disabled}
        onPointerDown={(e) => {
          if (e.button !== 0 || grip.current) return;
          const item = e.currentTarget.closest('[data-order]')!;
          grip.current = {
            list, index, to: index, y: e.clientY, startY: e.clientY, startScroll: scroller.current!.scrollTop,
            boxes: [...item.parentElement!.children].map((el) => el.getBoundingClientRect()), frame: 0,
          };
          e.currentTarget.setPointerCapture?.(e.pointerId);
          follow();
          scrollAtEdge();
        }}
        onPointerMove={(e) => {
          if (!grip.current) return;
          grip.current.y = e.clientY;
          follow();
        }}
        onPointerUp={() => release(true)}
        onPointerCancel={() => release(false)}
        onKeyDown={(e) => {
          const to = index + (e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0);
          if (to === index || grip.current) return;
          e.preventDefault();
          const button = e.currentTarget;
          if (to >= 0 && to < count) void Promise.resolve(move(list, index, to)).then(() => button.focus());
        }}
      >
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 9h14M5 15h14" /></svg>
      </button>
    );
  }

  function place(list: L, index: number) {
    if (!drag || drag.list !== list) return {};
    if (index === drag.index) return { 'data-held': '', style: { transform: `translateY(${drag.dy}px)` } };
    const by = index > drag.index && index <= drag.to ? -drag.shift : index < drag.index && index >= drag.to ? drag.shift : 0;
    return { style: { transform: `translateY(${by}px)` } };
  }

  return { dragging: drag !== null, handle, place };
}
