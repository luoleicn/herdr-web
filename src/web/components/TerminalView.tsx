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
  const [keyPending, setKeyPending] = useState(false);
  const [feedback, setFeedback] = useState('');

  useLayoutEffect(() => {
    const el = screenRef.current;
    const box = boxRef.current;
    if (!el || !box || !props.snapshot) return;
    setFeedback('');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    renderAnsi(props.snapshot.text, el);
    if (atBottom || box.scrollTop === 0) box.scrollTop = box.scrollHeight;
  }, [props.snapshot?.text]);

  async function send() {
    const t = text;
    if (!t || sending || props.disabled || !props.onText) return;
    setSending(true);
    setError('');
    setStale(false);
    try {
      await props.onText(t);
      setText('');
    } catch (err) {
      setError(agentTargetError(err) ?? '发送失败，请重试');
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
      setError(agentTargetError(err) ?? '按键发送失败，请重试');
      setStale(isStaleAgentError(err));
    } finally {
      sendingKey.current = false;
      setKeyPending(false);
    }
  }

  const display = (
    <div class="term-box" ref={boxRef}>
      {props.note && <div class="div">{props.note}</div>}
      {props.snapshot
        ? <div class={`term${props.wrap ? ' command-wrap' : props.snapshot.viewport ? ' viewport' : ''}`} ref={screenRef} />
        : !props.notice && <div class="div">加载中…</div>}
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
              重新确认会话
            </button>
          )}
        </div>
      ) : null}
      {props.onClose && (keyPending || feedback) && <div class="term-hint" role="status">{keyPending ? '正在更新画面…' : feedback}</div>}
    </>
  );

  if (props.onClose) {
    return (
      <section class="command-panel" aria-label="指令结果">
        <div class="command-head">
          <h2>{props.command}</h2>
          <button type="button" aria-label="收起指令结果" onClick={props.onClose}>收起</button>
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
        {props.command && <div class="term-hint">{props.command} · ↑ ↓ 选择，回车确认，Esc 取消</div>}
        {controls}
        <div class="comp">
          <input
            class="field-in mono"
            placeholder="输入文字（回车键在上面）"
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
          <button class="send" aria-label="发送文字" disabled={sending || props.disabled || !text} onClick={() => void send()}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6">
              <path d="M12 19V5M5 12l7-7 7 7" />
            </svg>
          </button>
        </div>
      </div>
    </>
  );
}
