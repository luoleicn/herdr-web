import type { ClientKey } from '../../shared/types';

const KEYS: Array<[ClientKey, string]> = [
  ['Esc', 'Esc'],
  ['Up', '↑'],
  ['Down', '↓'],
  ['Enter', '回车'],
  ['1', '1'],
  ['2', '2'],
  ['3', '3'],
  ['CtrlC', 'Ctrl-C'],
];

export function KeyBar(props: { onKey(k: ClientKey): void }) {
  return (
    <div class="keys">
      {KEYS.map(([k, label]) => (
        <button class="key" onClick={() => props.onKey(k)}>
          {label}
        </button>
      ))}
    </div>
  );
}
