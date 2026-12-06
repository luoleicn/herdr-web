import { describe, it, expect } from 'vitest';
import { parseRoute, agentHash, newAgentHash, NEW_WORKSPACE_HASH } from '../../src/web/router.js';

describe('router', () => {
  it('parses routes', () => {
    expect(parseRoute('')).toEqual({ name: 'list' });
    expect(parseRoute('#/')).toEqual({ name: 'list' });
    expect(parseRoute('#/agent/w1%3Ap3')).toEqual({ name: 'agent', paneId: 'w1:p3' });
    expect(parseRoute('#/login')).toEqual({ name: 'login' });
    expect(parseRoute('#/enroll')).toEqual({ name: 'enroll' });
    expect(parseRoute('#/whatever')).toEqual({ name: 'list' });
    expect(parseRoute('#/agent/%E0%A4%A')).toEqual({ name: 'list' });
  });

  it('builds agent hash', () => {
    expect(agentHash('w1:p3')).toBe('#/agent/w1%3Ap3');
  });

  it('parses and builds launch routes', () => {
    expect(parseRoute('#/new-workspace')).toEqual({ name: 'new-workspace' });
    expect(parseRoute('#/workspace/w3/new')).toEqual({ name: 'new-agent', workspaceId: 'w3', rootPaneId: null });
    expect(parseRoute('#/workspace/w3/new?root=w3%3Ap1')).toEqual({ name: 'new-agent', workspaceId: 'w3', rootPaneId: 'w3:p1' });
    expect(parseRoute('#/workspace/%E0%A4%A/new')).toEqual({ name: 'list' });
    expect(NEW_WORKSPACE_HASH).toBe('#/new-workspace');
    expect(newAgentHash('w3')).toBe('#/workspace/w3/new');
    expect(newAgentHash('w3', 'w3:p1')).toBe('#/workspace/w3/new?root=w3%3Ap1');
  });
});
