// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, waitFor, fireEvent } from '@testing-library/preact';
import { AgentDetail } from '../../src/web/pages/AgentDetail.js';
import { liveState, snapshot } from '../../src/web/state.js';
import { summary } from './fixtures.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  liveState.value = 'connecting';
});

function stubFetch() {
  const f = vi.fn(async (url: string) => {
    const body = String(url).includes('/chat') ? { mode: 'chat', items: [], before: null } : { ok: true };
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', f);
  return f;
}

const liveStub = () => ({ watch: vi.fn(), touch: vi.fn(), resume: vi.fn(), close: vi.fn() });

describe('AgentDetail', () => {
  it('shows pause state and resumes on tap', async () => {
    stubFetch();
    const live = liveStub();
    liveState.value = 'paused';
    const { findByText } = render(<AgentDetail paneId="w1:p1" agent={summary({ paneId: 'w1:p1' })} live={live} />);
    fireEvent.click(await findByText('已暂停，点一下继续'));
    expect(live.resume).toHaveBeenCalled();
  });

  it('shows offline state', async () => {
    stubFetch();
    liveState.value = 'offline';
    const { findByText } = render(<AgentDetail paneId="w1:p1" agent={summary({ paneId: 'w1:p1' })} live={liveStub()} />);
    await findByText('电脑离线');
  });

  it('re-fetches the chat when the connection reopens', async () => {
    const f = stubFetch();
    liveState.value = 'open';
    render(<AgentDetail paneId="w1:p1" agent={summary({ paneId: 'w1:p1' })} live={liveStub()} />);
    const chats = () => f.mock.calls.filter((c) => String(c[0]).includes('/chat')).length;
    await waitFor(() => expect(chats()).toBe(1));
    liveState.value = 'hidden';
    await new Promise((r) => setTimeout(r, 20));
    liveState.value = 'open';
    await waitFor(() => expect(chats()).toBe(2));
    expect(snapshot.value).toBeNull();
  });
});
