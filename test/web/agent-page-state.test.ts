import { describe, expect, it } from 'vitest';
import { initialPageState, pageReducer, type PageEvent, type PageState } from '../../src/web/agent-page-state.js';

const run = (events: PageEvent[], from: PageState = initialPageState) => events.reduce(pageReducer, from);
const chat = { mode: 'chat' } as const;
const terminal = (reason: string) => ({ mode: 'terminal', reason }) as const;

describe('agent page state', () => {
  it('starts loading the chat view', () => {
    expect(initialPageState).toEqual({ load: 'loading', reason: '', agentId: null, view: 'chat', preferChat: true, terminalPending: false });
  });

  it('shows the conversation once it loads', () => {
    expect(run([{ type: 'loaded', page: chat, agentId: 'a', panelOpen: false }]))
      .toMatchObject({ load: 'ready', reason: '', agentId: 'a', view: 'chat' });
  });

  it('switches to the terminal when the conversation cannot be shown', () => {
    expect(run([{ type: 'loaded', page: terminal('codexNoId'), agentId: 'a', panelOpen: false }]))
      .toMatchObject({ load: 'ready', reason: 'codexNoId', view: 'terminal', preferChat: true });
  });

  it('stays in the chat view while a new agent has no conversation yet', () => {
    expect(run([{ type: 'loaded', page: terminal('noConversation'), agentId: 'a', panelOpen: false }]))
      .toMatchObject({ reason: 'noConversation', view: 'chat', terminalPending: false });
  });

  it('waits for the command panel to close before switching to the terminal', () => {
    const open = run([{ type: 'loaded', page: terminal('codexNoId'), agentId: 'a', panelOpen: true }]);
    expect(open).toMatchObject({ view: 'chat', terminalPending: true });
    expect(pageReducer(open, { type: 'panelClosed' })).toMatchObject({ view: 'terminal', terminalPending: false });
  });

  it('does not switch when the conversation loaded before the panel closed', () => {
    const s = run([
      { type: 'loaded', page: terminal('codexNoId'), agentId: 'a', panelOpen: true },
      { type: 'reload' },
      { type: 'loaded', page: chat, agentId: 'a', panelOpen: true },
      { type: 'panelClosed' },
    ]);
    expect(s).toMatchObject({ view: 'chat', reason: '', terminalPending: false });
  });

  it('closing a panel with nothing pending changes nothing', () => {
    const s = run([{ type: 'loaded', page: chat, agentId: 'a', panelOpen: false }]);
    expect(pageReducer(s, { type: 'panelClosed' })).toBe(s);
  });

  it('a reload forgets the agent and reason but keeps the view and preference', () => {
    const s = run([
      { type: 'loaded', page: terminal('codexNoId'), agentId: 'a', panelOpen: false },
      { type: 'chose', view: 'terminal' },
      { type: 'reload' },
    ]);
    expect(s).toEqual({ load: 'loading', reason: '', agentId: null, view: 'terminal', preferChat: false, terminalPending: false });
  });

  it('marks a failed load', () => {
    expect(run([{ type: 'failed' }])).toMatchObject({ load: 'failed' });
  });

  it('a recheck that finds the conversation returns to the chat view unless the user chose the terminal', () => {
    const waiting = run([{ type: 'loaded', page: terminal('codexNoId'), agentId: null, panelOpen: false }]);
    expect(pageReducer(waiting, { type: 'probed', page: chat, agentId: 'a', panelOpen: false }))
      .toMatchObject({ view: 'chat', reason: '', agentId: 'a' });
    const chose = pageReducer(waiting, { type: 'chose', view: 'terminal' });
    expect(pageReducer(chose, { type: 'probed', page: chat, agentId: 'a', panelOpen: false })).toMatchObject({ view: 'terminal', reason: '' });
    expect(pageReducer(waiting, { type: 'probed', page: chat, agentId: 'a', panelOpen: true })).toMatchObject({ view: 'terminal' });
  });

  it('a recheck that still cannot show the conversation only updates the reason', () => {
    const waiting = run([{ type: 'loaded', page: terminal('codexNoId'), agentId: null, panelOpen: false }]);
    expect(pageReducer(waiting, { type: 'probed', page: terminal('codexBusy'), agentId: 'a', panelOpen: false }))
      .toMatchObject({ view: 'terminal', reason: 'codexBusy', agentId: 'a' });
  });

  it('when the list confirms a conversation, returns to the chat view if the user prefers it', () => {
    const s = run([{ type: 'loaded', page: terminal('codexNoId'), agentId: 'a', panelOpen: false }]);
    expect(pageReducer(s, { type: 'chatConfirmed' })).toMatchObject({ view: 'chat' });
    const chose = pageReducer(s, { type: 'chose', view: 'terminal' });
    expect(pageReducer(chose, { type: 'chatConfirmed' })).toMatchObject({ view: 'terminal' });
  });

  it('records the view the user chose as their preference', () => {
    expect(run([{ type: 'chose', view: 'terminal' }])).toMatchObject({ view: 'terminal', preferChat: false });
    expect(run([{ type: 'chose', view: 'terminal' }, { type: 'chose', view: 'chat' }])).toMatchObject({ view: 'chat', preferChat: true });
  });
});
