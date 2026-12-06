import { codexTitleThreadId } from '../transcripts/codex.js';
import type { HerdrClient } from './client.js';
import { normalizeAgents } from './types.js';

/**
 * 统计终端标题里带线程 ID 的 Codex 窗格。网关靠这个 ID 确认窗格里的对话；
 * 输出只有计数和窗格编号，不含线程 ID，可以直接贴出来。
 */
export async function checkCodexTitles(herdr: HerdrClient, print: (line: string) => void): Promise<number> {
  const codex = normalizeAgents(await herdr.request('agent.list', {})).filter((a) => a.agent === 'codex');
  const missing = codex.filter((a) => !codexTitleThreadId(a.terminal_title_stripped)).map((a) => a.pane_id);
  print(`标题里带线程 ID 的 Codex 窗格：${codex.length - missing.length}/${codex.length}\n`);
  if (missing.length) {
    print(`这些窗格还没有：${missing.join(', ')}。在窗格里运行一次 /title 加入 thread-id，或按 README 配置后重启 Codex。\n`);
  }
  return codex.length > 0 && missing.length === 0 ? 0 : 1;
}
