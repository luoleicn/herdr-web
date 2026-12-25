import type { TranscriptReason } from '../../shared/types.js';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import type { Config } from '../config.js';
import type { HerdrClient } from '../herdr/client.js';
import type { PaneReadResult, RawAgent } from '../herdr/types.js';
import { CLAUDE_SESSION_ID, findClaudeTranscript } from '../transcripts/claude.js';
import { type CodexBatch, codexTitleThreadId, findCodexThread, matchCodexScreen } from '../transcripts/codex.js';
import { insideDirectory, resolveTranscriptFile } from '../transcripts/file.js';

/** threadId：Codex 对话的线程 ID，只留在工作站。 */
export type TranscriptRef = { format: 'claude' | 'codex' | 'agy'; path: string; root: string; threadId?: string; sideParentPath?: string } | { format: null; reason: TranscriptReason };

/** 这些情况多半很快就会好（记录还没写出、状态库正忙）：缓存只留一小会儿，好了马上能看到对话。 */
const PENDING_REASONS: ReadonlySet<TranscriptReason> = new Set(['noConversation', 'codexBusy', 'agyMissing']);

export function isPendingReason(reason: TranscriptReason): boolean {
  return PENDING_REASONS.has(reason);
}

const CLK_TCK = 100;

/** 进程启动时间（毫秒时间戳）：/proc/<pid>/stat 第 22 字段 + /proc/stat 的 btime。 */
export async function procStartMs(pid: number): Promise<number | null> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const startTicks = Number(fields[19]);
    const btimeLine = (await readFile('/proc/stat', 'utf8')).split('\n').find((l) => l.startsWith('btime '));
    const btime = Number(btimeLine?.split(' ')[1]);
    if (!Number.isFinite(startTicks) || !Number.isFinite(btime)) return null;
    return btime * 1000 + (startTicks * 1000) / CLK_TCK;
  } catch {
    return null;
  }
}

export interface LocateContext {
  codexBatch?: CodexBatch;
  herdr: HerdrClient;
  config: Config;
}

/** 旧 Codex 窗格的屏幕（去掉颜色、拼回软换行），用来和对话记录比对。 */
async function codexScreen(herdr: HerdrClient, paneId: string): Promise<string | null> {
  const r = await herdr.request<PaneReadResult>('pane.read', { pane_id: paneId, source: 'recent_unwrapped', lines: 400, format: 'text' })
    .catch(() => null);
  return typeof r?.read?.text === 'string' ? r.read.text : null;
}

const AGY_SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const AGY_LOG_PATH = join('.system_generated', 'logs', 'transcript.jsonl');

export async function locateTranscript(agent: RawAgent, ctx: LocateContext): Promise<TranscriptRef> {
  if (agent.agent === 'claude') {
    const s = agent.agent_session;
    if (!s || typeof s.value !== 'string') return { format: null, reason: 'claudeMissing' };
    const root = await realpath(ctx.config.paths.claudeProjects).catch(() => null);
    if (!root) return { format: null, reason: 'claudeMissing' };
    const path = s.kind === 'path' ? await resolveTranscriptFile(s.value, root) : await findClaudeTranscript(s.value, root);
    if (path) return { format: 'claude', path, root };
    // Claude 启动时就上报了会话，但要等第一条消息才写出对话记录
    let pending = false;
    if (s.kind === 'id') pending = CLAUDE_SESSION_ID.test(s.value);
    else if (insideDirectory(root, s.value) || insideDirectory(ctx.config.paths.claudeProjects, s.value)) pending = true;
    else pending = await realpath(dirname(s.value)).then((d) => insideDirectory(root, d), () => false);
    return { format: null, reason: pending ? 'noConversation' : 'claudeMissing' };
  }

  if (agent.agent === 'codex') {
    const root = await realpath(ctx.config.paths.codexSessions).catch(() => null);
    if (!root) return { format: null, reason: 'codexMissing' };
    // 共享后台里跑的 Hook 会把会话报到别的窗格，Codex 只认窗格自己标题里的线程 ID
    const titleId = codexTitleThreadId(agent.terminal_title_stripped);
    if (titleId) {
      const r = await findCodexThread(titleId, agent.cwd, root, ctx.codexBatch);
      if (r.status === 'found') return { format: 'codex', path: r.path, root, threadId: r.id,
        ...(r.sideParentPath ? { sideParentPath: r.sideParentPath } : {}) };
      if (r.status === 'review') return { format: null, reason: 'codexReview' };
      if (r.status === 'pending') return { format: null, reason: 'noConversation' };
      return { format: null, reason: r.status === 'busy' ? 'codexBusy' : 'codexUnconfirmed' };
    }
    const screen = await codexScreen(ctx.herdr, agent.pane_id);
    if (screen !== null) {
      const m = await matchCodexScreen(screen, agent.cwd, root, Date.now(), ctx.codexBatch);
      if (m.status === 'found') return { format: 'codex', path: m.path, root, threadId: m.id };
      if (m.status === 'busy') return { format: null, reason: 'codexBusy' };
    }
    return { format: null, reason: 'codexNoId' };
  }

  if (agent.agent === 'agy') {
    const session = agent.agent_session;
    if (session?.agent !== 'agy' || typeof session.value !== 'string' || !session.value) {
      return { format: null, reason: 'agyUnreported' };
    }
    if (session.kind !== 'id' && session.kind !== 'path') return { format: null, reason: 'agyMissing' };
    const brain = await realpath(ctx.config.paths.agyBrain).catch(() => null);
    if (!brain) return { format: null, reason: 'agyMissing' };
    if (session.kind === 'path') {
      const canonical = await resolveTranscriptFile(session.value, brain);
      if (!canonical) return { format: null, reason: 'agyMissing' };
      const id = relative(brain, canonical).split(sep)[0];
      if (!id || !AGY_SESSION_ID.test(id)) return { format: null, reason: 'agyMissing' };
      const root = join(brain, id);
      const expected = join(root, AGY_LOG_PATH);
      return canonical === expected ? { format: 'agy', path: canonical, root } : { format: null, reason: 'agyMissing' };
    }
    const id = session.value;
    if (!AGY_SESSION_ID.test(id)) return { format: null, reason: 'agyMissing' };
    const root = join(brain, id);
    const expected = join(root, AGY_LOG_PATH);
    const path = await resolveTranscriptFile(expected, root);
    return path === expected ? { format: 'agy', path, root } : { format: null, reason: 'agyMissing' };
  }

  return { format: null, reason: 'unsupported' };
}
