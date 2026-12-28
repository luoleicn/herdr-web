import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { QuotaGroup, QuotaWindow } from '../../shared/types.js';
import type { UsageKind } from './cli.js';
import { record } from './parse.js';

const run = promisify(execFile);

/** 限时、限权的一次性用户任务。 */
export function userTaskArgs(unit: string, worker: string, ...args: string[]): string[] {
  return [
    '--user', '--quiet', '--pipe', '--wait', '--collect', '--unit=' + unit,
    '--property=RuntimeMaxSec=16s', '--property=TimeoutStopSec=1s', '--property=UMask=0077',
    '--', process.execPath, worker, ...args,
  ];
}

// 仅在工作站明确配置后使用。任务不接收 HTTP 参数、目录、会话、终端输入或自定义命令。
export function usageTaskArgs(kind: UsageKind): string[] {
  if (kind !== 'codex' && kind !== 'agy' && kind !== 'claude') throw new Error('unsupported usage provider');
  return userTaskArgs('herdr-web-usage-' + kind, join(import.meta.dirname, 'worker.js'), kind);
}

function readWindow(input: unknown): QuotaWindow | undefined {
  const { remaining, resetsAt } = record(input);
  if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 100) return;
  if (resetsAt !== null && !(typeof resetsAt === 'number' && Number.isSafeInteger(resetsAt) && resetsAt > 0 && resetsAt < 8.64e15)) return;
  return { remaining, resetsAt };
}

// 只接受本次查询的额度，拒绝转发 CLI 的原始输出或诊断信息。
export function readTaskResult(text: string, kind: UsageKind): QuotaGroup[] {
  const result = record(JSON.parse(text));
  if (result.kind !== kind || !Array.isArray(result.groups) || result.groups.length > 12) throw new Error('invalid usage response');
  return result.groups.map((value) => {
    const data = record(value);
    if (typeof data.label !== 'string' || data.label.length > 80) throw new Error('invalid usage group');
    if (data.notIncluded === true) return { label: data.label, notIncluded: true };
    const fiveHour = readWindow(data.fiveHour);
    const weekly = readWindow(data.weekly);
    if (!fiveHour && !weekly) throw new Error('invalid usage group');
    return { label: data.label, fiveHour, weekly };
  });
}

export async function queryUserTask(kind: UsageKind): Promise<QuotaGroup[]> {
  const { stdout } = await run('/usr/bin/systemd-run', usageTaskArgs(kind), {
    timeout: 17_000, maxBuffer: 16 * 1024, killSignal: 'SIGKILL', encoding: 'utf8',
  });
  return readTaskResult(stdout, kind);
}
