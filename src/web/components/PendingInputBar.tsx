// 输入框上方的紧凑待处理消息条（v1 只读纯文本展示，不参与对话气泡流和本地持久化）。
import { useEffect, useState } from 'preact/hooks';
import type { PendingInput, PendingInputs } from '../../shared/types';
import { t } from '../locale';

const DEFAULT_VISIBLE = 2;

function itemBadge(item: PendingInput): { label: string; tone: 'submitted' | 'steer' | 'queue' } | null {
  if (item.state === 'submitted') return { label: t('pendingSubmitted'), tone: 'submitted' };
  if (item.mode === 'steer') return { label: t('pendingSteer'), tone: 'steer' };
  if (item.mode === 'queue') return { label: t('pendingFollowup'), tone: 'queue' };
  return null;
}

function singleLabel(item: PendingInput): string {
  if (item.state === 'submitted') return t('pendingSubmitted');
  if (item.mode === 'steer') return t('pendingSteer');
  if (item.mode === 'queue') return t('pendingFollowup');
  return t('pendingQueued');
}

function Attachments({ item }: { item: PendingInput }) {
  if (!item.attachments?.length) return null;
  return (
    <span class="pending-atts">
      {item.attachments.map((att, idx) => (
        <span key={`${att.kind}-${att.name}-${idx}`} class="pending-att">
          <span aria-hidden="true">{att.kind === 'image' ? '🖼' : '📄'}</span>
          <span class="pending-att-name">{att.name}</span>
        </span>
      ))}
    </span>
  );
}

export function PendingInputBar(props: { pending: PendingInputs | null }) {
  const { pending } = props;
  const [expanded, setExpanded] = useState(false);

  const count = pending?.items.length ?? 0;
  const canExpand = count > DEFAULT_VISIBLE;

  useEffect(() => {
    if (!canExpand && expanded) setExpanded(false);
  }, [canExpand, expanded]);

  if (!pending || count === 0) return null;

  const total = count + (pending.more ?? 0);

  if (total === 1 && count === 1) {
    const item = pending.items[0]!;
    return (
      <section class={`pending-bar single${item.state === 'submitted' ? ' submitted' : ''}`} aria-label={t('pendingRegionLabel')}>
        <div class="pending-single">
          <span class="pending-lead">
            <span class="pending-ico" aria-hidden="true">◷</span>
            <span class={`pending-tag ${item.state === 'submitted' ? 'submitted' : item.mode === 'steer' ? 'steer' : 'queue'}`}>
              {singleLabel(item)}
            </span>
          </span>
          <span class="pending-text">
            {item.text && <span class="pending-copy">{item.text}</span>}
            <Attachments item={item} />
          </span>
          {pending.partial && <span class="pending-partial">{t('pendingPartial')}</span>}
        </div>
      </section>
    );
  }

  const shown = expanded ? pending.items : pending.items.slice(0, DEFAULT_VISIBLE);
  const hiddenCount = (count - shown.length) + (pending.more ?? 0);

  return (
    <section class="pending-bar" aria-label={t('pendingRegionLabel')}>
      <div class="pending-head">
        <span class="pending-title">
          <span class="pending-ico" aria-hidden="true">◷</span>
          <span>{t('pendingCount', { count: total })}</span>
          {pending.partial && <span class="pending-partial">{t('pendingPartial')}</span>}
        </span>
        {canExpand && (
          <button
            type="button"
            class="pending-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? t('pendingCollapse') : t('pendingExpand')}
          </button>
        )}
      </div>
      <ul class={`pending-list${expanded ? ' expanded' : ''}`}>
        {shown.map((item) => {
          const badge = itemBadge(item);
          return (
            <li key={item.id} class={`pending-row${item.state === 'submitted' ? ' submitted' : ''}`}>
              {badge && <span class={`pending-tag ${badge.tone}`}>{badge.label}</span>}
              <span class="pending-text">
                {item.text && <span class="pending-copy">{item.text}</span>}
                <Attachments item={item} />
              </span>
            </li>
          );
        })}
      </ul>
      {hiddenCount > 0 && <div class="pending-more">{t('pendingMore', { count: hiddenCount })}</div>}
    </section>
  );
}
