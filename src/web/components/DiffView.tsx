import { t } from '../locale';
import type { FileDiff } from '../../shared/types';
import { baseName, displayPath, hunkQuote, lineMarks } from '../changes';

const CLASS: Record<string, string> = { '+': 'add', '-': 'del', ' ': 'ctx' };

function opBadge(diff: FileDiff) {
  if (diff.op === 'add') return <span class="badge">{t('fileAdded')}</span>;
  if (diff.op === 'delete') return <span class="badge warn">{t('fileDeleted')}</span>;
  if (diff.op === 'move' && diff.to) return <span class="badge">{t('fileMoved', { to: baseName(diff.to) })}</span>;
  return null;
}

/** 一个文件的改动：一列显示，长行换行，每处改动带「文件 · 第几行」，行内只高亮变了的部分。 */
export function DiffView(props: { diff: FileDiff; cwd?: string; onAsk?(quote: string): void }) {
  const { diff } = props;
  const name = baseName(diff.to ?? diff.path);
  const badge = opBadge(diff);
  return (
    <div class="diff">
      {diff.hunks.length === 0 && (
        <div class="hunk">
          <div class="hunk-h">
            <span class="hunk-at mono">{name}</span>
            {badge}
          </div>
        </div>
      )}
      {diff.hunks.map((h, i) => {
        const marks = lineMarks(h.lines);
        return (
          <div class="hunk" key={i}>
            <div class="hunk-h">
              <span class="hunk-at mono">{h.newStart ? t('hunkAt', { file: name, line: h.newStart }) : name}</span>
              {i === 0 && badge}
              {props.onAsk && (
                <button type="button" class="hunk-ask" onClick={() => props.onAsk!(hunkQuote(displayPath(diff.to ?? diff.path, props.cwd ?? ''), h))}>
                  {t('askAgent')}
                </button>
              )}
            </div>
            <div class="hunk-lines mono">
              {h.lines.map((line, n) => {
                const text = line.slice(1);
                const m = marks[n];
                return (
                  <div key={n} class={`dl ${CLASS[line[0]!] ?? 'ctx'}`}>
                    <span class="dm" aria-hidden="true">{line[0] === ' ' ? '' : line[0]}</span>
                    <span class="dt">
                      {m ? <>{text.slice(0, m[0])}<mark>{text.slice(m[0], m[1])}</mark>{text.slice(m[1])}</> : text}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
      {diff.cut && <div class="diff-cut">{t('diffCut')}</div>}
    </div>
  );
}
