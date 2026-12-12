// CLI 以 user 消息记录的中断标记和中途回答，仍属于原来的一轮。
const CONTINUATIONS = ['[Request interrupted by user', '<turn_aborted>', '<send_user_message_question_reply>'];

export function startsTurnText(text: string): boolean {
  const head = text.trimStart();
  return head.length > 0 && !CONTINUATIONS.some((marker) => head.startsWith(marker));
}
