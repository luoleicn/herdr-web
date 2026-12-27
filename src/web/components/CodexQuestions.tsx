import { useMemo, useRef, useState } from 'preact/hooks';
import type { CodexQuestion, QuestionAction } from '../../shared/types';
import { ApiError, OfflineError, agentTargetError, isStaleAgentError } from '../api';
import { t } from '../locale';
import { renderMarkdown } from '../markdown';

export function CodexQuestions(props: {
  question: CodexQuestion;
  preview?: string;
  onManual(): void;
  verified: boolean;
  onAction(id: string, action: QuestionAction): Promise<void>;
  onRefresh(): void;
}) {
  const q = props.question;
  const preview = useMemo(() => props.preview ? renderMarkdown(props.preview) : '', [props.preview]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const disabled = !props.verified || busy;

  async function run(action: QuestionAction) {
    if (pending.current || disabled) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await props.onAction(q.id, action);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'dialog_changed') setError(t('questionChanged'));
      else if (err instanceof ApiError && err.code === 'dialog_answer_unverified') setError(t('answerUnverified'));
      else if (err instanceof OfflineError || (err instanceof ApiError && err.code === 'agent_outcome_unknown')) setError(t('manualUnknown'));
      else setError(agentTargetError(err) ?? t('actionFailed'));
      if (isStaleAgentError(err)) props.onRefresh();
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const notice = (error || !props.verified) && (
    <div class="comp-error" role="alert">
      <span>{error || t('agentUnverified')}</span>
      <button type="button" class="reconfirm-btn" onClick={props.onRefresh}>{t('manualRefresh')}</button>
    </div>
  );
  if (!q.current) return (
    <div class="question-entry">
      {preview && <div class="ai question-preview" dangerouslySetInnerHTML={{ __html: preview }} />}
      <button type="button" disabled={disabled} onClick={() => void run({ action: 'open' })} title="Shift + ←">
        <span class="question-label"><span aria-hidden="true">?</span>
          {!q.total ? t('recentQuestion') : q.total === 1 ? t('oneQuestionPending') : t('questionsPending', { count: q.total })}
        </span>
        <span>{busy ? t('questionBusy') : t('viewQuestion')} <span aria-hidden="true">›</span></span>
      </button>
      {!q.total && <div class="question-nav">
        <button type="button" disabled={busy} onClick={props.onManual}>{t('adjustChoice')}</button>
      </div>}
      {notice}
    </div>
  );

  const answer = () => {
    if (text.trim()) void run({ action: 'answer', text: text.trim() });
  };
  return (
    <section class="sheet codex-question" aria-label={t('codexFollowUp')} aria-busy={busy}>
      <div class="grab" />
      <div class="question-head">
        <div class="question-label"><span aria-hidden="true">?</span>{t('codexFollowUp')}</div>
        {q.total > 1 && <span class="question-counter">{q.current} / {q.total}</span>}
        {q.canSkip && <button type="button" disabled={disabled} onClick={() => void run({ action: 'skip' })}>{t('skipQuestion')}</button>}
      </div>
      <h3>{q.title}</h3>
      {!q.draft && q.options.map((opt) => (
        <button type="button" class="question-option" key={opt.key} disabled={disabled}
          onClick={() => void run({ action: 'choose', key: opt.key })}>
          <span aria-hidden="true">{opt.key}</span>{opt.label}
        </button>
      ))}
      {q.draft ? (
        <div class="question-draft">
          <p>{q.draft}</p>
          <button type="button" class="btn sec" disabled={disabled} aria-label={t('backspace')}
            onClick={() => void run({ action: 'backspace' })}>⌫</button>
          <button type="button" class="btn pri" disabled={disabled} onClick={() => void run({ action: 'submit' })}>{t('sendReply')}</button>
        </div>
      ) : (
        <div class="comp sheet-comp">
          <input class="field-in" maxLength={2000} placeholder={t(q.options.length ? 'ownReply' : 'typeAnswer')}
            value={text} disabled={disabled} onInput={(e) => setText(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); answer(); }
            }} />
          <button class="send" type="button" aria-label={t('sendReply')} disabled={disabled || !text.trim()} onClick={answer}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" aria-hidden="true">
              <path d="M12 19V5M5 12l7-7 7 7" />
            </svg>
          </button>
        </div>
      )}
      {notice}
      <div class="question-nav">
        <button type="button" title="Shift + →" disabled={disabled} onClick={() => void run({ action: 'previous' })}>
          <span aria-hidden="true">‹ </span>{t(q.current === 1 ? 'backToPrompt' : 'prevQuestion')}
        </button>
        {busy && <span role="status">{t('questionBusy')}</span>}
        {q.current < q.total && <button type="button" title="Shift + ←" disabled={disabled} onClick={() => void run({ action: 'next' })}>
          {t('nextQuestion')}<span aria-hidden="true"> ›</span>
        </button>}
      </div>
    </section>
  );
}
