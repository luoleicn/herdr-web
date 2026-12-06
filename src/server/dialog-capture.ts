import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { readDialog } from './dialog.js';
import type { HerdrClient } from './herdr/client.js';
import { normalizeAgents, type ProcessInfoResult, type RawAgent } from './herdr/types.js';
import { readVisible } from './screen.js';

const VERSION = /(\d+\.\d+\.\d+)/;

const realExe = (pid: number) => realpath(`/proc/${pid}/exe`).catch(() => null);

/** agent 的版本：取自它可执行文件的真实路径（Claude Code 装在 …/versions/<版本>）；看不出来时是 unknown。 */
export async function agentVersion(herdr: HerdrClient, raw: RawAgent, exeOf: (pid: number) => Promise<string | null> = realExe): Promise<string> {
  const info = (await herdr.request<ProcessInfoResult>('pane.process_info', { pane_id: raw.pane_id }).catch(() => null))?.process_info;
  const proc = info?.foreground_processes?.find((p) => p.name === raw.agent);
  const exe = proc ? await exeOf(proc.pid) : null;
  return (exe && VERSION.exec(exe)?.[1]) ?? 'unknown';
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * 把一个窗格当前的确认框存下来，给契约测试（test/server/dialog-captures.test.ts）用：画面原文，
 * 以及现在的解析结果（.expected.json，核对后可以手改成正确的结果）。agent 升级后多存几张，就能知道解析还准不准。
 * 画面里有真实对话内容，只写到本机私有目录（目录 0700，文件 0600）。
 */
export async function captureDialog(
  herdr: HerdrClient, paneId: string, dir: string, print: (line: string) => void,
  opts: { exeOf?: (pid: number) => Promise<string | null>; now?: () => Date } = {},
): Promise<number> {
  const raw = normalizeAgents(await herdr.request('agent.list', {})).find((a) => a.pane_id === paneId);
  if (!raw) {
    print(`窗格 ${paneId} 里没有 agent。用 herdr agent list 查看窗格编号。\n`);
    return 1;
  }
  const screen = await readVisible(herdr, paneId);
  const parsed = readDialog(screen);
  const version = await agentVersion(herdr, raw, opts.exeOf);
  const name = `${raw.agent}-${version}-${stamp((opts.now ?? (() => new Date()))())}`;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const expected = {
    agent: raw.agent, version, dialog: parsed?.dialog ?? null, focused: parsed?.focused ?? null, digitOnlyFocuses: parsed?.digitOnlyFocuses ?? false,
  };
  writeFileSync(join(dir, `${name}.txt`), screen, { mode: 0o600 });
  writeFileSync(join(dir, `${name}.expected.json`), `${JSON.stringify(expected, null, 2)}\n`, { mode: 0o600 });

  print(`已保存：${join(dir, `${name}.txt`)}\n`);
  if (!parsed) {
    print('画面上认不出确认框：手机上会显示兜底卡片。截图已保存，可以用它改进解析。\n');
    return 0;
  }
  print(`标题：${parsed.dialog.title}\n`);
  for (const o of parsed.dialog.options) print(`  ${o.key === parsed.focused ? '❯' : ' '} ${o.key}. ${o.label}（${o.role}）\n`);
  print(parsed.digitOnlyFocuses ? '这种题按数字只移动光标，网关会再按回车。\n' : '按数字直接选中。\n');
  print(`请核对 ${name}.expected.json；解析不对就把它改成正确的结果，再修解析让契约测试通过。\n`);
  return 0;
}
