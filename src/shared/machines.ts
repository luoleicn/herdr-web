// 远程机器上的窗格和工作区在手机上的 ID 带机器名前缀：<机器名>~<原 ID>。
// herdr 的 ID 和机器名都不含 ~，所以本机的 ID 保持原样，旧链接和草稿继续可用。

export const MACHINE_SEPARATOR = '~';
export const MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

/** 远程机器当前的情况。ok 以外的都没有 agent 可显示。 */
export const MACHINE_STATES = ['ok', 'connecting', 'unreachable', 'outdated', 'herdr_unavailable', 'herdr_incompatible'] as const;
export type MachineState = (typeof MACHINE_STATES)[number];

export interface MachineStatus {
  name: string;
  state: MachineState;
}

/** ID 所在的远程机器；本机的 ID 为 null。 */
export function machineOf(id: string): string | null {
  const at = id.indexOf(MACHINE_SEPARATOR);
  if (at <= 0) return null;
  const name = id.slice(0, at);
  return MACHINE_NAME.test(name) ? name : null;
}

/** 去掉机器名前缀，得到那台机器上的 ID。 */
export function localId(id: string): string {
  return machineOf(id) === null ? id : id.slice(id.indexOf(MACHINE_SEPARATOR) + 1);
}

export function withMachine(machine: string, id: string): string {
  return `${machine}${MACHINE_SEPARATOR}${id}`;
}
