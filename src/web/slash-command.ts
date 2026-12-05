export function slashCommand(text: string): string | null {
  const input = text.trim();
  if (input === '/') return input;
  return /^(\/[a-z][\w.:-]*)(?:[ \t][^\r\n]*)?$/i.exec(input)?.[1] ?? null;
}
