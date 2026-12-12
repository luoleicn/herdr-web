// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { opensAtList, openListOnColdStart } from '../../src/web/cold-start.js';

afterEach(() => {
  vi.restoreAllMocks();
  delete (navigator as { standalone?: boolean }).standalone;
});

describe('openListOnColdStart', () => {
  function launch(navType: string) {
    history.replaceState(null, '', '/herdr/?v=1#/agent/w1%3Ap1');
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
    vi.spyOn(performance, 'getEntriesByType').mockReturnValue([{ type: navType } as PerformanceNavigationTiming]);
    const length = history.length;
    openListOnColdStart();
    return length;
  }

  it('replaces a saved agent page with the list without adding history', () => {
    const before = launch('navigate');
    expect(`${location.pathname}${location.search}${location.hash}`).toBe('/herdr/?v=1#/');
    expect(history.length).toBe(before);
  });

  it('leaves a reloaded page where it was', () => {
    launch('reload');
    expect(location.hash).toBe('#/agent/w1%3Ap1');
  });
});

const iconLaunch = { standalone: true, navType: 'navigate', historyLength: 1, hash: '#/agent/w1%3Ap1' };

describe('opensAtList', () => {
  it('opens the list when the home screen icon starts the app on a saved agent page', () => {
    expect(opensAtList(iconLaunch)).toBe(true);
    expect(opensAtList({ ...iconLaunch, hash: '#/workspace/w1/new' })).toBe(true);
  });

  it('keeps the page when it is reloaded', () => {
    expect(opensAtList({ ...iconLaunch, navType: 'reload' })).toBe(false);
  });

  it('keeps the page in the browser', () => {
    expect(opensAtList({ ...iconLaunch, standalone: false })).toBe(false);
  });

  it('keeps the page after moving inside the app', () => {
    expect(opensAtList({ ...iconLaunch, historyLength: 3 })).toBe(false);
  });

  it('does nothing when the app already starts at the list', () => {
    expect(opensAtList({ ...iconLaunch, hash: '' })).toBe(false);
    expect(opensAtList({ ...iconLaunch, hash: '#/' })).toBe(false);
  });
});
