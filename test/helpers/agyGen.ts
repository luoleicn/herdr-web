import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function agyLog(root: string, id: string, ...lines: string[]): string {
  const path = join(root, id, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.join('\n') + '\n');
  return path;
}

export function agyReply(step: number, content: string): string {
  return JSON.stringify({ step_index: step, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content });
}
