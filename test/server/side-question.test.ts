import { afterEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { AgentService } from '../../src/server/agents/service.js';
import { HerdrClient } from '../../src/server/herdr/client.js';
import type { RawAgent } from '../../src/server/herdr/types.js';
import { apiRoutes } from '../../src/server/http/api-routes.js';
import { buildApp } from '../../src/server/http/app.js';
import { UploadStore } from '../../src/server/uploads/store.js';
import type { SideEntry } from '../../src/shared/types.js';
import { authDeps, loginCookie, ORIGIN, staticDir } from '../helpers/auth.js';
import { prompt, reply } from '../helpers/claudeGen.js';
import { testConfig } from '../helpers/config.js';
import { startFakeHerdr, type FakeHerdr } from '../helpers/fakeHerdr.js';

let app: FastifyInstance | null = null;
let fake: FakeHerdr | null = null;
afterEach(async () => { await app?.close(); await fake?.close(); app = null; fake = null; });

const LEFT = 40;
const RIGHT = 60;
interface Tab { id: string; entries: Array<{ question: string; answer: string | null }> }

/** 按 Claude Code 2.1.358 的表现作答的终端：侧边对话在右栏，多个时用 Ctrl+X Tab 依次走过。 */
class FakeClaude {
  tabs: Tab[] = [];
  visible = 0;
  visited = 0;
  focus: 'main' | 'side' = 'main';
  hidden = false;
  main = '';
  side = '';
  said: string[] = [];
  stopped: string[] = [];
  overlay: { question: string; answer: string | null } | null = null;
  narrow = false;
  raw: RawAgent = { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 't', agent: 'claude', agent_status: 'idle', cwd: '/repo/p', revision: 1, state_change_seq: 1,
    agent_session: { agent: 'claude', kind: 'id', value: 'sess-1' } };
  constructor(private transcript: string) {}

  get tab(): Tab | undefined { return this.tabs[this.visible]; }
  get answering() { return !!this.tab && this.tab.entries.at(-1)!.answer === null; }

  keep(tab: Tab) {
    appendFileSync(this.transcript, `${JSON.stringify({ type: 'system', subtype: 'informational', pluginRow: {
      plugin: 'cc-plugin-btw', name: 'state:kept', data: { key: 'chat', id: tab.id, value: tab.entries },
    } })}\n`);
  }

  /** 写完正在写的回答。主对话忙时不进记录。 */
  finish(answer: string) {
    if (this.overlay) { this.overlay.answer = answer; return; }
    for (const tab of this.tabs) {
      const last = tab.entries.at(-1)!;
      if (last.answer !== null) continue;
      last.answer = answer;
      if (this.raw.agent_status === 'idle') this.keep(tab);
    }
  }

  submit() {
    if (this.focus === 'side') {
      if (this.side) this.tab!.entries.push({ question: this.side, answer: null });
      this.side = '';
      return;
    }
    const text = this.main;
    this.main = '';
    const question = /^\/btw\s+([\s\S]+)$/.exec(text)?.[1];
    if (question && this.narrow) this.overlay = { question, answer: null };
    else if (question) {
      this.tabs.push({ id: `btw-${this.tabs.length + 1}`, entries: [{ question, answer: null }] });
      this.visible = this.tabs.length - 1;
      this.visited = 1;
      this.focus = 'side';
      this.hidden = false;
    } else if (text.trim() === '/btw') {
      this.hidden = !this.hidden;
      if (!this.hidden) { this.focus = 'side'; this.visited = 1; }
    } else this.said.push(text);
  }

  type(text: string) {
    if (this.focus === 'side') this.side += text;
    else if (!this.overlay) this.main += text;
  }

  keys(keys: string[]) {
    if (keys.join(' ') === 'ctrl+x tab') {
      if (!this.tabs.length || this.hidden) return;
      if (this.focus === 'main') { this.focus = 'side'; this.visited = 1; }
      else if (this.visited < this.tabs.length) { this.visible = (this.visible + 1) % this.tabs.length; this.visited++; }
      else this.focus = 'main';
      return;
    }
    for (const key of keys) {
      if (key === 'backspace') this.main = this.main.slice(0, -1);
      else if (key === 'enter') this.submit();
      else if (key === 'esc') {
        if (this.overlay) { this.stopped.push('overlay'); this.overlay = null; }
        else if (this.focus === 'side' && this.answering) { this.stopped.push('side'); this.tab!.entries.at(-1)!.answer = 'stopped'; }
        else if (this.focus === 'side') this.focus = 'main';
        else this.stopped.push('main');
      }
    }
  }

  screen(): string {
    const input = ['─'.repeat(LEFT + RIGHT + 1), `❯ ${this.main}${this.main.trim() === '/btw' ? ' [question]' : ''}`, '─'.repeat(LEFT + RIGHT + 1), '  Haiku 5.5'];
    if (this.overlay) {
      return ['● READY', '', '▔'.repeat(60), `  /btw ${this.overlay.question}`, '',
        this.overlay.answer === null ? '    ✶ Answering…' : `    ${this.overlay.answer}`, '', '  c to copy · esc to close'].join('\n');
    }
    if (!this.tab || this.hidden) return ['● READY', '', ...input].join('\n');
    const labels = this.tabs.length > 1 ? ` ${this.tabs.map((tab) => tab.entries[0]!.question.slice(0, 8)).join('  ')}` : '';
    const rows = [`${labels.padEnd(RIGHT - 2)}✕`, ''];
    for (const { question, answer } of this.tab.entries) {
      rows.push(...question.split('\n').map((line, i) => `${i ? '   ' : ' ❯ '}${line}`), '', answer === null ? ' ✶ Answering…' : ` ● ${answer}`, '');
    }
    const hint = this.focus === 'main' ? 'ctrl+x tab to type here · /btw to hide' : this.answering ? 'esc to stop' : 'esc to go back';
    rows.push('─'.repeat(RIGHT), ` ❯ ${this.side || 'Ask a side question'}`, '─'.repeat(RIGHT), `   ${hint}`);
    return [...rows.map((text, i) => `${(i === 2 ? '● READY' : '').padEnd(LEFT)}│${text}`), ...input].join('\n');
  }
}

async function setup() {
  const config = testConfig();
  const projects = mkdtempSync(join(tmpdir(), 'hw-btw-'));
  mkdirSync(join(projects, '-repo-p'));
  const transcript = join(projects, '-repo-p', 'sess-1.jsonl');
  writeFileSync(transcript, `${prompt('你好')}\n${reply('你好！')}\n`);
  config.paths.claudeProjects = projects;
  config.paths.codexSessions = mkdtempSync(join(tmpdir(), 'hw-codex-'));
  const term = new FakeClaude(transcript);
  fake = await startFakeHerdr({
    'agent.list': () => ({ type: 'agent_list', agents: [term.raw] }),
    'pane.read': () => ({ type: 'pane_read', read: { text: term.screen(), revision: 1, truncated: false } }),
    'pane.process_info': () => ({ process_info: { foreground_process_group_id: 3000, foreground_processes: [] } }),
    'agent.prompt': (p: { text: string }) => { term.type(p.text); term.submit(); return { type: 'agent_prompt' }; },
    'pane.send_text': (p: { text: string }) => { term.type(p.text); return { type: 'pane_send_text' }; },
    'agent.send_keys': (p: { keys: string[] }) => { term.keys(p.keys); return { type: 'agent_send_keys' }; },
  });
  const herdr = new HerdrClient({ socketPath: fake.socketPath, timeoutMs: 1000 });
  const auth = authDeps(config);
  app = await buildApp({ config, staticDir: staticDir(), plugins: [apiRoutes({
    agents: new AgentService({ herdr, config, procStart: async (pid) => pid * 100 }), herdr, audit: auth.audit, config,
    sessions: auth.sessions, devices: auth.devices, uploads: new UploadStore({ root: config.paths.uploadDir }), choiceWaitMs: 300,
  })] });
  const url = '/herdr/api/agents/w1%3Ap1';
  const headers: Record<string, string> = { ...ORIGIN, cookie: loginCookie(auth) };
  headers['x-herdr-agent'] = (await app.inject({ url: `${url}/chat`, headers })).json().agentId;
  const post = async (path: string, payload: object) => {
    const r = await app!.inject({ method: 'POST', url: `${url}/${path}`, headers, payload });
    return r.statusCode === 200 ? 'ok' : `${r.statusCode} ${r.json().error}`;
  };
  return {
    term, config, url, headers, post,
    ask: (text: string, fresh = false) => post('side-question', fresh ? { text, fresh } : { text }),
    list: async (known = '') => (await app!.inject({ url: `${url}/side-question${known && `?known=${known}`}`, headers })).json(),
    shown: async () => {
      const { entries, answering } = (await app!.inject({ url: `${url}/side-question`, headers })).json();
      return { answering, entries: entries.map((e: SideEntry) => [e.question, e.answer, e.live ? 'live' : 'kept']) };
    },
  };
}

describe('Claude side chat from the phone', () => {
  it('asks with /btw, gives the keyboard back to the main chat and then shows the recorded answer', async () => {
    const { term, ask, list, shown, config } = await setup();
    expect(await shown()).toEqual({ answering: false, entries: [] });
    expect(await ask('第一行\n第二行')).toBe('ok');
    expect(term).toMatchObject({ focus: 'main', main: '', said: [], stopped: [] });
    expect(term.tabs.map((tab) => tab.entries)).toEqual([[{ question: '第一行\n第二行', answer: null }]]);
    expect(await shown()).toMatchObject({ answering: true, entries: [[expect.stringContaining('第二行'), null, 'live']] });
    expect(await ask('太快了')).toBe('409 side_answering');
    term.finish('**好**');
    const now = await list();
    expect(now).toMatchObject({ answering: false, entries: [{ question: '第一行\n第二行', answer: '**好**' }] });
    expect(await list(now.version)).toEqual({ version: now.version, unchanged: true });
    expect(readFileSync(join(config.paths.stateDir, 'audit.log'), 'utf8')).not.toContain('第一行');
  });

  it('follows up in the side chat the phone shows, even when another one is visible or the panel is hidden', async () => {
    const { term, ask, shown } = await setup();
    for (const question of ['one', 'two', 'three']) {
      expect(await ask(question, true)).toBe('ok');
      term.finish(`${question}!`);
    }
    term.focus = 'main';
    term.visible = 0;
    expect((await shown()).entries).toEqual([['three', 'three!', 'kept']]);
    expect(await ask('more')).toBe('ok');
    term.finish('more!');
    term.focus = 'main';
    term.hidden = true;
    expect(await ask('again')).toBe('ok');
    term.finish('again!');
    expect(term.tabs.map((tab) => tab.entries.map((e) => e.question))).toEqual([['one'], ['two'], ['three', 'more', 'again']]);
    expect((await shown()).entries.map((e: unknown[]) => e[0])).toEqual(['three', 'more', 'again']);
    expect(term).toMatchObject({ said: [], stopped: [], main: '' });
  });

  it('never mixes a question with text left unsent on the computer', async () => {
    const { term, ask } = await setup();
    term.main = 'half a thought';
    expect(await ask('hello')).toBe('409 side_main_draft');
    expect(term).toMatchObject({ main: 'half a thought', tabs: [], said: [] });
    term.main = '';
    expect(await ask('hello')).toBe('ok');
    term.finish('hi');
    term.side = 'half a question';
    expect(await ask('next')).toBe('409 side_draft');
    expect(term).toMatchObject({ side: 'half a question', focus: 'main' });
    expect(term.tabs[0]!.entries).toHaveLength(1);
  });

  it('works while the main chat is busy and switches to the recorded text once it is there', async () => {
    const { term, ask, shown } = await setup();
    term.raw.agent_status = 'working';
    expect(await ask('what is this?')).toBe('ok');
    term.finish('a test');
    expect(await shown()).toEqual({ answering: false, entries: [['what is this?', 'a test', 'live']] });
    term.raw.agent_status = 'idle';
    term.tabs[0]!.entries[0]!.answer = '**a test**';
    term.keep(term.tabs[0]!);
    expect(await shown()).toEqual({ answering: false, entries: [['what is this?', '**a test**', 'kept']] });
    expect(term.stopped).toEqual([]);
  });

  it('handles the overlay of narrow windows: reads it, closes it on request and keeps the answer', async () => {
    const { term, ask, shown, list, post } = await setup();
    term.narrow = true;
    expect(await ask('tides?')).toBe('ok');
    expect(await list()).toMatchObject({ overlay: true, answering: true });
    // 关掉会丢掉还没写完的回答
    expect(await post('side-question', { leave: true })).toBe('409 side_answering');
    expect(await post('prompt', { text: 'to main' })).toBe('409 side_answering');
    term.finish('the moon');
    expect((await shown()).entries).toEqual([['tides?', 'the moon', 'live']]);
    expect(await post('side-question', { leave: true })).toBe('ok');
    expect(term).toMatchObject({ overlay: null, said: [] });
    expect(await shown()).toEqual({ answering: false, entries: [['tides?', 'the moon', 'live']] });
  });

  it('refuses while an approval is waiting, for other agents and for empty text', async () => {
    const { term, ask } = await setup();
    expect(await ask('  \n ')).toBe('400 bad_request');
    term.raw.agent_status = 'blocked';
    expect(await ask('hello')).toBe('409 agent_blocked');
    expect(fake!.calls.filter((c) => /prompt|send/.test(c.method))).toEqual([]);
  });
});

describe('the main chat while a side chat has the keyboard', () => {
  async function withSide(answering: boolean) {
    const s = await setup();
    await s.ask('side?');
    if (!answering) s.term.finish('yes');
    s.term.focus = 'side';
    return s;
  }

  it.each([[true], [false]])('sends messages to the main chat (side chat answering: %s)', async (answering) => {
    const { term, post } = await withSide(answering);
    expect(await post('prompt', { text: 'for the main chat' })).toBe('ok');
    expect(term).toMatchObject({ said: ['for the main chat'], focus: 'main', stopped: [] });
    expect(term.tabs[0]!.entries).toHaveLength(1);
  });

  it('stops the main chat, not the side answer', async () => {
    const { term, post } = await withSide(true);
    term.raw.agent_status = 'working';
    expect(await post('keys', { keys: ['Esc'], main: true })).toBe('ok');
    expect(term.stopped).toEqual(['main']);
  });

  it('leaves terminal keys alone', async () => {
    const { term, post } = await withSide(true);
    expect(await post('keys', { keys: ['Esc'] })).toBe('ok');
    expect(term.stopped).toEqual(['side']);
  });
});
