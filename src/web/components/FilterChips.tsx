import { t, type MessageKey } from '../locale';
import type { Filter } from '../agents-view';

const ITEMS: Array<[Filter, MessageKey]> = [
  ['all', 'all'],
  ['blocked', 'filterBlocked'],
  ['working', 'running'],
  ['recentlyDone', 'recentlyDone'],
];

export function FilterChips(props: { value: Filter; counts: Record<Filter, number>; onChange(f: Filter): void }) {
  return (
    <div class="chips">
      {ITEMS.map(([f, label]) => (
        <button class={`chip ${props.value === f ? 'on' : ''}`} aria-pressed={props.value === f} onClick={() => props.onChange(f)}>
          {t(label)}
          <em>{props.counts[f]}</em>
        </button>
      ))}
    </div>
  );
}
