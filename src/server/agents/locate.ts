import { readFile, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { Config } from '../config.js';
import type { HerdrClient } from '../herdr/client.js';
import type { ProcessInfoResult, RawAgent } from '../herdr/types.js';
import { findClaudeTranscript } from '../transcripts/claude.js';
import { codexThreadName, findCodexByTitle, findCodexNative, findCodexRollout } from '../transcripts/codex.js';
import { resolveTranscriptFile } from '../transcripts/file.js';

export type TranscriptRef = { format: 'claude' | 'codex' | 'agy'; path: string; root: string } | { format: null; reason: string };

export const REASONS = {
  claudeMissing: '找不到这个 Claude 会话的对话记录',
  codexAmbiguous: '同一目录下有多个 Codex，无法确定对话记录',
  codexUnconfirmed: '无法从近期记录中唯一确定这个 Codex 的对话',
  codexConflict: '窗格的会话上报与当前标题指向不同对话，等待同步',
  codexBusy: 'Codex 状态库正忙，等待确认当前对话',
  codexMissing: '找不到 Codex 对话记录',
  agyUnreported: '等待 Herdr 上报 Antigravity CLI 会话，请在终端发出一条消息',
  agyMissing: '找不到当前 Antigravity CLI 会话记录',
  unsupported: '这种 agent 暂时只支持终端视图',
} as const;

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
  herdr: HerdrClient;
  config: Config;
  all: RawAgent[];
  procStart?: (pid: number) => Promise<number | null>;
  codexStart?: number | null;
}

const AGY_SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const AGY_LOG_PATH = join('.system_generated', 'logs', 'transcript.jsonl');

export async function locateTranscript(agent: RawAgent, ctx: LocateContext): Promise<TranscriptRef> {
  if (agent.agent === 'claude') {
    const s = agent.agent_session;
    if (!s || typeof s.value !== 'string') return { format: null, reason: REASONS.claudeMissing };
    const root = await realpath(ctx.config.paths.claudeProjects).catch(() => null);
    const path = root && (s.kind === 'path' ? await resolveTranscriptFile(s.value, root) : await findClaudeTranscript(s.value, root));
    return root && path ? { format: 'claude', path, root } : { format: null, reason: REASONS.claudeMissing };
  }

  if (agent.agent === 'codex') {
    const root = await realpath(ctx.config.paths.codexSessions).catch(() => null);
    if (!root) return { format: null, reason: REASONS.codexMissing };
    const session = agent.agent_session;
    const name = codexThreadName(agent.terminal_title_stripped, agent.cwd);
    if (session?.agent === 'codex' && typeof session.value === 'string') {
      const path = session.kind === 'path' ? await resolveTranscriptFile(session.value, root) : await findCodexNative(session.value, root);
      if (!path) return { format: null, reason: REASONS.codexMissing };
      if (name) {
        const match = await findCodexByTitle(name, agent.cwd, root);
        if (match.status === 'busy') return { format: null, reason: REASONS.codexBusy };
        if (match.status === 'found' && match.path !== path) return { format: null, reason: REASONS.codexConflict };
      }
      return { format: 'codex', path, root };
    }
    const peers = ctx.all.filter((a) => a.agent === 'codex' && a.cwd === agent.cwd);
    const siblings = peers.length;
    if (name) {
      if (peers.some(p => p.pane_id !== agent.pane_id && codexThreadName(p.terminal_title_stripped, p.cwd) === name)) {
        return { format: null, reason: REASONS.codexUnconfirmed };
      }
      const match = await findCodexByTitle(name, agent.cwd, root);
      if (match.status === 'found') return { format: 'codex', path: match.path, root };
      if (match.status === 'ambiguous') return { format: null, reason: REASONS.codexUnconfirmed };
      if (match.status === 'busy') return { format: null, reason: REASONS.codexBusy };
    }
    let started = ctx.codexStart;
    if (started === undefined) {
      try {
        const info = await ctx.herdr.request<ProcessInfoResult>('pane.process_info', { pane_id: agent.pane_id });
        const proc = info.process_info.foreground_processes.find((p) => p.name === 'codex');
        started = proc ? await (ctx.procStart ?? procStartMs)(proc.pid) : null;
      } catch {
        started = null;
      }
    }
    if (siblings > 1) return { format: null, reason: REASONS.codexAmbiguous };
    if (started === null) return { format: null, reason: REASONS.codexMissing };
    const r = await findCodexRollout({ cwd: agent.cwd, processStartMs: started, codexPanesInCwd: siblings }, root);
    if (r.status === 'found') return { format: 'codex', path: r.path, root };
    return { format: null, reason: r.status === 'ambiguous' ? REASONS.codexUnconfirmed : REASONS.codexMissing };
  }

  if (agent.agent === 'agy') {
    const session = agent.agent_session;
    if (session?.agent !== 'agy' || typeof session.value !== 'string' || !session.value) {
      return { format: null, reason: REASONS.agyUnreported };
    }
    if (session.kind !== 'id' && session.kind !== 'path') return { format: null, reason: REASONS.agyMissing };
    const brain = await realpath(ctx.config.paths.agyBrain).catch(() => null);
    if (!brain) return { format: null, reason: REASONS.agyMissing };
    const id = session.kind === 'id' ? session.value : relative(brain, session.value).split(sep)[0];
    if (!id || !AGY_SESSION_ID.test(id)) return { format: null, reason: REASONS.agyMissing };
    const root = join(brain, id);
    const expected = join(root, AGY_LOG_PATH);
    if (session.kind === 'path' && session.value !== expected) return { format: null, reason: REASONS.agyMissing };
    const path = await resolveTranscriptFile(expected, root);
    return path === expected ? { format: 'agy', path, root } : { format: null, reason: REASONS.agyMissing };
  }

  return { format: null, reason: REASONS.unsupported };
}
