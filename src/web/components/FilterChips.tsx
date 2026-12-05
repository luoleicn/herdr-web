import type { Filter } from '../agents-view';

const ITEMS: Array<[Filter, string]> = [
  ['all', '全部'],
  ['blocked', '等你'],
  ['working', '进行中'],
  ['done', '已完成'],
];

export function FilterChips(props: { value: Filter; counts: Record<Filter, number>; onChange(f: Filter): void }) {
  return (
    <div class="chips">
      {ITEMS.map(([f, label]) => (
        <button class={`chip ${props.value === f ? 'on' : ''}`} onClick={() => props.onChange(f)}>
          {label}
          <em>{props.counts[f]}</em>
        </button>
      ))}
    </div>
  );
}
