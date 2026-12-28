import type { AgentSummary, AgentsDelta, AgentsSnapshot, ServerMsg } from '../../shared/types.js';

/** 每个连接先收快照。WebSocket 有序，后续变更仅相对上一次广播，不维护客户端历史。 */
export class AgentFeed {
  private snapshot: AgentsSnapshot | null = null;
  private full: string | null = null;
  private layoutKey = '';
  private machinesKey = 'null';
  private fingerprints = new Map<string, string>();
  agents = new Map<string, AgentSummary>();

  get available() { return this.snapshot?.herdr === 'ok'; }

  initial(): string | null {
    if (!this.snapshot) return null;
    return this.full ??= JSON.stringify({ type: 'agents', snapshot: this.snapshot } satisfies ServerMsg);
  }

  update(next: AgentsSnapshot): string | null {
    const machinesKey = JSON.stringify(next.machines ?? null);
    const fresh = this.snapshot?.herdr !== next.herdr || this.snapshot.displayName !== next.displayName ||
      machinesKey !== this.machinesKey;
    const changed: AgentSummary[] = [];
    const agents = new Map<string, AgentSummary>();
    const fingerprints = new Map<string, string>();
    const layout = next.groups.map(({ workspaceId, label, machine, agents: rows }) => ({
      workspaceId, label, ...(machine ? { machine } : {}), panes: rows.map((a) => {
        const key = JSON.stringify(a);
        agents.set(a.paneId, a);
        fingerprints.set(a.paneId, key);
        if (this.fingerprints.get(a.paneId) !== key) changed.push(a);
        return a.paneId;
      }),
    }));
    const layoutKey = JSON.stringify(layout);
    const reordered = layoutKey !== this.layoutKey;
    if (!fresh && !reordered && !changed.length) return null;

    this.snapshot = next;
    this.full = null;
    this.layoutKey = layoutKey;
    this.machinesKey = machinesKey;
    this.fingerprints = fingerprints;
    this.agents = agents;
    if (fresh || changed.length === agents.size) return this.initial();
    return JSON.stringify({ type: 'agents_delta', changed, ...(reordered ? { layout } : {}) } satisfies AgentsDelta);
  }
}
