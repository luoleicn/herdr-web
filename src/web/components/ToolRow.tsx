import { t } from '../locale';
import { useLayoutEffect, useState } from 'preact/hooks';
import { api, ApiError } from '../api';
import type { ChatItem, ToolDetails } from '../../shared/types';
import { ChatImages } from './ChatImages';
import { DiffView } from './DiffView';
import { DiffCount, StatusMark } from './ActivityLabels';
import { linearSkin } from '../theme';
import { CopyButton } from './CopyButton';

type Tool = Extract<ChatItem, { kind: 'tool' }>;

const MARK: Record<Tool['status'], string> = { ok: '✓', error: '✗', pending: '', unavailable: '—' };

// 只拆开网关生成的「工具名 · 摘要」。原样保留描述、路径和命令。
function toolSummary(item: Tool) {
  if (item.resultOnly) return t('toolResult');
  const prefix = item.name + ' · ';
  if (!linearSkin.value || !item.summary.startsWith(prefix)) return item.summary;
  let label = item.name;
  switch (item.name) {
    case 'Read': label = t('toolRead'); break;
    case 'Edit': label = t('toolEdit'); break;
    case 'Write': label = t('toolWrite'); break;
    case 'Bash': case 'exec': case 'exec_command': case 'shell': label = t('toolRun'); break;
  }
  return <><span class="tool-action">{label}</span> {item.summary.slice(prefix.length)}</>;
}

function ToolMark({ status, waiting }: { status: Tool['status']; waiting: boolean }) {
  if (linearSkin.value) {
    const state = waiting ? 'blocked' : status === 'pending' ? 'working' : status === 'ok' ? 'done'
      : status === 'error' ? 'error' : 'unknown';
    const label = status === 'ok' ? 'toolOk' : status === 'error' ? 'toolFailed' : status === 'pending' ? 'running' : 'toolUnavailable';
    return (
      <span class={`tool-mark ${waiting ? 'wait' : status}`} role="img" aria-hidden={waiting} aria-label={waiting ? undefined : t(label)}>
        <StatusMark state={state} />
      </span>
    );
  }
  if (waiting) return <span class="tool-mark wait" aria-hidden="true">!</span>;
  if (status === 'pending') return <span class="spin" aria-label={t('running')} />;
  return <span class={`tool-mark ${status}`} aria-label={status === 'unavailable' ? t('toolUnavailable') : undefined}>{MARK[status]}</span>;
}

// 只在当前聊天视图内保留最近展开的详情，不写入本地存储。
export class ToolDetailCache {
  private readonly values = new Map<string, { details: ToolDetails; bytes: number }>();
  private bytes = 0;

  get(key: string) {
    const entry = this.values.get(key);
    if (entry) {
      this.values.delete(key);
      this.values.set(key, entry);
    }
    return entry?.details;
  }

  put(key: string, details: ToolDetails) {
    const bytes = new TextEncoder().encode(JSON.stringify(details)).length;
    this.bytes -= this.values.get(key)?.bytes ?? 0;
    this.values.delete(key);
    this.values.set(key, { details, bytes });
    this.bytes += bytes;
    while (this.values.size > 16 || this.bytes > 256 * 1024) {
      const first = this.values.keys().next().value!;
      this.bytes -= this.values.get(first)!.bytes;
      this.values.delete(first);
    }
  }
}

interface ToolProps {
  item: Tool;
  paneId: string;
  /** 停在确认框上，还没有执行 */
  waiting?: boolean;
  cache?: ToolDetailCache;
  onReload?(): void;
  onInspect?(): void;
}

type Sequence = { kind: 'sequence'; id: string; steps: Tool[] };
const FOLD_AT = 6;
const KEEP_LATEST = 2;

// 仅合并连续成功的常规步骤。等待、失败、编辑、图片及缺失上下文的结果始终单独显示。
export function groupTools(items: ChatItem[]): (ChatItem | Sequence)[] {
  const rows: (ChatItem | Sequence)[] = [];
  for (const item of items) {
    if (item.kind !== 'tool' || item.status !== 'ok' || item.resultOnly || item.diff?.length ||
        item.images?.length || item.files?.length || /^(Edit|Write|NotebookEdit|apply_patch)$/.test(item.name)) {
      rows.push(item);
      continue;
    }
    const last = rows.at(-1);
    if (last?.kind === 'sequence') last.steps.push(item);
    else rows.push({ kind: 'sequence', id: item.id, steps: [item] });
  }
  return rows;
}

export function ToolSequence({ steps, ...props }: Omit<ToolProps, 'item'> & { steps: Tool[] }) {
  // 打开详情后固定当前折叠数量，后续步骤到达时不折叠正在读的内容。
  const [expanded, setExpanded] = useState(false);
  const [pinned, setPinned] = useState<number>();
  const earlier = Math.min(pinned ?? Infinity, steps.length >= FOLD_AT ? steps.length - KEEP_LATEST : 0);
  return (
    <>
      {earlier > 0 && (
        <button type="button" class="tool-fold" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
          data-item-id={expanded ? undefined : steps[0]!.id}>
          <StatusMark state="done" />
          <span class="tool-fold-label">{t('completedTools', { count: earlier })}</span>
          <span class="tool-fold-action">{t(expanded ? 'hideSteps' : 'showSteps')}</span>
          <svg class="tool-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
        </button>
      )}
      {(expanded ? steps : steps.slice(earlier)).map(item => (
        <ToolRow key={item.id} {...props} item={item} onInspect={() => { if (!expanded) setPinned(earlier); }} />
      ))}
    </>
  );
}

function ToolText({ label, text }: { label: string; text: string }) {
  return (
    <>
      <div class="label">{label}{linearSkin.value && <CopyButton text={text} label={`${t('copyDetail')} · ${label}`} />}</div>
      <pre>{text}</pre>
    </>
  );
}

function ToolBody({ item, details }: { item: Tool; details: ToolDetails }) {
  const { input, output, diff } = details;
  return (
    <>
      {diff?.map((d, i) => <DiffView key={i} diff={d} summary={item.resultOnly ? undefined : item.summary} />)}
      {item.resultOnly ? <div class="label">{t('toolEarlier')}</div> : input && (
        <ToolText label={t('toolInput')} text={input} />
      )}
      {output !== null && !(diff?.length && item.status === 'ok') && (
        output ? <ToolText label={t('toolOutput')} text={output} /> : <><div class="label">{t('toolOutput')}</div><pre>{t('toolNoOutput')}</pre></>
      )}
      {item.status === 'unavailable' && <div class="label">{t('toolUnavailable')}</div>}
    </>
  );
}

function DeferredBody({ paneId, item, token, cache, onReload }: ToolProps & { token: string }) {
  const [details, setDetails] = useState(() => cache?.get(token));
  const [error, setError] = useState<'stale' | 'retry' | null>(null);
  const [attempt, setAttempt] = useState(0);
  useLayoutEffect(() => {
    if (details) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12_000);
    let active = true;
    void api.tool(paneId, token, controller.signal).then((value) => {
      if (!active) return;
      cache?.put(token, value);
      setDetails(value);
    }).catch((err) => {
      if (active) setError(err instanceof ApiError && err.code === 'transcript_changed' ? 'stale' : 'retry');
    }).finally(() => clearTimeout(timeout));
    return () => {
      active = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [token, paneId, cache, attempt, details]);

  if (details) return <ToolBody item={item} details={details} />;
  if (error === 'stale') return <button class="btn sec" onClick={onReload}>{t('toolStale')}</button>;
  if (error) return <button class="btn sec" onClick={() => { setError(null); setAttempt((n) => n + 1); }}>{t('loadRetry')}</button>;
  return <div class="label" role="status">{t('loading')}</div>;
}

export function ToolRow(props: ToolProps) {
  const [open, setOpen] = useState(false);
  const item = props.item;
  const waiting = props.waiting && item.status === 'pending';
  const diff = item.diff?.length ? item.diff : null;
  const counts = diff && { added: diff.reduce((n, d) => n + d.added, 0), removed: diff.reduce((n, d) => n + d.removed, 0) };
  return (
    <div class={`tool ${item.status} ${open ? 'open' : ''}${item.images?.length ? ' with-images' : ''}`} data-item-id={item.id}>
      <button class="tool-head" aria-expanded={open} onClick={() => {
        if (!open) props.onInspect?.();
        setOpen(!open);
      }}>
        <ToolMark status={item.status} waiting={!!waiting} />
        <span class="tool-sum mono">{toolSummary(item)}</span>
        {counts && <span class="tool-diffn mono"><DiffCount {...counts} /></span>}
        {waiting && <span class="tool-wait">{t('needsInput')}</span>}
        <svg class="tool-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
      </button>
      <ChatImages images={item.images} paneId={props.paneId} />
      {open && (
        <div class="tool-body">
          {item.detailToken
            ? <DeferredBody key={item.detailToken} {...props} token={item.detailToken} />
            : <ToolBody item={item} details={item} />}
        </div>
      )}
    </div>
  );
}
