import { TRANSCRIPT_REASONS, type TranscriptReason } from '../shared/types';
import { signal } from '@preact/signals';
import { messages } from './messages';

export type Language = 'zh' | 'en';
export type MessageKey = keyof typeof messages;

const STORAGE_KEY = 'herdr-web:language';
export const language = signal<Language>('zh');

function applyLanguage(value: Language): void {
  document.documentElement.lang = value === 'zh' ? 'zh-CN' : 'en';
  language.value = value;
}

export function initLanguage(): void {
  let value: Language = 'zh';
  try {
    if (localStorage.getItem(STORAGE_KEY) === 'en') value = 'en';
  } catch {
    // Browser storage may be unavailable.
  }
  applyLanguage(value);
}

export function setLanguage(value: Language): void {
  applyLanguage(value);
  try {
    localStorage.setItem(STORAGE_KEY, value);
  } catch {
    // The current page keeps the preference in memory.
  }
}

export function t(key: MessageKey, values?: Record<string, string | number>): string {
  const message = messages[key][language.value === 'en' ? 1 : 0];
  return values ? message.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : placeholder) : message;
}

const reasons = new Set<string>(TRANSCRIPT_REASONS);

/** 服务器给的原因代码换成当前语言的说明；不认识的原样显示。 */
export function terminalReasonText(reason: string): string {
  return reasons.has(reason) ? t(reason as TranscriptReason) : reason;
}
