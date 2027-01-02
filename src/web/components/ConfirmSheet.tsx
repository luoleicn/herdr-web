import { language, t } from '../locale';
import { DEFAULT_DIALOG_TITLE } from '../../shared/generated-copy';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Dialog, DialogOption } from '../../shared/types';
import { kindName } from '../agents-view';
import { agentTargetError, ApiError, isStaleAgentError } from '../api';
import { linearSkin } from '../theme';
import { StatusMark } from './ActivityLabels';

function optionLabel(option: DialogOption): string {
  if (option.checked !== undefined) return `${option.checked ? '☑' : '☐'} ${option.label}`;
  if (option.role === 'input') return t('ownAnswer');
  if (language.value === 'zh') return option.labelZh ?? option.label;
  if (option.role === 'allow' && /^yes[.!]?$/i.test(option.label)) return t('allow');
  if (option.role === 'deny' && /^no[.!]?$/i.test(option.label)) return t('deny');
  return option.label;
}

/** 长期授权管到哪些操作，取自选项原文；英文按钮已经是原文，不重复。 */
function grantScope(option: DialogOption): string {
  if (option.role !== 'allow_session' || language.value !== 'zh' || option.checked !== undefined || !option.labelZh) return '';
  return option.label.replace(/^Yes, (and )?(don['’]t ask again( for)?)?\s*/i, '');
}

const ROLE_CLASS: Record<DialogOption['role'], string> = {
  allow: 'btn pri',
  allow_session: 'btn line',
  deny: 'btn dan',
  input: 'btn sec',
  other: 'btn sec',
};

// 已发送却迟迟等不到画面变化（例如实时连接断了）：过一会儿把选项放回来，不让卡片一直停在「已发送」
const SENT_TIMEOUT_MS = 8000;

interface ApprovalTarget {
  agentKind: string;
  agentId?: string | null;
  machine?: string;
  cwd?: string;
}

function Target({ agentKind, machine, cwd }: ApprovalTarget) {
  return (
    <div class="approval-target">
      <div><b>{machine}</b>{machine && agentKind && ' · '}{kindName(agentKind)}</div>
      {cwd && <code>{cwd}</code>}
    </div>
  );
}

function ReviewDetail({ detail }: { detail: string }) {
  const [result, setResult] = useState<'detailCopied' | 'copyFailed' | null>(null);
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(null), 2400);
    return () => clearTimeout(timer);
  }, [result]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(detail);
      setResult('detailCopied');
    } catch {
      setResult('copyFailed');
    }
  }
  return (
    <>
      <div class="review-detail">
        <svg width="18" height="18" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round" aria-hidden="true">
          <path d="m4 5 7 7-7 7M12 19h8" />
        </svg>
        <pre class="cmd">{detail}</pre>
        <button type="button" aria-label={t('copyDetail')} onClick={copy}>
          <svg width="17" height="17" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8" fill="none" aria-hidden="true">
            {result === 'detailCopied' ? <path d="m4 12 5 5 11-11" /> : <>
              <rect x="8" y="8" width="13" height="13" rx="3" /><path d="M16 5a2 2 0 0 0-2-2H6a3 3 0 0 0-3 3v8a2 2 0 0 0 2 2" />
            </>}
          </svg>
        </button>
      </div>
      {result && <div class="copy-result" role="status">{t(result)}</div>}
    </>
  );
}

function GrantReview(props: {
  target: ApprovalTarget;
  option: DialogOption;
  onCancel(): void;
  onConfirm(): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    if (el.showModal) el.showModal();
    else el.setAttribute('open', '');
    el.querySelector('button')?.focus({ preventScroll: true });
    return () => { el.close?.(); };
  }, []);
  return (
    <dialog ref={ref} class="grant-review" aria-labelledby="grant-title" aria-describedby="grant-original"
      onCancel={(e) => { e.preventDefault(); props.onCancel(); }}
      onClick={(e) => { if (e.target === e.currentTarget) props.onCancel(); }}>
      <div>
        <h2 id="grant-title">{t('grantReview')}</h2>
        <Target {...props.target} />
        <div class="grant-label">{t('grantOriginal')}</div>
        <pre class="cmd" id="grant-original">{props.option.label}</pre>
        <div class="grant-actions">
          <button type="button" class="btn sec" onClick={props.onCancel}>{t('back')}</button>
          <button type="button" class="btn pri" onClick={props.onConfirm}>{t('grantConfirm')}</button>
        </div>
      </div>
    </dialog>
  );
}

export function ConfirmSheet(props: ApprovalTarget & {
  dialog: Dialog;
  onChoose(key: string): Promise<void>;
  /** 用自己的话回答（填进选择题的「Type something.」）。 */
  onAnswer?(key: string, text: string): Promise<void>;
  /** 提交多选题；text 是补充的回答，填进题目自带的「Type something」，和勾选一起提交。 */
  onSubmit?(text?: string): Promise<void>;
  onRejectWithMessage(text: string): Promise<void>;
  onManual(): void;
  reviewOnly?: boolean;
  onAnswerUnverified?(): void;
  onReconfirm?(): void;
  sentTimeoutMs?: number;
}) {
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const [sent, setSent] = useState(false);
  const [incomplete, setIncomplete] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const d = props.dialog;
  const linear = linearSkin.value;
  // 只复核明确的扩大授权。原请求或目标改变后，不能把确认转交给新请求。
  const [grant, setGrant] = useState<{ option: DialogOption; scope: string } | null>(null);
  const scope = useMemo(() => JSON.stringify([props.agentId, props.agentKind, props.machine, props.cwd, d.id, d.title, d.detail]),
    [props.agentId, props.agentKind, props.machine, props.cwd, d.id, d.title, d.detail]);
  const reviewing = grant?.scope === scope && d.options.find(o =>
    o.role === 'allow_session' && o.checked === undefined && o.key === grant.option.key && o.label === grant.option.label);
  useLayoutEffect(() => {
    if (grant && !reviewing) setGrant(null);
  }, [grant, reviewing]);
  // 单选题的自填项使用回答接口，多选题的补充文字随勾选一起提交。
  const typed = !d.multiSelect && props.onAnswer ? d.options.find((o) => o.role === 'input') : undefined;
  const shown = d.multiSelect ? d.options.filter((o) => o.role !== 'input') : d.options;
  const multi = d.multiSelect && props.onSubmit ? props.onSubmit : undefined;
  const multiInput = Boolean(multi && d.options.some((o) => o.role === 'input' && o.checked !== undefined));
  // 选择题的输入框只有一行：换行和制表符并成空格
  const oneLine = () => text.replace(/\s+/g, ' ').trim();
  function submitMulti() {
    const extra = oneLine();
    void run(async () => {
      await multi!(extra || undefined);
      setText('');
    }, () => setSent(true));
  }
  const sentTimeoutMs = props.sentTimeoutMs ?? SENT_TIMEOUT_MS;

  useEffect(() => {
    if (!sent) return;
    const timer = setTimeout(() => setSent(false), sentTimeoutMs);
    return () => clearTimeout(timer);
  }, [sent, sentTimeoutMs]);

  async function run(fn: () => Promise<void>, after?: () => void) {
    setBusy(true);
    setError('');
    setStale(false);
    setIncomplete(false);
    try {
      await fn();
      after?.();
    } catch (e) {
      setStale(isStaleAgentError(e));
      setIncomplete(e instanceof ApiError && (e.code === 'dialog_choice_incomplete' || e.code === 'dialog_answer_unverified'));
      if (e instanceof ApiError && e.code === 'dialog_changed') setError(t('approvalChanged'));
      else if (e instanceof ApiError && e.code === 'dialog_answer_unverified') {
        // 终端重绘可能已经替换了这张卡片，提示交给仍然在场的对话页。
        if (props.onAnswerUnverified) props.onAnswerUnverified();
        else setError(t('answerUnverified'));
      }
      else if (e instanceof ApiError && e.code === 'dialog_choice_incomplete') setError(t('choiceIncomplete'));
      else if (e instanceof ApiError && e.code === 'agent_not_ready') setError(t('agentNotReady'));
      else setError(agentTargetError(e) ?? t('actionFailed'));
    } finally {
      setBusy(false);
    }
  }

  if (sent) {
    return (
      <div class="sheet">
        <div class="grab" />
        <div class="ask-s sent">{t('approvalSent')}</div>
      </div>
    );
  }

  return (
    <div class="sheet approval-sheet">
      <div class="grab" />
      <div class="ask-h">
        <span class="dot-a">{linear ? <StatusMark state="blocked" /> : '!'}</span>{t('reviewRequired')}
        {d.options.length > 0 && !incomplete && (
          <button type="button" class="adjust-choice" disabled={busy} onClick={props.onManual}>
            {linear && <svg width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8"
              fill="none" stroke-linecap="round" aria-hidden="true">
              <rect x="2" y="5" width="20" height="14" rx="2.5" />
              <path d="M6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M8 15.5h8" />
            </svg>}
            {t('adjustChoice')}
          </button>
        )}
      </div>
      {linear && <Target {...props} />}
      {d.title !== DEFAULT_DIALOG_TITLE && <div class="ask-s">{d.title}</div>}
      {d.detail && (linear ? <ReviewDetail key={d.detail} detail={d.detail} /> : <pre class="cmd">{d.detail}</pre>)}
      {d.options.length > 0 ? (
        <div class="btns">
          {shown.map((o) => (
            <button
              class={`${ROLE_CLASS[o.role]} ${o.role === 'allow' ? 'wide' : ''}`}
              disabled={busy}
              title={o.label}
              data-key={o.key}
              aria-haspopup={o.role === 'allow_session' ? 'dialog' : undefined}
              onClick={() => {
                // 「自己输入回答」：在下面的输入框里写，发出时替你选中这一项并填进去
                if (o.role === 'input') {
                  input.current?.focus();
                  return;
                }
                // 多选题点一下只切换勾选，选项留在卡片上，最后点「提交」
                if (o.checked !== undefined) return void run(() => props.onChoose(o.key));
                if (o.role === 'allow_session') {
                  setGrant({ option: o, scope });
                  return;
                }
                void run(() => props.onChoose(o.key), () => setSent(true));
              }}
            >
              {linear && <kbd aria-hidden="true">{o.key}</kbd>}
              {linear ? <span>{optionLabel(o)}</span> : optionLabel(o)}
              {grantScope(o) && <small>{grantScope(o)}</small>}
            </button>
          ))}
          {multi && (
            <button class="btn pri wide" disabled={busy} onClick={submitMulti}>
              {t('submitChoices')}
            </button>
          )}
        </div>
      ) : (
        <button class="btn sec" onClick={props.onManual}>
          {t('adjustChoice')}
        </button>
      )}
      {reviewing && <GrantReview target={props} option={reviewing} onCancel={() => setGrant(null)}
        onConfirm={() => {
          setGrant(null);
          void run(() => props.onChoose(reviewing.key), () => setSent(true));
        }} />}
      {error ? (
        <div key="sheet-error" class="comp-error" role="alert">
          <span>{error}</span>
          {incomplete && (
            <button type="button" class="reconfirm-btn" onClick={props.onManual}>
              {t('adjustChoice')}
            </button>
          )}
          {stale && props.onReconfirm && (
            <button type="button" class="reconfirm-btn" onClick={() => { setError(''); setStale(false); props.onReconfirm!(); }}>
              {t('reconfirm')}
            </button>
          )}
        </div>
      ) : null}
      {d.options.length > 0 && (!d.multiSelect || multiInput) && (!props.reviewOnly || typed || multiInput) && (
        <div key="sheet-comp" class="comp sheet-comp">
          <textarea
            ref={input}
            class="field-in"
            rows={1}
            placeholder={multi ? t('extraAnswer') : typed ? t('typeAnswer') : t('askAlternative', { name: kindName(props.agentKind || 'agent') })}
            value={text}
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
          />
          <button
            class="send"
            aria-label={t('send')}
            disabled={busy || !text.trim()}
            onClick={() => {
              // 多选题：补充的文字和勾选一起提交，不单独发
              if (multi) return submitMulti();
              if (typed) {
                const answer = oneLine();
                return void run(async () => {
                  await props.onAnswer!(typed.key, answer);
                  setText('');
                }, () => setSent(true));
              }
              void run(async () => {
                await props.onRejectWithMessage(text.trim());
                setText('');
              });
            }}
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
