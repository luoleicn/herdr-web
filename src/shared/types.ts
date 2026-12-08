// 前后端共享类型与 WebSocket 消息。

export type AgentStatus = 'idle' | 'working' | 'blocked' | 'done' | 'unknown';

/** 手机上能新建的 agent。 */
export type LaunchKind = 'claude' | 'codex' | 'agy';
export const LAUNCH_KINDS: readonly LaunchKind[] = ['claude', 'codex', 'agy'];

/** 选目录时的提醒：家目录、根目录、不在任何 git 仓库里。只提醒，不拦。 */
export type DirWarning = 'home' | 'root' | 'not_project' | null;

export interface DirInfo {
  path: string;
  name: string;
  isGitRepo: boolean;
  warning: DirWarning;
}

/** 新建 agent 的结果：ready 已就绪；blocked 启动时就在问问题（第一条消息留作草稿）。 */
export interface StartResult {
  paneId: string;
  state: 'ready' | 'blocked';
  firstMessage: 'sent' | 'draft' | 'none';
}

export interface CreatedWorkspace {
  workspaceId: string;
  rootPaneId: string;
}

export interface LaunchOptions {
  home: string;
  agents: Array<{ kind: LaunchKind; label: string; resumable: boolean }>;
  recentDirs: Array<DirInfo & { lastUsedAt: number }>;
  workspaces: Array<{ workspaceId: string; label: string; mainDir: string | null }>;
}

export interface WorkspaceLaunchInfo {
  workspaceId: string;
  label: string;
  defaultDir: DirInfo;
  usedDirs: DirInfo[];
}

/** 「接着做」列表的一项。token 是网关给的不透明标识，不是真实会话 ID。 */
export interface SessionItem {
  token: string;
  agent: 'claude' | 'codex';
  title: string;
  untitled?: true;
  cwd: string;
  cwdName: string;
  lastActiveAt: number;
  runningPaneId: string | null;
  maybeRunningPaneId: string | null;
}

export interface SessionList {
  here: SessionItem[];
  other: SessionItem[];
}

export type StartResponse = StartResult | { state: 'running'; paneId: string };

export interface DirListing extends DirInfo {
  parent: string | null;
  entries: Array<{ name: string; path: string; isGitRepo: boolean }>;
  truncated: boolean;
}

export interface AgentSummary {
  paneId: string;
  workspaceId: string;
  kind: string;
  title: string;
  cwd: string;
  cwdName: string;
  status: AgentStatus;
  preview: string;
  lastActivityAt: number | null;
  unseen: boolean;
  chatMode: 'chat' | 'terminal';
  /** 只在运行中且找到对话记录时有：这一轮第几步（开头读不到时为 null）和开始时间。 */
  turn?: { steps: number | null; startedAt: number | null };
}

export interface WorkspaceGroup {
  workspaceId: string;
  label: string;
  agents: AgentSummary[];
}

export interface AgentsSnapshot {
  herdr: 'ok' | 'unavailable' | 'incompatible';
  displayName: string;
  groups: WorkspaceGroup[];
}

export interface ChatImage {
  id: string;
  label: string;
  toolImage?: true;
  /** 从手机发出的附件；读不到时显示「附件已过期」。 */
  attachment?: true;
}

/** 从手机发出的非图片附件，只显示文件名。 */
export interface ChatFile {
  name: string;
}

export type ChatItem = (
  | { kind: 'user'; id: string; ts: number | null; text: string; excerpt?: true }
  | { kind: 'assistant'; id: string; ts: number | null; markdown: string; excerpt?: true }
  | {
      kind: 'tool';
      id: string;
      ts: number | null;
      name: string;
      summary: string;
      status: 'ok' | 'error' | 'pending' | 'unavailable';
      input: string;
      output: string | null;
      resultOnly?: true;
    }
) & { images?: ChatImage[]; files?: ChatFile[] };

export interface ChatPage {
  mode: 'chat';
  items: ChatItem[];
  before: number | null;
  end: number;
  transcriptId: string;
  limited?: true;
}

export interface ChatCursor {
  after: number;
  transcriptId: string;
}

export interface Activity {
  elapsedSec: number | null;
  tokens: string | null;
}

/** 显示不了对话的原因。只传代码，说明文字由手机按当前语言显示。 */
export const TRANSCRIPT_REASONS = [
  'claudeMissing', 'noConversation', 'codexNoId', 'codexUnconfirmed', 'codexBusy', 'codexMissing',
  'agyUnreported', 'agyMissing', 'unsupported',
] as const;
export type TranscriptReason = (typeof TRANSCRIPT_REASONS)[number];

export interface TerminalOnly {
  mode: 'terminal';
  reason: TranscriptReason;
}

export type AgentPage = (ChatPage | TerminalOnly) & { agentId: string | null };

export interface DialogOption {
  key: string;
  label: string;
  labelZh: string | null;
  /** input：要自己输入文字的选项（Claude 选择题的 Type something.），按数字只会把光标移进文本框。 */
  role: 'allow' | 'allow_session' | 'deny' | 'input' | 'other';
  /** 多选题选项是否已勾上；不是多选题的选项没有这一项。 */
  checked?: boolean;
}

export interface Dialog {
  title: string;
  detail: string;
  options: DialogOption[];
  /** Claude 的多选题：按数字只切换勾选，另有「提交」。 */
  multiSelect?: true;
}

export interface ScreenSnapshot {
  paneId: string;
  text: string;
  revision: number;
  dialog: Dialog | null;
  viewport?: true;
}

export type ClientKey =
  | 'Esc' | 'Enter' | 'Up' | 'Down' | 'Left' | 'Right' | 'Tab' | 'ShiftTab' | 'Backspace' | 'CtrlC'
  | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | 'y' | 'n';

export type ClientMsg =
  | { type: 'watch'; paneId: string | null; terminal: boolean; viewport?: true; after?: number; transcriptId?: string }
  | { type: 'ping' };

export type ServerMsg =
  | { type: 'agents'; snapshot: AgentsSnapshot }
  | { type: 'chat_upsert'; paneId: string; items: ChatItem[]; end: number }
  | { type: 'chat_reset'; paneId: string }
  | { type: 'activity'; paneId: string; activity: Activity | null }
  | { type: 'screen'; snapshot: ScreenSnapshot }
  | { type: 'pong' };
