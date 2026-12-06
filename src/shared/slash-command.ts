export function slashCommand(text: string): string | null {
  const input = text.trim();
  if (input === '/') return input;
  return /^(\/[a-z][\w.:-]*)(?:[ \t][^\r\n]*)?$/i.exec(input)?.[1] ?? null;
}

const plainLine = (line: string) => line.replace(/\x1b\[[0-9;:?]*[@-~]/g, '').trim();

export function codexInputVisible(screen: string): boolean {
  // Menu options also start with ›. Match the empty composer near the status line.
  return screen.split(/\r?\n/).map(plainLine).filter(Boolean).slice(-4)
    .some((line) => /^[›»](?:\s+(?:Ask Codex to do anything|Ask a follow-up question))?$/.test(line));
}

export function codexModelMenu(screen: string): string | null {
  const lines = screen.trimEnd().split(/\r?\n/);
  const plain = lines.map(plainLine);
  const footer = plain.findLast((line) => line !== '');
  if (!footer || !/^(?:press\s+)?enter\s+(?:to\s+)?(?:select|confirm|default)\b.*\besc\b/i.test(footer)) return null;
  const start = plain.findLastIndex((line) => /^(?:Select Model(?: and Effort)?|Select Reasoning Level(?: for .+)?)$/i.test(line));
  return start < 0 ? null : lines.slice(start).join('\n');
}
