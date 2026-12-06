import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HerdrClient } from '../../src/server/herdr/client.js';
import { agentVersion, captureDialog } from '../../src/server/dialog-capture.js';
import { startFakeHerdr, type FakeHerdr } from '../helpers/fakeHerdr.js';

const preview = readFileSync(resolve(import.meta.dirname, '../fixtures/screens/question-preview.txt'), 'utf8');
const pane = (pane_id: string, agent: string) =>
  ({ pane_id, workspace_id: 'w1', tab_id: 'w1:t1', agent, agent_status: 'blocked', cwd: '/w/p', revision: 1, state_change_seq: 1 });

let fake: FakeHerdr | null = null;
afterEach(async () => {
  await fake?.close();
  fake = null;
});

async function herdr(screen: string) {
  fake = await startFakeHerdr({
    'agent.list': () => ({ agents: [pane('w1:p1', 'claude')] }),
    'pane.read': () => ({ type: 'pane_read', read: { text: screen, revision: 1, truncated: false } }),
    'pane.process_info': () => ({ process_info: { foreground_processes: [{ pid: 4242, name: 'claude', argv: ['claude'] }] } }),
  });
  return new HerdrClient({ socketPath: fake.socketPath });
}

const exeOf = async (pid: number) => (pid === 4242 ? '/opt/claude/versions/2.1.337' : null);
const now = () => new Date(2026, 11, 7, 9, 30, 5);

describe('capture-dialog', () => {
  it('saves the screen and its parse privately, named by agent and version', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'hw-capture-')), 'captures');
    const out: string[] = [];
    expect(await captureDialog(await herdr(preview), 'w1:p1', dir, (l) => out.push(l), { exeOf, now })).toBe(0);
    const files = readdirSync(dir).sort();
    expect(files).toEqual(['claude-2.1.337-20261207-093005.expected.json', 'claude-2.1.337-20261207-093005.txt']);
    expect(readFileSync(join(dir, files[1]!), 'utf8')).toBe(preview);
    const expected = JSON.parse(readFileSync(join(dir, files[0]!), 'utf8'));
    expect(expected).toMatchObject({ agent: 'claude', version: '2.1.337', focused: '3', digitOnlyFocuses: true });
    expect(expected.dialog.options.map((o: { label: string }) => o.label)).toEqual(['Postgres (Recommended)', 'SQLite', 'Plain JSON files']);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    for (const f of files) expect(statSync(join(dir, f)).mode & 0o777).toBe(0o600);
    const text = out.join('');
    expect(text).toContain('Plain JSON files');
    expect(text).toContain(join(dir, 'claude-2.1.337-20261207-093005.txt'));
  });

  it('keeps a screen it cannot parse, so the parser can be fixed', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'hw-capture-')), 'captures');
    const out: string[] = [];
    expect(await captureDialog(await herdr('Pick a mode:\n  [a] fast  [b] slow\n'), 'w1:p1', dir, (l) => out.push(l), { exeOf: async () => null, now })).toBe(0);
    const expected = JSON.parse(readFileSync(join(dir, 'claude-unknown-20261207-093005.expected.json'), 'utf8'));
    expect(expected).toEqual({ agent: 'claude', version: 'unknown', dialog: null, focused: null, digitOnlyFocuses: false });
    expect(out.join('')).toContain('认不出');
  });

  it('refuses a pane without an agent', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'hw-capture-')), 'captures');
    const out: string[] = [];
    expect(await captureDialog(await herdr(preview), 'w1:p9', dir, (l) => out.push(l), { exeOf, now })).toBe(1);
    expect(out.join('')).toContain('w1:p9');
  });

  it('reads the version from the agent executable path', async () => {
    const client = await herdr(preview);
    expect(await agentVersion(client, pane('w1:p1', 'claude') as never, exeOf)).toBe('2.1.337');
    expect(await agentVersion(client, pane('w1:p1', 'codex') as never, exeOf)).toBe('unknown');
  });
});
