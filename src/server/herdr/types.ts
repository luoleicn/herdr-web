// herdr socket API 中本项目用到的原始结构（协议 22，已对真实 socket 核实）。
import type { AgentStatus } from '../../shared/types.js';

/** 网关允许调用的 herdr 方法。focus 类方法刻意不在其中。 */
export type HerdrMethod =
  | 'workspace.list'
  | 'agent.list'
  | 'session.snapshot'
  | 'pane.read'
  | 'pane.process_info'
  | 'agent.prompt'
  | 'agent.send_keys'
  | 'pane.send_text'
  | 'agent.wait';

export interface RawAgent {
  pane_id: string;
  workspace_id: string;
  tab_id: string;
  agent: string;
  agent_status: AgentStatus;
  agent_session?: { agent: string; kind: 'id' | 'path'; value: string };
  cwd: string;
  terminal_title_stripped?: string;
  revision: number;
  state_change_seq: number;
  completion_seq?: number;
}

export interface RawWorkspace {
  workspace_id: string;
  number: number;
  label: string;
}

export interface RawPaneRead {
  text: string;
  revision: number;
  truncated: boolean;
}

export interface AgentListResult { type: 'agent_list'; agents: RawAgent[] }
export interface WorkspaceListResult { type: 'workspace_list'; workspaces: RawWorkspace[] }
export interface PaneReadResult { type: 'pane_read'; read: RawPaneRead }
export interface SnapshotResult { type: 'session_snapshot'; snapshot: { version: string; protocol: number } }
export interface ProcessInfoResult {
  process_info: { foreground_processes: Array<{ pid: number; name: string; argv: string[] }> };
}
