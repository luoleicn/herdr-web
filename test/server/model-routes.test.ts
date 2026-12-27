import { afterEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { AgentService } from '../../src/server/agents/service.js';
import { HerdrClient } from '../../src/server/herdr/client.js';
import type { RawAgent } from '../../src/server/herdr/types.js';
import { dialogId, readDialog } from '../../src/server/dialog.js';
import { apiRoutes } from '../../src/server/http/api-routes.js';
import { buildApp } from '../../src/server/http/app.js';
import { agyModels, CLAUDE_MODELS, codexModels } from '../../src/server/models/catalog.js';
import { UploadStore } from '../../src/server/uploads/store.js';
import type { LaunchKind, ModelChoice } from '../../src/shared/types.js';
import { authDeps, loginCookie, ORIGIN, staticDir } from '../helpers/auth.js';
import { prompt } from '../helpers/claudeGen.js';
import { testConfig } from '../helpers/config.js';
import { startFakeHerdr, type FakeHerdr } from '../helpers/fakeHerdr.js';

let app: FastifyInstance | null = null;
let fake: FakeHerdr | null = null;
afterEach(async () => { await app?.close(); await fake?.close(); app = null; fake = null; });

const LISTS: Record<LaunchKind, ModelChoice[]> = {
  claude: CLAUDE_MODELS,
  codex: codexModels({ models: [{ slug: 'gpt-a', display_name: 'GPT-A', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] }] }),
  agy: agyModels('gemini-neon-high\tGemini Neon (High)\ngemini-neon-low\tGemini Neon (Low)'),
};
const INPUT: Record<LaunchKind, string> = {
  claude: '────────\n❯ \n────────',
  agy: '────────\n>\n────────',
  codex: '────────────\n› Ask Codex to do anything\n────────────\n  GPT-A high · /repo/p · Ready',
};
const CONFIRM = ['▔▔▔▔▔▔▔▔', '  Switch model?', '  Your next response will be slower and use more tokens', '',
  '  ❯ 1. Yes, switch to Opus 5.6', '    2. No, go back', '', '  enter to confirm · esc to cancel'].join('\n');

/** 按真实 CLI 的文字作答的终端。 */
async function setup(kind: LaunchKind, opts: { confirm?: boolean; answer?: (text: string) => string | null; status?: RawAgent['agent_status'] } = {}) {
  const config = testConfig();
  const projects = mkdtempSync(join(tmpdir(), 'hw-model-'));
  mkdirSync(join(projects, '-repo-p'));
  const transcript = join(projects, '-repo-p', 'sess-1.jsonl');
  const reply = (model: string, effort: string, timestamp: string) => JSON.stringify({ type: 'assistant', uuid: randomUUID(), timestamp,
    isSidechain: false, effort, message: { role: 'assistant', model, content: [{ type: 'text', text: 'ok' }] } }) + '\n';
  writeFileSync(transcript, prompt('你好') + '\n' + reply('claude-haiku-5-5', 'low', '2026-12-05T06:00:00Z'));
  config.paths.claudeProjects = projects;
  const raw: RawAgent = { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 't', agent: kind, agent_status: opts.status ?? 'idle', cwd: '/repo/p', revision: 1, state_change_seq: 1,
    ...(kind === 'claude' ? { agent_session: { agent: 'claude', kind: 'id' as const, value: 'sess-1' } } : {}) };
  const term = { log: [] as string[], confirm: null as string | null };
  const said = (text: string): string | null => {
    if (opts.answer) return opts.answer(text);
    const arg = text.split(' ')[1]!;
    if (kind === 'codex') return `• Model changed to ${arg} high for this session only`;
    if (kind === 'agy') return `  ⎿  Model set to ${arg}`;
    return text.startsWith('/model') ? `  ⎿  Set model to ${arg} and saved as your default for new sessions` : `  ⎿  Set effort level to ${arg} (saved as your default for new sessions): x`;
  };
  const screen = () => term.confirm ?? [...term.log, INPUT[kind]].join('\n');
  const submit = (text: string) => {
    if (kind !== 'codex') term.log.push(`${kind === 'agy' ? '>' : '❯'} ${kind === 'agy' ? text.split(' ')[0] : text}`);
    const answer = said(text);
    if (answer) term.log.push(answer);
  };
  fake = await startFakeHerdr({
    'agent.list': () => ({ type: 'agent_list', agents: [raw] }),
    'pane.read': () => ({ type: 'pane_read', read: { text: screen(), revision: 1, truncated: false } }),
    'pane.process_info': () => ({ process_info: { foreground_process_group_id: 3000, foreground_processes: [] } }),
    'agent.prompt': (p: { text: string }) => {
      if (opts.confirm && p.text.startsWith('/model')) { term.confirm = CONFIRM; raw.agent_status = 'blocked'; }
      else submit(p.text);
      return { type: 'agent_prompt' };
    },
    'agent.send_keys': (p: { keys: string[] }) => {
      if (term.confirm) {
        term.confirm = null;
        raw.agent_status = 'idle';
        term.log.push('❯ /model opus', p.keys[0] === '1' ? '  ⎿  Set model to Opus 5.6 and saved as your default for new sessions' : '  ⎿  Kept model as Haiku 5.5');
      }
      return { type: 'agent_send_keys' };
    },
  });
  const herdr = new HerdrClient({ socketPath: fake.socketPath, timeoutMs: 1000 });
  const auth = authDeps(config);
  app = await buildApp({ config, staticDir: staticDir(), plugins: [apiRoutes({
    agents: new AgentService({ herdr, config, procStart: async (pid) => pid * 100 }), herdr, audit: auth.audit, config, sessions: auth.sessions, devices: auth.devices,
    uploads: new UploadStore({ root: config.paths.uploadDir }), models: { list: async (k) => LISTS[k] }, choiceWaitMs: 300, modelWaitMs: 400,
  })] });
  const headers: Record<string, string> = { ...ORIGIN, cookie: loginCookie(auth) };
  headers['x-herdr-agent'] = (await app.inject({ url: '/herdr/api/agents/w1%3Ap1/chat', headers })).json().agentId;
  const url = '/herdr/api/agents/w1%3Ap1';
  const sent = () => fake!.calls.filter((c) => c.method === 'agent.prompt').map((c) => c.params.text as string);
  return {
    raw, term, sent, headers,
    info: async () => (await app!.inject({ url: `${url}/model`, headers })).json(),
    change: (model: unknown, effort: unknown, operation = randomUUID()) =>
      app!.inject({ method: 'POST', url: `${url}/model`, payload: { model, effort }, headers: { ...headers, 'x-herdr-operation': operation } }),
    pick: (key: string) => app!.inject({ method: 'POST', url: `${url}/keys`, payload: { keys: [key], dialog: { id: dialogId(readDialog(CONFIRM)!) } }, headers: { ...headers, 'x-herdr-operation': randomUUID() } }),
    reply: (model: string, effort: string, at: string) => appendFileSync(transcript, reply(model, effort, at)),
  };
}

describe('model routes', () => {
  it('shows the list, where the choice applies and what the last reply used', async () => {
    const claude = await setup('claude');
    expect(await claude.info()).toEqual({ models: CLAUDE_MODELS, scope: 'default', current: { id: 'haiku', label: 'Haiku 5.5', effort: 'low' } });
    await app!.close(); await fake!.close();
    expect(await (await setup('codex')).info()).toEqual({ models: LISTS.codex, scope: 'session', current: null });
  });

  it.each([
    ['codex', 'gpt-a', 'high', ['/model gpt-a --reasoning=high']],
    ['agy', 'gemini-neon', 'low', ['/model gemini-neon-low']],
    ['claude', 'opus', 'max', ['/model opus', '/effort max']],
    ['claude', 'haiku', 'high', ['/effort high']],
  ] as const)('switches %s to %s %s', async (kind, model, effort, commands) => {
    const { change, sent, info } = await setup(kind);
    const r = await change(model, effort);
    expect([r.statusCode, r.json()]).toEqual([200, { ok: true, state: 'done' }]);
    expect(sent()).toEqual(commands);
    expect((await info()).current).toMatchObject({ id: model, effort });
  });

  it('shows the model of a newer reply again after a switch', async () => {
    const { change, info, reply } = await setup('claude');
    await change('opus', 'max');
    reply('claude-sonnet-5-6', 'high', new Date(Date.now() + 60_000).toISOString());
    expect((await info()).current).toEqual({ id: 'sonnet', label: 'Sonnet 5.6', effort: 'high' });
  });

  it('refuses anything that is not on the list, and a busy agent, without typing', async () => {
    const idle = await setup('claude');
    for (const [model, effort] of [['opus; ls', 'max'], ['opus', 'ultra'], ['opus', null], [1, 'max'], ['opus', 'max\n/clear']]) {
      expect((await idle.change(model, effort)).statusCode).toBe(400);
    }
    expect(idle.sent()).toEqual([]);
    await app!.close(); await fake!.close();
    const busy = await setup('claude', { status: 'working' });
    const r = await busy.change('opus', 'max');
    expect([r.statusCode, r.json().error]).toEqual([409, 'agent_not_ready']);
    expect(busy.sent()).toEqual([]);
  });

  it('reports a refusal and does not go on to the effort', async () => {
    const { change, sent } = await setup('claude', { answer: () => "  ⎿  Model 'opus' is restricted by your organization's settings." });
    const r = await change('opus', 'max');
    expect([r.statusCode, r.json().error]).toEqual([409, 'model_rejected']);
    expect(sent()).toEqual(['/model opus']);
  });

  it('says when only the effort was refused', async () => {
    const { change } = await setup('claude', { answer: (t) => t.startsWith('/effort') ? '  ⎿  Unknown option: max.' : '  ⎿  Set model to Opus 5.6' });
    expect((await change('opus', 'max')).json().error).toBe('effort_rejected');
  });

  it('does not claim success or continue when no answer shows up', async () => {
    const { change, sent, info } = await setup('claude', { answer: () => null });
    expect((await change('opus', 'max')).json()).toEqual({ ok: true, state: 'sent' });
    expect(sent()).toEqual(['/model opus']);
    expect((await info()).current.id).toBe('haiku');
  });

  it('leaves the confirmation to the user and sets the effort after they agree', async () => {
    const { change, pick, sent, info } = await setup('claude', { confirm: true });
    expect((await change('opus', 'max')).json()).toEqual({ ok: true, state: 'confirm' });
    expect(sent()).toEqual(['/model opus']);
    expect((await pick('1')).statusCode).toBe(200);
    expect(sent()).toEqual(['/model opus', '/effort max']);
    expect((await info()).current).toMatchObject({ id: 'opus', effort: 'max' });
  });

  it('keeps the effort when the user declines the switch', async () => {
    const { change, pick, sent, info } = await setup('claude', { confirm: true });
    await change('opus', 'max');
    expect((await pick('2')).statusCode).toBe(200);
    expect(sent()).toEqual(['/model opus']);
    expect((await info()).current.id).toBe('haiku');
  });

  it('forgets the pending effort once the user moves on with another message', async () => {
    const { change, pick, sent, term, raw, headers } = await setup('claude', { confirm: true });
    await change('opus', 'max');
    term.confirm = null;
    raw.agent_status = 'idle';
    const url = '/herdr/api/agents/w1%3Ap1/prompt';
    expect((await app!.inject({ method: 'POST', url, payload: { text: '换个话题' }, headers })).statusCode).toBe(200);
    term.confirm = CONFIRM;
    raw.agent_status = 'blocked';
    expect((await pick('1')).statusCode).toBe(200);
    expect(sent()).toEqual(['/model opus', '换个话题']);
  });

  it('answers a retried request without typing again', async () => {
    const { change, sent } = await setup('codex');
    const id = randomUUID();
    const first = await change('gpt-a', 'low', id);
    expect((await change('gpt-a', 'low', id)).json()).toEqual(first.json());
    expect(sent()).toHaveLength(1);
  });
});
