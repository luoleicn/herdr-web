// Claude Code 的侧边对话：用 /btw 提问，问完把焦点还给主对话，主对话照常运行。
import { setTimeout as delay } from 'node:timers/promises';
import type { SideQuestions } from '../../shared/types.js';
import { mainInputIs, screenSide, type ScreenSide } from '../agents/claude-side.js';
import type { RawAgent } from '../herdr/types.js';
import { opaqueIdentity } from '../identity.js';
import { PolicyError, assertAgentTarget } from '../policy.js';
import { readVisible } from '../screen.js';
import { readSideChats, sameQuestion, showSide, type AskedSide } from '../transcripts/claude-side.js';
import type { agentWrites } from './agent-writes.js';
import type { ApiDeps } from './api-routes.js';
import { OperationError } from './operations.js';

const COMMAND = '/btw';
/** 按键后等画面重绘：本机通常几十毫秒，忙时要久一些。 */
const REDRAW_MS = [60, 100, 200, 400, 600];
/** 提问后等侧边对话出现。 */
const OPEN_MS = [150, 250, 400, 700, 1000, 1500];
/** Ctrl+X Tab 依次走过每个侧边对话，最后回到主对话。 */
const MAX_TABS = 10;
/** 手机上刚问的，过了这么久就不用再单独记着。 */
const ASKED_TTL_MS = 30 * 60_000;
/** 主对话空闲，屏幕上和记录里却都没有刚问的那句：多半在电脑上关掉了，不再等。 */
const ASKED_LOST_MS = 20_000;
const MAX_PANES = 64;

type Dispatch = ReturnType<typeof agentWrites>['dispatch'];

/** 每次按键前后都读一次画面，只在确认过的状态下按键。 */
export function sideFocus(d: Pick<ApiDeps, 'herdr'>, dispatch: Dispatch) {
  const read = async (paneId: string) => screenSide(await readVisible(d.herdr, paneId));

  async function until(paneId: string, done: (side: ScreenSide | null) => boolean, waits = REDRAW_MS): Promise<ScreenSide | null> {
    let side: ScreenSide | null = null;
    for (const ms of waits) {
      await delay(ms);
      side = await read(paneId);
      if (done(side)) break;
    }
    return side;
  }

  const view = (side: ScreenSide | null) => side && JSON.stringify([side.focused, side.entries]);

  async function next(paneId: string, side: ScreenSide | null, markTouched: () => void): Promise<ScreenSide | null> {
    const before = view(side);
    await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: ['ctrl+x', 'tab'] });
    return until(paneId, (now) => view(now) !== before);
  }

  /** 让键盘输入回到主对话。侧边对话留在原处，正在写的回答不会停。 */
  async function toMain(paneId: string, markTouched: () => void, stopAnswer = false): Promise<void> {
    let side = await read(paneId);
    for (let i = 0; side?.focused && i < MAX_TABS; i++) {
      // 开着几个侧边对话时，Ctrl+X Tab 会换到别的那个；不在回答时 Esc 直接回主对话
      if (side.layout !== 'overlay' && (!side.tabs || side.answering)) {
        side = await next(paneId, side, markTouched);
        continue;
      }
      // 旧浮层盖住了输入框，只能关掉；还没答完时关掉会丢掉回答
      if (side.answering && !stopAnswer) throw new OperationError('side_answering', 409);
      await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: ['esc'] });
      side = await until(paneId, (now) => !now?.focused);
    }
    if (side?.focused) throw new OperationError('side_focus', 409);
  }

  return { read, until, next, toMain };
}

export function sideQuestionActions(d: Pick<ApiDeps, 'agents' | 'herdr'>, dispatch: Dispatch) {
  const { read, until, next, toMain } = sideFocus(d, dispatch);
  const asked = new Map<string, AskedSide & { agentId: unknown; at: number }>();

  async function claude(paneId: string, expected: unknown): Promise<RawAgent> {
    const raw = await assertAgentTarget(d.agents, paneId, expected);
    if (raw.agent !== 'claude') throw new PolicyError('bad_request');
    return raw;
  }

  async function kept(paneId: string) {
    const ref = (await d.agents.resolve(paneId))?.transcript;
    return ref?.format === 'claude' ? await readSideChats(ref) : [];
  }

  /** 手机上该显示哪些问答；接着问时也要找到同一个侧边对话。 */
  async function shown(raw: RawAgent, agentId: unknown, side: ScreenSide | null) {
    const working = raw.agent_status === 'working';
    const known = asked.get(raw.pane_id);
    const age = known?.agentId === agentId ? Date.now() - known!.at : Infinity;
    const wait = known?.answer !== undefined || working || side?.answering ? ASKED_TTL_MS : ASKED_LOST_MS;
    const result = showSide(await kept(raw.pane_id), side, { working, asked: age < wait ? known : undefined });
    const last = result.entries.at(-1);
    if (known && last?.live && !result.cut && last.answer && sameQuestion(last.question, known.question)) known.answer = last.answer;
    return result;
  }

  async function list(paneId: string, expected: unknown, known?: string): Promise<SideQuestions> {
    const raw = await claude(paneId, expected);
    const side = await read(paneId);
    const { entries, answering, cut } = await shown(raw, expected, side);
    const body = {
      entries, answering,
      ...(cut ? { cut: true as const } : {}),
      ...(side?.layout === 'overlay' ? { overlay: true as const } : {}),
    };
    const version = opaqueIdentity('side-question', [body]);
    return version === known ? { version, unchanged: true } : { version, ...body };
  }

  /** 先只打出指令，看到主输入框里没有别的文字，再接着输入。 */
  async function typeCommand(paneId: string, markTouched: () => void): Promise<void> {
    await dispatch(markTouched, 'pane.send_text', { pane_id: paneId, text: `${COMMAND} ` });
    for (const ms of REDRAW_MS) {
      await delay(ms);
      if (mainInputIs(await readVisible(d.herdr, paneId), COMMAND)) return;
    }
    // 电脑上有没发出的草稿：只删掉刚打进去的这几个字
    await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: Array(COMMAND.length + 1).fill('backspace') });
    throw new OperationError('side_main_draft', 409);
  }

  /** 把键盘焦点放到手机上看到的那个侧边对话。 */
  async function toSide(paneId: string, from: ScreenSide, question: string | null | undefined, markTouched: () => void): Promise<ScreenSide> {
    let side: ScreenSide | null = from;
    for (let i = 0; side && i <= MAX_TABS; i++) {
      if (side.focused && (!side.tabs || sameQuestion(side.entries.at(-1)?.question, question))) return side;
      side = await next(paneId, side, markTouched);
    }
    await toMain(paneId, markTouched);
    throw new OperationError('side_focus', 409);
  }

  async function ask(paneId: string, expected: unknown, text: string, fresh: boolean, markTouched: () => void): Promise<void> {
    const raw = await claude(paneId, expected);
    if (raw.agent_status === 'blocked') throw new OperationError('agent_blocked', 409);
    let side = await read(paneId);
    if (side?.answering) throw new OperationError('side_answering', 409);
    const before = (await shown(raw, expected, side)).entries;
    if (!fresh && !side && before.length) {
      // 侧边对话被收起了：空的 /btw 把它叫回来，接着上文问
      await typeCommand(paneId, markTouched);
      await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: ['enter'] });
      side = await until(paneId, (now) => now !== null);
    }
    if (!fresh && side && side.layout !== 'overlay') {
      side = await toSide(paneId, side, before.at(-1)?.question, markTouched);
      if (!side.empty) {
        await toMain(paneId, markTouched);
        throw new OperationError('side_draft', 409);
      }
    } else {
      await toMain(paneId, markTouched);
      await typeCommand(paneId, markTouched);
    }
    const count = side?.entries.length ?? 0;
    const last = side?.entries.at(-1)?.question;
    await dispatch(markTouched, 'agent.prompt', { target: paneId, text });
    asked.delete(paneId);
    if (asked.size >= MAX_PANES) asked.delete(asked.keys().next().value!);
    asked.set(paneId, { agentId: expected, question: text, fresh: fresh || !before.length, at: Date.now() });

    const sent = (now: ScreenSide | null) => !!now && now.empty && (now.answering ||
      now.entries.length !== count || now.entries.at(-1)?.question !== last);
    const opened = await until(paneId, sent, OPEN_MS);
    if (!sent(opened)) {
      asked.delete(paneId);
      if (opened && opened.layout !== 'overlay') await toMain(paneId, markTouched);
      throw new OperationError('side_question_unknown', 504);
    }
    // 焦点还给主对话。开着几个又正在回答时，切走会换掉眼前这个，就先留着，等真要发给主对话时再切
    if (opened!.layout !== 'overlay' && !(opened!.tabs && opened!.answering)) await toMain(paneId, markTouched);
  }

  return { list, ask };
}
