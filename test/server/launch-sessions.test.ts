import { describe, it, expect, beforeEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SessionCatalog, listClaudeSessions, listCodexSessions } from '../../src/server/launch/sessions.js';
import { testConfig } from '../helpers/config.js';

const NOW = Date.now();
const DAY = 86_400_000;
const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const ID_OLD = '33333333-3333-4333-8333-333333333333';
const THREAD = '019a0000-0000-7000-8000-000000000001';

let base: string;
let projects: string;
let codexHome: string;
let sessionsDir: string;
let dirP: string;
let dirQ: string;

function line(rec: object): string {
  return JSON.stringify(rec);
}

function claudeFile(dir: string, id: string, recs: object[], mtime: number): string {
  mkdirSync(join(projects, dir), { recursive: true });
  const file = join(projects, dir, `${id}.jsonl`);
  writeFileSync(file, recs.map(line).join('\n') + '\n');
  utimesSync(file, mtime / 1000, mtime / 1000);
  return file;
}

const user = (text: string, cwd: string) => ({ type: 'user', uuid: `u-${text}`, cwd, timestamp: '2026-12-06T00:00:00Z', isSidechain: false, message: { role: 'user', content: text } });
const reply = (text: string, cwd: string) => ({ type: 'assistant', uuid: `a-${text}`, cwd, timestamp: '2026-12-06T00:00:01Z', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text }] } });

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'hw-sess-')));
  projects = join(base, 'projects');
  codexHome = join(base, 'codex');
  sessionsDir = join(codexHome, 'sessions');
  dirP = join(base, 'repo-p');
  dirQ = join(base, 'repo-q');
  mkdirSync(projects, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(dirP);
  mkdirSync(dirQ);
});

function seedClaude() {
  claudeFile('-repo-p', ID_A, [
    { type: 'last-prompt' },
    user('合成任务 A', dirP),
    reply('合成回复 A', dirP),
    { type: 'ai-title', aiTitle: 'AI 标题 1' },
    { type: 'ai-title', aiTitle: 'AI 标题 2' },
    { type: 'custom-title', customTitle: '自定义标题' },
  ], NOW - 1000);
  claudeFile('-repo-q', ID_B, [user('合成任务 B\n第二行', dirQ), reply('合成回复 B', dirQ)], NOW - 2000);
  claudeFile('-repo-q', ID_OLD, [user('很久以前', dirQ)], NOW - 40 * DAY);
  claudeFile('-repo-q', 'not-a-uuid', [user('名字不对', dirQ)], NOW - 3000);
  claudeFile('-repo-q/subagents', '44444444-4444-4444-8444-444444444444', [user('子代理', dirQ)], NOW - 500);
}

function seedCodex() {
  const day = join(sessionsDir, '2026', '12', '06');
  mkdirSync(day, { recursive: true });
  const rollout = join(day, `rollout-2026-12-06T00-00-00-${THREAD}.jsonl`);
  writeFileSync(rollout, [
    line({ type: 'session_meta', payload: { id: THREAD, cwd: dirP, thread_source: 'user' } }),
    line({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '合成 Codex 回复' }] } }),
  ].join('\n') + '\n');
  writeFileSync(join(codexHome, 'state_5.sqlite'), '');
  const db = new DatabaseSync(join(codexHome, 'state_6.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT, rollout_path TEXT, cwd TEXT, name TEXT, title TEXT, first_user_message TEXT, recency_at_ms INTEGER, archived INTEGER, thread_source TEXT)');
  const ins = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  ins.run(THREAD, rollout, dirP, null, '', '合成首条消息\n更多', NOW - 500, 0, 'user');
  ins.run('sub', rollout, dirP, '子线程', null, null, NOW - 400, 0, 'subagent');
  ins.run('arch', rollout, dirP, '已归档', null, null, NOW - 300, 1, 'user');
  ins.run('old', rollout, dirP, '很久以前', null, null, NOW - 40 * DAY, 0, 'user');
  ins.run('gone', join(day, 'missing.jsonl'), dirP, '文件不在', null, null, NOW - 200, 0, 'user');
  db.close();
  return rollout;
}

describe('session catalog', () => {
  it('lists Claude sessions with cwd, newest custom or AI title, and the first prompt as fallback', async () => {
    seedClaude();
    const list = await listClaudeSessions(projects, NOW);
    expect(list.map((s) => [s.agent, s.id, s.cwd, s.title])).toEqual([
      ['claude', ID_A, dirP, '自定义标题'],
      ['claude', ID_B, dirQ, '合成任务 B'],
    ]);
    expect(list[0]!.path).toBe(join(projects, '-repo-p', `${ID_A}.jsonl`));
    expect(list[0]!.lastActiveAt).toBeCloseTo(NOW - 1000, -3);
  });

  it('reads at most 500 Claude files, newest first', async () => {
    for (let i = 0; i < 520; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      claudeFile('-repo-many', id, [user(`任务 ${i}`, dirP)], NOW - (600 - i) * 1000);
    }
    const scan = { truncated: false };
    const list = await listClaudeSessions(projects, NOW, scan);
    expect(scan.truncated).toBe(true);
    expect(list).toHaveLength(500);
    expect(list[0]!.title).toBe('任务 519');
    expect(list.at(-1)!.title).toBe('任务 20');
  });

  it('lists Codex user threads from the newest state database', async () => {
    const rollout = seedCodex();
    const list = await listCodexSessions(sessionsDir, NOW);
    expect(list.map((s) => [s.agent, s.id, s.cwd, s.title])).toEqual([['codex', THREAD, dirP, '合成首条消息']]);
    expect(list[0]!.path).toBe(realpathSync(rollout));
  });

  it('returns no Codex sessions when the state database is missing or unreadable', async () => {
    expect(await listCodexSessions(sessionsDir, NOW)).toEqual([]);
    writeFileSync(join(codexHome, 'state_9.sqlite'), 'not a database');
    expect(await listCodexSessions(sessionsDir, NOW)).toEqual([]);
  });

  it('issues opaque tokens and finds sessions by them', async () => {
    seedClaude();
    seedCodex();
    const config = testConfig();
    config.paths.claudeProjects = projects;
    config.paths.codexSessions = sessionsDir;
    const catalog = new SessionCatalog({ config, now: () => NOW });
    const all = await catalog.all();
    expect(all.map((s) => s.id)).toEqual([THREAD, ID_A, ID_B]);
    const token = catalog.token(all[1]!);
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    expect(token).not.toContain(ID_A.slice(0, 8));
    expect(await catalog.find(token)).toEqual(all[1]);
    expect(await catalog.find('0'.repeat(64))).toBeNull();
  });

  it('returns the last reply of a session', async () => {
    seedClaude();
    seedCodex();
    const config = testConfig();
    config.paths.claudeProjects = projects;
    config.paths.codexSessions = sessionsDir;
    const catalog = new SessionCatalog({ config, now: () => NOW });
    const all = await catalog.all();
    expect(await catalog.lastMessage(all.find((s) => s.id === ID_B)!)).toBe('合成回复 B');
    expect(await catalog.lastMessage(all.find((s) => s.id === THREAD)!)).toBe('合成 Codex 回复');
  });

  it('merges recent directories from history and panes, existing ones only', async () => {
    seedClaude();
    seedCodex();
    const config = testConfig();
    config.paths.claudeProjects = projects;
    config.paths.codexSessions = sessionsDir;
    const paneDir = join(base, 'pane-dir');
    mkdirSync(paneDir);
    const catalog = new SessionCatalog({ config, now: () => NOW });
    const dirs = await catalog.recentDirs([paneDir, join(base, 'does-not-exist'), paneDir]);
    expect(dirs.map((d) => d.path)).toEqual([paneDir, dirP, dirQ]);
    expect(dirs[0]!.lastUsedAt).toBe(NOW);
    expect(dirs[1]!.lastUsedAt).toBe(NOW - 500);
  });
});
