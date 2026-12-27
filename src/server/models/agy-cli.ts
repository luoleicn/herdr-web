import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { defaultUserShell } from '../launch/agents.js';
import { userTaskArgs } from '../usage/user-task.js';

const run = promisify(execFile);
const LIMITS = { maxBuffer: 64 * 1024, killSignal: 'SIGKILL', encoding: 'utf8' } as const;

/** 用工作站的登录 shell 运行固定指令，不带任何请求内容。 */
export async function runAgyModels(shell = defaultUserShell()): Promise<string> {
  const asked = run(shell, ['-lic', 'exec agy models'], {
    ...LIMITS, cwd: homedir(), timeout: 14_000, env: { ...process.env, SHELL: shell, TERM: 'dumb' },
  });
  asked.child.stdin?.end();
  return (await asked).stdout;
}

/** 网关不能直接启动 agy 时（usage.runner = "systemd-user"），改由一次性的用户任务运行。 */
export async function runAgyModelsTask(): Promise<string> {
  const args = userTaskArgs('herdr-web-models-agy', join(import.meta.dirname, 'worker.js'));
  return (await run('/usr/bin/systemd-run', args, { ...LIMITS, timeout: 17_000 })).stdout;
}
