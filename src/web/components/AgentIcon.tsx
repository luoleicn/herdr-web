import type { AgentStatus } from '../../shared/types';
import antigravityIcon from '../assets/antigravity.svg';
import claudeCodeIcon from '../assets/claude-code.png';
import codexIcon from '../assets/codex.png';

// Official product icons from Google, the Claude Code extension listing, and OpenAI.
const icons = new Map([
  ['agy', { src: antigravityIcon, label: 'Antigravity CLI' }],
  ['claude', { src: claudeCodeIcon, label: 'Claude Code' }],
  ['codex', { src: codexIcon, label: 'Codex' }],
]);

export function AgentIcon({ kind, status }: { kind: string; status?: AgentStatus }) {
  const icon = icons.get(kind);
  return (
    <span class={icon ? 'ic' : 'ic other'} data-kind={kind}>
      {icon ? (
        <img src={icon.src} alt={icon.label} />
      ) : (
        <span aria-hidden="true">{kind.charAt(0).toUpperCase()}</span>
      )}
      {status && <span class={`sd ${status}`} aria-hidden="true" />}
    </span>
  );
}
