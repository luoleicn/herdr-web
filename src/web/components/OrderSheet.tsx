import { useEffect, useRef, useState } from 'preact/hooks';
import type { AgentsSnapshot } from '../../shared/types';
import { api, launchErrorText } from '../api';
import { LOCAL, machineOrder, machineProblems, machineSections, setMachineOrder } from '../home-order';
import { t } from '../locale';
import { reorderWorkspaces } from '../state';
import { moved, useDragOrder } from './DragOrder';

/** 调整首页上机器和工作区的顺序。 */
export function OrderSheet(props: { snapshot: AgentsSnapshot; displayName: string; onClose(): void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  // 列表是机器名，表示那台机器的工作区；null 表示机器本身
  const { dragging, handle, place } = useDragOrder<string | null>(scroller, move);
  const sections = machineSections(props.snapshot, machineOrder.value);
  // 拖动期间不跟着列表更新，免得手指下的那一行换了位置
  const shown = useRef(sections);
  if (!dragging) shown.current = sections;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing) props.onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.onClose]);

  async function move(list: string | null, from: number, to: number) {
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
        <div class={`order-machines${dragging ? ' sorting' : ''}`}>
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
                      {m.groups.length > 1 && handle(m.name, n, m.groups.length, g.label, busy)}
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
