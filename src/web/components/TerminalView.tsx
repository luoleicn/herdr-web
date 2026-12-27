import { t } from '../locale';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ClientKey, ScreenSnapshot } from '../../shared/types';
import { agentTargetError, isStaleAgentError } from '../api';
import { renderAnsi } from '../ansi';
import { KeyBar } from './KeyBar';

type TerminalProps = {
  snapshot: ScreenSnapshot | null;
  note?: string;
  command?: string;
  notice?: string;
  wrap?: boolean;
  disabled?: boolean;
  onKey(k: ClientKey): Promise<void | string>;
  onReconfirm?(): void;
} & ({ onText(t: string): Promise<void>; onClose?: never } | { onClose(): void; onText?: never });

export function TerminalView(props: TerminalProps) {
  const screenRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const sendingKey = useRef(false);
  const first = useRef(true);
  const [keyPending, setKeyPending] = useState(false);
  const [feedback, setFeedback] = useState('');

  useLayoutEffect(() => {
    const el = screenRef.current;
    const box = boxRef.current;
    if (!props.snapshot) {
      first.current = true;
      return;
    }
    if (!el || !box) return;
    setFeedback('');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    renderAnsi(props.snapshot.text, el);
    if (atBottom || first.current) box.scrollTop = box.scrollHeight;
    first.current = false;
  }, [props.snapshot?.text, props.snapshot === null]);

  async function send() {
    const input = text;
    if (!input || sending || props.disabled || !props.onText) return;
    setSending(true);
    setError('');
    setStale(false);
    try {
      await props.onText(input);
      setText('');
    } catch (err) {
      setError(agentTargetError(err) ?? t('sendFailed'));
      setStale(isStaleAgentError(err));
    } finally {
      setSending(false);
    }
  }

  async function sendKey(key: ClientKey) {
    if (sendingKey.current || props.disabled) return;
    sendingKey.current = true;
    setKeyPending(true);
    setError('');
    setStale(false);
    setFeedback('');
    try {
      setFeedback(await props.onKey(key) ?? '');
    } catch (err) {
      setError(agentTargetError(err) ?? t('keyFailed'));
      setStale(isStaleAgentError(err));
    } finally {
      sendingKey.current = false;
      setKeyPending(false);
    }
  }

  const display = (
    <div class="term-box" ref={boxRef}>
      {/* 画面由代码直接写入节点，必须有 key，避免它被复用成提示文字 */}
      {props.note && <div key="note" class="div">{props.note}</div>}
      {props.snapshot
        ? <div key="screen" class={`term${props.wrap ? ' command-wrap' : props.snapshot.viewport ? ' viewport' : ''}`} ref={screenRef} />
        : !props.notice && <div key="loading" class="div">{t('loading')}</div>}
    </div>
  );
  const controls = (
    <>
      <KeyBar menu={Boolean(props.command)} escapeOnly={Boolean(props.notice)} disabled={keyPending || props.disabled}
        escapeOnlyEnabled={Boolean(props.onClose && !props.snapshot)} onKey={(key) => void sendKey(key)} />
      {error ? (
        <div key="term-error" class="comp-error" role="alert">
          <span>{error}</span>
          {stale && props.onReconfirm && (
            <button type="button" class="reconfirm-btn" onClick={() => { setError(''); setStale(false); props.onReconfirm!(); }}>
              {t('reconfirm')}
            </button>
          )}
        </div>
      ) : null}
      {props.onClose && (keyPending || feedback) && <div class="term-hint" role="status">{keyPending ? t('updatingScreen') : feedback}</div>}
    </>
  );

  if (props.onClose) {
    return (
      <section class="command-panel" aria-label={t('commandResult')}>
        <div class="command-head">
          <h2>{props.command}</h2>
          <button type="button" aria-label={t('closeCommand')} onClick={props.onClose}>{t('collapse')}</button>
        </div>
        {props.notice && <div class="comp-error command-notice" role="alert">{props.notice}</div>}
        {display}
        {controls}
      </section>
    );
  }

  return (
    <>
      {display}
      <div class="comp-wrap">
        {props.command && <div class="term-hint">{props.command} · {t('commandKeys')}</div>}
        {controls}
        <div class="comp">
          <input
            class="field-in mono"
            placeholder={t('terminalInput')}
            autoCapitalize="off"
            autoCorrect="off"
            spellcheck={false}
            value={text}
            onInput={(e) => setText((e.target as HTMLInputElement).value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <button class="send" aria-label={t('sendText')} disabled={sending || props.disabled || !text} onClick={() => void send()}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6">
              <path d="M12 19V5M5 12l7-7 7 7" />
            </svg>
          </button>
        </div>
      </div>
    </>
  );
}
