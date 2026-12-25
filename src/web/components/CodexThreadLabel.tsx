import { t } from '../locale';

export function CodexThreadLabel({ mode }: { mode: 'side' | 'review' }) {
  const side = mode === 'side';
  return (
    <span class={`thread-label ${mode}`}>
      <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round">
        {side ? <>
          <circle cx="5" cy="4" r="2" /><circle cx="5" cy="16" r="2" /><circle cx="15" cy="6" r="2" />
          <path d="M5 6v8m0-1c0-3 10 0 10-5" />
        </> : <path d="M10 2 3.5 4.6v4.7c0 4.2 2.5 6.8 6.5 8.8 4-2 6.5-4.6 6.5-8.8V4.6L10 2ZM7 10l2 2 4-4" />}
      </svg>
      {t(side ? 'sideChat' : 'codexReview')}
    </span>
  );
}
