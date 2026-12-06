// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { setLanguage, terminalReasonText } from '../../src/web/locale.js';

afterEach(() => setLanguage('zh'));

describe('terminalReasonText', () => {
  it('turns a reason code into text in the current language', () => {
    expect(terminalReasonText('noConversation')).toBe('还没有对话，发出第一条消息后显示');
    setLanguage('en');
    expect(terminalReasonText('codexNoId')).toBe('This Codex conversation could not be confirmed. Run /title once in its pane and add thread-id.');
  });

  it('shows anything else as it is, and nothing for no reason', () => {
    expect(terminalReasonText('自定义说明')).toBe('自定义说明');
    expect(terminalReasonText('toString')).toBe('toString');
    expect(terminalReasonText('')).toBe('');
  });
});
