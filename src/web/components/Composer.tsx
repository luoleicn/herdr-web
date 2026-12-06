import { useRef, useState } from 'preact/hooks';
import { agentTargetError, ApiError } from '../api';
import { slashCommand } from '../../shared/slash-command';

function errorText(e: unknown): string {
  if (e instanceof ApiError && e.code === 'agent_blocked') return 'agent 在等你确认，先处理上面的确认卡片';
  if (e instanceof ApiError && e.code === 'not_agent_pane') return '这个 agent 已经不在了';
  if (e instanceof ApiError && e.code === 'herdr_unavailable') return 'herdr 没有运行，未发送';
  if (e instanceof ApiError && e.code === 'agent_not_ready') return 'agent 还没准备好，稍后再试';
  return agentTargetError(e) ?? '发送失败，请重试';
}

export function Composer(props: {
  placeholder: string;
  working: boolean;
  onSend(text: string): Promise<void>;
  onInterrupt(): Promise<void>;
}) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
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
    if (!t || busy) return;
    setBusy(true);
    setError('');
    try {
      await props.onSend(t);
      setText('');
      if (ref.current) ref.current.style.height = 'auto';
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function interrupt() {
    setError('');
    try {
      await props.onInterrupt();
    } catch (e) {
      setError(errorText(e));
    }
  }

  return (
    <div class="comp-wrap">
      {error && <div class="comp-error">{error}</div>}
      <div class="comp">
        {props.working && (
          <button class="stop" onClick={() => void interrupt()}>
            ■ 中断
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
        <button class="send" aria-label="发送" disabled={busy || !text.trim()} onClick={() => void send()}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6">
            <path d="M12 19V5M5 12l7-7 7 7" />
          </svg>
        </button>
      </div>
    </div>
  );
}
