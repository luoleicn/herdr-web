import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from '../locale';
import { linearSkin } from '../theme';
import { phrases } from '../phrases';
import { PhrasesSheet } from './PhrasesSheet';

const HOLD_MS = 500;
const SLOP = 10;

/** 发送键。长按（电脑上也可以点右键）弹出常用语，点一句只填进输入框。 */
export function SendButton(props: {
  disabled: boolean;
  /** 有它时点一下是填入这句建议，不是发送。 */
  suggestion?: string;
  onSuggestion(): void;
  onSend(): void;
  onPhrase(text: string): void;
}) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const press = useRef<{ x: number; y: number; timer: number } | null>(null);
  /** 这次按压已经弹出了菜单。松手产生的点击可能落在发送键上，也可能落在刚盖上来的遮罩上，都不算数。 */
  const held = useRef(false);

  function cancel() {
    if (press.current) clearTimeout(press.current.timer);
    press.current = null;
  }

  function show() {
    cancel();
    held.current = true;
    setOpen(true);
  }

  function close() {
    held.current = false;
    setOpen(false);
  }

  useEffect(() => cancel, []);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing) close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  return (
    <>
      {/* 输入框为空时发送键是禁用的，收不到按压，所以由外面这层来接 */}
      <span
        class="send-hold"
        onPointerDown={(e) => {
          cancel();
          held.current = false;
          if (e.button !== 0 || !e.isPrimary) return;
          press.current = { x: e.clientX, y: e.clientY, timer: window.setTimeout(show, HOLD_MS) };
        }}
        onPointerMove={(e) => {
          const p = press.current;
          if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > SLOP) cancel();
        }}
        onPointerUp={cancel}
        onPointerCancel={cancel}
        onPointerLeave={cancel}
        onContextMenu={(e) => {
          e.preventDefault();
          show();
        }}
        onClickCapture={(e) => {
          if (!held.current) return;
          held.current = false;
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        {props.suggestion ? (
          <button type="button" class="send fill" aria-label={t('useSuggestion', { text: props.suggestion })} onClick={props.onSuggestion}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6">
              <path d="M18 18 6 6M6 16V6h10" />
            </svg>
            {linearSkin.value && <span>{t('fillSuggestion')}</span>}
          </button>
        ) : (
          <button type="button" class="send" aria-label={t('send')} disabled={props.disabled} onClick={props.onSend}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6">
              <path d="M12 19V5M5 12l7-7 7 7" />
            </svg>
          </button>
        )}
      </span>
      {open && (
        <>
          <div class="phrase-back" onPointerDown={() => { held.current = false; }} onClick={() => { if (!held.current) close(); }} />
          <div class="phrase-menu" role="menu" aria-label={t('phrases')}>
            <div class="phrase-list">
              {phrases().map((text, i) => (
                <button key={i} type="button" role="menuitem" onClick={() => { close(); props.onPhrase(text); }}><span>{text}</span></button>
              ))}
            </div>
            <button type="button" role="menuitem" class="phrase-edit" onClick={() => { close(); setEditing(true); }}>
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19 9l-4-4L4 16v4z" /></svg>
              {t('phrasesEdit')}
            </button>
          </div>
        </>
      )}
      {editing && <PhrasesSheet onClose={() => setEditing(false)} />}
    </>
  );
}
