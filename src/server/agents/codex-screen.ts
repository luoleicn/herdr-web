import { codexModelMenu } from '../../shared/slash-command.js';

export function codexScreen(screen: string): 'input' | 'model' | 'hooks' | 'hook-detail' | 'other' {
  const lines = screen.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const footer = lines.at(-1);
  if (codexModelMenu(screen)) return 'model';
  if (footer === 'enter details · esc close' && lines.includes('Lifecycle hooks from config and enabled plugins.')) return 'hooks';
  if (footer === 'esc back' && lines.includes('Turn hooks on or off. Your changes are saved automatically.')) return 'hook-detail';
  // Option markers also use ›, so only recognise an empty composer near the status line.
  if (lines.slice(-4).some((line) => /^[›»](?:\s+Ask Codex to do anything)?$/.test(line))) return 'input';
  return 'other';
}
