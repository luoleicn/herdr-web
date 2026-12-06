import { language, t } from '../locale';
import { DEFAULT_DIALOG_TITLE } from '../../shared/generated-copy';
import { useState } from 'preact/hooks';
import type { Dialog, DialogOption } from '../../shared/types';
import { kindName } from '../agents-view';
import { agentTargetError, ApiError, isStaleAgentError } from '../api';

function optionLabel(option: DialogOption): string {
  if (language.value === 'zh') return option.labelZh ?? option.label;
  if (option.role === 'allow' && /^yes[.!]?$/i.test(option.label)) return t('allow');
  if (option.role === 'deny' && /^no[.!]?$/i.test(option.label)) return t('deny');
  return option.label;
}

const ROLE_CLASS: Record<DialogOption['role'], string> = {
  allow: 'btn pri',
  allow_session: 'btn sec',
  deny: 'btn dan',
  other: 'btn sec',
};

export function ConfirmSheet(props: {
  dialog: Dialog;
  agentKind: string;
  onChoose(key: string): Promise<void>;
  onRejectWithMessage(text: string): Promise<void>;
  onOpenTerminal(): void;
  onReconfirm?(): void;
}) {
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const [sent, setSent] = useState(false);
  const d = props.dialog;

  async function run(fn: () => Promise<void>, after?: () => void) {
    setBusy(true);
    setError('');
    setStale(false);
    try {
      await fn();
      after?.();
    } catch (e) {
      setStale(isStaleAgentError(e));
      if (e instanceof ApiError && e.code === 'dialog_changed') setError(t('approvalChanged'));
      else if (e instanceof ApiError && e.code === 'agent_not_ready') setError(t('agentNotReady'));
      else setError(agentTargetError(e) ?? t('actionFailed'));
    } finally {
      setBusy(false);
    }
  }

  if (sent) {
    return (
      <div class="sheet">
        <div class="grab" />
        <div class="ask-s sent">{t('approvalSent')}</div>
      </div>
    );
  }

  return (
    <div class="sheet">
      <div class="grab" />
      <div class="ask-h">
        <span class="dot-a">!</span>{t('reviewRequired')}
      </div>
      {d.title !== DEFAULT_DIALOG_TITLE && <div class="ask-s">{d.title}</div>}
      {d.detail && <pre class="cmd">{d.detail}</pre>}
      {d.options.length > 0 ? (
        <div class="btns">
          {d.options.map((o) => (
            <button
              class={`${ROLE_CLASS[o.role]} ${o.role === 'allow' ? 'wide' : ''}`}
              disabled={busy}
              title={o.label}
              onClick={() => void run(() => props.onChoose(o.key), () => setSent(true))}
            >
              {optionLabel(o)}
            </button>
          ))}
        </div>
      ) : (
        <button class="btn sec" onClick={props.onOpenTerminal}>
          {t('openTerminal')}
        </button>
      )}
      {error ? (
        <div key="sheet-error" class="comp-error" role="alert">
          <span>{error}</span>
          {stale && props.onReconfirm && (
            <button type="button" class="reconfirm-btn" onClick={() => { setError(''); setStale(false); props.onReconfirm!(); }}>
              {t('reconfirm')}
            </button>
          )}
        </div>
      ) : null}
      {d.options.length > 0 && (
        <div key="sheet-comp" class="comp sheet-comp">
          <textarea
            class="field-in"
            rows={1}
            placeholder={t('askAlternative', { name: kindName(props.agentKind || 'agent') })}
            value={text}
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
          />
          <button
            class="send"
            aria-label={t('send')}
            disabled={busy || !text.trim()}
            onClick={() =>
              void run(async () => {
                await props.onRejectWithMessage(text.trim());
                setText('');
              })
            }
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6">
              <path d="M12 19V5M5 12l7-7 7 7" />
            </svg>
          </button>
        </div>
      )}
    </div>
  );
}
