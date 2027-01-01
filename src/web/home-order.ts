// 首页的排列。工作区的顺序在 herdr 里，所有设备相同；机器的顺序只存在当前浏览器。
import { signal } from '@preact/signals';
import type { AgentsSnapshot, WorkspaceGroup } from '../shared/types';
import type { MachineState } from '../shared/machines';
import type { MessageKey } from './locale';

const STORAGE_KEY = 'herdr-web:machine-order';
/** 网关所在的机器没有机器名。 */
export const LOCAL = '';

/** 远程机器上没有 agent 可显示时的原因。 */
export const machineProblems = {
  connecting: 'machineConnecting',
  unreachable: 'machineUnreachable',
  outdated: 'machineOutdated',
  herdr_unavailable: 'machineHerdrDown',
  herdr_incompatible: 'machineHerdrIncompatible',
} as const satisfies Record<Exclude<MachineState, 'ok'>, MessageKey>;

export interface MachineSection {
  name: string;
  state: MachineState;
  groups: WorkspaceGroup[];
}

function savedOrder(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(saved) ? saved.filter((name) => typeof name === 'string') : [];
  } catch {
    return [];
  }
}

export const machineOrder = signal<string[]>(savedOrder());

export function setMachineOrder(names: string[]): void {
  machineOrder.value = names;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(names));
  } catch {
    // 存不下时只在当前页面生效
  }
}

/** 按机器分好的工作区。没排过的机器按网关给的顺序放在最后。 */
export function machineSections(snapshot: AgentsSnapshot, order: string[]): MachineSection[] {
  const sections = new Map<string, MachineSection>([[LOCAL, { name: LOCAL, state: 'ok', groups: [] }]]);
  for (const { name, state } of snapshot.machines ?? []) sections.set(name, { name, state, groups: [] });
  for (const group of snapshot.groups) {
    const name = group.machine ?? LOCAL;
    const section = sections.get(name) ?? { name, state: 'ok', groups: [] };
    section.groups.push(group);
    sections.set(name, section);
  }
  const rank = (name: string) => order.includes(name) ? order.indexOf(name) : order.length;
  return [...sections.values()].sort((a, b) => rank(a.name) - rank(b.name));
}
