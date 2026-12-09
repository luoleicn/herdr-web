import { t, type MessageKey } from '../locale';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ChangeGroup, ChangeRisk, ChangesResponse, CheckRun } from '../../shared/types';
import { api } from '../api';
import { baseName, displayPath } from '../changes';
import { DiffView } from './DiffView';

// 改动总行数不超过这些时一打开就全部展开
const SMALL_CHANGE_LINES = 30;
const MAX_RISK_ROWS = 8;

const RISK_TEXT: Record<ChangeRisk, MessageKey> = {
  delete: 'riskDelete',
  outside: 'riskOutside',
  deps: 'riskDeps',
  secretFile: 'riskSecretFile',
  ops: 'riskOps',
  secret: 'riskSecret',
  tests: 'riskTests',
};

function checkText(c: CheckRun): string {
  if (c.kind === 'build') return c.ok ? `✓ ${t('checkBuildOk')}` : `✗ ${t('checkBuildBad')}`;
  if (!c.ok) return `✗ ${c.failed ? t('checkTestFailed', { n: c.failed }) : t('checkTestBad')}`;
  return `✓ ${c.passed ? t('checkTestPassed', { n: c.passed }) : t('checkTestOk')}`;
}

function groupTitle(g: ChangeGroup): string {
  if (g.why) return g.why;
  const names = [...new Set(g.edits.map((e) => baseName(e.to ?? e.path)))];
  return names.length > 3 ? `${names.slice(0, 3).join('、')}…` : names.join('、');
}

function lineCount(g: ChangeGroup): { added: number; removed: number } {
  return { added: g.edits.reduce((n, e) => n + e.added, 0), removed: g.edits.reduce((n, e) => n + e.removed, 0) };
}

/** 一打开要展开哪些：改动小就全部展开，否则只展开有风险标记的。 */
function initiallyOpen(groups: ChangeGroup[], added: number, removed: number): Set<number> {
  const small = added + removed <= SMALL_CHANGE_LINES;
  return new Set(groups.flatMap((g, i) => (small || g.edits.some((e) => e.risks.length) ? [i] : [])));
}

/**
 * 「改动」页：先看结论（测试和构建结果、值得留意的地方），再按「一件事」展开 diff。
 * 「问 agent」和「没问题」都只把文字放进输入框，由你自己发送。
 */
export function ChangesSheet(props: { paneId: string; cwd: string; onClose(): void; onQuote(text: string): void }) {
  const [data, setData] = useState<ChangesResponse | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [scrollTo, setScrollTo] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  const sections = useRef<Array<HTMLElement | null>>([]);

  useEffect(() => {
    let live = true;
    setFailed(false);
    api.changes(props.paneId).then(
      (r) => {
        if (!live) return;
        setData(r);
        if (r.mode === 'changes') setOpen(initiallyOpen(r.groups, r.added, r.removed));
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [props.paneId, attempt]);

  useEffect(() => {
    if (scrollTo === null) return;
    const el = sections.current[scrollTo];
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'start', behavior: 'smooth' });
    setScrollTo(null);
  }, [scrollTo]);

  function toggle(i: number) {
    const next = new Set(open);
    if (next.has(i)) next.delete(i);
    else next.add(i);
    setOpen(next);
  }

  function reveal(i: number) {
    setOpen(new Set(open).add(i));
    setScrollTo(i);
  }

  const changes = data?.mode === 'changes' ? data : null;
  const risks = changes
    ? changes.groups.flatMap((g, i) => g.edits.flatMap((e) => e.risks.map((r) => ({ risk: r, file: baseName(e.to ?? e.path), group: i }))))
      .filter((row, n, all) => all.findIndex((o) => o.risk === row.risk && o.file === row.file) === n)
      .slice(0, MAX_RISK_ROWS)
    : [];

  return (
    <div class="changes" role="dialog" aria-label={t('changesTitle')}>
      <div class="changes-h">
        <b>{t('changesTitle')}</b>
        <span class="sum">
          {changes && changes.groups.length > 0
            ? `${t('changesSummary', { groups: changes.groups.length, files: changes.files })} +${changes.added} −${changes.removed}`
            : ''}
        </span>
        <button type="button" class="x" aria-label={t('closeChanges')} onClick={props.onClose}>×</button>
      </div>
      <div class="changes-body">
        {failed ? (
          <button type="button" class="changes-note retry" onClick={() => setAttempt(attempt + 1)}>{t('changesFailed')}</button>
        ) : !data ? (
          <div class="changes-note">{t('changesLoading')}</div>
        ) : !changes ? (
          <div class="changes-note">{t('changesUnsupported')}</div>
        ) : (
          <>
            <div class="checks">
              {changes.checks.length
                ? changes.checks.map((c) => <div key={c.kind} class={`check ${c.ok ? 'ok' : 'bad'}`}>{checkText(c)}</div>)
                : <div class="check none">{t('checksNone')}</div>}
            </div>
            {risks.length > 0 && (
              <div class="risks">
                {risks.map((r) => (
                  <button key={`${r.risk}:${r.file}`} type="button" class="risk-row" onClick={() => reveal(r.group)}>
                    {`⚠ ${t(RISK_TEXT[r.risk])} · ${r.file}`}
                  </button>
                ))}
              </div>
            )}
            {changes.groups.length === 0 && <div class="changes-note">{t('changesNone')}</div>}
            {changes.groups.map((g, i) => {
              const isOpen = open.has(i);
              const n = lineCount(g);
              const risky = g.edits.some((e) => e.risks.length);
              const files = [...new Set(g.edits.map((e) => displayPath(e.to ?? e.path, props.cwd)))];
              return (
                <section key={i} class="chg" data-open={String(isOpen)} ref={(el) => { sections.current[i] = el; }}>
                  <button type="button" class="chg-h" aria-expanded={isOpen} onClick={() => toggle(i)}>
                    <span class="caret" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                    <span class="chg-t">{groupTitle(g)}</span>
                    <span class="chg-n mono">{`+${n.added} −${n.removed}`}</span>
                    {risky && <span class="chg-warn" aria-hidden="true">⚠</span>}
                  </button>
                  <div class="chg-files">{files.join(' · ')}</div>
                  {isOpen && (
                    <div class="chg-body">
                      {g.edits.map((e, k) => (
                        <div key={k} class="chg-file">
                          {e.risks.length > 0 && (
                            <div class="chg-risks">
                              {e.risks.map((r) => <span key={r} class="badge warn">{t(RISK_TEXT[r])}</span>)}
                            </div>
                          )}
                          <DiffView diff={e} cwd={props.cwd} onAsk={props.onQuote} />
                        </div>
                      ))}
                      {i < changes.groups.length - 1 && (
                        <button type="button" class="chg-next" onClick={() => reveal(i + 1)}>{t('nextChange')}</button>
                      )}
                    </div>
                  )}
                </section>
              );
            })}
            <div class="changes-note">
              {t('changesFootnote')}
              {!changes.complete && <div>{t('changesPartial')}</div>}
              {changes.cut && <div>{t('changesCut')}</div>}
            </div>
          </>
        )}
      </div>
      <div class="changes-actions">
        <button type="button" onClick={() => props.onQuote(t('askAboutTurn'))}>{t('askTurn')}</button>
        <button type="button" class="primary" onClick={() => props.onQuote(t('approveText'))}>{t('approveChanges')}</button>
      </div>
    </div>
  );
}
