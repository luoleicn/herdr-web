import { setTimeout as delay } from 'node:timers/promises';
import { DEFAULT_TITLE, dialogId, matchesAnswer, readDialog, type ScreenDialog } from '../dialog.js';
import type { RawAgent } from '../herdr/types.js';
import type { HerdrClient } from '../herdr/client.js';
import { PolicyError } from '../policy.js';
import { readVisible } from '../screen.js';
import { OperationError } from './operations.js';

// 选择后读画面确认：光标到位、题目离开画面
const CHOICE_WAIT_MS = 1500;
const CHOICE_POLL_MS = 100;
// 多选题从光标处走到 Submit 行最多按几下
const MAX_SUBMIT_STEPS = 12;

type Dispatch = (markTouched: () => void, method: 'agent.send_keys' | 'pane.send_text', params: Record<string, unknown>) => Promise<void>;

export function dialogActions(herdr: HerdrClient, dispatch: Dispatch, choiceWaitMs?: number) {
  const sameDialog = (now: ScreenDialog | null, seen: { title?: unknown; detail?: unknown } | undefined) =>
    !!now && now.dialog.title === seen?.title && now.dialog.detail === seen?.detail;

  /** 同一道题：标题、说明和选项文字都没变（不看光标位置和勾选状态）。 */
  const sameQuestion = (now: ScreenDialog | null, before: ScreenDialog) =>
    sameDialog(now, before.dialog) && now!.digitOnlyFocuses === before.digitOnlyFocuses &&
    now!.dialog.multiSelect === before.dialog.multiSelect && now!.dialog.options.length === before.dialog.options.length &&
    now!.dialog.options.every((o, i) => o.key === before.dialog.options[i]!.key && o.label === before.dialog.options[i]!.label);

  type Answer = { key: string; text: string };

  async function waitForInput(paneId: string, before: ScreenDialog, input: Answer): Promise<ScreenDialog> {
    const typed = await watchDialog(paneId, (s) => {
      if (!s) return undefined; // 重绘中可能有一帧看不到选项。
      const field = s.dialog.options.find((o) => o.key === input.key);
      if (!field || s.focused !== input.key) return undefined;
      const options = before.dialog.options.map((o) => o.key === input.key ? field : o);
      if (!sameQuestion(s, { ...before, dialog: { ...before.dialog, options } }) ||
          s.dialog.options.some((o, i) => o.key !== input.key && o.checked !== before.dialog.options[i]!.checked)) {
        throw new OperationError('dialog_changed', 409);
      }
      if (before.dialog.multiSelect && !field.checked) return undefined;
      if (field.role === 'input' || !matchesAnswer(s, input.text)) return undefined;
      return s;
    }, input.key);
    if (!typed) throw new OperationError('dialog_answer_unverified', 409);
    return typed;
  }

  const incomplete = () => new OperationError('dialog_choice_incomplete', 409);

  /**
   * 用自己的话回答 Claude 的选择题：按数字把光标移到「Type something.」，打字，等画面显示出来再按回车，
   * 跟在电脑上作答一样。每一步都等画面确认，不把几个键一起发。
   */
  async function answer(markTouched: () => void, paneId: string, key: string, text: string, before: ScreenDialog) {
    await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: [key] });
    const focus = await watchDialog(paneId, (now) => !sameQuestion(now, before) ? 'left' : now!.focused === key ? 'focused' : undefined);
    if (focus !== 'focused') throw incomplete();
    await dispatch(markTouched, 'pane.send_text', { pane_id: paneId, text });
    await waitForInput(paneId, before, { key, text });
    await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: ['enter'] });
    if (!await watchDialog(paneId, (now) => !sameDialog(now, before.dialog) || undefined, key)) throw incomplete();
  }

  /** 多选题里光标所在的行：选项编号，或 Submit 行。 */
  const rowAt = (s: ScreenDialog) => (s.submitFocused ? 'submit' : s.focused);

  /**
   * 在多选题里把光标一步步移到某一行（选项编号或 'submit'），每一步等画面确认。
   * 行的顺序：勾选框选项、Submit 行、其余选项（如 Chat about this）。多选题按数字只切换勾选、光标不动，所以只能用方向键。
   */
  async function moveTo(markTouched: () => void, paneId: string, before: ScreenDialog, from: ScreenDialog, target: string, input?: Answer): Promise<ScreenDialog> {
    const expectedId = dialogId(from);
    const boxes = before.dialog.options.filter((o) => o.checked !== undefined).map((o) => o.key);
    const rest = before.dialog.options.filter((o) => o.checked === undefined).map((o) => o.key);
    const order = [...boxes, 'submit', ...rest];
    let now = from;
    for (let step = 0; step < MAX_SUBMIT_STEPS && rowAt(now) !== target; step++) {
      const at = rowAt(now);
      const i = order.indexOf(at ?? '');
      await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: [i < order.indexOf(target) ? 'down' : 'up'] });
      const moved = await watchDialog(paneId, (s) => {
        if (!s || dialogId(s) !== expectedId || (input && !matchesAnswer(s, input.text))) {
          throw new OperationError('dialog_changed', 409);
        }
        return rowAt(s) !== at ? s : undefined;
      }, input?.key);
      if (!moved) throw incomplete();
      now = moved;
    }
    if (rowAt(now) !== target) throw incomplete();
    return now;
  }

  /**
   * 提交多选题，跟在电脑上一样：有补充的文字就先把光标移到「Type something」行打进去（会自动勾上），
   * 再移到 Submit 行按回车。接着出现的「Review your answers」替用户点「Submit answers」，手机上不用再确认一次。
   */
  async function submit(markTouched: () => void, paneId: string, before: ScreenDialog, text: string | null, verifyTarget: () => Promise<void>) {
    let now = before;
    let custom: Answer | undefined;
    if (text !== null) {
      const input = before.dialog.options.find((o) => o.role === 'input' && o.checked !== undefined);
      if (!input) throw new PolicyError('bad_request');
      now = await moveTo(markTouched, paneId, before, now, input.key);
      await dispatch(markTouched, 'pane.send_text', { pane_id: paneId, text });
      custom = { key: input.key, text };
      now = await waitForInput(paneId, before, custom);
    }
    await moveTo(markTouched, paneId, before, now, 'submit', custom);
    await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: ['enter'] });
    const after = await watchDialog(paneId, (s, visible) => {
      if (!s && /^\s*Review your answers\s*$/im.test(visible)) return undefined;
      return sameDialog(s, before.dialog) ? undefined : { s };
    }, custom?.key);
    if (!after) throw incomplete();
    const review = after.s?.dialog.options.find((o) => /^Submit answers$/i.test(o.label));
    if (after.s && review) {
      const shown = after.s.dialog;
      if (before.dialog.title === DEFAULT_TITLE || !after.s.reviewQuestions?.includes(before.dialog.title) ||
          shown.multiSelect || after.s.digitOnlyFocuses || shown.options.length !== 2 ||
          !shown.options.some((o) => /^Cancel$/i.test(o.label))) throw incomplete();
      // 从最初的点击到复核可能已跨过多次轮询。再次确认目标和复核内容。
      await verifyTarget();
      const current = readDialog(await readVisible(herdr, paneId));
      if (!current || dialogId(current) !== dialogId(after.s) || !current.reviewQuestions?.includes(before.dialog.title)) {
        throw new OperationError('dialog_changed', 409);
      }
      await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: [review.key] });
      if (!await watchDialog(paneId, (s) => !sameDialog(s, shown) || undefined)) throw incomplete();
    }
  }

  async function checkDialog(raw: RawAgent, seen: { id?: unknown } | undefined) {
    if (seen === undefined) return null;
    if (raw.agent_status !== 'blocked') throw new OperationError('dialog_changed', 409);
    const now = readDialog(await readVisible(herdr, raw.pane_id));
    if (!now || dialogId(now) !== seen?.id) throw new OperationError('dialog_changed', 409);
    return now;
  }

  /** 反复读画面，直到 test 给出结论；超时返回 undefined。 */
  async function watchDialog<T>(paneId: string, test: (now: ScreenDialog | null, visible: string) => T | undefined, inputKey?: string): Promise<T | undefined> {
    const waitMs = choiceWaitMs ?? CHOICE_WAIT_MS;
    for (let waited = 0; ; waited += CHOICE_POLL_MS) {
      const visible = await readVisible(herdr, paneId);
      const verdict = test(readDialog(visible, inputKey), visible);
      if (verdict !== undefined || waited >= waitMs) return verdict;
      await delay(CHOICE_POLL_MS);
    }
  }

  /**
   * 选中一项，并从画面确认题目已经答完。多数确认框按数字键就选中；Claude 带预览的单选题按数字键只移动光标，
   * 要等画面显示光标到了这一项再按回车（两个键一起发，回车可能落在旧光标上）。
   * 按完以后题目还在（例如多选题只勾上了一项，或光标进了「自己输入」的文本框），告诉手机没有选完。
   */
  async function choose(markTouched: () => void, paneId: string, key: string, before: ScreenDialog) {
    await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: [key] });
    // 多选题：数字只切换这一项的勾选，勾选状态变了就算成功；提交走 /submit
    const was = before.dialog.multiSelect ? before.dialog.options.find((o) => o.key === key)?.checked : undefined;
    if (was !== undefined) {
      const ticked = await watchDialog(paneId, (now) =>
        (sameQuestion(now, before) && now!.dialog.options.find((o) => o.key === key)?.checked === !was) || undefined);
      if (!ticked) throw new OperationError('dialog_choice_incomplete', 409);
      return;
    }
    if (before.digitOnlyFocuses) {
      const focus = await watchDialog(paneId, (now) => !sameQuestion(now, before) ? 'left' : now!.focused === key ? 'focused' : undefined);
      if (focus === 'left') return;
      if (focus !== 'focused') throw new OperationError('dialog_choice_incomplete', 409);
      await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: ['enter'] });
    }
    const answered = await watchDialog(paneId, (now) => !sameQuestion(now, before) || undefined);
    if (!answered) throw new OperationError('dialog_choice_incomplete', 409);
  }

  return { checkDialog, choose, answer, submit };
}
