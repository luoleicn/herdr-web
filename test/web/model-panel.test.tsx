// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { api, ApiError } from '../../src/web/api.js';
import { ModelPanel } from '../../src/web/components/ModelPanel.js';
import type { ModelInfo } from '../../src/shared/types.js';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const info: ModelInfo = {
  models: [
    { id: 'big', label: 'Model Big', efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
    { id: 'small', label: 'Model Small', efforts: ['low', 'high'], defaultEffort: 'low' },
    { id: 'fixed', label: 'Model Fixed', efforts: [] },
  ],
  current: { id: 'big', label: 'Model Big 5', effort: 'max' },
  scope: 'default',
};

function open(value: ModelInfo | Error = info, props: Partial<Parameters<typeof ModelPanel>[0]> = {}) {
  const load = vi.spyOn(api, 'models').mockImplementation(async () => { if (value instanceof Error) throw value; return value; });
  const change = vi.spyOn(api, 'switchModel').mockResolvedValue({ ok: true, state: 'done' });
  const handlers = { onClose: vi.fn(), onNative: vi.fn(), onReconfirm: vi.fn() };
  const page = render(<ModelPanel paneId="w1:p1" agentId="agent" kind="claude" ready {...handlers} {...props} />);
  const radio = (name: string) => page.getByRole('radio', { name }) as HTMLInputElement;
  const apply = () => page.getByRole('button', { name: '切换' }) as HTMLButtonElement;
  return { page, load, change, radio, apply, ...handlers };
}

describe('model panel', () => {
  it('starts from the current choice and says it becomes the default', async () => {
    const { page, radio, apply } = open();
    await page.findByText('当前：Model Big 5 · 最高');
    expect([radio('Model Big').checked, radio('最高').checked, apply().disabled]).toEqual([true, true, true]);
    expect(page.getByText(/也会成为新会话的默认/)).toBeTruthy();
  });

  it('keeps the effort when the new model has it and falls back to that model’s default otherwise', async () => {
    const { page, radio, apply, change } = open();
    await page.findByText(/^当前/);
    fireEvent.click(radio('Model Small'));
    expect([radio('低').checked, page.queryByRole('radio', { name: '最高' })]).toEqual([true, null]);
    fireEvent.click(radio('高'));
    fireEvent.click(radio('Model Big'));
    expect(radio('高').checked).toBe(true);
    fireEvent.click(apply());
    await page.findByText('已切换到 Model Big · 高');
    expect(change).toHaveBeenCalledExactlyOnceWith('w1:p1', 'big', 'high', 'agent');
    expect(apply().disabled).toBe(true);
  });

  it('offers no effort for a model with a fixed one', async () => {
    const { page, radio, apply, change } = open();
    await page.findByText(/^当前/);
    fireEvent.click(radio('Model Fixed'));
    expect(page.getByText('这个模型不能调 effort')).toBeTruthy();
    fireEvent.click(apply());
    await waitFor(() => expect(change).toHaveBeenCalledWith('w1:p1', 'fixed', null, 'agent'));
  });

  it('names a current model that is not on the list without preselecting another', async () => {
    const { page, apply } = open({ ...info, scope: 'session', current: { id: null, label: 'Model Old', effort: 'high' } });
    await page.findByText('当前：Model Old · 高');
    expect(page.getAllByRole('radio').some((r) => (r as HTMLInputElement).checked)).toBe(false);
    expect(apply().disabled).toBe(true);
    expect(page.getByText(/只影响当前会话/)).toBeTruthy();
  });

  it('can be read but not used while the agent is working', async () => {
    const { page, radio } = open(info, { ready: false });
    await page.findByText(/^当前/);
    fireEvent.click(radio('Model Small'));
    expect((page.getByRole('button', { name: '任务结束后才能切换' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('closes for the approval card when the agent asks to confirm', async () => {
    const { page, radio, apply, change, onClose } = open();
    change.mockResolvedValue({ ok: true, state: 'confirm' });
    await page.findByText(/^当前/);
    fireEvent.click(radio('Model Small'));
    fireEvent.click(apply());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('does not claim success when the result is unknown or refused', async () => {
    const { page, radio, apply, change } = open();
    change.mockResolvedValueOnce({ ok: true, state: 'sent' }).mockRejectedValueOnce(new ApiError(409, 'model_rejected'));
    await page.findByText(/^当前/);
    fireEvent.click(radio('Model Small'));
    fireEvent.click(apply());
    await page.findByText(/没能确认结果/);
    fireEvent.click(apply());
    await page.findByText(/没有接受这个模型/);
    expect(page.queryByText(/已切换/)).toBeNull();
  });

  it('offers the agent’s own picker when there is no list, and a reconfirm when the agent changed', async () => {
    const empty = open({ models: [], current: null, scope: 'session' });
    fireEvent.click(await empty.page.findByRole('button', { name: '在当前窗格打开 /model' }));
    expect(empty.onNative).toHaveBeenCalledWith('/model');
    cleanup();
    const changed = open(new ApiError(409, 'agent_changed'));
    fireEvent.click(await changed.page.findByRole('button', { name: '重新确认会话' }));
    expect(changed.onReconfirm).toHaveBeenCalled();
  });
});
