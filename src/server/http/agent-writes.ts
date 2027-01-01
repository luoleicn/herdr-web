import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyRequest } from 'fastify';
import { slashCommand } from '../../shared/slash-command.js';
import { isLaunchKind, type ModelSwitched } from '../../shared/types.js';
import type { AuditEntry } from '../audit.js';
import { codexScreen, codexSwitchAction } from '../agents/codex-screen.js';
import { codexTitleThreadId } from '../transcripts/codex-threads.js';
import { HerdrUnavailableError } from '../herdr/client.js';
import type { RawAgent } from '../herdr/types.js';
import { PolicyError, assertAgentTarget } from '../policy.js';
import { readVisible, readVisibleResult } from '../screen.js';
import { isIdentity, opaqueIdentity } from '../identity.js';
import { knownError } from './errors.js';
import { OperationError, OperationReceipts } from './operations.js';
import type { ApiDeps } from './api-routes.js';
import { sideFocus } from './side-question.js';

// 离开 Codex 的 Hooks 界面后等它重绘：慢终端上可能要超过半秒
const HOOKS_EXIT_WAIT_MS = 1500;
const HOOKS_EXIT_POLL_MS = 75;

export function agentWrites(d: Pick<ApiDeps, 'config' | 'agents' | 'herdr' | 'audit'>) {
  const receipts = new OperationReceipts({ file: join(d.config.paths.dataDir, 'receipts.json') });

  /** 已经按过键之后的错误都要有明确结论，回执才会保留。 */
  function toTouchedError(err: unknown): OperationError {
    if (err instanceof HerdrUnavailableError && err.possiblySent) return new OperationError('agent_outcome_unknown', 504);
    return knownError(err) ?? new OperationError('internal', 500);
  }

  function write(
    req: FastifyRequest<{ Params: { paneId: string } }>, action: string, run: (markTouched: () => void) => Promise<void | 'skipped' | { state: ModelSwitched['state'] }>,
    extra: Pick<AuditEntry, 'attachments'> = {},
  ) {
    const id = req.headers['x-herdr-operation'];
    if (id !== undefined && (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id))) throw new PolicyError('bad_request');
    const key = id ? `${req.deviceId}:${id}` : null;
    const paneId = req.params.paneId;
    const fingerprint = key ? opaqueIdentity('operation', [paneId, action, req.headers['x-herdr-agent'], req.body]) : '';
    return receipts.run(paneId, key, fingerprint, async () => {
      let touched = false;
      const markTouched = () => { touched = true; };
      let result: Awaited<ReturnType<typeof run>>;
      try {
        result = await run(markTouched);
      } catch (rawErr) {
        // 一旦已经向终端发出过输入（例如 /model 退出 Hooks 已按 Esc），后续报错必须保留回执，防止同 ID 重试重复按键
        const err = touched ? toTouchedError(rawErr) : rawErr;
        // 先判断"结果未知"：agent_reject_followup_unknown 也以 agent_reject_ 开头，但不是 partial
        if (err instanceof OperationError && err.code.endsWith('_unknown')) {
          d.audit.write({ deviceId: req.deviceId ?? null, action, paneId, ...extra, outcome: 'unknown' });
        } else if (touched || (err instanceof OperationError && err.code.startsWith('agent_reject_'))) {
          d.audit.write({ deviceId: req.deviceId ?? null, action, paneId, ...extra, outcome: 'partial' });
        }
        throw err;
      }
      // 实际没有发给 agent 的请求（例如模型菜单已经打开）记为 skipped，不记 done
      const state = typeof result === 'object' ? result.state : undefined;
      d.audit.write({ deviceId: req.deviceId ?? null, action, paneId, ...extra, outcome: result === 'skipped' ? 'skipped' : state === 'sent' ? 'unknown' : 'done' });
      return { ok: true, ...(state ? { state } : {}) };
    });
  }

  async function dispatch(
    markTouched: () => void,
    method: 'agent.prompt' | 'agent.send_keys' | 'pane.send_text',
    params: Record<string, unknown>,
  ) {
    try {
      await d.herdr.request(method, params);
      markTouched();
    } catch (err) {
      if (err instanceof HerdrUnavailableError && err.possiblySent) {
        markTouched();
        throw new OperationError('agent_outcome_unknown', 504);
      }
      throw err;
    }
  }

  const side = sideFocus(d, dispatch);
  /** 焦点停在 Claude 的侧边对话里时，打进去的字不会进主对话，所以先切回来。 */
  async function focusMain(raw: RawAgent, markTouched: () => void, stopAnswer = false): Promise<void> {
    if (raw.agent === 'claude' && raw.agent_status !== 'blocked') await side.toMain(raw.pane_id, markTouched, stopAnswer);
  }

  async function prepareSlashInput(raw: RawAgent, expected: unknown, text: string, markTouched: () => void): Promise<boolean> {
    // 菜单打开后状态可能变化，不能让新建对话或原生额度命令排到正在运行的任务后面。
    const shortcut = isLaunchKind(raw.agent) && /^\/(new|clear|usage|status)$/.test(text.trim());
    function requireReady(agent: RawAgent) {
      if (!shortcut || agent.agent_status === 'idle' || agent.agent_status === 'done') return;
      throw new OperationError(agent.agent_status === 'blocked' ? 'agent_blocked' : 'agent_not_ready', 409);
    }
    requireReady(raw);
    if (raw.agent !== 'codex' || !slashCommand(text)) return true;
    const paneId = raw.pane_id;
    const read = async () => codexScreen(await readVisible(d.herdr, paneId));
    if (raw.agent_status === 'blocked') throw new OperationError('agent_blocked', 409);
    let view = await read();
    if (text.trim() === '/model') {
      // Esc is a documented back action on these two Hooks screens. Never submit Enter there.
      for (const hooksView of ['hook-detail', 'hooks'] as const) {
        if (view !== hooksView) continue;
        const current = await assertAgentTarget(d.agents, paneId, expected);
        if (current.agent_status === 'working' || current.agent_status === 'blocked') break;
        await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: ['esc'] });
        for (let waited = 0; waited < HOOKS_EXIT_WAIT_MS; waited += HOOKS_EXIT_POLL_MS) {
          await delay(HOOKS_EXIT_POLL_MS);
          view = await read();
          if (view !== hooksView && view !== 'other') break;
        }
      }
      if (view === 'model') return false;
    }
    if (view !== 'input') throw new OperationError('agent_command_needs_input', 409);
    requireReady(await assertAgentTarget(d.agents, paneId, expected));
    return true;
  }

  // 同一主线程可能附有多个侧边对话。只在内存中记住最近返回的侧边对话标识。
  const lastSide = new Map<string, string>();
  const canSwitch = (a: RawAgent) => a.agent_status === 'idle' || a.agent_status === 'done' || a.agent_status === 'working';

  async function switchCodexChat(paneId: string, expected: unknown, target: 'side' | 'main', markTouched: () => void) {
    const start = await d.agents.resolve(paneId, true);
    if (!start || !isIdentity(expected) || start.agentId !== expected) throw new PolicyError('agent_changed');
    if (start.raw.agent !== 'codex') throw new PolicyError('bad_request');
    if (!start.transcript.format && start.transcript.reason === 'noConversation') throw new OperationError('side_needs_chat', 409);
    if (start.transcript.format !== 'codex' || Boolean(start.transcript.sideParentPath) !== (target === 'main')) {
      throw new PolicyError('agent_changed');
    }
    const parent = start.transcript.sideParentPath ?? start.transcript.path;
    const wanted = target === 'side' ? lastSide.get(expected) : undefined;
    const seen = new Set<string>();
    let current = start;
    // 滚动模式下 Ctrl+/ 按顺序轮换。每步只按一次，验证新线程后才允许继续。
    const deadline = Date.now() + 6000;
    for (let step = 0; step < 8 && Date.now() < deadline; step++) {
      const { raw, transcript, agentId } = current;
      const title = codexTitleThreadId(raw.terminal_title_stripped);
      if (!agentId || !title || transcript.format !== 'codex' || !transcript.threadId?.startsWith(title)) {
        throw new PolicyError('agent_changed');
      }
      if (!canSwitch(raw)) throw new OperationError('agent_not_ready', 409);
      // 切换后标题可能先于输入框更新。只复读一次画面，不试按快捷键或清空草稿。
      let action = null;
      for (const wait of [0, 180]) {
        if (wait) await delay(wait);
        const frame = await readVisibleResult(d.herdr, paneId);
        if (!frame.truncated) action = codexSwitchAction(frame.text, !!transcript.sideParentPath);
        if (action) break;
      }
      if (step > 0 && action !== 'cycle') break;
      if (!action) throw new OperationError(target === 'main' ? 'side_return_unavailable' : 'side_input_unavailable', 409);
      const latest = await assertAgentTarget(d.agents, paneId, agentId);
      if (codexTitleThreadId(latest.terminal_title_stripped) !== title) throw new PolicyError('agent_changed');
      if (!canSwitch(latest)) throw new OperationError('agent_not_ready', 409);
      seen.add(transcript.path);
      if (action === 'open') await dispatch(markTouched, 'agent.prompt', { target: paneId, text: '/side' });
      else await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: ['ctrl+/'] });

      // 重绘期间只读，不因超时重复按键。只接受同一窗格下、同一主线程的切换。
      let changed = false;
      for (const ms of [100, 250, 500, 1000]) {
        await delay(ms);
        const next = await d.agents.resolve(paneId, true).catch(() => null);
        if (!next || next.raw.agent !== 'codex' || next.raw.terminal_id !== start.raw.terminal_id) break;
        const ref = next.transcript;
        if (ref.format !== 'codex' || ref.path === transcript.path) continue;
        if (seen.has(ref.path) || (ref.sideParentPath ?? ref.path) !== parent) break;
        if (target === 'main' && !ref.sideParentPath) {
          if (next.agentId) {
            lastSide.delete(next.agentId);
            if (lastSide.size >= 64) lastSide.delete(lastSide.keys().next().value!);
            lastSide.set(next.agentId, expected);
          }
          return;
        }
        if (!ref.sideParentPath) break;
        if (target === 'side' && (!wanted || next.agentId === wanted || action === 'open')) return;
        current = next;
        changed = true;
        break;
      }
      if (!changed) break;
    }
    lastSide.delete(expected);
    throw new OperationError('side_switch_unknown', 409);
  }

  return { write, dispatch, focusMain, prepareSlashInput, switchCodexChat, flush: () => receipts.flush() };
}
