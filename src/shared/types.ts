// 前后端共享类型与 WebSocket 消息。
import type { MachineStatus } from './machines.js';

export type AgentStatus = 'idle' | 'working' | 'blocked' | 'done' | 'unknown';

/** 手机上能新建的 agent。 */
export type LaunchKind = 'claude' | 'codex' | 'agy';
export const LAUNCH_KINDS: readonly LaunchKind[] = ['claude', 'codex', 'agy'];

export function isLaunchKind(kind: string): kind is LaunchKind {
  return LAUNCH_KINDS.some((value) => value === kind);
}

/** 只把额度和时间传给手机。时间戳均为毫秒，缺失的窗口不计为用完。 */
export interface QuotaWindow {
  /** 已过重置时间、新的数还没查到时为 null。 */
  remaining: number | null;
  resetsAt: number | null;
  /** 不是最近几分钟的数，用量可能已经变了 */
  stale?: true;
}

export interface QuotaGroup {
  label: string;
  fiveHour?: QuotaWindow;
  weekly?: QuotaWindow;
  /** 这个账号的套餐不含该模型的额度 */
  notIncluded?: true;
}

export interface UsageSnapshot {
  groups: QuotaGroup[];
  updatedAt: number | null;
  /** 不是当场查的，而是这个 Claude 会话的状态栏上次存下的 */
  source?: 'statusline';
  /** updating：先给上次的数，新的正在查；failed：这次没查到，仍是上次的数 */
  state?: 'updating' | 'failed';
}

/** Claude 侧边对话（/btw）里的一问一答。 */
export interface SideEntry {
  /** 提问已滚出屏幕时为 null。 */
  question: string | null;
  /** 还在回答时为 null。 */
  answer: string | null;
  /** 从屏幕上读到的，还没写进记录：没有 Markdown 标记，换行是猜的。 */
  live?: true;
}

export type SideQuestions = { version: string } & ({ unchanged: true } | {
  unchanged?: never;
  entries: SideEntry[];
  answering: boolean;
  /** 最后一条回答在电脑屏幕上放不下，只有一部分。 */
  cut?: true;
  /** 窗格太窄，侧边对话盖住了主输入框；看完要关掉。 */
  overlay?: true;
});

/** 可以切换到的模型。efforts 为空表示不能调。 */
export interface ModelChoice {
  id: string;
  label: string;
  efforts: string[];
  defaultEffort?: string;
}

export interface ModelInfo {
  models: ModelChoice[];
  /** 最近一次回复用的，或刚切换到的。不在列表里时 id 为 null，只显示名称。 */
  current: { id: string | null; label: string; effort: string | null } | null;
  /** session：只影响当前会话；default：同时成为新会话的默认。 */
  scope: 'session' | 'default';
}

/** confirm：agent 要求再次确认，由确认卡片处理；sent：已发送，但没能从画面确认结果。 */
export type ModelSwitched = { ok: true; state: 'done' | 'confirm' | 'sent' };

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
  truncated?: true;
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
  /** 最近 10 分钟内完成过任务（done 或 idle 且当前会话有有效 completion_seq）。 */
  recentlyDone: boolean;
  chatMode: 'chat' | 'terminal';
  /** 主对话省略。只传类型，不传 Codex 的线程标识。 */
  codexThread?: 'side' | 'review';
  /** 只在运行中且找到对话记录时有：这一轮第几步（开头读不到时为 null）和开始时间。 */
  turn?: { steps: number | null; startedAt: number | null };
}

export interface WorkspaceGroup {
  workspaceId: string;
  label: string;
  /** 工作区所在的远程机器；本机的工作区没有这一项。 */
  machine?: string;
  agents: AgentSummary[];
}

export interface AgentsSnapshot {
  herdr: 'ok' | 'unavailable' | 'incompatible';
  displayName: string;
  groups: WorkspaceGroup[];
  /** 配置了远程机器时才有：每台机器当前的情况。 */
  machines?: MachineStatus[];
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

/** 一处改动：每行以 ' '、'+'、'-' 开头，同 unified diff。Codex 的补丁格式不带行号，这时为 null。 */
export interface DiffHunk {
  oldStart: number | null;
  newStart: number | null;
  lines: string[];
}

/**
 * agent 用编辑工具改的一个文件。path 是对话记录里的路径（通常是绝对路径）。
 * 增删行数按完整改动算；cut 表示因长度上限，hunks 没有给全。
 */
export interface FileDiff {
  path: string;
  op: 'edit' | 'add' | 'delete' | 'move';
  to?: string;
  added: number;
  removed: number;
  hunks: DiffHunk[];
  cut?: true;
}

export const CHANGE_RISKS = ['delete', 'outside', 'deps', 'secretFile', 'ops', 'secret', 'tests'] as const;
export type ChangeRisk = (typeof CHANGE_RISKS)[number];

/** 「一件事」：agent 写一段说明后接着做的编辑；why 是那段说明的第一句。 */
export interface ChangeGroup {
  why: string | null;
  edits: Array<FileDiff & { risks: ChangeRisk[] }>;
}

/** 这一轮最后一次测试或构建：命令、是否成功，以及从输出里认出的通过和失败数。 */
export interface CheckRun {
  kind: 'test' | 'build';
  command: string;
  ok: boolean;
  passed: number | null;
  failed: number | null;
}

export interface TurnChanges {
  mode: 'changes';
  /** 读到了这一轮的开头；为 false 时只含读到的后半部分。 */
  complete: boolean;
  groups: ChangeGroup[];
  checks: CheckRun[];
  /** 改到的文件数（不重复）和总增删行数。 */
  files: number;
  added: number;
  removed: number;
  /** 改动太多，部分 diff 没有给出。 */
  cut: boolean;
}

export type ChangesResponse = TurnChanges | { mode: 'unsupported' };

/** 仓库里还没提交的一个文件，路径是绝对路径。hidden 说明为什么没有给内容。 */
export type UncommittedFile = ChangeGroup['edits'][number] & { hidden?: 'secret' | 'binary' | 'large' | 'mode' };

export interface Uncommitted {
  mode: 'uncommitted';
  /** 仓库目录。 */
  root: string;
  /** 当前分支；不在分支上时为 null。 */
  branch: string | null;
  edits: UncommittedFile[];
  files: number;
  added: number;
  removed: number;
  cut: boolean;
  /** 文件太多，没有全部列出。 */
  more: boolean;
}

/** none：agent 的目录不在 git 仓库里。 */
export type UncommittedResponse = Uncommitted | { mode: 'none' };

export interface ToolDetails {
  input: string;
  output: string | null;
  diff?: FileDiff[];
}

export type ChatItem = (
  /** textToken：很长的消息只带开头，全文点开时用它读取。 */
  | { kind: 'user'; id: string; ts: number | null; text: string; excerpt?: true; midTurn?: true; textToken?: string }
  | { kind: 'assistant'; id: string; ts: number | null; markdown: string; excerpt?: true; followUp?: true }
  /** agent 干活途中的进度小结，不是正式回复：不算这一轮的回答，也不进首页预览。 */
  | { kind: 'note'; id: string; ts: number | null; text: string }
  /** 上下文压缩后写进记录的摘要：不是用户发的，默认收起。 */
  | { kind: 'compact'; id: string; ts: number | null; text: string; excerpt?: true; textToken?: string }
  | {
      kind: 'tool';
      id: string;
      ts: number | null;
      name: string;
      summary: string;
      status: 'ok' | 'error' | 'pending' | 'unavailable';
      input: string;
      output: string | null;
      /** 大段输入、输出和补丁按需读取。此时 diff 只带文件及增删统计。 */
      detailToken?: string;
      resultOnly?: true;
      /** 编辑工具改的文件；有它时不再显示原始输入。 */
      diff?: FileDiff[];
    }
) & { images?: ChatImage[]; files?: ChatFile[] };

export interface ChatPage {
  mode: 'chat';
  codexThread?: 'side';
  items: ChatItem[];
  before: number | null;
  end: number;
  transcriptId: string;
  limited?: true;
  /** 锚点跳转加载历史片段时，当前窗口末尾之后仍有更新的内容。 */
  hasNewer?: true;
}

export interface PromptIndexItem {
  id: string;
  offset: number;
  ts: number | null;
  preview: string;
  images?: number;
  files?: number;
}

export interface PromptIndex {
  mode: 'prompts';
  transcriptId: string;
  items: PromptIndexItem[];
  truncated?: true;
}

export type PromptsResponse = PromptIndex | { mode: 'unsupported' };

export interface ChatCursor {
  after: number;
  transcriptId: string;
}

export interface Activity {
  elapsedSec: number | null;
  tokens: string | null;
}

export interface PendingAttachment {
  kind: 'image' | 'file';
  name: string;
}

export interface PendingInput {
  id: string;
  text: string;
  truncated?: true;
  mode: 'steer' | 'queue' | 'unknown';
  state: 'submitted' | 'observed';
  attachments?: PendingAttachment[];
}

export interface PendingInputs {
  items: PendingInput[];
  more?: number;
  partial?: true;
}

/** 显示不了对话的原因。只传代码，说明文字由手机按当前语言显示。 */
export const TRANSCRIPT_REASONS = [
  'claudeMissing', 'noConversation', 'codexNoId', 'codexUnconfirmed', 'codexBusy', 'codexMissing', 'codexReview',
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
  /** 网关签发的可操作卡片标识，纯文本兜底卡片没有。 */
  id?: string;
  title: string;
  detail: string;
  options: DialogOption[];
  /** Claude 的多选题：按数字只切换勾选，另有「提交」。 */
  multiSelect?: true;
}

/** Codex 可在继续工作时追问。current=0 表示问题收在输入框上方。 */
export interface CodexQuestion {
  id: string;
  current: number;
  total: number;
  title: string;
  options: { key: string; label: string }[];
  focused?: string;
  otherKey?: string;
  draft?: string;
  canSkip?: true;
}

export type QuestionAction =
  | { action: 'open' | 'previous' | 'next' | 'skip' | 'submit' | 'backspace' }
  | { action: 'choose'; key: string }
  | { action: 'answer'; text: string };

export interface ScreenSnapshot {
  paneId: string;
  question?: CodexQuestion;
  /** 等待确认且 Codex 输入框为空时，只允许尝试打开追问。 */
  questionShortcut?: string;
  /** 需要手动操作时绑定用户看到的当前画面，包含光标位置和选中状态。 */
  frameId?: string;
  text: string;
  revision: number;
  dialog: Dialog | null;
  /** 仅供聊天视图使用，不含终端历史。 */
  dialogOnly?: true;
  viewport?: true;
}

export type ClientKey =
  | 'Esc' | 'Enter' | 'Up' | 'Down' | 'Left' | 'Right' | 'Tab' | 'ShiftTab' | 'Backspace' | 'CtrlC'
  | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | 'y' | 'n';

export const DIALOG_KEYS = ['Up', 'Down', 'Left', 'Right', 'Tab', 'Backspace', 'Esc', 'Enter', 'y', 'n'] as const;
export type DialogInput = { key: typeof DIALOG_KEYS[number] } | { text: string };

/** 手机此刻显示的页面：显示不了对话的原因（能显示时为 null），以及有没有拿到可以写入的 agent 标识。 */
export interface ShownPage {
  reason: TranscriptReason | null;
  verified: boolean;
}

/** page 在加载期间省略。网关发现它过时后发 chat_reset，手机重新加载。 */
export type WatchState = Partial<ChatCursor> & { page?: ShownPage };

export type ClientMsg =
  | ({ type: 'watch'; paneId: string | null; terminal: boolean; viewport?: true } & WatchState)
  | { type: 'ping' };

export interface AgentsDelta {
  type: 'agents_delta';
  changed: AgentSummary[];
  /** 新增、删除、换组、重排或改名时附带列表结构。 */
  layout?: Array<{ workspaceId: string; label: string; machine?: string; panes: string[] }>;
}

export type ServerMsg =
  | AgentsDelta
  | { type: 'agents'; snapshot: AgentsSnapshot }
  | { type: 'chat_upsert'; paneId: string; items: ChatItem[]; end: number }
  | { type: 'chat_reset'; paneId: string }
  | { type: 'activity'; paneId: string; activity: Activity | null }
  /** Claude Code 在输入框里给出的下一句建议；没有时为 null。 */
  | { type: 'suggestion'; paneId: string; text: string | null }
  | { type: 'pending_inputs'; paneId: string; transcriptId?: string; pending: PendingInputs | null }
  | { type: 'screen'; snapshot: ScreenSnapshot }
  | { type: 'pong' };
