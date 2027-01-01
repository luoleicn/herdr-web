import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { AgentStatus, SideEntry, SideQuestions } from '../../shared/types';
import { agentTargetError, api, isStaleAgentError } from '../api';
import { t } from '../locale';
import { renderMarkdown, renderMessageText } from '../markdown';
import { Composer } from './Composer';

/** 等回答时隔这么久读一次；两分钟还没好就放慢。 */
const POLL_MS = 1500;
const SLOW_POLL_MS = 5000;
const SLOW_AFTER_MS = 120_000;
/** 主对话这一轮结束后，完整回答才写进记录。 */
const SETTLE_MS = 800;

type Loaded = Exclude<SideQuestions, { unchanged: true }>;

function Entry({ entry }: { entry: SideEntry }) {
  return (
    <>
      {entry.question !== null && <div class="me" dangerouslySetInnerHTML={{ __html: renderMessageText(entry.question) }} />}
      {entry.answer !== null && (entry.live
        // 屏幕上的文字已经没有 Markdown 标记，按原样显示
        ? <div class="ai side-live">{entry.answer}</div>
        : <div class="ai" dangerouslySetInnerHTML={{ __html: renderMarkdown(entry.answer) }} />)}
    </>
  );
}

/** Claude 的侧边对话（/btw）：在主对话旁边提问，不打断它，也不进入它的上下文。 */
export function SideChat(props: {
  paneId: string;
  agentId: string;
  status: AgentStatus | undefined;
  onClose(): void;
  onReconfirm(): void;
}) {
  const { paneId, agentId, status } = props;
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  /** 正在发出的提问，读到它之前先显示在这里。 */
  const [sending, setSending] = useState<string | null>(null);
  /** 点了「新开」：先收起现在的问答，发出后换成新的。 */
  const [fresh, setFresh] = useState(false);
  const [round, setRound] = useState(0);
  const body = useRef<HTMLDivElement>(null);
  const latest = useRef<Loaded | null>(null);
  latest.current = data;
  const overlay = useRef(false);
  overlay.current = !!data?.overlay && !data.answering;

  useEffect(() => {
    let active = true;
    let timer = 0;
    const started = Date.now();
    async function load() {
      if (document.hidden) {
        timer = window.setTimeout(load, POLL_MS);
        return;
      }
      try {
        const next = await api.sideQuestions(paneId, agentId, latest.current?.version);
        if (!active) return;
        setError('');
        const now = next.unchanged ? latest.current : next;
        if (!next.unchanged) setData(next);
        if (!now?.answering && now?.entries.at(-1)?.answer !== null) return;
      } catch (err) {
        if (!active) return;
        setStale(isStaleAgentError(err));
        setError(agentTargetError(err) ?? t('sideFailed'));
        if (isStaleAgentError(err)) return;
      }
      timer = window.setTimeout(load, Date.now() - started > SLOW_AFTER_MS ? SLOW_POLL_MS : POLL_MS);
    }
    void load();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [paneId, agentId, round]);

  const firstStatus = useRef(status);
  useEffect(() => {
    if (firstStatus.current === status) return;
    firstStatus.current = status;
    const timer = window.setTimeout(() => setRound((n) => n + 1), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [status]);

  // 旧浮层盖着主输入框：看完就关掉它，电脑上和手机上才能继续跟主对话说话
  useEffect(() => () => {
    if (overlay.current) void api.leaveSideQuestion(paneId, agentId).catch(() => undefined);
  }, [paneId, agentId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing) props.onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.onClose]);

  const entries = fresh ? [] : data?.entries ?? [];
  const waiting = sending !== null || (!fresh && !!data && (data.answering || entries.at(-1)?.answer === null));
  const blocked = status === 'blocked';
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = body.current.scrollHeight;
  }, [entries.length, sending, waiting]);

  async function ask(text: string) {
    setSending(text);
    try {
      await api.askSide(paneId, text, agentId, fresh);
      const next = await api.sideQuestions(paneId, agentId).catch(() => null);
      if (next && !next.unchanged) setData(next);
      setFresh(false);
      setRound((n) => n + 1);
    } finally {
      setSending(null);
    }
  }

  return (
    <div class="changes side-chat" role="dialog" aria-label={t('sideChat')}>
      <div class="changes-h">
        <b>{t('sideChat')}</b>
        <span class="sum">{t('sideNote')}</span>
        {entries.length > 0 && (
          <button type="button" class="side-new" disabled={waiting} onClick={() => setFresh(true)}>{t('sideNew')}</button>
        )}
        <button type="button" class="x" aria-label={t('closeSide')} onClick={props.onClose}>×</button>
      </div>
      <div class="msgs" ref={body}>
        {!data && !error && <div class="div" role="status">{t('loading')}</div>}
        {(data || fresh) && !entries.length && sending === null && <div class="side-empty">{t('sideEmpty')}</div>}
        {entries.map((entry, i) => <Entry key={i} entry={entry} />)}
        {sending !== null && <div class="me" dangerouslySetInnerHTML={{ __html: renderMessageText(sending) }} />}
        {waiting && (
          <div class="working-bubble" role="status">
            <span class="working-dots" aria-hidden="true"><span /><span /><span /></span>
            <span>{t('sideAnswering')}</span>
          </div>
        )}
        {!fresh && data?.cut && <div class="side-cut">{t('sideCut')}</div>}
        {error && (
          <div class="comp-error" role="alert">
            <span>{error}</span>
            {stale
              ? <button type="button" class="reconfirm-btn" onClick={props.onReconfirm}>{t('reconfirm')}</button>
              : <button type="button" class="reconfirm-btn" onClick={() => setRound((n) => n + 1)}>{t('retryShort')}</button>}
          </div>
        )}
      </div>
      {blocked && <button type="button" class="side-blocked" onClick={props.onClose}>{t('sideBlocked')}</button>}
      <Composer
        placeholder={t(entries.length ? 'sideFollowUp' : 'sidePlaceholder')}
        working={false}
        disabled={waiting || blocked || !data}
        onSend={ask}
        onInterrupt={async () => undefined}
        onReconfirm={props.onReconfirm}
        draftKey={`${paneId}:btw`}
      />
    </div>
  );
}
