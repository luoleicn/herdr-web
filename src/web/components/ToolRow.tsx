import { t } from '../locale';
import { useLayoutEffect, useState } from 'preact/hooks';
import { api, ApiError } from '../api';
import type { ChatItem, ToolDetails } from '../../shared/types';
import { ChatImages } from './ChatImages';
import { DiffView } from './DiffView';

type Tool = Extract<ChatItem, { kind: 'tool' }>;

function toolLabel(item: Tool) {
  if (item.resultOnly || !item.name || item.summary.startsWith(item.name)) return '';
  switch (item.name) {
    case 'Read': return t('readTool');
    case 'Edit': case 'MultiEdit': return t('editTool');
    case 'Write': return t('writeTool');
    case 'Grep': case 'Glob': return t('findTool');
    case 'Bash': case 'Shell': return t('runTool');
    default: return item.name;
  }
}

const MARK: Record<Tool['status'], string> = { ok: '✓', error: '✗', pending: '', unavailable: '—' };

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
  timeline?: boolean;
  paneId: string;
  /** 停在确认框上，还没有执行 */
  waiting?: boolean;
  cache?: ToolDetailCache;
  onReload?(): void;
}

function ToolBody({ item, details }: { item: Tool; details: ToolDetails }) {
  const { input, output, diff } = details;
  return (
    <>
      {diff?.map((d, i) => <DiffView key={i} diff={d} />)}
      {item.resultOnly ? <div class="label">{t('toolEarlier')}</div> : input && (
        <>
          <div class="label">{t('toolInput')}</div>
          <pre>{input}</pre>
        </>
      )}
      {output !== null && !(diff?.length && item.status === 'ok') && (
        <>
          <div class="label">{t('toolOutput')}</div>
          <pre>{output || t('toolNoOutput')}</pre>
        </>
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
  const label = props.timeline && toolLabel(item);
  const diff = item.diff?.length ? item.diff : null;
  const counts = diff && { added: diff.reduce((n, d) => n + d.added, 0), removed: diff.reduce((n, d) => n + d.removed, 0) };
  return (
    <div class={`tool ${item.status} ${open ? 'open' : ''}${item.images?.length ? ' with-images' : ''}`} data-item-id={item.id}>
      <button class="tool-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        {waiting
          ? <span class="tool-mark wait" aria-hidden="true">!</span>
          : item.status === 'pending'
            ? <span class="spin" aria-label={t('running')} />
            : <span class={`tool-mark ${item.status}`} aria-label={item.status === 'unavailable' ? t('toolUnavailable') : undefined}>{MARK[item.status]}</span>}
        {label && <span class="tool-label">{label}</span>}
        <span class="tool-sum mono">{item.resultOnly ? t('toolResult') : item.summary}</span>
        {counts && <span class="tool-diffn mono">{props.timeline
          ? <><span>+{counts.added}</span> <span>−{counts.removed}</span></>
          : `+${counts.added} −${counts.removed}`}</span>}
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
