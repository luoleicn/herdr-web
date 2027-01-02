// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { initTheme, setSkinPreference, setThemePreference, skinPreference } from '../../src/web/theme.js';

const web = resolve(import.meta.dirname, '../../src/web');
const LIGHT = '#f7f7f9';
const DARK = '#0b0b0f';

function declarations(css: string, selector: string): string[] {
  const at = css.indexOf(`${selector} {`);
  if (at < 0) return [];
  const body = css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at));
  return body
    .split(';')
    .map((d) => d.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

afterEach(() => {
  vi.restoreAllMocks();
  setThemePreference('system');
  setSkinPreference('classic');
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.skin;
  document.head.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('theme', () => {
  it('loads an existing skin independently of color mode and follows the system with its browser colors', () => {
    document.head.innerHTML =
      '<meta name="theme-color" media="(prefers-color-scheme: light)">' +
      '<meta name="theme-color" media="(prefers-color-scheme: dark)">';
    const css = document.createElement('style');
    css.textContent = readFileSync(resolve(web, 'styles/skins.css'), 'utf8');
    document.head.append(css);
    const colors = () => [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].map((m) => m.content);
    localStorage.setItem('herdr-web:skin', 'gruvbox');
    localStorage.setItem('herdr-web:theme', 'light');
    const system = Object.assign(new EventTarget(), { matches: true });
    vi.stubGlobal('matchMedia', () => system);
    const stop = initTheme();
    try {
      const root = document.documentElement;
      expect(root.dataset.skin).toBe('gruvbox');
      expect(root.dataset.theme).toBe('light');
      expect(colors()).toEqual(['#fbf1c7', '#fbf1c7']);
      setThemePreference('system');
      expect(root.dataset.theme).toBe('dark');
      expect(colors()).toEqual(['#fbf1c7', '#282828']);
      setSkinPreference('kindle');
      expect(colors()).toEqual(['#faf6eb', '#262420']);
      expect(localStorage.getItem('herdr-web:skin')).toBe('kindle');
      expect(localStorage.getItem('herdr-web:theme')).toBeNull();
      system.matches = false;
      system.dispatchEvent(new Event('change'));
      expect(root.dataset.theme).toBe('light');
      expect(root.dataset.skin).toBe('kindle');
    } finally {
      stop();
    }
  });

  it('replaces the retired GitHub preference with iOS and keeps the independent color mode', () => {
    const system = Object.assign(new EventTarget(), { matches: false });
    vi.stubGlobal('matchMedia', () => system);
    localStorage.setItem('herdr-web:skin', 'github');
    localStorage.setItem('herdr-web:theme', 'dark');
    const stop = initTheme();
    try {
      expect(document.documentElement.dataset.skin).toBe('ios');
      expect(localStorage.getItem('herdr-web:skin')).toBe('ios');
      expect(document.documentElement.dataset.theme).toBe('dark');
      expect(localStorage.getItem('herdr-web:theme')).toBe('dark');
      setThemePreference('system');
      expect(document.documentElement.dataset.theme).toBe('light');
      expect(skinPreference.value).toBe('ios');
    } finally {
      stop();
    }
  });

  it('falls back to classic for unrecognized skins without losing the saved dark mode', () => {
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
    localStorage.setItem('herdr-web:skin', 'unknown-skin');
    localStorage.setItem('herdr-web:theme', 'dark');
    const stop = initTheme();
    try {
      expect(skinPreference.value).toBe('classic');
      expect(document.documentElement.dataset.skin).toBe('classic');
      expect(document.documentElement.dataset.theme).toBe('dark');
      setSkinPreference('notion');
      setSkinPreference('classic');
      expect(localStorage.getItem('herdr-web:skin')).toBeNull();
      expect(localStorage.getItem('herdr-web:theme')).toBe('dark');
    } finally {
      stop();
    }
  });

  it('can still switch skins when the browser blocks storage', () => {
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
    const denied = () => { throw new DOMException('synthetic restriction', 'SecurityError'); };
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(denied);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(denied);
    const stop = initTheme();
    try {
      expect(document.documentElement.dataset.skin).toBe('classic');
      setSkinPreference('ios');
      expect(document.documentElement.dataset.skin).toBe('ios');
    } finally {
      stop();
    }
  });

  it('dark tokens apply before the theme script runs', () => {
    const css = readFileSync(resolve(web, 'styles/tokens.css'), 'utf8');
    const manual = declarations(css, ':root[data-theme="dark"]');
    const media = css.slice(css.indexOf('@media (prefers-color-scheme: dark)'));
    expect(css).toContain('@media (prefers-color-scheme: dark)');
    expect(manual.length).toBeGreaterThan(10);
    expect(declarations(media, ':root:not([data-theme="light"])')).toEqual(manual);
  });

  it('browser chrome color follows the theme, also before the script runs', () => {
    const html = readFileSync(resolve(web, 'index.html'), 'utf8');
    expect(html).toContain(`<meta name="theme-color" content="${LIGHT}" media="(prefers-color-scheme: light)" />`);
    expect(html).toContain(`<meta name="theme-color" content="${DARK}" media="(prefers-color-scheme: dark)" />`);

    document.head.innerHTML =
      `<meta name="theme-color" content="${LIGHT}" media="(prefers-color-scheme: light)">` +
      `<meta name="theme-color" content="${DARK}" media="(prefers-color-scheme: dark)">`;
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
    const stop = initTheme();
    const colors = () => [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].map((m) => m.content);
    setThemePreference('dark');
    expect(colors()).toEqual([DARK, DARK]);
    setThemePreference('light');
    expect(colors()).toEqual([LIGHT, LIGHT]);
    setThemePreference('system');
    expect(colors()).toEqual([LIGHT, DARK]);
    stop();
  });
});
