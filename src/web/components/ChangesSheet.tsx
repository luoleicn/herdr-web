import { t } from '../locale';
import { useEffect, useMemo, useState } from 'preact/hooks';
import type { CheckRun, TurnChanges, Uncommitted } from '../../shared/types';
import { api } from '../api';
import { ChangeList } from './ChangeList';

export type ChangesTab = 'turn' | 'uncommitted';

function fileSummary({ files, added, removed }: TurnChanges | Uncommitted) {
  return `${t(files === 1 ? 'singleFile' : 'uncommittedSummary', { files })} +${added} −${removed}`;
}

function checkText(c: CheckRun): string {
  if (c.kind === 'build') return c.ok ? `✓ ${t('checkBuildOk')}` : `✗ ${t('checkBuildBad')}`;
  if (!c.ok) return `✗ ${c.failed ? t('checkTestFailed', { n: c.failed }) : t('checkTestBad')}`;
  return `✓ ${c.passed ? t('checkTestPassed', { n: c.passed }) : t('checkTestOk')}`;
}

/** 第一次需要时才读，之后来回切换不重读。 */
function useLoad<T>(read: () => Promise<T>, key: string, wanted: boolean) {
  const [data, setData] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [started, setStarted] = useState(wanted);
  if (wanted && !started) setStarted(true);
  useEffect(() => {
    if (!started) return;
    let live = true;
    setFailed(false);
    read().then((r) => live && setData(r), () => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [key, started, attempt]);
  return { data, failed, retry: () => setAttempt(attempt + 1) };
}

function TurnBody(props: { data: TurnChanges; cwd: string; onQuote(text: string): void }) {
  const { data } = props;
  return (
    <>
      <div class="checks">
        {data.checks.length
          ? data.checks.map((c) => <div key={c.kind} class={`check ${c.ok ? 'ok' : 'bad'}`}>{checkText(c)}</div>)
          : <div class="check none">{t('checksNone')}</div>}
      </div>
      {data.groups.length === 0 && <div class="changes-note">{t('changesNone')}</div>}
      <ChangeList sections={data.groups} root={props.cwd} cwd={props.cwd} onQuote={props.onQuote} />
      <div class="changes-note">
        {t('changesFootnote')}
        {!data.complete && <div>{t('changesPartial')}</div>}
        {data.cut && <div>{t('changesCut')}</div>}
      </div>
    </>
  );
}

function UncommittedBody(props: { data: Uncommitted; cwd: string; onQuote(text: string): void }) {
  const { data } = props;
  const sections = useMemo(() => data.edits.map((e) => ({ why: null, edits: [e] })), [data]);
  if (data.edits.length === 0) return <div class="changes-note">{t('uncommittedNone')}</div>;
  return (
    <>
      <ChangeList byFile sections={sections} root={data.root} cwd={props.cwd} onQuote={props.onQuote} />
      <div class="changes-note">
        {t('uncommittedFootnote')}
        {data.more && <div>{t('uncommittedMore', { n: data.edits.length })}</div>}
        {data.cut && <div>{t('changesCut')}</div>}
      </div>
    </>
  );
}

/**
 * 「改动」页。「本轮」来自对话记录：先看测试和构建结果、值得留意的地方，再按「一件事」展开 diff。
 * 「未提交」来自 git，包括用命令改的文件。「问 agent」和「没问题」都只把文字放进输入框，由你自己发送。
 */
export function ChangesSheet(props: { paneId: string; cwd: string; initial?: ChangesTab; onClose(): void; onQuote(text: string): void }) {
  const [tab, setTab] = useState<ChangesTab>(props.initial ?? 'turn');
  const turn = useLoad(() => api.changes(props.paneId), props.paneId, tab === 'turn');
  const uncommitted = useLoad(() => api.uncommitted(props.paneId), props.paneId, tab === 'uncommitted');
  const shown = tab === 'turn' ? turn : uncommitted;

  let summary = '';
  let body = <div class="changes-note">{t('changesLoading')}</div>;
  if (shown.failed) {
    body = <button type="button" class="changes-note retry" onClick={shown.retry}>{t('changesFailed')}</button>;
  } else if (tab === 'turn' && turn.data) {
    const { data } = turn;
    if (data.mode === 'changes') {
      const groups = data.groups.length;
      if (groups) summary = `${t(groups === 1 ? 'singleChange' : 'changesSummary', { groups })} · ${fileSummary(data)}`;
      body = <TurnBody data={data} cwd={props.cwd} onQuote={props.onQuote} />;
    } else body = <div class="changes-note">{t('changesUnsupported')}</div>;
  } else if (tab === 'uncommitted' && uncommitted.data) {
    const { data } = uncommitted;
    if (data.mode === 'uncommitted') {
      summary = [data.branch, data.files ? fileSummary(data) : ''].filter(Boolean).join(' · ');
      body = <UncommittedBody data={data} cwd={props.cwd} onQuote={props.onQuote} />;
    } else body = <div class="changes-note">{t('uncommittedNoRepo')}</div>;
  }

  return (
    <div class="changes" role="dialog" aria-label={t('changesTitle')}>
      <div class="changes-h">
        <b>{t('changesTitle')}</b>
        <span class="sum">{summary}</span>
        <button type="button" class="x" aria-label={t('closeChanges')} onClick={props.onClose}>×</button>
      </div>
      <div class="changes-tabs">
        <div class="seg">
          {(['turn', 'uncommitted'] as const).map((name) => (
            <button key={name} type="button" class={tab === name ? 'on' : ''} aria-pressed={tab === name} onClick={() => setTab(name)}>
              {t(name === 'turn' ? 'changesTurnTab' : 'uncommittedTab')}
            </button>
          ))}
        </div>
      </div>
      <div key={tab} class="changes-body">{body}</div>
      {(tab === 'turn' || (uncommitted.data?.mode === 'uncommitted' && uncommitted.data.edits.length > 0)) && (
        <div class="changes-actions">
          <button type="button" onClick={() => props.onQuote(t(tab === 'turn' ? 'askAboutTurn' : 'askAboutUncommitted'))}>
            {t(tab === 'turn' ? 'askTurn' : 'askUncommitted')}
          </button>
          <button type="button" class="primary" onClick={() => props.onQuote(t('approveText'))}>{t('approveChanges')}</button>
        </div>
      )}
    </div>
  );
}
