import { DiffCount } from './ActivityLabels';
import { t, type MessageKey } from '../locale';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ChangeGroup, ChangeRisk, UncommittedFile } from '../../shared/types';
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

const HIDDEN_TEXT: Record<NonNullable<UncommittedFile['hidden']>, MessageKey> = {
  secret: 'hiddenSecret',
  binary: 'hiddenBinary',
  large: 'hiddenLarge',
  mode: 'hiddenMode',
};

export interface ChangeSection {
  why: string | null;
  edits: Array<ChangeGroup['edits'][number] & Pick<UncommittedFile, 'hidden'>>;
}

function sectionTitle(g: ChangeSection): string {
  if (g.why) return g.why;
  const names = [...new Set(g.edits.map((e) => baseName(e.to ?? e.path)))];
  return names.length > 3 ? `${names.slice(0, 3).join('、')}…` : names.join('、');
}

const total = (edits: ChangeSection['edits'], key: 'added' | 'removed') => edits.reduce((n, e) => n + e[key], 0);

/** 一打开要展开哪些：改动小就全部展开，否则只展开有风险标记的。 */
function initiallyOpen(sections: ChangeSection[]): Set<number> {
  const lines = sections.reduce((n, g) => n + total(g.edits, 'added') + total(g.edits, 'removed'), 0);
  return new Set(sections.flatMap((g, i) => (lines <= SMALL_CHANGE_LINES || g.edits.some((e) => e.risks.length) ? [i] : [])));
}

/** 值得留意的地方，加上可以逐段展开的 diff。root 是文件名相对的目录，cwd 是 agent 的目录（引用给它时用）。byFile 表示每段就是一个文件。 */
export function ChangeList(props: { sections: ChangeSection[]; root: string; cwd: string; byFile?: boolean; onQuote(text: string): void }) {
  const { sections } = props;
  const [open, setOpen] = useState(() => initiallyOpen(sections));
  const [scrollTo, setScrollTo] = useState<number | null>(null);
  const els = useRef<Array<HTMLElement | null>>([]);

  useEffect(() => {
    if (scrollTo === null) return;
    const el = els.current[scrollTo];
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

  const risks = sections
    .flatMap((g, i) => g.edits.flatMap((e) => e.risks.map((r) => ({ risk: r, file: baseName(e.to ?? e.path), group: i }))))
    .filter((row, n, all) => all.findIndex((o) => o.risk === row.risk && o.file === row.file) === n)
    .slice(0, MAX_RISK_ROWS);

  return (
    <>
      {risks.length > 0 && (
        <div class="risks">
          {risks.map((r) => (
            <button key={`${r.risk}:${r.file}`} type="button" class="risk-row" onClick={() => reveal(r.group)}>
              {`⚠ ${t(RISK_TEXT[r.risk])} · ${r.file}`}
            </button>
          ))}
        </div>
      )}
      {sections.map((g, i) => {
        const isOpen = open.has(i);
        const title = sectionTitle(g);
        const files = [...new Set(g.edits.map((e) => displayPath(e.to ?? e.path, props.root)))].join(' · ');
        return (
          <section key={i} class="chg" data-open={String(isOpen)} ref={(el) => { els.current[i] = el; }}>
            <button type="button" class="chg-h" aria-expanded={isOpen} onClick={() => toggle(i)}>
              <span class="caret" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
              <span class="chg-t">{title}</span>
              {!g.edits.every((e) => e.hidden) && <span class="chg-n mono"><DiffCount added={total(g.edits, 'added')} removed={total(g.edits, 'removed')} /></span>}
              {g.edits.some((e) => e.risks.length) && <span class="chg-warn" aria-hidden="true">⚠</span>}
            </button>
            <div class="chg-files">{files === title ? '' : files}</div>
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
                    {e.hidden && <div class="diff-cut">{t(HIDDEN_TEXT[e.hidden])}</div>}
                  </div>
                ))}
                {i < sections.length - 1 && (
                  <button type="button" class="chg-next" onClick={() => reveal(i + 1)}>{t(props.byFile ? 'nextFile' : 'nextChange')}</button>
                )}
              </div>
            )}
          </section>
        );
      })}
    </>
  );
}
