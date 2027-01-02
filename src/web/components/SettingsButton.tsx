import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { language, setLanguage, t, type MessageKey } from '../locale';
import { SKINS, setSkinPreference, setThemePreference, skinPreference, themePreference, type ThemePreference } from '../theme';

function SkinPicker() {
  return (
    <section>
      <h3 id="settings-skin">{t('skin')}</h3>
      <div class="skin-options" role="group" aria-labelledby="settings-skin">
        {SKINS.map((id) => (
          <button key={id} type="button" class="skin-choice" aria-pressed={skinPreference.value === id}
            onClick={() => setSkinPreference(id)}>
            <span class={`skin-sample sample-${id}`} aria-hidden="true"><i /><i /><i /></span>
            {id === 'classic' ? t('classicSkin') : SKIN_LABELS[id]}
          </button>
        ))}
      </div>
    </section>
  );
}

const SKIN_LABELS = { linear: 'Linear', gruvbox: 'Gruvbox', kindle: 'Kindle', github: 'GitHub', notion: 'Notion' };

function SignOutButton({ onConfirm }: { onConfirm(): void }) {
  const [confirming, setConfirming] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = panel.current;
    if (!dialog || !confirming) return;
    if (dialog.showModal) dialog.showModal();
    else dialog.setAttribute('open', '');
    // 默认聚焦取消，避免连按回车直接退出。
    dialog.querySelector('button')?.focus({ preventScroll: true });
    return () => { if (dialog.open) dialog.close?.(); };
  }, [confirming]);

  function cancel() {
    panel.current?.close?.();
    setConfirming(false);
    trigger.current?.focus({ preventScroll: true });
  }

  return (
    <>
      <button ref={trigger} type="button" class="btn dan" aria-haspopup="dialog" onClick={() => setConfirming(true)}>
        {t('signOut')}
      </button>
      {confirming && (
        <dialog ref={panel} class="sign-out-dialog" aria-labelledby="sign-out-title" aria-describedby="sign-out-note"
          onCancel={(e) => { e.preventDefault(); e.stopPropagation(); cancel(); }}
          onClick={(e) => { if (e.target === e.currentTarget) cancel(); }}>
          <div>
            <h2 id="sign-out-title">{t('signOutTitle')}</h2>
            <p id="sign-out-note">{t('signOutNote')}</p>
            <div class="sign-out-actions">
              <button type="button" class="btn sec" onClick={cancel}>{t('cancel')}</button>
              <button type="button" class="btn dan" onClick={onConfirm}>{t('confirmSignOut')}</button>
            </div>
          </div>
        </dialog>
      )}
    </>
  );
}

const themeOptions: [ThemePreference, MessageKey, string][] = [
  ['system', 'themeSystem', 'M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM8 21h8m-4-4v4'],
  ['light', 'themeLight', 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M6.3 17.7l-1.4 1.4m14.2-14.2-1.4 1.4'],
  ['dark', 'themeDark', 'M20.8 14.3A9 9 0 0 1 9.7 3.2 9 9 0 1 0 20.8 14.3Z'],
];

export function SettingsButton(props: {
  deviceName?: string;
  onLogout?(): void;
  /** 打开「调整顺序」；没有可调整的时候省略。 */
  onArrange?(): void;
  onOpenChange?(open: boolean): void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = panel.current;
    if (!open || !dialog) return;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    // 焦点先放在标题上，免得一打开关闭按钮就带着焦点框
    dialog.querySelector<HTMLElement>('[tabindex="-1"]')?.focus({ preventScroll: true });
  }, [open]);

  const closing = useRef(false);

  function close() {
    if (closing.current) return;
    closing.current = true;
    try {
      if (panel.current?.open) panel.current.close?.();
    } catch {
      // ignore in non-browser DOM mocks
    }
    setOpen(false);
    props.onOpenChange?.(false);
    trigger.current?.focus();
    closing.current = false;
  }

  return (
    <>
      <button
        ref={trigger}
        type="button"
        class="lh-action"
        aria-label={t('settings')}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setOpen(true);
          props.onOpenChange?.(true);
        }}
      >
        <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
          <path d="M10.2 3h3.6l.6 2.2 1.7 1 2.2-.6 1.8 3.1-1.6 1.6v2l1.6 1.6-1.8 3.1-2.2-.6-1.7 1-.6 2.2h-3.6l-.6-2.2-1.7-1-2.2.6-1.8-3.1 1.6-1.6v-2L3.9 8.7l1.8-3.1 2.2.6 1.7-1z" />
          <circle cx="12" cy="11.3" r="2.7" />
        </svg>
      </button>
      {open && (
        <dialog
          ref={panel}
          class="settings-dialog"
          aria-labelledby="settings-title"
          onCancel={(e) => { e.preventDefault(); close(); }}
          onClose={() => { if (open) close(); }}
          onClick={(e) => { if (e.target === e.currentTarget) close(); }}
        >
          <div class="settings-content">
            <div class="settings-head">
              <h2 id="settings-title" tabIndex={-1}>{t('settings')}</h2>
              <button type="button" class="settings-close" aria-label={t('close')} onClick={close}>
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18" /></svg>
              </button>
            </div>
            <section>
              <h3 id="settings-language">{t('language')}</h3>
              <div class="seg settings-options" role="group" aria-labelledby="settings-language">
                <button type="button" lang="zh-CN" aria-label="简体中文" title="简体中文"
                  class={language.value === 'zh' ? 'on' : ''} aria-pressed={language.value === 'zh'} onClick={() => setLanguage('zh')}>
                  中文
                </button>
                <button type="button" lang="en" aria-label="English" title="English"
                  class={language.value === 'en' ? 'on' : ''} aria-pressed={language.value === 'en'} onClick={() => setLanguage('en')}>
                  English
                </button>
              </div>
            </section>
            <SkinPicker />
            <section>
              <h3 id="settings-theme">{t('theme')}</h3>
              <div class="seg settings-options" role="group" aria-labelledby="settings-theme">
                {themeOptions.map(([value, label, path]) => (
                  <button key={value} type="button" aria-label={t(label)} title={t(label)}
                    class={themePreference.value === value ? 'on' : ''} aria-pressed={themePreference.value === value} onClick={() => setThemePreference(value)}>
                    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                      <path d={path} />
                    </svg>
                  </button>
                ))}
              </div>
            </section>
            {props.onArrange && (
              <section>
                <h3>{t('homeScreen')}</h3>
                <button type="button" class="btn sec" onClick={() => { close(); props.onArrange?.(); }}>{t('arrange')}</button>
              </section>
            )}
            {props.onLogout && (
              <section class="settings-account">
                <h3>{t('account')}</h3>
                <div class="settings-device">{props.deviceName ?? t('thisDevice')}</div>
                <SignOutButton onConfirm={() => { close(); props.onLogout?.(); }} />
              </section>
            )}
          </div>
        </dialog>
      )}
    </>
  );
}
