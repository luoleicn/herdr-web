// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { initTheme, setThemePreference } from '../../src/web/theme.js';

const web = resolve(import.meta.dirname, '../../src/web');
const LIGHT = '#f4f4f7';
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
  setThemePreference('system');
  delete document.documentElement.dataset.theme;
  document.head.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('theme', () => {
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
