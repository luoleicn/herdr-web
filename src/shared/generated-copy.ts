export const DEFAULT_DIALOG_TITLE = '需要你确认';

export const UNTITLED_SESSION = '未命名会话';
export const UNTITLED_SESSION_EN = 'Untitled session';
export const TOOL_IMAGE_LABEL = '工具图片';
export const CHAT_EXCERPT_SUFFIX = '…（这条消息已截断）';

export const TRANSCRIPT_REASONS = {
  claudeMissing: '找不到这个 Claude 会话的对话记录',
  codexNoConversation: '还没有对话，发出第一条消息后显示',
  codexNoId: '无法确认这个 Codex 的对话：在它的窗格里运行一次 /title，加入 thread-id',
  codexUnconfirmed: '无法从近期记录中唯一确定这个 Codex 的对话',
  codexBusy: 'Codex 状态库正忙，等待确认当前对话',
  codexMissing: '找不到 Codex 对话记录',
  agyUnreported: '等待 Herdr 上报 Antigravity CLI 会话，请在终端发出一条消息',
  agyMissing: '找不到当前 Antigravity CLI 会话记录',
  unsupported: '这种 agent 暂时只支持终端视图',
} as const;
