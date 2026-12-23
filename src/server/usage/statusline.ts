// Claude Code 可选的 statusLine 命令。--pipe 时将原输入交给用户原来的状态栏程序。
import { saveClaudeUsage } from './claude.js';

async function main() {
  const pipe = process.argv.includes('--pipe');
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    if (pipe) process.stdout.write(chunk);
    if (input.length <= 128 * 1024) input += chunk;
  }
  if (input.length > 128 * 1024) return;
  const group = await saveClaudeUsage(JSON.parse(input));
  if (!group) return;
  if (!pipe) process.stdout.write([
    group.fiveHour && `5h ${group.fiveHour.remaining}% left`,
    group.weekly && `7d ${group.weekly.remaining}% left`,
  ].filter(Boolean).join(' · '));
}

void main().catch(() => { /* 不让状态栏故障影响 Claude Code，也不记录输入 */ });
