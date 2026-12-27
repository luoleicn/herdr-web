import { setTimeout as delay } from 'node:timers/promises';
import type { CodexQuestion } from '../../shared/types.js';
import { readCodexQuestion } from '../agents/codex-question.js';
import { isIdentity } from '../identity.js';
import { assertAgentTarget, PolicyError, textParam } from '../policy.js';
import { readDialogScreen, readVisibleResult } from '../screen.js';
import type { agentWrites } from './agent-writes.js';
import type { ApiDeps } from './api-routes.js';
import { OperationError } from './operations.js';

export interface QuestionBody { id?: unknown; action?: unknown; key?: unknown; text?: unknown }

const changed = () => new OperationError('dialog_changed', 409);
const invalid = () => new PolicyError('bad_request');

/** 异步追问有自己的键位和提交语义，不能复用审批按钮的“拒绝并重新发消息”。 */
export function questionActions(
  deps: Pick<ApiDeps, 'agents' | 'herdr'>,
  dispatch: ReturnType<typeof agentWrites>['dispatch'],
) {
  return async (paneId: string, expected: unknown, body: QuestionBody, markTouched: () => void) => {
    if (!isIdentity(body?.id)) throw invalid();
    const current = await deps.agents.resolve(paneId, true);
    if (!isIdentity(expected) || !current || current.agentId !== expected) throw new PolicyError('agent_changed');
    if (current.raw.agent !== 'codex' || current.transcript.format !== 'codex') throw changed();
    const side = !!current.transcript.sideParentPath;
    async function read() {
      const frame = await readVisibleResult(deps.herdr, paneId);
      return frame.truncated ? null : readCodexQuestion(frame.text, side);
    }
    const { question: before, questionShortcut } = await readDialogScreen(deps.herdr, current.raw, undefined, side);
    if (before ? before.id !== body.id : questionShortcut !== body.id || body.action !== 'open') throw changed();
    const verify = () => assertAgentTarget(deps.agents, paneId, expected);
    const press = (key: string) => dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: [key] });
    await verify();
    if (!before || before.current === 0) {
      if (body.action !== 'open') throw invalid();
      await press('shift+left');
      if (!before) {
        // 空输入框上的快捷键只尝试一次。等重绘后验证是否真的进入了追问区。
        for (const wait of [70, 120, 210, 360]) {
          await delay(wait);
          if ((await read())?.current) return;
        }
        throw changed();
      }
      return;
    }

    // 回答时每一步都只认同一题，忽略问题区域以外的动画、输出与计时。
    async function waitForEdit(question: CodexQuestion, matches: (next: CodexQuestion) => boolean) {
      for (const wait of [70, 120, 210, 360]) {
        await delay(wait);
        const next = await read();
        if (!next) continue;
        if (next.title !== question.title || next.current !== question.current || next.total !== question.total ||
            next.otherKey !== question.otherKey || JSON.stringify(next.options) !== JSON.stringify(question.options)) throw changed();
        if (matches(next)) {
          await verify();
          return;
        }
      }
      throw new OperationError('dialog_answer_unverified', 409);
    }

    switch (body.action) {
      case 'previous': return press('shift+right');
      case 'next':
        if (before.current >= before.total) throw invalid();
        return press('shift+left');
      case 'skip':
        if (!before.canSkip) throw invalid();
        return press('ctrl+]');
      case 'choose': {
        const key = body.key;
        if (typeof key !== 'string' || !before.options.some((opt) => opt.key === key) || before.draft) throw invalid();
        // 焦点在 Other 时，数字会变成输入内容。先回到选项区再选择。
        if (before.draft === '') {
          await press('up');
          await waitForEdit(before, (next) => next.draft === undefined);
        }
        return press(key);
      }
      case 'answer': {
        const text = textParam(body.text, 2000, { multiline: false }).trim();
        if (!text || before.draft) throw invalid();
        if (before.otherKey && before.focused !== before.otherKey) {
          await press(before.otherKey);
          await waitForEdit(before, (next) => next.draft === '');
        }
        await dispatch(markTouched, 'pane.send_text', { pane_id: paneId, text });
        await waitForEdit(before, (next) => {
          if (!next.draft) return false;
          let rest = text;
          for (const row of next.draft.split('\n')) {
            if (!rest.startsWith(row)) return false;
            rest = rest.slice(row.length).trimStart();
          }
          return !rest;
        });
        return press('enter');
      }
      case 'submit':
      case 'backspace':
        if (!before.draft) throw invalid();
        return press(body.action === 'submit' ? 'enter' : 'backspace');
      default: throw invalid();
    }
  };
}
