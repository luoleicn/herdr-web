import { t } from '../locale';
import type { Activity } from '../../shared/types';

export function formatElapsed(sec: number): string {
  const minutes = Math.floor(sec / 60);
  if (minutes === 0) return t('seconds', { seconds: sec });
  if (minutes < 60) return t('minutesSeconds', { minutes, seconds: sec % 60 });
  return t('hoursMinutes', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
}

export function WorkingBubble({ activity }: { activity: Activity | null }) {
  const elapsed = activity?.elapsedSec ?? null;
  const tokens = activity?.tokens ?? null;
  const details = [elapsed === null ? '' : formatElapsed(elapsed), tokens ? `↓ ${tokens} tokens` : ''].filter(Boolean);
  return (
    <div class="working-bubble">
      <span class="working-dots" aria-hidden="true"><span /><span /><span /></span>
      <span>{details.length ? [t('working'), ...details].join(' · ') : t('workingPending')}</span>
    </div>
  );
}
