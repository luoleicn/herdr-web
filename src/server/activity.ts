import type { Activity } from '../shared/types.js';
import type { HerdrClient } from './herdr/client.js';
import { mainScreen } from './agents/claude-side.js';
import { readVisible } from './screen.js';

const STATUS = /^\s*[^\p{L}\p{N}\s]\s+.+\(([^()]*)\)\s*$/u;
const DURATION = /^(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?$/;
const TOKENS = /[↓↑]\s*(\d[\d,]*(?:\.\d+)?[km]?)\s*tokens\b/i;

export function parseActivity(visible: string): Activity {
  for (const line of mainScreen(visible).split('\n').reverse()) {
    const status = STATUS.exec(line)?.[1];
    if (status === undefined) continue;
    const duration = status.split(/[·•]/).map((part) => DURATION.exec(part.trim())?.slice(1)).find((parts) => parts?.some(Boolean));
    const seconds = duration ? Number(duration[0] ?? 0) * 3600 + Number(duration[1] ?? 0) * 60 + Number(duration[2] ?? 0) : null;
    const elapsedSec = Number.isSafeInteger(seconds) ? seconds : null;
    const tokens = TOKENS.exec(status)?.[1] ?? null;
    if (elapsedSec !== null || tokens !== null || /\besc to interrupt\b/i.test(status)) return { elapsedSec, tokens };
  }
  return { elapsedSec: null, tokens: null };
}

export async function readActivity(herdr: HerdrClient, paneId: string): Promise<Activity> {
  return parseActivity(await readVisible(herdr, paneId));
}
