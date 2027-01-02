import { computed, effect, signal } from '@preact/signals';

const THEMES = ['system', 'light', 'dark'] as const;
export type ThemePreference = typeof THEMES[number];
export const SKINS = ['classic', 'linear', 'gruvbox', 'kindle', 'github', 'notion'] as const;
export type Skin = typeof SKINS[number];

const THEME_KEY = 'herdr-web:theme';
const SKIN_KEY = 'herdr-web:skin';
const LIGHT = '#f7f7f9';
const DARK = '#0b0b0f';
export const themePreference = signal<ThemePreference>('system');
export const skinPreference = signal<Skin>('classic');
export const linearSkin = computed(() => skinPreference.value === 'linear');

function saved<T extends string>(key: string, choices: readonly [T, ...T[]]): T {
  try {
    const value = localStorage.getItem(key);
    return choices.find((choice) => choice === value) ?? choices[0];
  } catch {
    return choices[0];
  }
}

function save(key: string, value: string, fallback: string): void {
  try {
    if (value === fallback) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Keep the current page's choice in memory.
  }
}

export function setThemePreference(preference: ThemePreference): void {
  themePreference.value = preference;
  save(THEME_KEY, preference, THEMES[0]);
}

export function setSkinPreference(skin: Skin): void {
  skinPreference.value = skin;
  save(SKIN_KEY, skin, SKINS[0]);
}

export function initTheme(): () => void {
  themePreference.value = saved(THEME_KEY, THEMES);
  // 旧值只在读取时识别，迁移不影响独立保存的明暗模式。
  const skin = saved(SKIN_KEY, [...SKINS, 'ios'] as const);
  if (skin === 'ios') setSkinPreference('github');
  else skinPreference.value = skin;
  const system = matchMedia('(prefers-color-scheme: dark)');
  function applyTheme() {
    const preference = themePreference.value;
    const dark = preference === 'system' ? system.matches : preference === 'dark';
    const root = document.documentElement;
    root.dataset.skin = skinPreference.value;
    root.dataset.theme = dark ? 'dark' : 'light';
    const colors = getComputedStyle(root);
    const lightBg = colors.getPropertyValue('--bg-light').trim() || LIGHT;
    const darkBg = colors.getPropertyValue('--bg-dark').trim() || DARK;
    // index.html 里按系统明暗各有一个 theme-color（脚本运行前生效）；手动选了主题时两个都改成所选颜色
    for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
      const forDark = (meta.getAttribute('media') ?? '').includes('dark');
      meta.content = (preference === 'system' ? forDark : dark) ? darkBg : lightBg;
    }
  }

  const stop = effect(applyTheme);
  system.addEventListener('change', applyTheme);
  return () => {
    stop();
    system.removeEventListener('change', applyTheme);
  };
}
