import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { setThemePreference, themePreference, type ThemePreference } from '../theme';

const labels = {
  system: '跟随系统',
  light: '浅色',
  dark: '深色',
};
const choices: ThemePreference[] = ['system', 'light', 'dark'];

function ThemeIcon({ preference }: { preference: ThemePreference }) {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      {preference === 'system' && <><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8m-4-4v4" /></>}
      {preference === 'light' && <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4m0-14.2-1.4 1.4M6.3 17.7l-1.4 1.4" /></>}
      {preference === 'dark' && <path d="M20.8 14.3A9 9 0 0 1 9.7 3.2 9 9 0 1 0 20.8 14.3Z" />}
    </svg>
  );
}

export function ThemePicker() {
  const [open, setOpen] = useState(false);
  const picker = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const current = themePreference.value;

  useLayoutEffect(() => {
    if (!open) return;
    function closeOutside(event: Event) {
      if (!picker.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('focusin', closeOutside);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('focusin', closeOutside);
    };
  }, [open]);

  function closeAndFocusTrigger() {
    setOpen(false);
    trigger.current?.focus();
  }

  return (
    <div class="theme-picker" ref={picker} onKeyDown={(event) => {
      if (open && event.key === 'Escape') {
        event.preventDefault();
        closeAndFocusTrigger();
      }
    }}>
      <button
        ref={trigger}
        class="lh-action"
        aria-label={`显示主题（${labels[current]}）`}
        title={`显示主题（${labels[current]}）`}
        aria-expanded={open}
        aria-controls={open ? 'theme-options' : undefined}
        onClick={() => setOpen(!open)}
      >
        <ThemeIcon preference={current} />
      </button>
      {open && (
        <div id="theme-options" class="theme-options" role="group" aria-label="显示主题">
          {choices.map((preference) => (
            <button key={preference} aria-pressed={current === preference} onClick={() => {
              setThemePreference(preference);
              closeAndFocusTrigger();
            }}>
              <ThemeIcon preference={preference} />
              {labels[preference]}
              {current === preference && (
                <svg class="theme-check" aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                  <path d="m5 12 4 4L19 6" />
                </svg>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
