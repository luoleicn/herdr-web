import { describe, expect, it } from 'vitest';
import { readCodexQuestion } from '../../src/server/agents/codex-question.js';
import { parseCodexRecords, isCodexTurnStart } from '../../src/server/transcripts/codex.js';

const queue = '• Queued follow-up inputs\n';
const pending = queue + '  ? 3 questions\n    shift+← to answer\n\n› Ask Codex to do anything\nFixture · Working';
const choices = queue + '\n\n  1 of 3\n  选择示例主题。\n\n  › 1. 白色\n    2. 跟随系统\n    3. Other\n\n' +
  '  enter submit   ^] skip   shift+→ main prompt   shift+← next question';
const free = queue + '\n\n请填写标题\n\nType your answer\n\nenter submit   ^] skip\nshift+→ main prompt';

describe('Codex async question screen', () => {
  it('detects only the actual question queue, not history or a message quoting the shortcut', () => {
    expect(readCodexQuestion(pending)).toMatchObject({ current: 0, total: 3, options: [] });
    expect(readCodexQuestion(pending.replace('3 questions', '1 question'))).toMatchObject({ total: 1 });
    expect(readCodexQuestion(pending.replace(queue, ''))).toBeNull();
    expect(readCodexQuestion(pending.replace('shift+←', 'shift+→'))).toBeNull();
    expect(readCodexQuestion('• Queued follow-up inputs\n↳ sample text\n›')).toBeNull();
    expect(readCodexQuestion('› Ask Codex to do anything\n' + choices.replace(queue, ''))).toBeNull();
    expect(readCodexQuestion(choices + '\n› next prompt')).toBeNull();
  });

  it('binds the question, options, number and selection, ignoring unrelated work updates', () => {
    const q = readCodexQuestion(choices)!;
    expect(q).toMatchObject({ current: 1, total: 3, title: '选择示例主题。', canSkip: true, focused: '1',
      options: [{ key: '1', label: '白色' }, { key: '2', label: '跟随系统' }], otherKey: '3' });
    expect(readCodexQuestion('◦ Working (8s)\n' + choices)).toEqual(q);
    expect(readCodexQuestion(choices.replace('白色', '深色'))?.id).not.toBe(q.id);
    expect(readCodexQuestion(choices.replace('1 of 3', '1 of 2'))?.id).not.toBe(q.id);
    expect(readCodexQuestion(choices.replace('› 1', '1').replace('2.', '› 2.'))?.id).not.toBe(q.id);
    expect(readCodexQuestion(choices.replace('1 of 3', '2 of 3').replace('main prompt', 'prev question'))).toMatchObject({ current: 2 });
    expect(readCodexQuestion(choices.replace('1 of 3', '2 of 3'))).toBeNull();
    expect(readCodexQuestion(choices.replace('1. 白色', '1. 白色\n     换行'))?.options[0]?.label).toBe('白色\n换行');
  });

  it('distinguishes active text answers, drafts and the Other option', () => {
    expect(readCodexQuestion(free)).toMatchObject({ title: '请填写标题', current: 1, total: 1, draft: '' });
    expect(readCodexQuestion(free.replace('Type your answer', '示例标题'))?.draft).toBe('示例标题');
    const custom = choices.replace('› 1.', '1.').replace('3. Other', '› 3. Other');
    expect(readCodexQuestion(custom)).toMatchObject({ draft: '', focused: '3', otherKey: '3' });
    expect(readCodexQuestion(custom.replace('3. Other', '3. 我的回答'))?.draft).toBe('我的回答');
  });

  it('isolates the active column, even with an unrelated numbered list in the other column', () => {
    const split = (left: boolean) => choices.split('\n').map((l) => left ? l + '  │ › 1. unrelated' : '  2. unrelated │ ' + l).join('\n');
    expect(readCodexQuestion(split(true))).toEqual(readCodexQuestion(choices));
    expect(readCodexQuestion(split(false), true)).toEqual(readCodexQuestion(choices));
    expect(readCodexQuestion(split(false))).toBeNull();
    expect(readCodexQuestion(split(true), true)).toBeNull();
  });

  it('keeps the main question intact beside a table and a wrapped status line', () => {
    const split = (text: string) => text.split('\n').map((line, i) =>
      line.padEnd(100 - (line.match(/[一-龥。]/g)?.length ?? 0)) + '│' + (i < 5 ? '│ demo │ 42 │' : 'Ready')).join('\n');
    const collapsed = pending.replace('questions\n    shift+←', 'questions   shift + ←')
      .replace('Working', 'Working · Main\n[default]\n← for agents · ? for shortcuts · ^/ for side');
    expect(readCodexQuestion(split(collapsed))).toEqual(readCodexQuestion(pending));
    expect(readCodexQuestion(split(collapsed), true)).toBeNull();
    const text = choices.replace('示例主题', '示例│主题');
    expect(readCodexQuestion(split(text))).toEqual(readCodexQuestion(text));
  });
});

describe('Codex question history', () => {
  it('shows the delivered question once, not opaque tool data, and unwraps replies without starting a new turn', () => {
    const event = { type: 'event_msg', payload: { type: 'item_completed', item: {
      type: 'AgentMessage', id: 'sample-call', delivery: 'async', questions: [{ title: 'Pick one', options: ['A', 'B'] }],
      content: [{ type: 'Text', text: 'Pick one\n- A\n- B' }],
    } } };
    const reply = { type: 'response_item', payload: { type: 'message', role: 'user', id: 'reply',
      content: '<send_user_message_question_reply>\n[{"answer":"B","question":"Pick one","questionItemId":"private-sample"}]\n</send_user_message_question_reply>' } };
    const rows = [
      { type: 'response_item', payload: { type: 'function_call', name: 'request_user_input_async', call_id: 'sample-call' } },
      event,
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'sample-call', output: '{"accepted":true}' } },
      reply,
    ];
    expect(parseCodexRecords(rows)).toMatchObject([
      { kind: 'assistant', followUp: true, markdown: 'Pick one\n- A\n- B' },
      { kind: 'user', text: '↪ Pick one\nB' },
    ]);
    expect(isCodexTurnStart(reply)).toBe(false);
    expect(parseCodexRecords([{ ...event, payload: { ...event.payload, item: { ...event.payload.item, delivery: 'normal' } } }])).toEqual([]);
  });
});
