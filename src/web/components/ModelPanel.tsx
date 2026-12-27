import { useEffect, useState } from 'preact/hooks';
import type { LaunchKind, ModelChoice, ModelInfo } from '../../shared/types';
import { agentTargetError, api, ApiError, isStaleAgentError, OfflineError } from '../api';
import { kindName } from '../agents-view';
import { t, type MessageKey } from '../locale';
import { AgentIcon } from './AgentIcon';

const EFFORTS: Record<string, MessageKey> = {
  low: 'effortLow', medium: 'effortMedium', high: 'effortHigh', xhigh: 'effortXhigh', max: 'effortMax',
};
const effortName = (effort: string) => (Object.hasOwn(EFFORTS, effort) ? t(EFFORTS[effort]!) : effort);
const named = (label: string, effort: string | null) => [label, effort && effortName(effort)].filter(Boolean).join(' · ');

/** 换模型时尽量保留原来的 effort；新模型没有这一级就用它的默认值。 */
function effortFor(model: ModelChoice, effort: string | null): string | null {
  if (effort && model.efforts.includes(effort)) return effort;
  return model.defaultEffort ?? model.efforts.at(-1) ?? null;
}

export function ModelPanel(props: {
  paneId: string;
  agentId: string;
  kind: LaunchKind;
  ready: boolean;
  onClose(): void;
  onNative(command: string): void;
  onReconfirm(): void;
}) {
  const { paneId, agentId, kind, ready } = props;
  const [info, setInfo] = useState<ModelInfo | null>(null);
  const [failed, setFailed] = useState<'stale' | 'offline' | 'failed' | null>(null);
  const [picked, setPicked] = useState<{ model: string; effort: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);

  useEffect(() => {
    let active = true;
    api.models(paneId, agentId).then((value) => {
      if (!active) return;
      setInfo(value);
      if (value.current?.id) setPicked({ model: value.current.id, effort: value.current.effort });
    }, (err) => {
      if (active) setFailed(isStaleAgentError(err) ? 'stale' : err instanceof OfflineError ? 'offline' : 'failed');
    });
    return () => { active = false; };
  }, [paneId, agentId]);

  const name = kind === 'agy' ? 'Antigravity' : kindName(kind);
  const choice = info?.models.find((m) => m.id === picked?.model);
  const changed = !!picked && (picked.model !== info?.current?.id || picked.effort !== info.current.effort);

  async function apply() {
    if (!picked || !choice || busy) return;
    setBusy(true);
    setNote(null);
    try {
      const { state } = await api.switchModel(paneId, picked.model, picked.effort, agentId);
      // agent 还要确认一次：让出位置给确认卡片
      if (state === 'confirm') return props.onClose();
      if (state === 'sent') return setNote({ text: t('modelSent'), error: true });
      setInfo((now) => now && { ...now, current: { id: choice.id, label: choice.label, effort: picked.effort } });
      setNote({ text: t('modelDone', { model: named(choice.label, picked.effort) }), error: false });
    } catch (err) {
      if (isStaleAgentError(err)) return setFailed('stale');
      const waiting = err instanceof ApiError && (err.code === 'agent_not_ready' || err.code === 'agent_blocked');
      setNote({ text: waiting ? t('agentNotReady') : agentTargetError(err) ?? t('actionFailed'), error: true });
    } finally {
      setBusy(false);
    }
  }

  const pick = (model: ModelChoice) => {
    setNote(null);
    setPicked({ model: model.id, effort: effortFor(model, picked?.effort ?? info?.current?.effort ?? null) });
  };

  return (
    <div class="usage-body model-body">
      <header tabIndex={-1}>
        <AgentIcon kind={kind} />
        <div>
          <h2>{t('modelTitle', { name })}</h2>
          {info && <small>{info.current ? t('modelCurrent', { model: named(info.current.label, info.current.effort) }) : t('modelUnknown')}</small>}
        </div>
        <button type="button" aria-label={t('close')} onClick={props.onClose}>×</button>
      </header>
      {failed === 'stale' ? (
        <button type="button" class="btn sec" onClick={props.onReconfirm}>{t('reconfirm')}</button>
      ) : failed ? (
        <p role="alert">{t(failed === 'offline' ? 'offlineLater' : 'modelFailed')}</p>
      ) : !info ? (
        <p role="status">{t('loading')}</p>
      ) : !info.models.length ? (
        <>
          <p>{t('modelEmpty', { name })}</p>
          <button type="button" class="btn sec" disabled={!ready} onClick={() => props.onNative('/model')}>
            {ready ? t('usageNative', { command: '/model' }) : t('modelWait')}
          </button>
        </>
      ) : (
        <>
          <fieldset class="model-list" disabled={busy}>
            <legend>{t('modelGroup')}</legend>
            {info.models.map((m) => (
              <label key={m.id}>
                <input type="radio" name="model" checked={picked?.model === m.id} onChange={() => pick(m)} />
                <span>{m.label}</span>
              </label>
            ))}
          </fieldset>
          {choice && (choice.efforts.length ? (
            <fieldset class="effort-list" disabled={busy}>
              <legend>Effort</legend>
              {choice.efforts.map((e) => (
                <label key={e}>
                  <input type="radio" name="effort" checked={picked?.effort === e}
                    onChange={() => { setNote(null); setPicked({ model: choice.id, effort: e }); }} />
                  <span>{effortName(e)}</span>
                </label>
              ))}
            </fieldset>
          ) : <p>{t('effortFixed')}</p>)}
          <div class="model-apply">
            {note && <p role={note.error ? 'alert' : 'status'}>{note.text}</p>}
            <button type="button" class="btn pri" disabled={!ready || busy || !changed} onClick={() => void apply()}>
              {busy ? t('modelSwitching') : ready ? t('modelSwitch') : t('modelWait')}
            </button>
            <small>{t(info.scope === 'session' ? 'modelSession' : 'modelDefault')}</small>
          </div>
        </>
      )}
    </div>
  );
}
