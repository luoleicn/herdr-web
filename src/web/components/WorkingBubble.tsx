import type { Activity } from '../../shared/types';

export function formatElapsed(sec: number): string {
  const minutes = Math.floor(sec / 60);
  if (minutes === 0) return `${sec}秒`;
  if (minutes < 60) return `${minutes}分${sec % 60}秒`;
  return `${Math.floor(minutes / 60)}时${minutes % 60}分`;
}

export function WorkingBubble({ activity }: { activity: Activity | null }) {
  const elapsed = activity?.elapsedSec ?? null;
  const tokens = activity?.tokens ?? null;
  const details = [elapsed === null ? '' : formatElapsed(elapsed), tokens ? `↓ ${tokens} tokens` : ''].filter(Boolean);
  return (
    <div class="working-bubble">
      <span class="working-dots" aria-hidden="true"><span /><span /><span /></span>
      <span>{details.length ? ['正在输出', ...details].join(' · ') : '正在输出…'}</span>
    </div>
  );
}
