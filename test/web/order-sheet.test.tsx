// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/preact';
import { api, ApiError } from '../../src/web/api.js';
import { machineOrder, machineSections, setMachineOrder } from '../../src/web/home-order.js';
import { AgentList } from '../../src/web/pages/AgentList.js';
import { handleServerMsg, snapshot } from '../../src/web/state.js';
import type { AgentsSnapshot } from '../../src/shared/types.js';
import { summary } from './fixtures.js';

const group = (workspaceId: string, label: string, machine?: string) => ({
  workspaceId, label, ...(machine ? { machine } : {}), agents: [summary({ paneId: `${workspaceId}:p1`, workspaceId, title: `${label} 的任务` })],
});
const home = (): AgentsSnapshot => ({
  herdr: 'ok', displayName: 'desk',
  groups: [group('w1', 'shop'), group('w2', 'notes'), group('w3', 'tools'), group('box~w1', 'render', 'box'), group('box~w2', 'train', 'box')],
  machines: [{ name: 'box', state: 'ok' }, { name: 'lab', state: 'unreachable' }],
});

const App = () => <AgentList snapshot={snapshot.value} live="open" displayName="desk" onResume={() => {}} onLogout={() => {}} />;

/** 每一行高 48，间隔 2。机器按它们的工作区数变高。 */
function layout() {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const height = (el: Element): number => el.classList.contains('order-machine') ? 50 * (el.querySelectorAll('.order-row').length + 1) : 48;
    let top = 100;
    if (this.hasAttribute('data-order')) for (let el = this.previousElementSibling; el; el = el.previousElementSibling) top += height(el) + 2;
    return new DOMRect(0, top, 300, this.hasAttribute('data-order') ? height(this) : 700);
  });
}

beforeEach(() => {
  snapshot.value = home();
  if (!('DOMRect' in globalThis)) {
    vi.stubGlobal('DOMRect', class { constructor(public left: number, public top: number, public width: number, public height: number) {} get bottom() { return this.top + this.height; } });
  }
});
afterEach(() => {
  cleanup();
  snapshot.value = null;
  setMachineOrder([]);
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function open() {
  const move = vi.spyOn(api, 'moveWorkspace').mockResolvedValue({ ok: true });
  const page = render(<App />);
  fireEvent.click(page.getByRole('button', { name: '设置' }));
  fireEvent.click(page.getByRole('button', { name: '调整顺序' }));
  const sheet = page.getByRole('dialog', { name: '调整顺序' });
  const rows = () => [...sheet.querySelectorAll('.order-row span')].map((el) => el.textContent);
  const machines = () => [...sheet.querySelectorAll('.order-h b')].map((el) => el.textContent);
  const grip = (name: string) => within(sheet).getByRole('button', { name: `移动 ${name}` }) as HTMLButtonElement;
  const homeOrder = () => [...page.container.querySelectorAll('.agent-home > section > .ws')].map((el) => el.firstElementChild!.textContent);
  const drag = (name: string, by: number, end = 'pointerUp' as 'pointerUp' | 'pointerCancel') => {
    const el = grip(name);
    fireEvent.pointerDown(el, { pointerId: 1, button: 0, clientY: 300 });
    fireEvent.pointerMove(el, { pointerId: 1, clientY: 300 + by });
    fireEvent[end](el, { pointerId: 1, clientY: 300 + by });
  };
  return { page, move, sheet, rows, machines, grip, drag, homeOrder };
}

describe('arranging the home screen', () => {
  it('drags a workspace within its machine, tells Herdr and shows the new order at once', async () => {
    layout();
    const { move, rows, drag, homeOrder, grip } = open();
    expect(rows()).toEqual(['shop', 'notes', 'tools', 'render', 'train']);
    drag('shop', 60);
    expect(move).toHaveBeenLastCalledWith('w1', 'w3');
    await waitFor(() => expect(rows()).toEqual(['notes', 'shop', 'tools', 'render', 'train']));
    expect(homeOrder().slice(0, 3)).toEqual(['notes', 'shop', 'tools']);
    await waitFor(() => expect(grip('notes').disabled).toBe(false));
    // 拖过头也只到这台机器的最后
    drag('notes', 900);
    expect(move).toHaveBeenLastCalledWith('w2', null);
    await waitFor(() => expect(rows()).toEqual(['shop', 'tools', 'notes', 'render', 'train']));
    await waitFor(() => expect(grip('train').disabled).toBe(false));
    drag('train', -40);
    expect(move).toHaveBeenLastCalledWith('box~w2', 'box~w1');
  });

  it('does nothing for a short or cancelled drag', () => {
    layout();
    const { move, rows, drag } = open();
    drag('shop', 15);
    drag('shop', 60, 'pointerCancel');
    expect(move).not.toHaveBeenCalled();
    expect(rows()).toEqual(['shop', 'notes', 'tools', 'render', 'train']);
  });

  it('keeps the list still under the finger while updates arrive', async () => {
    layout();
    const { rows, grip, move } = open();
    fireEvent.pointerDown(grip('shop'), { pointerId: 1, button: 0, clientY: 300 });
    fireEvent.pointerMove(grip('shop'), { pointerId: 1, clientY: 360 });
    const next = home();
    next.groups.splice(1, 1);
    handleServerMsg({ type: 'agents', snapshot: next });
    await new Promise((r) => setTimeout(r, 20));
    expect(rows()).toEqual(['shop', 'notes', 'tools', 'render', 'train']);
    fireEvent.pointerUp(grip('shop'), { pointerId: 1, clientY: 360 });
    expect(move).toHaveBeenCalledExactlyOnceWith('w1', 'w3');
    await waitFor(() => expect(rows()).toEqual(['shop', 'tools', 'render', 'train']));
  });

  it('puts the old order back and says why when Herdr refuses', async () => {
    const { move, rows, grip, page } = open();
    move.mockRejectedValue(new ApiError(503, 'machine_unavailable'));
    fireEvent.keyDown(grip('render'), { key: 'ArrowDown' });
    expect(move).toHaveBeenCalledExactlyOnceWith('box~w1', null);
    await page.findByText('远程机器暂时连不上，请稍后再试');
    expect(rows()).toEqual(['shop', 'notes', 'tools', 'render', 'train']);
  });

  it('moves whole machines on this phone only, including one that is offline', async () => {
    layout();
    const { move, machines, drag, homeOrder, sheet } = open();
    expect(machines()).toEqual(['desk', 'box', 'lab']);
    expect(sheet.textContent).toContain('连不上这台机器');
    drag('box', -150);
    await waitFor(() => expect(machines()).toEqual(['box', 'desk', 'lab']));
    drag('lab', -900);
    await waitFor(() => expect(machines()).toEqual(['lab', 'box', 'desk']));
    expect(homeOrder()).toEqual(['lab', 'renderbox', 'trainbox', 'shop', 'notes', 'tools']);
    expect(JSON.parse(localStorage.getItem('herdr-web:machine-order')!)).toEqual(['lab', 'box', '']);
    expect(move).not.toHaveBeenCalled();
  });

  it('is offered only when there is something to arrange', () => {
    snapshot.value = { herdr: 'ok', displayName: 'desk', groups: [group('w1', 'shop')] };
    const page = render(<App />);
    fireEvent.click(page.getByRole('button', { name: '设置' }));
    expect(page.queryByRole('button', { name: '调整顺序' })).toBeNull();
  });
});

describe('machine order', () => {
  it('keeps the gateway order for machines that were never arranged', () => {
    const names = (order: string[]) => machineSections(home(), order).map((m) => m.name);
    expect(names([])).toEqual(['', 'box', 'lab']);
    expect(names(['box', 'gone', ''])).toEqual(['box', '', 'lab']);
  });

  it('restores the saved order and survives damaged storage', async () => {
    localStorage.setItem('herdr-web:machine-order', '["box",3,""]');
    vi.resetModules();
    expect((await import('../../src/web/home-order.js')).machineOrder.value).toEqual(['box', '']);
    localStorage.setItem('herdr-web:machine-order', '{');
    vi.resetModules();
    expect((await import('../../src/web/home-order.js')).machineOrder.value).toEqual([]);
    expect(machineOrder.value).toEqual([]);
  });
});
