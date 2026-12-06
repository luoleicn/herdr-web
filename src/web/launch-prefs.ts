// 这台手机上次在「新建 agent」页用的栏和 agent 类型。
import { LAUNCH_KINDS, type LaunchKind } from '../shared/types';

const TAB_KEY = 'herdr-web:new-agent-tab';
const KIND_KEY = 'herdr-web:new-agent-kind';

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // 隐私模式等情况下存不了就算了
  }
}

export function lastTab(): 'resume' | 'new' {
  return read(TAB_KEY) === 'resume' ? 'resume' : 'new';
}

export function saveLastTab(tab: 'resume' | 'new'): void {
  write(TAB_KEY, tab);
}

export function lastKind(): LaunchKind | null {
  const v = read(KIND_KEY);
  return (LAUNCH_KINDS as readonly string[]).includes(v ?? '') ? (v as LaunchKind) : null;
}

export function saveLastKind(kind: LaunchKind): void {
  write(KIND_KEY, kind);
}
