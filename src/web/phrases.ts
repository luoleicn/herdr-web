// 常用语：长按发送键弹出，只存在当前浏览器。
import { signal } from '@preact/signals';
import { t } from './locale';

const STORAGE_KEY = 'herdr-web:phrases';
export const MAX_PHRASES = 30;
export const PHRASE_CHARS = 500;

function saved(): string[] | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
    if (!Array.isArray(value)) return null;
    return value.filter((p): p is string => typeof p === 'string' && p.trim() !== '').slice(0, MAX_PHRASES);
  } catch {
    return null;
  }
}

const edited = signal<string[] | null>(saved());

/** 没编辑过时用当前语言的默认几句。 */
export function phrases(): string[] {
  return edited.value ?? t('defaultPhrases').split('\n');
}

/** null 恢复默认。 */
export function setPhrases(list: string[] | null): void {
  edited.value = list;
  try {
    if (list) localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // 存不下时只在当前页面生效
  }
}
