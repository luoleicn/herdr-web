export function slashCommand(text: string): string | null {
  const input = text.trim();
  if (input === '/') return input;
  return /^(\/[a-z][\w.:-]*)(?:[ \t][^\r\n]*)?$/i.exec(input)?.[1] ?? null;
}

export function codexModelMenu(screen: string): string | null {
  const lines = screen.trimEnd().split(/\r?\n/);
  const plain = lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, '').trim());
  const footer = plain.findLast((line) => line !== '');
  if (!footer || !/^(?:press\s+)?enter\s+(?:to\s+)?(?:select|confirm|default)\b.*\besc\b/i.test(footer)) return null;
  const start = plain.findLastIndex((line) => /^(?:Select Model(?: and Effort)?|Select Reasoning Level(?: for .+)?)$/i.test(line));
  return start < 0 ? null : lines.slice(start).join('\n');
}
