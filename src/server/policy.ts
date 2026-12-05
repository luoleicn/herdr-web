import type { ClientKey } from '../shared/types.js';
import type { AgentService } from './agents/service.js';
import type { RawAgent } from './herdr/types.js';

/** 前端按键名 → herdr 按键名（白名单）。 */
export const KEY_MAP: Record<ClientKey, string> = {
  Esc: 'esc',
  Enter: 'enter',
  Up: 'up',
  Down: 'down',
  Left: 'left',
  Right: 'right',
  Tab: 'tab',
  ShiftTab: 'shift+tab',
  Backspace: 'backspace',
  CtrlC: 'ctrl+c',
  '1': '1', '2': '2', '3': '3', '4': '4', '5': '5', '6': '6', '7': '7', '8': '8', '9': '9',
  y: 'y',
  n: 'n',
};

export class PolicyError extends Error {
  constructor(readonly code: 'bad_key' | 'bad_request' | 'not_agent_pane') {
    super(code);
    this.name = 'PolicyError';
  }
}

export function toHerdrKeys(keys: unknown): string[] {
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 16) throw new PolicyError('bad_key');
  return keys.map((k) => {
    if (typeof k !== 'string' || !Object.hasOwn(KEY_MAP, k)) throw new PolicyError('bad_key');
    return KEY_MAP[k as ClientKey];
  });
}

/** 写操作前实时确认 pane 当前确实被 agent 占用（每次都重新查 agent.list）。 */
export async function assertAgentPane(agents: AgentService, paneId: string): Promise<RawAgent> {
  const raw = await agents.getRaw(paneId);
  if (!raw) throw new PolicyError('not_agent_pane');
  return raw;
}

// 控制字符会被终端当作按键（Ctrl-D、Ctrl-Z、ESC 序列……），可借此退出 agent 后在 shell 里执行命令。
const CONTROL_MULTILINE = /[\u0000-\u0008\u000b-\u001f\u007f]/; // 允许 \t \n
const CONTROL_ANY = /[\u0000-\u001f\u007f]/;

export function textParam(v: unknown, max: number, opts: { multiline: boolean }): string {
  if (typeof v !== 'string' || v.length < 1 || v.length > max) throw new PolicyError('bad_request');
  if ((opts.multiline ? CONTROL_MULTILINE : CONTROL_ANY).test(v)) throw new PolicyError('bad_request');
  return v;
}
