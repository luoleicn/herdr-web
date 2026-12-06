// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { setHandoff, takeHandoff } from '../../src/web/launch-handoff.js';
import { lastKind, lastTab, saveLastKind, saveLastTab } from '../../src/web/launch-prefs.js';

afterEach(() => localStorage.clear());

describe('launch handoff and preferences', () => {
  it('hands over once', () => {
    setHandoff('w1:p9', { notice: '已在电脑上「p」工作区新开标签页', draft: null });
    expect(takeHandoff('w1:p9')).toEqual({ notice: '已在电脑上「p」工作区新开标签页', draft: null });
    expect(takeHandoff('w1:p9')).toBeNull();
    expect(takeHandoff('w1:p1')).toBeNull();
  });

  it('remembers the last tab and agent kind', () => {
    expect(lastTab()).toBe('new');
    expect(lastKind()).toBeNull();
    saveLastTab('resume');
    saveLastKind('agy');
    expect(lastTab()).toBe('resume');
    expect(lastKind()).toBe('agy');
    localStorage.setItem('herdr-web:new-agent-kind', 'gemini');
    localStorage.setItem('herdr-web:new-agent-tab', 'other');
    expect(lastKind()).toBeNull();
    expect(lastTab()).toBe('new');
  });
});
