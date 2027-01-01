import { useEffect, useRef, useState } from 'preact/hooks';
import type { AgentsSnapshot } from '../../shared/types';
import { api, launchErrorText } from '../api';
import { LOCAL, machineOrder, machineProblems, machineSections, setMachineOrder } from '../home-order';
import { t } from '../locale';
import { reorderWorkspaces } from '../state';

/** 手指离列表上下边缘这么近时，列表跟着滚动。 */
const EDGE = 56;
const SCROLL_STEP = 8;

/** list 是机器名，表示那台机器的工作区；null 表示机器本身。 */
interface Drag { list: string | null; index: number; to: number; dy: number; shift: number }
interface Grip { list: string | null; index: number; to: number; y: number; startY: number; startScroll: number; boxes: DOMRect[]; frame: number }

function moved<T>(items: T[], from: number, to: number): T[] {
  const next = [...items];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

/** 调整首页上机器和工作区的顺序。 */
export function OrderSheet(props: { snapshot: AgentsSnapshot; displayName: string; onClose(): void }) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  const grip = useRef<Grip | null>(null);
  const sections = machineSections(props.snapshot, machineOrder.value);
  // 拖动期间不跟着列表更新，免得手指下的那一行换了位置
  const shown = useRef(sections);
  if (!drag) shown.current = sections;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing) props.onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.onClose]);
  useEffect(() => () => { if (grip.current) cancelAnimationFrame(grip.current.frame); }, []);

  async function move(list: string | null, from: number, to: number) {
    if (from === to) return;
    if (list === null) {
      setMachineOrder(moved(shown.current.map((m) => m.name), from, to));
      return;
    }
    const before = shown.current.find((m) => m.name === list)!.groups.map((g) => g.workspaceId);
    const after = moved(before, from, to);
    setBusy(true);
    setError('');
    reorderWorkspaces(after);
    try {
      await api.moveWorkspace(after[to]!, after[to + 1] ?? null);
    } catch (err) {
      reorderWorkspaces(before);
      setError(launchErrorText(err));
    } finally {
      setBusy(false);
    }
  }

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
    if (drop) void move(g.list, g.index, g.to);
  }

  function handle(list: string | null, index: number, count: number, name: string) {
    return (
      <button type="button" class="order-grip" aria-label={t('moveItem', { name })} disabled={busy && list !== null}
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
          if (to >= 0 && to < count) void move(list, index, to).then(() => button.focus());
        }}
      >
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 9h14M5 15h14" /></svg>
      </button>
    );
  }

  function place(list: string | null, index: number) {
    if (!drag || drag.list !== list) return {};
    if (index === drag.index) return { 'data-held': '', style: { transform: `translateY(${drag.dy}px)` } };
    const by = index > drag.index && index <= drag.to ? -drag.shift : index < drag.index && index >= drag.to ? drag.shift : 0;
    return { style: { transform: `translateY(${by}px)` } };
  }

  const machines = shown.current;
  return (
    <div class="changes" role="dialog" aria-label={t('arrange')}>
      <div class="changes-h">
        <b>{t('arrange')}</b>
        <span class="sum" />
        <button type="button" class="x" aria-label={t('close')} onClick={props.onClose}>×</button>
      </div>
      <div class="changes-body" ref={scroller}>
        <div class="changes-note">{t('arrangeHint')}{machines.length > 1 && t('arrangeMachines')}</div>
        {error && <div class="comp-error" role="alert"><span>{error}</span></div>}
        <div class={`order-machines${drag ? ' sorting' : ''}`}>
          {machines.map((m, i) => (
            <section key={`machine:${m.name}`} class="order-machine" data-order {...place(null, i)}>
              {machines.length > 1 && (
                <div class="order-h">
                  <b>{m.name === LOCAL ? props.displayName : m.name}</b>
                  {handle(null, i, machines.length, m.name === LOCAL ? props.displayName : m.name)}
                </div>
              )}
              {m.groups.length > 0 ? (
                <div class="order-rows">
                  {m.groups.map((g, n) => (
                    <div key={g.workspaceId} class="order-row" data-order {...place(m.name, n)}>
                      <span>{g.label}</span>
                      {m.groups.length > 1 && handle(m.name, n, m.groups.length, g.label)}
                    </div>
                  ))}
                </div>
              ) : (
                <div class="order-none">{m.state === 'ok' ? t('noWorkspaces') : t(machineProblems[m.state], { name: m.name })}</div>
              )}
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
