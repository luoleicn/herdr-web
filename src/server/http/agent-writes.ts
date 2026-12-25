import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyRequest } from 'fastify';
import { slashCommand } from '../../shared/slash-command.js';
import { isLaunchKind } from '../../shared/types.js';
import type { AuditEntry } from '../audit.js';
import { codexScreen, codexSwitchTarget } from '../agents/codex-screen.js';
import { codexTitleThreadId } from '../transcripts/codex-threads.js';
import { HerdrError, HerdrUnavailableError } from '../herdr/client.js';
import type { RawAgent } from '../herdr/types.js';
import { PolicyError, assertAgentTarget } from '../policy.js';
import { readVisible, readVisibleResult } from '../screen.js';
import { isIdentity, opaqueIdentity } from '../identity.js';
import { OperationError, OperationReceipts } from './operations.js';
import type { ApiDeps } from './api-routes.js';

// 离开 Codex 的 Hooks 界面后等它重绘：慢终端上可能要超过半秒
const HOOKS_EXIT_WAIT_MS = 1500;
const HOOKS_EXIT_POLL_MS = 75;

export function agentWrites(d: Pick<ApiDeps, 'config' | 'agents' | 'herdr' | 'audit'>) {
  const receipts = new OperationReceipts({ file: join(d.config.paths.dataDir, 'receipts.json') });

  function toTouchedError(err: unknown): OperationError {
    if (err instanceof OperationError) return err;
    if (err instanceof PolicyError) {
      return new OperationError(err.code, err.code === 'not_agent_pane' || err.code === 'agent_changed' ? 409 : 400);
    }
    if (err instanceof HerdrUnavailableError) {
      return new OperationError(err.possiblySent ? 'agent_outcome_unknown' : 'herdr_unavailable', err.possiblySent ? 504 : 503);
    }
    if (err instanceof HerdrError) {
      if (err.code === 'agent_blocked' || err.code === 'agent_not_ready') return new OperationError(err.code, 409);
      if (err.code === 'pane_not_found' || err.code === 'agent_not_found') return new OperationError('not_agent_pane', 409);
      return new OperationError('herdr_error', 502);
    }
    return new OperationError('internal', 500);
  }

  function write(
    req: FastifyRequest<{ Params: { paneId: string } }>, action: string, run: (markTouched: () => void) => Promise<void | 'skipped'>,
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
      let result: void | 'skipped';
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
      d.audit.write({ deviceId: req.deviceId ?? null, action, paneId, ...extra, outcome: result === 'skipped' ? 'skipped' : 'done' });
      return { ok: true };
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

  async function switchCodexChat(paneId: string, expected: unknown, target: 'side' | 'main', markTouched: () => void) {
    const current = await d.agents.resolve(paneId, true);
    if (!current || !isIdentity(expected) || current.agentId !== expected) throw new PolicyError('agent_changed');
    const { raw, transcript } = current;
    if (raw.agent !== 'codex') throw new PolicyError('bad_request');
    if (!transcript.format && transcript.reason === 'noConversation') throw new OperationError('side_needs_chat', 409);
    const title = codexTitleThreadId(raw.terminal_title_stripped);
    if (!title || transcript.format !== 'codex' || !transcript.threadId?.startsWith(title) ||
        Boolean(transcript.sideParentPath) !== (target === 'main')) throw new PolicyError('agent_changed');

    // 主任务运行中可以问旁支问题。返回用的是 Ctrl+C，只有侧边任务空闲且页脚明确提示时才发送。
    function checkReady(agent: RawAgent) {
      if (agent.agent_status === 'idle' || agent.agent_status === 'done') return;
      if (target === 'side' && agent.agent_status === 'working') return;
      throw new OperationError('agent_not_ready', 409);
    }
    checkReady(raw);
    const frame = await readVisibleResult(d.herdr, paneId);
    if (frame.truncated || codexSwitchTarget(frame.text) !== target) {
      throw new OperationError(target === 'main' ? 'side_return_unavailable' : 'side_input_unavailable', 409);
    }
    const latest = await assertAgentTarget(d.agents, paneId, expected);
    if (codexTitleThreadId(latest.terminal_title_stripped) !== title) throw new PolicyError('agent_changed');
    checkReady(latest);
    if (target === 'main') await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: ['ctrl+c'] });
    else await dispatch(markTouched, 'agent.prompt', { target: paneId, text: '/side' });

    // 只复查，不重发。确认是同一对主/侧对话，避免屏幕重绘或其他客户端切换造成误报。
    for (const ms of [100, 250, 500, 1000]) {
      await delay(ms);
      const next = await d.agents.resolve(paneId).catch(() => null);
      if (!next || next.raw.agent !== 'codex' || next.raw.terminal_id !== raw.terminal_id) break;
      const ref = next.transcript;
      if (ref.format !== 'codex' || ref.path === transcript.path) continue;
      if (target === 'side' ? ref.sideParentPath === transcript.path : ref.path === transcript.sideParentPath && !ref.sideParentPath) return;
      break;
    }
    throw new OperationError('side_switch_unknown', 409);
  }

  return { write, dispatch, prepareSlashInput, switchCodexChat, flush: () => receipts.flush() };
}
