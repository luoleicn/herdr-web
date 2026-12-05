import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ClientKey, ScreenSnapshot } from '../../shared/types';
import { agentTargetError } from '../api';
import { renderAnsi } from '../ansi';
import { KeyBar } from './KeyBar';

export function TerminalView(props: {
  snapshot: ScreenSnapshot | null;
  note?: string;
  onKey(k: ClientKey): Promise<void>;
  onText(t: string): Promise<void>;
}) {
  const screenRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState('');

  useLayoutEffect(() => {
    const el = screenRef.current;
    const box = boxRef.current;
    if (!el || !box || !props.snapshot) return;
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    renderAnsi(props.snapshot.text, el);
    if (atBottom || box.scrollTop === 0) box.scrollTop = box.scrollHeight;
  }, [props.snapshot?.text]);

  async function send() {
    const t = text;
    if (!t) return;
    setError('');
    try {
      await props.onText(t);
      setText('');
    } catch (err) {
      setError(agentTargetError(err) ?? '发送失败，请重试');
    }
  }

  async function sendKey(key: ClientKey) {
    setError('');
    try {
      await props.onKey(key);
    } catch (err) {
      setError(agentTargetError(err) ?? '按键发送失败，请重试');
    }
  }

  return (
    <>
      <div class="term-box" ref={boxRef}>
        {props.note && <div class="div">{props.note}</div>}
        {props.snapshot ? <div class="term" ref={screenRef} /> : <div class="div">加载中…</div>}
      </div>
      <div class="comp-wrap">
        <KeyBar onKey={(key) => void sendKey(key)} />
        {error && <div class="comp-error" role="alert">{error}</div>}
        <div class="comp">
          <input
            class="field-in mono"
            placeholder="输入文字（回车键在上面）"
            autoCapitalize="off"
            autoCorrect="off"
            spellcheck={false}
            value={text}
            onInput={(e) => setText((e.target as HTMLInputElement).value)}
          />
          <button class="send" aria-label="发送文字" disabled={!text} onClick={() => void send()}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6">
              <path d="M12 19V5M5 12l7-7 7 7" />
            </svg>
          </button>
        </div>
      </div>
    </>
  );
}
