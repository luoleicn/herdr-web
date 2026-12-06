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

const MENU_KEYS: Array<[ClientKey, string]> = [
  ['Esc', 'Esc'],
  ['Left', '←'],
  ['Up', '↑'],
  ['Down', '↓'],
  ['Right', '→'],
  ['Tab', 'Tab'],
  ['Enter', '回车'],
  ['CtrlC', 'Ctrl-C'],
];

export function KeyBar(props: { menu?: boolean; escapeOnly?: boolean; disabled?: boolean; onKey(k: ClientKey): void }) {
  const keys = props.escapeOnly ? KEYS.slice(0, 1) : props.menu ? MENU_KEYS : KEYS;
  return (
    <div class="keys">
      {keys.map(([k, label]) => (
        <button key={k} type="button" class="key" disabled={props.disabled} onClick={() => props.onKey(k)}>
          {label}
        </button>
      ))}
    </div>
  );
}
