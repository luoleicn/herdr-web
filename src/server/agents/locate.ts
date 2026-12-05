import { access, readFile } from 'node:fs/promises';
import type { Config } from '../config.js';
import type { HerdrClient } from '../herdr/client.js';
import type { ProcessInfoResult, RawAgent } from '../herdr/types.js';
import { findClaudeTranscript } from '../transcripts/claude.js';
import { findCodexRollout } from '../transcripts/codex.js';

export type TranscriptRef = { format: 'claude' | 'codex'; path: string } | { format: null; reason: string };

export const REASONS = {
  claudeMissing: '找不到这个 Claude 会话的对话记录',
  codexAmbiguous: '同一目录下有多个 Codex，无法确定对话记录',
  codexMissing: '找不到 Codex 对话记录',
  unsupported: '这种 agent 暂时只支持终端视图',
} as const;

const CLK_TCK = 100;
const WEEK = 7 * 24 * 3600 * 1000;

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
}

export async function locateTranscript(agent: RawAgent, ctx: LocateContext): Promise<TranscriptRef> {
  if (agent.agent === 'claude') {
    const s = agent.agent_session;
    if (s?.kind === 'path') {
      try {
        await access(s.value);
        return { format: 'claude', path: s.value };
      } catch {
        return { format: null, reason: REASONS.claudeMissing };
      }
    }
    const path = s?.kind === 'id' ? await findClaudeTranscript(s.value, ctx.config.paths.claudeProjects) : null;
    return path ? { format: 'claude', path } : { format: null, reason: REASONS.claudeMissing };
  }

  if (agent.agent === 'codex') {
    const siblings = ctx.all.filter((a) => a.agent === 'codex' && a.cwd === agent.cwd).length;
    let started: number | null = null;
    try {
      const info = await ctx.herdr.request<ProcessInfoResult>('pane.process_info', { pane_id: agent.pane_id });
      const proc = info.process_info.foreground_processes.find((p) => p.name === 'codex');
      if (proc) started = await (ctx.procStart ?? procStartMs)(proc.pid);
    } catch {
      started = null;
    }
    const r = await findCodexRollout(
      { cwd: agent.cwd, processStartMs: started ?? Date.now() - WEEK, codexPanesInCwd: siblings },
      ctx.config.paths.codexSessions,
    );
    if (r.status === 'found') return { format: 'codex', path: r.path };
    return { format: null, reason: r.status === 'ambiguous' ? REASONS.codexAmbiguous : REASONS.codexMissing };
  }

  return { format: null, reason: REASONS.unsupported };
}
