import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { LaunchKind, QuotaWindow, UsageSnapshot } from '../../shared/types';
import { api, isStaleAgentError, OfflineError } from '../api';
import { kindName } from '../agents-view';
import { language, t } from '../locale';
import type { PressPoint } from '../use-chat-press';
import { AgentIcon } from './AgentIcon';

interface Props {
  point: PressPoint;
  paneId: string;
  agentId: string;
  kind: LaunchKind;
  ready: boolean;
  side: boolean;
  switchHint?: string;
  onSwitch(): void;
  onClose(): void;
  onNewChat(): void;
  onNative(command: string): void;
  onReconfirm(): void;
}

function dateLabel(time: number) {
  return new Date(time).toLocaleString(language.value === 'zh' ? 'zh-CN' : 'en', {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function Limit({ label, value }: { label: string; value?: QuotaWindow }) {
  return (
    <div class="limit">
      <div class="limit-row">
        <span>{label}</span>
        {value ? <strong>{t('usageRemaining', { percent: value.remaining })}</strong> : <span class="muted">{t('usageMissing')}</span>}
      </div>
      {value && (
        <>
          <progress max="100" value={value.remaining} aria-label={label} class={value.remaining <= 10 ? 'low' : ''} />
          {value.resetsAt && <small>{t('usageReset', { time: dateLabel(value.resetsAt) })}</small>}
        </>
      )}
    </div>
  );
}

function Usage(props: Props) {
  const [data, setData] = useState<UsageSnapshot | null>(null);
  const [error, setError] = useState<'usageFailed' | 'offlineLater' | 'changed' | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const { paneId, agentId, kind } = props;
  const native = kind === 'codex' ? '/status' : '/usage';
  useEffect(() => {
    let active = true;
    void api.usage(paneId, agentId, attempt > 0).then((value) => {
      if (active) setData(value);
    }, (err) => {
      if (active) setError(isStaleAgentError(err) ? 'changed' : err instanceof OfflineError ? 'offlineLater' : 'usageFailed');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [paneId, agentId, attempt]);

  const name = kind === 'agy' ? 'Antigravity' : kindName(kind);
  const title = t('usageTitle', { name });
  return (
    <div class="usage-body">
      <header tabIndex={-1}>
        <AgentIcon kind={kind} />
        <div><h2>{title}</h2><small>{t(kind === 'claude' ? 'usageClaude' : 'usageAccount')}</small></div>
        <button type="button" aria-label={t('close')} onClick={props.onClose}>×</button>
      </header>
      <div aria-live="polite" aria-busy={loading}>
        {error === 'changed' ? (
          <button type="button" class="btn sec" onClick={props.onReconfirm}>{t('reconfirm')}</button>
        ) : data?.groups.length ? data.groups.map((group, i) => (
          <section key={i}>
            {group.label && <h3>{group.label}</h3>}
            <Limit label={t('usageFive')} value={group.fiveHour} />
            <Limit label={t('usageWeek')} value={group.weekly} />
          </section>
        )) : (
          <p>{t(loading ? 'loading' : error ?? (kind === 'claude' ? 'usageClaudeMissing' : 'usageEmpty'), { name })}</p>
        )}
        {error && error !== 'changed' && !!data?.groups.length && <p role="alert">{t(error)}</p>}
      </div>
      {error !== 'changed' && (
        <footer>
          <small>{data?.updatedAt && t('usageUpdated', { time: dateLabel(data.updatedAt) })}</small>
          <button type="button" disabled={loading} onClick={() => {
            setError(null);
            setLoading(true);
            setAttempt(attempt + 1);
          }}>{loading ? t('refreshing') : t('usageRefresh')}</button>
        </footer>
      )}
      {error !== 'changed' && !loading && (!data?.groups.length || kind === 'claude') && (
        <button type="button" class="btn sec" disabled={!props.ready} onClick={() => props.onNative(native)}>
          {props.ready ? t('usageNative', { command: native }) : t('usageNativeWait')}
        </button>
      )}
    </div>
  );
}

export function ChatActions(props: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [usage, setUsage] = useState(false);
  useLayoutEffect(() => {
    const panel = dialog.current!;
    if (panel.showModal) panel.showModal();
    else panel.setAttribute('open', '');
    // 避免浏览器把焦点放到「新建对话」上，接触外接键盘的回车键也不会误触。
    panel.querySelector<HTMLElement>('[tabindex="-1"]')?.focus({ preventScroll: true });
    if (!usage) {
      const { x, y } = props.point;
      const above = y - panel.offsetHeight - 14;
      panel.style.left = `clamp(12px, ${x - panel.offsetWidth / 2}px, 100vw - ${panel.offsetWidth + 12}px)`;
      panel.style.top = `clamp(12px, ${above >= 12 ? above : y + 14}px, 100dvh - ${panel.offsetHeight + 12}px)`;
    }
  }, [usage]);

  return (
    <dialog key={usage ? 'usage' : 'menu'} ref={dialog} class={usage ? 'usage-sheet' : 'chat-menu'}
      aria-label={t(usage ? 'usage' : 'chatActions')}
      onClick={(e) => { if (e.target === e.currentTarget) props.onClose(); }}
      onCancel={(e) => { e.preventDefault(); props.onClose(); }}>
      {usage ? <Usage {...props} /> : (
        <div tabIndex={-1}>
          {!props.side && (
            <button type="button" disabled={!props.ready} onClick={props.onNewChat}>
              <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg>
              {t('newChat')}
            </button>
          )}
          {props.kind === 'codex' && (
            <button type="button" disabled={!!props.switchHint} onClick={props.onSwitch}
              aria-label={t(props.side ? 'backToMain' : 'sideChat')} aria-describedby={props.switchHint ? 'switch-hint' : undefined}>
              <svg aria-hidden="true" viewBox="0 0 24 24" stroke-linejoin="round">
                {props.side ? <path d="M10 5 4 11l6 6M4 11h10a6 6 0 0 1 6 6v2" /> : <>
                  <circle cx="6" cy="5" r="2.4" /><circle cx="6" cy="19" r="2.4" /><circle cx="18" cy="7" r="2.4" />
                  <path d="M6 7.4v9.2M6 16c0-5 12-1 12-6.6" />
                </>}
              </svg>
              <span>{t(props.side ? 'backToMain' : 'sideChat')}
                {props.switchHint && <small id="switch-hint">{props.switchHint}</small>}
              </span>
            </button>
          )}
          <button type="button" onClick={() => setUsage(true)}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 19V5M4 19h16M9 15v-4m5 4V5m5 10V8" /></svg>
            {t('usage')}
          </button>
        </div>
      )}
    </dialog>
  );
}
