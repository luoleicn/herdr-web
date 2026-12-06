import { t } from '../locale';
import type { ClientKey } from '../../shared/types';

const KEYS: Array<[ClientKey, string]> = [
  ['Esc', 'Esc'],
  ['Up', '↑'],
  ['Down', '↓'],
  ['Backspace', '⌫'],
  ['Enter', 'Enter'],
  ['CtrlC', 'Ctrl-C'],
];

const MENU_KEYS: Array<[ClientKey, string]> = [
  ['Esc', 'Esc'],
  ['Left', '←'],
  ['Up', '↑'],
  ['Down', '↓'],
  ['Right', '→'],
  ['Tab', 'Tab'],
  ['Enter', 'Enter'],
  ['CtrlC', 'Ctrl-C'],
];

/** escapeOnlyEnabled：还没拿到画面时只允许按 Esc（退出未知界面总是安全的）。 */
export function KeyBar(props: {
  menu?: boolean; escapeOnly?: boolean; disabled?: boolean; escapeOnlyEnabled?: boolean; onKey(k: ClientKey): void;
}) {
  const keys = props.escapeOnly ? KEYS.slice(0, 1) : props.menu ? MENU_KEYS : KEYS;
  return (
    <div class="keys">
      {keys.map(([k, label]) => (
        <button key={k} type="button" class="key" aria-label={k === 'Backspace' ? t('backspace') : undefined}
          disabled={props.disabled || (props.escapeOnlyEnabled && k !== 'Esc')}
          onClick={() => props.onKey(k)}>
          {k === 'Enter' ? t('enter') : label}
        </button>
      ))}
    </div>
  );
}
