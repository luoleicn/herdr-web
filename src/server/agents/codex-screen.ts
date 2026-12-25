import { codexInputVisible, codexModelMenu } from '../../shared/slash-command.js';

export function codexScreen(screen: string): 'input' | 'model' | 'hooks' | 'hook-detail' | 'other' {
  const lines = screen.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const footer = lines.at(-1);
  if (codexModelMenu(screen)) return 'model';
  if (footer === 'enter details · esc close' && lines.includes('Lifecycle hooks from config and enabled plugins.')) return 'hooks';
  if (footer === 'esc back' && lines.includes('Turn hooks on or off. Your changes are saved automatically.')) return 'hook-detail';
  if (codexInputVisible(screen)) return 'input';
  return 'other';
}

// 只信空输入框下方的快捷键栏。前文、草稿、模型菜单中的 Ctrl+C 不能作为返回依据。
const SIDE_HINT = /(?:^|·\s*)Side(?: \d+\/\d+)? from main(?: thread)?\s*·\s*(?:(?:\^\/|ctrl\+\/) to cycle\s*·\s*)?(?:\^c|ctrl\+c) to (?:return|stop & leave)(?=$|\s+⚠|\s*·)/i;

export function codexSwitchTarget(screen: string): 'side' | 'main' | null {
  if (codexScreen(screen) !== 'input') return null;
  const lines = screen.trimEnd().split(/\r?\n/).slice(-24).map((s) => s.replace(/\x1b\[[0-9;:?]*[@-~]/g, '').trim()).filter(Boolean);
  const i = lines.findLastIndex((line) => /^[›»]/.test(line));
  if (i < 0) return null;
  const prompt = lines[i]!;
  const footer = lines.at(-1)!;
  if (i < lines.length - 1 && SIDE_HINT.test(footer)) {
    if (lines.slice(-10).some((line) => /\b(?:esc to interrupt|starting (?:MCP servers|side chat)|to edit queued messages)\b/i.test(line))) return null;
    return /^[›»](?:\s+Ask a follow-up question)?$/.test(prompt) ? 'main' : null;
  }
  return /^[›»](?:\s+Ask Codex to do anything)?$/.test(prompt) ? 'side' : null;
}
