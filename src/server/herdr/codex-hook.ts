import type { HerdrClient } from './client.js';
import { normalizeAgents } from './types.js';

/** Compare native references only in memory. Diagnostic output is safe to share. */
export async function checkCodexHook(
  herdr: HerdrClient,
  print: (line: string) => void,
  next?: () => Promise<void>,
): Promise<number> {
  async function snapshot() {
    const agents = normalizeAgents(await herdr.request('agent.list', {}));
    const refs = new Map<string, string | null>();
    for (const a of agents) {
      if (a.agent !== 'codex') continue;
      const s = a.agent_session;
      refs.set(a.pane_id, s?.agent === 'codex' && (s.kind === 'id' || s.kind === 'path') &&
        typeof s.value === 'string' && s.value.trim() ? JSON.stringify([s.kind, s.value]) : null);
    }
    return refs;
  }
  const original = await snapshot();
  const reported = [...original.values()].filter(v => v !== null);
  print(`Codex panes with a native reference: ${reported.length}/${original.size}\n`);
  if (!next) return original.size > 0 && reported.length === original.size ? 0 : 1;
  if (new Set(reported).size < 2) {
    print('Open two Herdr panes with distinct Codex sessions, then try again.\n');
    return 1;
  }

  print('Run /new in one test pane. Start a turn in the new session, then press Enter here.\n');
  await next();
  const fresh = await snapshot();
  const changes = [...original].filter(([pane, ref]) => fresh.get(pane) !== ref);
  const switched = changes[0]?.[0];
  if (fresh.size !== original.size || changes.length !== 1 || !switched || !original.get(switched) ||
      !fresh.get(switched) || reported.includes(fresh.get(switched)!)) {
    print('Expected exactly one pane to report a new session.\n');
    return 1;
  }

  print('In the same pane, use /resume to restore the original session, start a turn, then press Enter here.\n');
  await next();
  const restored = await snapshot();
  if (restored.size !== original.size || [...original].some(([pane, ref]) => restored.get(pane) !== ref)) {
    print('The original pane-to-session mapping was not restored.\n');
    return 1;
  }
  print('Verified /new and /resume for the same pane.\n');
  return 0;
}
