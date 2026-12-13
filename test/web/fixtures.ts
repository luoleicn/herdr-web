import type { AgentSummary, AgentsSnapshot } from '../../src/shared/types.js';

export function summary(p: Partial<AgentSummary> & { paneId: string }): AgentSummary {
  return {
    workspaceId: 'w1', kind: 'claude', title: '修复登录页布局错位', cwd: '/repo/my-project', cwdName: 'my-project',
    status: 'idle', preview: '文档已更新', lastActivityAt: null, recentlyDone: false, chatMode: 'chat', ...p,
  };
}

export function snapshot(): AgentsSnapshot {
  return {
    herdr: 'ok',
    displayName: 'my-workstation',
    groups: [
      {
        workspaceId: 'w1',
        label: 'my-project',
        agents: [
          summary({ paneId: 'w1:p1', status: 'blocked', preview: 'rm -rf dist' }),
          summary({ paneId: 'w1:p2', status: 'working', kind: 'codex' }),
          summary({ paneId: 'w1:p3', status: 'working' }),
          summary({ paneId: 'w1:p4', status: 'done', recentlyDone: true }),
          summary({ paneId: 'w1:p5', status: 'idle' }),
        ],
      },
      { workspaceId: 'w2', label: 'infra', agents: [] },
    ],
  };
}
