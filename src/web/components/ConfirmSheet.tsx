import { useState } from 'preact/hooks';
import type { Dialog, DialogOption } from '../../shared/types';
import { kindName } from '../agents-view';
import { agentTargetError, ApiError, isStaleAgentError } from '../api';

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
      if (e instanceof ApiError && e.code === 'dialog_changed') setError('确认内容已经变了，请看清新的内容再选');
      else if (e instanceof ApiError && e.code === 'agent_not_ready') setError('agent 还没准备好，稍后再试');
      else setError(agentTargetError(e) ?? '操作失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  if (sent) {
    return (
      <div class="sheet">
        <div class="grab" />
        <div class="ask-s sent">已发送，等待 agent 继续…</div>
      </div>
    );
  }

  return (
    <div class="sheet">
      <div class="grab" />
      <div class="ask-h">
        <span class="dot-a">!</span>需要你确认
      </div>
      {d.title !== '需要你确认' && <div class="ask-s">{d.title}</div>}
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
              {o.labelZh ?? o.label}
            </button>
          ))}
        </div>
      ) : (
        <button class="btn sec" onClick={props.onOpenTerminal}>
          去终端视图处理
        </button>
      )}
      {error ? (
        <div key="sheet-error" class="comp-error" role="alert">
          <span>{error}</span>
          {stale && props.onReconfirm && (
            <button type="button" class="reconfirm-btn" onClick={() => { setError(''); setStale(false); props.onReconfirm!(); }}>
              重新确认会话
            </button>
          )}
        </div>
      ) : null}
      {d.options.length > 0 && (
        <div key="sheet-comp" class="comp sheet-comp">
          <textarea
            class="field-in"
            rows={1}
            placeholder={`或者告诉 ${kindName(props.agentKind || 'agent')} 换个做法…`}
            value={text}
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
          />
          <button
            class="send"
            aria-label="发送"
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
