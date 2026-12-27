// 切换模型的指令，以及从画面上认出它的结果。文字以 2026-12-27 实测的 CLI 版本为准，认不出时不当作成功。
import type { LaunchKind, ModelChoice } from '../../shared/types.js';

/** 要依次发送的指令。前一条没有确认成功，就不能发下一条。 */
export function modelCommands(kind: LaunchKind, current: { id: string | null } | null, choice: ModelChoice, effort: string | null): string[] {
  if (kind === 'codex') return [`/model ${choice.id}${effort ? ` --reasoning=${effort}` : ''}`];
  if (kind === 'agy') return [`/model ${choice.id}${effort ? `-${effort}` : ''}`];
  return [
    // 没换模型就不发：否则会把只在这个会话里用的模型存成默认
    ...(current?.id === choice.id ? [] : [`/model ${choice.id}`]),
    ...(effort ? [`/effort ${effort}`] : []),
  ];
}

export interface Reply { ok: boolean; line: string }

const ECHO = /^\s*[❯>]\s+\/(?:model|effort)\b/;
const ANSWER = /^\s*⎿\s+(.+)$/;
const ACCEPTED = /^(?:Set model to|Set effort level to|Model (?:already )?set to|Effort set to)\b/;

/** 画面上每条切换指令的结果，按先后顺序。 */
export function replies(kind: LaunchKind, screen: string): Reply[] {
  const lines = screen.split(/\r?\n/);
  if (kind === 'codex') {
    return lines.flatMap((raw): Reply[] => {
      const line = raw.trim();
      if (/^• Model changed to\b/.test(line)) return [{ ok: true, line }];
      return /^■ (?:Model|Reasoning level)\b/.test(line) ? [{ ok: false, line }] : [];
    });
  }
  return lines.flatMap((raw, i): Reply[] => {
    if (!ECHO.test(raw)) return [];
    const answer = ANSWER.exec(lines.slice(i + 1).find((l) => l.trim()) ?? '')?.[1]?.trim();
    return answer ? [{ ok: ACCEPTED.test(answer), line: answer }] : [];
  });
}

/** 这次指令的结果。较早的行可能已经滚出去，所以数量没变时还要看最后一行是否不同。 */
export function newReply(before: Reply[], now: Reply[]): Reply | undefined {
  const last = now.at(-1);
  return last && (now.length > before.length || last.line !== before.at(-1)?.line) ? last : undefined;
}
