import { t } from '../locale';
import type { FileDiff } from '../../shared/types';
import { baseName, displayPath, hunkQuote, lineMarks } from '../changes';
import { linearSkin } from '../theme';

const CLASS: Record<string, string> = { '+': 'add', '-': 'del', ' ': 'ctx' };

function opBadge(diff: FileDiff) {
  if (diff.op === 'add') return <span class="badge">{t('fileAdded')}</span>;
  if (diff.op === 'delete') return <span class="badge warn">{t('fileDeleted')}</span>;
  if (diff.op === 'move' && diff.to) return <span class="badge">{t('fileMoved', { to: baseName(diff.to) })}</span>;
  return null;
}

/** 一个文件的改动：一列显示，长行换行，每处改动带「文件 · 第几行」，行内只高亮变了的部分。 */
export function DiffView(props: { diff: FileDiff; cwd?: string; summary?: string; onAsk?(quote: string): void }) {
  const { diff } = props;
  const name = baseName(diff.to ?? diff.path);
  const badge = opBadge(diff);
  const numbered = linearSkin.value;
  // 折叠行里已有文件名，且唯一一个补丁有真实行号时，无需重复标题。
  const inline = numbered && !props.onAsk && !badge && diff.hunks.length === 1
    && diff.hunks[0]?.newStart != null && props.summary?.endsWith(' · ' + name);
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
        let oldLine = h.oldStart;
        let newLine = h.newStart;
        const digits = String(Math.max(oldLine ?? 0, newLine ?? 0) + h.lines.length).length;
        return (
          <div class="hunk" key={i}>
            {!inline && <div class="hunk-h">
              <span class="hunk-at mono">{h.newStart ? t('hunkAt', { file: name, line: h.newStart }) : name}</span>
              {i === 0 && badge}
              {props.onAsk && (
                <button type="button" class="hunk-ask" onClick={() => props.onAsk!(hunkQuote(displayPath(diff.to ?? diff.path, props.cwd ?? ''), h))}>
                  {t('askAgent')}
                </button>
              )}
            </div>}
            <div class="hunk-lines mono" style={numbered ? { '--line-width': `${Math.max(3, digits)}ch` } : undefined}>
              {h.lines.map((line, n) => {
                const text = line.slice(1);
                const m = marks[n];
                const number = line[0] === '-' ? oldLine : newLine;
                if (oldLine !== null && line[0] !== '+') oldLine++;
                if (newLine !== null && line[0] !== '-') newLine++;
                return (
                  <div key={n} class={`dl ${CLASS[line[0]!] ?? 'ctx'}`} data-line={numbered ? number ?? undefined : undefined}>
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
