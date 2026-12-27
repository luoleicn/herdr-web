import { appendFileSync, mkdirSync, mkdtempSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { RECENTLY_DONE_MS } from '../../src/server/agents/completion.js';
import { AgentService } from '../../src/server/agents/service.js';
import type { HerdrClient } from '../../src/server/herdr/client.js';
import type { RawAgent } from '../../src/server/herdr/types.js';
import { agyLog, agyReply } from '../helpers/agyGen.js';
import { hidden, prompt, reply } from '../helpers/claudeGen.js';
import { testConfig } from '../helpers/config.js';

const NOW = Date.parse('2026-12-19T10:00:00+08:00');
const stamp = (record: string, at: number) =>
  JSON.stringify({ ...JSON.parse(record), timestamp: new Date(at).toISOString() });
const metadata = JSON.stringify({ type: 'custom-title', customTitle: '合成标题', timestamp: new Date(NOW).toISOString() });

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'hw-card-'));
  const config = testConfig();
  config.paths.claudeProjects = join(root, 'projects');
  config.paths.codexSessions = join(root, 'sessions');
  mkdirSync(config.paths.claudeProjects);
  mkdirSync(config.paths.codexSessions);
  const clock = { now: NOW };
  const agents: RawAgent[] = [];
  function add(kind: string, value: string) {
    const raw: RawAgent = {
      pane_id: 'w1:p' + (agents.length + 1), workspace_id: 'w1', tab_id: 'w1:t1',
      agent: kind, cwd: '/demo', revision: 1, state_change_seq: 1, agent_status: 'idle', completion_seq: 1,
      agent_session: { agent: kind, kind: kind === 'claude' ? 'path' : 'id', value },
    };
    agents.push(raw);
    return raw;
  }
  function claude(...lines: string[]) {
    const file = join(config.paths.claudeProjects, 'mock-' + agents.length + '.jsonl');
    writeFileSync(file, lines.join('\n') + '\n');
    utimesSync(file, NOW / 1000, NOW / 1000);
    return { file, raw: add('claude', file) };
  }
  const herdr = { request: async (method: string) => {
    if (method === 'agent.list') return { agents };
    if (method === 'workspace.list') return { workspaces: [{ workspace_id: 'w1', label: 'example', number: 1 }] };
    if (method === 'session.snapshot') return { snapshot: { protocol: 22 } };
    if (method === 'pane.read') return { read: { text: 'Proceed?\n1. Yes\n2. No', revision: 1 } };
    throw new Error('unexpected request');
  } } as unknown as HerdrClient;
  const create = () => new AgentService({ config, herdr, now: () => clock.now });
  const service = create();
  const list = async (svc = service) => (await svc.list()).groups[0]!.agents;
  return { clock, root, config, add, claude, create, list };
}

it('keeps an old reply in place after metadata writes, touching the file and restarting the gateway', async () => {
  const { claude, list, create } = setup();
  const older = NOW - 2 * 3600_000;
  const { file } = claude(stamp(reply('旧回复'), older));
  const newer = NOW - 3600_000;
  const second = claude(stamp(reply('新回复'), newer));
  utimesSync(second.file, 1, 1);
  const expected = [
    { preview: '新回复', lastActivityAt: newer, recentlyDone: false },
    { preview: '旧回复', lastActivityAt: older, recentlyDone: false },
  ];
  expect(await list()).toMatchObject(expected);
  appendFileSync(file, [metadata, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: '排队' }),
    stamp(hidden(90 * 1024), NOW), stamp(JSON.stringify({ ...JSON.parse(prompt('摘要')), isCompactSummary: true }), NOW),
  ].join('\n') + '\n');
  utimesSync(file, NOW / 1000, NOW / 1000);
  expect(await list()).toMatchObject(expected);
  expect(await list(create())).toMatchObject(expected);
});

it('uses Codex and AGY message timestamps and expires both even if their logs keep changing', async () => {
  const { add, list, config, root, clock } = setup();
  const id = '00000000-0000-4000-8000-000000000001';
  const thread = join(config.paths.codexSessions, 'mock.jsonl');
  const old = NOW - 8 * 60_000;
  const newer = NOW - 6 * 60_000;
  writeFileSync(thread, [
    { type: 'session_meta', payload: { id, cwd: '/demo' } },
    { type: 'response_item', timestamp: new Date(old).toISOString(), payload: { type: 'message', role: 'assistant', content: 'Codex' } },
    { type: 'event_msg', timestamp: new Date(NOW).toISOString(), payload: { type: 'token_count' } },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const db = new DatabaseSync(join(root, 'state_1.sqlite'));
  try {
    db.exec('CREATE TABLE threads (id, cwd, rollout_path, thread_source)');
    db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)').run(id, '/demo', thread, 'user');
  } finally { db.close(); }
  add('codex', id).terminal_title_stripped = 'demo | ' + id;
  const agy = agyLog(config.paths.agyBrain, id,
    JSON.stringify({ ...JSON.parse(agyReply(1, 'AGY')), created_at: new Date(newer).toISOString() }),
    JSON.stringify({ type: 'STATUS', created_at: new Date(NOW).toISOString() }));
  add('agy', id).agent_status = 'done';
  utimesSync(agy, 1, 1);
  utimesSync(thread, NOW / 1000, NOW / 1000);
  const expected = [{ preview: 'AGY', lastActivityAt: newer }, { preview: 'Codex', lastActivityAt: old }];
  expect(await list()).toMatchObject(expected.map((a) => ({ ...a, recentlyDone: true })));
  clock.now += 5 * 60_000;
  for (const path of [agy, thread]) appendFileSync(path, metadata + '\n');
  expect(await list()).toMatchObject(expected.map((a) => ({ ...a, recentlyDone: false })));
});

it('distinguishes a new prompt from a completed reply even when the reply is flushed late', async () => {
  const { claude, list, clock } = setup();
  const { file, raw } = claude(stamp(reply('上轮'), NOW - 10000), stamp(prompt('新任务'), NOW - 3000));
  const card = async () => (await list())[0]!;
  expect(await card()).toMatchObject({ lastActivityAt: NOW - 3000, recentlyDone: false });
  raw.agent_status = 'working';
  raw.state_change_seq++;
  expect((await card()).turn?.startedAt).toBe(NOW - 3000);
  clock.now += 1000;
  raw.agent_status = 'blocked';
  raw.state_change_seq++;
  expect((await card()).lastActivityAt).toBe(clock.now);
  clock.now += 1000;
  appendFileSync(file, metadata + '\n');
  expect((await card()).lastActivityAt).toBe(NOW + 1000);
  raw.agent_status = 'done';
  raw.completion_seq = ++raw.state_change_seq;
  const at = clock.now;
  appendFileSync(file, stamp(reply('新回复'), at));
  expect((await card()).recentlyDone).toBe(false);
  appendFileSync(file, '\n');
  expect(await card()).toMatchObject({ preview: '新回复', lastActivityAt: at, recentlyDone: true });
  clock.now += RECENTLY_DONE_MS + 1;
  expect(await card()).toMatchObject({ lastActivityAt: at, recentlyDone: false });
});

it('does not turn missing, malformed or future message times into recent completions', async () => {
  const { claude, list } = setup();
  claude(metadata);
  claude(JSON.stringify({ ...JSON.parse(reply('无时间')), timestamp: 'invalid' }));
  claude(stamp(reply('未来'), NOW + 3600_000));
  expect(await list()).toMatchObject(Array.from({ length: 3 }, () => ({ recentlyDone: false, lastActivityAt: null })));
});

it('counts an image-only reply and ignores later background records', async () => {
  const { claude, list } = setup();
  const at = NOW - 60_000;
  const image = JSON.stringify({
    type: 'assistant', message: { role: 'assistant', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } },
    ] },
  });
  const background = JSON.stringify({ ...JSON.parse(reply('后台')), isSidechain: true });
  claude(stamp(reply('上轮'), at - 60_000), stamp(image, at), stamp(background, NOW), metadata);
  expect(await list()).toMatchObject([{ preview: '', lastActivityAt: at, recentlyDone: true }]);
});

it('keeps the approval visible when its transcript disappears, without inventing a waiting time', async () => {
  const { claude, list, clock } = setup();
  const { file, raw } = claude(stamp(reply('等待确认'), NOW - 60_000));
  raw.agent_status = 'blocked';
  expect(await list()).toMatchObject([{ preview: 'Proceed?', lastActivityAt: NOW - 60_000, recentlyDone: false }]);
  renameSync(file, file + '.moved');
  expect(await list()).toMatchObject([{ preview: 'Proceed?', lastActivityAt: null }]);
  clock.now += 1000;
  raw.state_change_seq++;
  expect(await list()).toMatchObject([{ preview: 'Proceed?', lastActivityAt: clock.now }]);
});
