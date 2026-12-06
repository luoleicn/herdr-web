import { t } from '../locale';
import { useEffect, useRef, useState } from 'preact/hooks';
import { agentTargetError, ApiError, isStaleAgentError } from '../api';
import { slashCommand } from '../../shared/slash-command';

function errorText(e: unknown): string {
  if (e instanceof ApiError && e.code === 'agent_blocked') return t('agentBlocked');
  if (e instanceof ApiError && e.code === 'not_agent_pane') return t('agentGone');
  if (e instanceof ApiError && e.code === 'herdr_unavailable') return t('herdrNotSent');
  if (e instanceof ApiError && e.code === 'agent_not_ready') return t('agentNotReady');
  return agentTargetError(e) ?? t('sendFailed');
}

export function Composer(props: {
  placeholder: string;
  working: boolean;
  disabled?: boolean;
  onSend(text: string): Promise<void>;
  onInterrupt(): Promise<void>;
  onReconfirm?(): void;
  /** 打开时输入框里的内容（例如启动时没发出去的第一条消息）。 */
  initialText?: string;
  /** 用过 initialText 后调用一次，调用方据此清掉它，输入框重新挂载时不会再出现。 */
  onInitialTextUsed?(): void;
}) {
  const [text, setText] = useState(props.initialText ?? '');
  useEffect(() => {
    if (props.initialText) props.onInitialTextUsed?.();
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const slash = text.trimStart().startsWith('/');

  function grow() {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }

  async function send() {
    const t = text.trim();
    if (!t || busy || props.disabled) return;
    setBusy(true);
    setError('');
    setStale(false);
    try {
      await props.onSend(t);
      setText('');
      if (ref.current) ref.current.style.height = 'auto';
    } catch (e) {
      setError(errorText(e));
      setStale(isStaleAgentError(e));
    } finally {
      setBusy(false);
    }
  }

  async function interrupt() {
    setError('');
    setStale(false);
    try {
      await props.onInterrupt();
    } catch (e) {
      setError(errorText(e));
      setStale(isStaleAgentError(e));
    }
  }

  return (
    <div class="comp-wrap">
      {error ? (
        <div key="comp-error" class="comp-error" role="alert">
          <span>{error}</span>
          {stale && props.onReconfirm && (
            <button type="button" class="reconfirm-btn" onClick={() => { setError(''); setStale(false); props.onReconfirm!(); }}>
              {t('reconfirm')}
            </button>
          )}
        </div>
      ) : null}
      <div key="comp-input" class="comp">
        {props.working && (
          <button class="stop" disabled={props.disabled} onClick={() => void interrupt()}>
            ■ {t('stop')}
          </button>
        )}
        <textarea
          ref={ref}
          class="field-in"
          rows={1}
          placeholder={props.placeholder}
          autoCapitalize={slash ? 'off' : undefined}
          autoCorrect={slash ? 'off' : undefined}
          value={text}
          onInput={(e) => {
            setText((e.target as HTMLTextAreaElement).value);
            grow();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.isComposing && (e.metaKey || e.ctrlKey || (!e.shiftKey && slashCommand(text)))) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button class="send" aria-label={t('send')} disabled={busy || props.disabled || !text.trim()} onClick={() => void send()}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6">
            <path d="M12 19V5M5 12l7-7 7 7" />
          </svg>
        </button>
      </div>
    </div>
  );
}
