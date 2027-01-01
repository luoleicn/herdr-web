import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isLaunchKind, type Dialog, type LaunchKind, type ModelInfo, type ModelSwitched } from '../../shared/types.js';
import { readDialog } from '../dialog.js';
import type { PaneReadResult, RawAgent } from '../herdr/types.js';
import { runAgyModels, runAgyModelsTask } from '../models/agy-cli.js';
import { ModelCatalog } from '../models/catalog.js';
import { describeCurrent, readCurrentModel } from '../models/current.js';
import { modelCommands, newReply, replies, type Reply } from '../models/switch.js';
import { PolicyError, assertAgentTarget } from '../policy.js';
import { readVisible } from '../screen.js';
import { openTranscript } from '../transcripts/file.js';
import type { agentWrites } from './agent-writes.js';
import type { ApiDeps } from './api-routes.js';
import { OperationError } from './operations.js';

const REPLY_WAIT_MS = 6000;
const REPLY_POLL_MS = 200;
const CONFIRM_TTL_MS = 10 * 60_000;
const MAX_PANES = 64;
/** Claude 在对话缓存还有效时，切换模型前的确认。 */
const CONFIRM_TITLE = 'Switch model?';

type State = ModelSwitched['state'];
type Writes = Pick<ReturnType<typeof agentWrites>, 'dispatch' | 'focusMain' | 'prepareSlashInput'>;
type Current = NonNullable<ModelInfo['current']>;
/** 等用户在确认卡片上同意后要接着做的事。 */
interface Waiting { agentId: string; kind: LaunchKind; before: Reply[]; rest: string[]; result: Current; at: number }

function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  if (map.size >= MAX_PANES) map.delete(map.keys().next().value!);
  map.set(key, value);
}

export function modelActions(d: ApiDeps, { dispatch, focusMain, prepareSlashInput }: Writes) {
  const catalog = d.models ?? new ModelCatalog({
    codexCache: join(dirname(d.config.paths.codexSessions), 'models_cache.json'),
    queryAgy: d.config.usage.runner === 'systemd-user' ? runAgyModelsTask : runAgyModels,
  });
  const waitMs = d.modelWaitMs ?? REPLY_WAIT_MS;
  // 只在内存里：刚切换、还没有新回复时，对话记录里仍是旧模型
  const switched = new Map<string, { agentId: string; at: number; current: Current }>();
  const waiting = new Map<string, Waiting>();

  async function answers(kind: LaunchKind, paneId: string): Promise<Reply[]> {
    const { read } = await d.herdr.request<PaneReadResult>('pane.read', { pane_id: paneId, source: 'recent_unwrapped', lines: 200, format: 'text' });
    return replies(kind, read.text);
  }

  async function currentModel(raw: RawAgent, kind: LaunchKind, agentId: string, models: ModelInfo['models']): Promise<ModelInfo['current']> {
    const ref = (await d.agents.resolve(raw.pane_id))?.transcript;
    const opened = ref?.format ? await openTranscript(ref).catch(() => null) : null;
    let used = null;
    try {
      used = opened && await readCurrentModel(opened, kind);
    } finally {
      await opened?.file.close();
    }
    const chosen = switched.get(raw.pane_id);
    if (chosen?.agentId === agentId && chosen.at > (used?.at ?? 0)) return chosen.current;
    return describeCurrent(kind, used, models);
  }

  async function info(paneId: string, expected: unknown): Promise<ModelInfo> {
    const raw = await assertAgentTarget(d.agents, paneId, expected);
    if (!isLaunchKind(raw.agent)) throw new PolicyError('bad_request');
    const models = await catalog.list(raw.agent);
    return { models, current: await currentModel(raw, raw.agent, expected as string, models), scope: raw.agent === 'codex' ? 'session' : 'default' };
  }

  /** 上一条指令刚结束时，状态可能还没更新，稍等一下；一开始就在运行的直接拒绝。 */
  async function ready(paneId: string, expected: unknown, graceMs: number): Promise<RawAgent> {
    for (let waited = 0; ; waited += REPLY_POLL_MS) {
      const raw = await assertAgentTarget(d.agents, paneId, expected);
      if (raw.agent_status === 'idle' || raw.agent_status === 'done') return raw;
      if (waited >= graceMs) throw new OperationError(raw.agent_status === 'blocked' ? 'agent_blocked' : 'agent_not_ready', 409);
      await delay(REPLY_POLL_MS);
    }
  }

  async function outcome(kind: LaunchKind, paneId: string, before: Reply[]): Promise<Reply | 'confirm' | undefined> {
    for (let waited = 0; ; waited += REPLY_POLL_MS) {
      const reply = newReply(before, await answers(kind, paneId));
      if (reply) return reply;
      if (kind === 'claude' && readDialog(await readVisible(d.herdr, paneId))?.dialog.title === CONFIRM_TITLE) return 'confirm';
      if (waited >= waitMs) return undefined;
      await delay(REPLY_POLL_MS);
    }
  }

  async function run(paneId: string, expected: string, kind: LaunchKind, commands: string[], result: Current, markTouched: () => void, graceMs = 0): Promise<State> {
    for (const [i, command] of commands.entries()) {
      const raw = await ready(paneId, expected, i ? waitMs : graceMs);
      const before = await answers(kind, paneId);
      await focusMain(raw, markTouched);
      await prepareSlashInput(raw, expected, command, markTouched);
      await dispatch(markTouched, 'agent.prompt', { target: paneId, text: command });
      const reply = await outcome(kind, paneId, before);
      // 没有确认上一条的结果时停下：后面的文字可能会打进别的界面
      if (!reply) return 'sent';
      if (reply === 'confirm') {
        remember(waiting, paneId, { agentId: expected, kind, before, rest: commands.slice(i + 1), result, at: Date.now() });
        return 'confirm';
      }
      if (!reply.ok) {
        const effort = command.startsWith('/effort');
        if (effort && i) remember(switched, paneId, { agentId: expected, at: Date.now(), current: { ...result, effort: null } });
        throw new OperationError(effort ? 'effort_rejected' : 'model_rejected', 409);
      }
    }
    remember(switched, paneId, { agentId: expected, at: Date.now(), current: result });
    return 'done';
  }

  async function change(paneId: string, expected: unknown, body: { model?: unknown; effort?: unknown } | undefined, markTouched: () => void): Promise<{ state: State }> {
    const raw = await ready(paneId, expected, 0);
    const kind = raw.agent;
    if (!isLaunchKind(kind)) throw new PolicyError('bad_request');
    const models = await catalog.list(kind);
    const choice = models.find((m) => m.id === body?.model);
    const effort = body?.effort ?? null;
    if (!choice || (choice.efforts.length ? !choice.efforts.some((e) => e === effort) : effort !== null)) throw new PolicyError('bad_request');
    waiting.delete(paneId);
    const level = effort as string | null;
    const commands = modelCommands(kind, await currentModel(raw, kind, expected as string, models), choice, level);
    return { state: await run(paneId, expected as string, kind, commands, { id: choice.id, label: choice.label, effort: level }, markTouched) };
  }

  /** 用户在确认卡片上选完之后：同意了才接着设 effort。 */
  async function afterChoice(paneId: string, dialog: Dialog, key: string, markTouched: () => void): Promise<void> {
    const next = waiting.get(paneId);
    if (!next || dialog.title !== CONFIRM_TITLE) return;
    waiting.delete(paneId);
    if (dialog.options.find((o) => o.key === key)?.role !== 'allow' || Date.now() - next.at > CONFIRM_TTL_MS) return;
    const reply = await outcome(next.kind, paneId, next.before);
    if (reply === 'confirm' || !reply?.ok) return;
    await run(paneId, next.agentId, next.kind, next.rest, next.result, markTouched, waitMs);
  }

  return { info, change, afterChoice, forget: (paneId: string) => { waiting.delete(paneId); } };
}
