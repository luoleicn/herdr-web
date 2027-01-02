import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { LaunchKind, QuotaWindow, UsageSnapshot } from '../../shared/types';
import { api, isStaleAgentError, OfflineError } from '../api';
import { kindName } from '../agents-view';
import { language, t } from '../locale';
import type { ChatActionOrigin } from '../use-chat-press';
import { AgentIcon } from './AgentIcon';
import { ModelPanel } from './ModelPanel';

interface Props {
  origin: ChatActionOrigin;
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

function Limit({ label, value, loading }: { label: string; value?: QuotaWindow; loading: boolean }) {
  const percent = value?.remaining ?? null;
  // 占住进度条和重置时间的位置，查到后下面的内容不会跳动
  const waiting = loading && !!value && percent === null;
  return (
    <div class="limit">
      <div class="limit-row">
        <span>{label}</span>
        {percent === null ? <span class="muted">{t(waiting ? 'usageWaiting' : 'usageMissing')}</span>
          : value?.stale ? <strong class="old">{t('usageLast', { percent })}</strong>
            : <strong>{t('usageRemaining', { percent })}</strong>}
      </div>
      {(percent !== null || waiting) && (
        <>
          <progress max="100" value={percent ?? 0} aria-label={label} class={value?.stale ? 'old' : percent !== null && percent <= 10 ? 'low' : ''} />
          {value?.resetsAt ? <small>{t('usageReset', { time: dateLabel(value.resetsAt) })}</small> : waiting && <small>&nbsp;</small>}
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
    async function load(refresh: boolean) {
      const value = await api.usage(paneId, agentId, refresh);
      if (!active) return;
      setData(value);
      if (value.state === 'updating' && !refresh) await load(true);
      else if (value.state === 'failed') setError('usageFailed');
    }
    void load(attempt > 0).catch((err) => {
      if (active) setError(isStaleAgentError(err) ? 'changed' : err instanceof OfflineError ? 'offlineLater' : 'usageFailed');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [paneId, agentId, attempt]);

  const name = kind === 'agy' ? 'Antigravity' : kindName(kind);
  const title = t('usageTitle', { name });
  const old = !!data?.groups.some((g) => [g.fiveHour, g.weekly].some((w) => w && (w.stale || w.remaining === null)));
  return (
    <div class="usage-body">
      <header tabIndex={-1}>
        <AgentIcon kind={kind} />
        <div><h2>{title}</h2><small>{t(data?.source === 'statusline' ? 'usageClaude' : 'usageAccount')}</small></div>
        <button type="button" aria-label={t('close')} onClick={props.onClose}>×</button>
      </header>
      <div aria-live="polite" aria-busy={loading}>
        {error === 'changed' ? (
          <button type="button" class="btn sec" onClick={props.onReconfirm}>{t('reconfirm')}</button>
        ) : data?.groups.length ? data.groups.map((group, i) => (
          <section key={i}>
            {group.label && <h3>{group.label}</h3>}
            {/* Claude 单独计算的模型额度只有每周一项 */}
            {!(kind === 'claude' && group.label) && <Limit label={t('usageFive')} value={group.fiveHour} loading={loading} />}
            {group.notIncluded
              ? <div class="limit limit-row"><span>{t('usageWeek')}</span><span class="muted">{t('usageNotIncluded')}</span></div>
              : <Limit label={t('usageWeek')} value={group.weekly} loading={loading} />}
          </section>
        )) : (
          <p>{t(loading ? 'loading' : error ?? 'usageEmpty', { name })}</p>
        )}
        {error && error !== 'changed' && !!data?.groups.length && <p role="alert">{t(error)}</p>}
      </div>
      {error !== 'changed' && (
        <footer>
          <small>{loading && old ? t('usageUpdating') : data?.updatedAt && t('usageUpdated', { time: dateLabel(data.updatedAt) })}</small>
          <button type="button" disabled={loading} onClick={() => {
            setError(null);
            setLoading(true);
            setAttempt(attempt + 1);
          }}>{loading ? t('refreshing') : t('usageRefresh')}</button>
        </footer>
      )}
      {/* 有数时一开始就放上，免得查完后面板变高、内容跳动 */}
      {error !== 'changed' && (data?.groups.length ? kind === 'claude' : !loading) && (
        <button type="button" class="btn sec" disabled={!props.ready} onClick={() => props.onNative(native)}>
          {props.ready ? t('usageNative', { command: native }) : t('usageNativeWait')}
        </button>
      )}
    </div>
  );
}

export function ChatActions(props: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { origin } = props;
  const [sheet, setSheet] = useState<'usage' | 'model' | null>(origin.source === 'model' ? 'model' : null);
  useLayoutEffect(() => {
    const panel = dialog.current!;
    if (panel.showModal) panel.showModal();
    else panel.setAttribute('open', '');
    // 避免浏览器把焦点放到「新建对话」上，接触外接键盘的回车键也不会误触。
    panel.querySelector<HTMLElement>('[tabindex="-1"]')?.focus({ preventScroll: true });
    if (!sheet && origin.source === 'header') {
      const rect = origin.button.getBoundingClientRect();
      panel.style.right = 'max(12px, env(safe-area-inset-right))';
      panel.style.top = `clamp(12px, ${rect.bottom + 4}px, 100dvh - ${panel.offsetHeight + 12}px)`;
    } else if (!sheet && origin.source === 'press') {
      const { x, y } = origin;
      const above = y - panel.offsetHeight - 14;
      panel.style.left = `clamp(12px, ${x - panel.offsetWidth / 2}px, 100vw - ${panel.offsetWidth + 12}px)`;
      panel.style.top = `clamp(12px, ${above >= 12 ? above : y + 14}px, 100dvh - ${panel.offsetHeight + 12}px)`;
    }
    return () => { panel.close?.(); };
  }, [sheet, origin]);

  return (
    <dialog key={sheet ?? 'menu'} ref={dialog} class={sheet ? 'usage-sheet' : 'chat-menu'}
      aria-label={t(sheet ?? 'chatActions')}
      onClick={(e) => { if (e.target === e.currentTarget) props.onClose(); }}
      onCancel={(e) => { e.preventDefault(); props.onClose(); }}>
      {sheet === 'usage' ? <Usage {...props} /> : sheet === 'model' ? <ModelPanel {...props} /> : (
        <div tabIndex={-1}>
          {!props.side && (
            <button type="button" disabled={!props.ready} onClick={props.onNewChat}>
              <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg>
              {t('newChat')}
            </button>
          )}
          {props.kind !== 'agy' && (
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
          {!props.side && (
            <button type="button" onClick={() => setSheet('model')}>
              <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 7h10m4 0h2M4 17h2m4 0h10" /><circle cx="16" cy="7" r="2" /><circle cx="8" cy="17" r="2" /></svg>
              {t('model')}
            </button>
          )}
          <button type="button" onClick={() => setSheet('usage')}>
            <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 19V5M4 19h16M9 15v-4m5 4V5m5 10V8" /></svg>
            {t('usage')}
          </button>
        </div>
      )}
    </dialog>
  );
}
