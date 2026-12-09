// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { clearAllDrafts, loadDraft, saveDraft } from '../../src/web/drafts.js';

afterEach(() => localStorage.clear());

const DAY = 24 * 60 * 60 * 1000;
const draftKeys = () => Object.keys(localStorage).filter((k) => k.startsWith('herdr-web:draft:'));

describe('unsent drafts', () => {
  it('keeps one draft per agent and forgets it once the box is empty', () => {
    saveDraft('w1:p1', '合成草稿一');
    saveDraft('w1:p2', '合成草稿二');
    expect(loadDraft('w1:p1')).toBe('合成草稿一');
    expect(loadDraft('w1:p2')).toBe('合成草稿二');
    expect(loadDraft('w1:p3')).toBe('');
    saveDraft('w1:p1', '');
    expect(loadDraft('w1:p1')).toBe('');
    expect(draftKeys()).toEqual(['herdr-web:draft:w1:p2']);
  });

  it('drops a draft older than seven days', () => {
    saveDraft('w1:p1', '合成草稿', 0);
    expect(loadDraft('w1:p1', 7 * DAY - 1)).toBe('合成草稿');
    expect(loadDraft('w1:p1', 7 * DAY + 1)).toBe('');
    expect(draftKeys()).toEqual([]);
  });

  it('keeps at most 20 drafts, dropping the oldest when a new agent gets one', () => {
    for (let i = 1; i <= 20; i++) saveDraft(`w1:p${i}`, `合成草稿 ${i}`, i);
    saveDraft('w1:p5', '改过的合成草稿', 100);
    saveDraft('w2:p1', '新的合成草稿', 101);
    expect(draftKeys()).toHaveLength(20);
    expect(loadDraft('w1:p1', 102)).toBe('');
    expect(loadDraft('w1:p2', 102)).toBe('合成草稿 2');
    expect(loadDraft('w1:p5', 102)).toBe('改过的合成草稿');
    expect(loadDraft('w2:p1', 102)).toBe('新的合成草稿');
  });

  it('does not keep a draft longer than 50,000 characters, nor an older shorter one', () => {
    saveDraft('w1:p1', '合成草稿');
    saveDraft('w1:p1', 'x'.repeat(50_001));
    expect(loadDraft('w1:p1')).toBe('');
    saveDraft('w1:p1', 'x'.repeat(50_000));
    expect(loadDraft('w1:p1')).toHaveLength(50_000);
  });

  it('reads a damaged entry as no draft', () => {
    localStorage.setItem('herdr-web:draft:w1:p1', '{broken');
    localStorage.setItem('herdr-web:draft:w1:p2', JSON.stringify({ text: 3, at: 'x' }));
    expect(loadDraft('w1:p1')).toBe('');
    expect(loadDraft('w1:p2')).toBe('');
    saveDraft('w1:p3', '合成草稿');
    expect(loadDraft('w1:p3')).toBe('合成草稿');
  });

  it('clears every draft but leaves other settings alone', () => {
    localStorage.setItem('herdr-web:theme', 'dark');
    saveDraft('w1:p1', '合成草稿一');
    saveDraft('w1:p2', '合成草稿二');
    clearAllDrafts();
    expect(draftKeys()).toEqual([]);
    expect(localStorage.getItem('herdr-web:theme')).toBe('dark');
  });

  it('keeps working when storage refuses to save', () => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = () => { throw new DOMException('synthetic quota', 'QuotaExceededError'); };
    try {
      expect(() => saveDraft('w1:p1', '合成草稿')).not.toThrow();
    } finally {
      Storage.prototype.setItem = original;
    }
    expect(loadDraft('w1:p1')).toBe('');
  });
});
