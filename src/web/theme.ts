import { effect, signal } from '@preact/signals';

export type ThemePreference = 'system' | 'light' | 'dark';

const STORAGE_KEY = 'herdr-web:theme';
const LIGHT = '#f4f4f7';
const DARK = '#0b0b0f';
export const themePreference = signal<ThemePreference>('system');

function savedTheme(): ThemePreference {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // The theme can still change when browser storage is unavailable.
  }
  return 'system';
}

export function setThemePreference(preference: ThemePreference): void {
  themePreference.value = preference;
  try {
    if (preference === 'system') localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, preference);
  } catch {
    // Keep the current page's choice in memory.
  }
}

export function initTheme(): () => void {
  themePreference.value = savedTheme();
  const system = matchMedia('(prefers-color-scheme: dark)');
  function applyTheme() {
    const preference = themePreference.value;
    const dark = preference === 'system' ? system.matches : preference === 'dark';
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    // index.html 里按系统明暗各有一个 theme-color（脚本运行前生效）；手动选了主题时两个都改成所选颜色
    for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
      const forDark = (meta.getAttribute('media') ?? '').includes('dark');
      meta.content = preference === 'system' ? (forDark ? DARK : LIGHT) : dark ? DARK : LIGHT;
    }
  }

  const stop = effect(applyTheme);
  system.addEventListener('change', applyTheme);
  return () => {
    stop();
    system.removeEventListener('change', applyTheme);
  };
}
