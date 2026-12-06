import { describe, it, expect } from 'vitest';
import { HerdrShapeError, normalizeCreated, normalizePanes } from '../../src/server/herdr/types.js';

describe('herdr creation types', () => {
  it('normalizes pane.list and drops malformed entries', () => {
    const panes = normalizePanes({
      type: 'pane_list',
      panes: [
        { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', cwd: '/repo/p', focused: true, agent_status: 'idle' },
        { pane_id: 'w1:p2', workspace_id: 'w1', tab_id: 'w1:t2' },
        { workspace_id: 'w1' },
        null,
      ],
    });
    expect(panes).toEqual([
      { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', cwd: '/repo/p', focused: true },
      { pane_id: 'w1:p2', workspace_id: 'w1', tab_id: 'w1:t2', cwd: '', focused: false },
    ]);
    expect(() => normalizePanes({ panes: null })).toThrow(HerdrShapeError);
  });

  it('reads ids from a creation result', () => {
    expect(normalizeCreated({
      type: 'workspace_created',
      workspace: { workspace_id: 'w3' },
      tab: { tab_id: 'w3:t1', workspace_id: 'w3' },
      root_pane: { pane_id: 'w3:p1' },
    })).toEqual({ workspaceId: 'w3', tabId: 'w3:t1', rootPaneId: 'w3:p1' });
    expect(normalizeCreated({ type: 'tab_created', tab: { tab_id: 'w1:t4', workspace_id: 'w1' }, root_pane: { pane_id: 'w1:p9' } }))
      .toEqual({ workspaceId: 'w1', tabId: 'w1:t4', rootPaneId: 'w1:p9' });
    expect(() => normalizeCreated({ tab: {} })).toThrow(HerdrShapeError);
    expect(() => normalizeCreated(null)).toThrow(HerdrShapeError);
  });
});
