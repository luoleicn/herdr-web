import type { AgentStatus } from '../../shared/types';

export function AgentIcon(props: { kind: string; status?: AgentStatus }) {
  const known = props.kind === 'claude' || props.kind === 'codex';
  const glyph = props.kind === 'claude' ? '✳' : props.kind === 'codex' ? '›_' : props.kind.charAt(0).toUpperCase();
  return (
    <div class={`ic ${known ? props.kind : 'other'}`} aria-hidden="true">
      {glyph}
      {props.status && <span class={`sd ${props.status}`} />}
    </div>
  );
}
