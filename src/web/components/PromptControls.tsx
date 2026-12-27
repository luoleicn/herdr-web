import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { DialogInput, ScreenSnapshot } from '../../shared/types';
import { agentTargetError, ApiError, isStaleAgentError, OfflineError } from '../api';
import { renderAnsi } from '../ansi';
import { t, type MessageKey } from '../locale';

type Key = Extract<DialogInput, { key: string }>['key'];
const arrows: [Key, string, MessageKey][] = [
  ['Left', 'M19 12H5m6-6-6 6 6 6', 'manualLeft'],
  ['Up', 'M12 19V5m-6 6 6-6 6 6', 'manualUp'],
  ['Down', 'M12 5v14m-6-6 6 6 6-6', 'manualDown'],
  ['Right', 'M5 12h14m-6-6 6 6-6 6', 'manualRight'],
];

/** 只订阅当前问题所在的可见画面。方向键、填入和提交分别操作，不猜测选项含义。 */
export function PromptControls(props: {
  snapshot: ScreenSnapshot | null;
  verified: boolean;
  onInput(input: DialogInput, frameId: string): Promise<void>;
  onRefresh(): Promise<void>;
  onReconfirm(): void;
  onChoices(): void;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState('');
  const [hint, setHint] = useState('');
  const sending = useRef(false);
  const preview = useRef<HTMLDivElement>(null);
  const snap = props.snapshot;
  const locked = busy || !props.verified || !snap?.frameId;
  // 只在最后一行明确提示 y/n 时显示快捷键，不根据问题的语义替用户选择。
  const yesNo = /(?:\[y\/n\]|\(y\/n\))\s*[:?]?$/i.test(snap?.text.slice(-256).replace(/\x1b\[[0-9;:]*m/g, '').trimEnd() ?? '');
  useLayoutEffect(() => {
    const el = preview.current;
    if (!snap || !el) return;
    // 终端计时和状态栏会持续重绘，向上查看题目时保留阅读位置。
    const top = el.scrollTop;
    const follow = el.scrollHeight - top - el.clientHeight < 8;
    const body = snap.text.trimEnd();
    if (body.includes('\x1b')) renderAnsi(body, el);
    else el.textContent = body;
    el.scrollTop = follow ? el.scrollHeight : top;
    setHint('');
  }, [snap?.text]);

  async function run(input?: DialogInput) {
    if (sending.current || (input && locked)) return;
    sending.current = true;
    setBusy(true);
    setError('');
    setHint('');
    setStale(false);
    try {
      if (!input) return await props.onRefresh();
      await props.onInput(input, snap!.frameId!);
      const typed = 'text' in input && input.text !== ' ';
      if (typed) setText('');
      setHint(t(typed ? 'manualFilled' : 'manualKeySent'));
    } catch (e) {
      setStale(isStaleAgentError(e));
      setError(e instanceof ApiError && e.code === 'dialog_changed' ? t('approvalChanged')
        : e instanceof OfflineError || (e instanceof ApiError && e.code === 'agent_outcome_unknown') ? t(input ? 'manualUnknown' : 'offlineLater')
        : agentTargetError(e) ?? t('actionFailed'));
    } finally {
      setBusy(false);
      sending.current = false;
    }
  }

  return (
    <section class="sheet prompt-controls" aria-label={t('reviewRequired')}>
      <div class="grab" />
      <div class="ask-h">
        <span class="dot-a">!</span>{t('reviewRequired')}
        <div class="prompt-tools">
          {!!snap?.dialog?.options.length && <button type="button" disabled={busy} onClick={props.onChoices}>{t('useChoices')}</button>}
          <button type="button" disabled={busy} aria-label={t('manualRefresh')} onClick={() => void run()}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 5v6h-6M4 19v-6h6M5.2 9a7.5 7.5 0 0 1 13-2L20 10M4 14l1.8 3a7.5 7.5 0 0 0 13-2" /></svg>
          </button>
        </div>
      </div>
      {snap?.text ? <div class={snap.text.includes('\x1b') ? 'prompt-frame term' : 'prompt-frame plain'} ref={preview} />
        : <p class="ask-s">{t('manualPending')}</p>}
      {yesNo && <div class="prompt-shortcuts">
        <button type="button" class="btn sec" disabled={locked || !!text} onClick={() => void run({ key: 'n' })}>{t('manualNo')}</button>
        <button type="button" class="btn sec" disabled={locked || !!text} onClick={() => void run({ key: 'y' })}>{t('manualYes')}</button>
      </div>}
      <div class="prompt-pad">
        {arrows.map(([key, path, label]) => (
          <button key={key} type="button" disabled={locked} aria-label={t(label)} onClick={() => void run({ key })}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d={path} /></svg>
          </button>
        ))}
        <button type="button" disabled={locked} onClick={() => void run({ key: 'Tab' })}>Tab</button>
        <button type="button" disabled={locked} onClick={() => void run({ text: ' ' })}>{t('manualSpace')}</button>
      </div>
      <div class="prompt-type">
        <input class="field-in" value={text} type="text" maxLength={2000} placeholder={t('manualText')}
          disabled={busy} onInput={(e) => setText(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.isComposing) {
              e.preventDefault();
              if (text) void run({ text });
            }
          }} />
        <button type="button" disabled={locked} aria-label={t('backspace')} onClick={() => void run({ key: 'Backspace' })}>⌫</button>
        <button type="button" disabled={locked || !text} onClick={() => void run({ text })}>{t('fillAnswer')}</button>
      </div>
      {(error || stale || !props.verified) ? (
        <div class="comp-error" role="alert">
          <span>{error || t('agentUnverified')}</span>
          {(stale || !props.verified) && <button type="button" class="reconfirm-btn" onClick={props.onReconfirm}>{t('reconfirm')}</button>}
        </div>
      ) : <div class="prompt-tip" role="status">{busy ? t('updatingScreen') : text ? t('manualDraft') : hint || t('manualHint')}</div>}
      <div class="prompt-actions">
        <button type="button" class="btn sec" disabled={locked} onClick={() => void run({ key: 'Esc' })}>{t('manualEsc')}</button>
        <button type="button" class="btn pri" disabled={locked || !!text} onClick={() => void run({ key: 'Enter' })}>{t('manualEnter')}</button>
      </div>
    </section>
  );
}
