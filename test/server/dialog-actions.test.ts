import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readDialog } from '../../src/server/dialog.js';
import { dialogActions } from '../../src/server/http/dialog-actions.js';
import type { HerdrClient } from '../../src/server/herdr/client.js';

const fixture = (name: string) => readFileSync(resolve(import.meta.dirname, '../fixtures/screens/question-' + name + '.txt'), 'utf8');
const plain = fixture('plain');
const multi = fixture('multi').replace('❯ 1.', '  1.').replace('  3.', '❯ 3.');
const review = fixture('review');

function terminal(initial: string, frames: string[]) {
  let screen = initial;
  const log: string[] = [];
  const herdr = { request: async () => ({ read: { text: screen } }) } as unknown as HerdrClient;
  const actions = dialogActions(herdr, async (_, method, p) => {
    log.push(method === 'pane.send_text' ? 'text' : (p.keys as string[])[0]!);
    screen = frames.shift() ?? 'done';
  }, 0);
  return { actions, log };
}

describe('typed answers and review screens', () => {
  const focus = plain.replace('❯ 1.', '  1.').replace('  3.', '❯ 3.');
  it.each([
    ['测试项目', '测试\n     项目'],
    ['abcdefghij', 'a\n b\n c\n d\n e\n f\n g\n h\n i\n j'],
    ['some path/file (a)', 'some path/\n     file (a)'],
    ['  answer (esc)  ', 'answer (esc)'],
    ['a |', 'a |'],
    ['尾部─', '尾部─'],
  ])('verifies complete visible input %s', async (text, shown) => {
    const { actions, log } = terminal(plain, [focus, focus.replace('Type something.', shown)]);
    await actions.answer(() => {}, 'pane', '3', text, readDialog(plain)!);
    expect(log).toEqual(['3', 'text', 'enter']);
  });

  it.each(['abc', 'abc…', 'abcdef (a)', 'abc def', 'abcdefg'])('does not submit a partial or different value %s', async (shown) => {
    const { actions, log } = terminal(plain, [focus, focus.replace('Type something.', shown)]);
    await expect(actions.answer(() => {}, 'pane', '3', 'abcdef', readDialog(plain)!)).rejects.toMatchObject({ status: 409 });
    expect(log).toEqual(['3', 'text']);
  });

  it('checks wrapped custom answers while moving to submit, then verifies a long review', async () => {
    const text = '合成答案'.repeat(10) + ' (a)';
    const typed = multi.replace('[ ] Type something', '[✔] ' + '合成答案\n      '.repeat(10) + '(a)');
    const atSubmit = typed.replace('❯ 3.', '  3.').replace('     Submit', '❯    Submit');
    const long = review.replace('→ Apple', '→ ' + '合成答案\n      '.repeat(10) + '(a)');
    const { actions, log } = terminal(multi, [typed, atSubmit, long]);
    await actions.submit(() => {}, 'pane', readDialog(multi)!, text, async () => {});
    expect(log).toEqual(['text', 'down', 'enter', '1']);
  });

  const submit = multi.replace('❯ 3.', '  3.').replace('     Submit', '❯    Submit').replace('[ ] Apple', '[✔] Apple');
  it('verifies the current agent again before confirming a review', async () => {
    const { actions, log } = terminal(submit, [review]);
    await expect(actions.submit(() => {}, 'pane', readDialog(submit)!, null, async () => {
      throw new Error('agent_changed');
    })).rejects.toThrow('agent_changed');
    expect(log).toEqual(['enter']);
  });

  it.each([
    'Review your answers\n\n● Which fruits do you want?\n',
    review.replace('Review your answers', 'Other form'),
    review.replace('Which fruits', 'Other question: Which fruits'),
    review.replace('Which fruits do you want?', 'Which colors?').replace('Apple', 'Which fruits do you want?'),
    review.replace('Cancel', 'Continue'),
  ])('never confirms unrelated review screens', async (after) => {
    const { actions, log } = terminal(submit, [after]);
    await expect(actions.submit(() => {}, 'pane', readDialog(submit)!, null, async () => {})).rejects.toMatchObject({ status: 409 });
    expect(log).toEqual(['enter']);
  });
});
