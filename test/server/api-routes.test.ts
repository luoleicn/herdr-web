import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { appendFileSync, utimesSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { dialogId, readDialog } from '../../src/server/dialog.js';
import { buildApp } from '../../src/server/http/app.js';
import { apiRoutes, type ApiDeps } from '../../src/server/http/api-routes.js';
import { AgentService } from '../../src/server/agents/service.js';
import { HerdrClient } from '../../src/server/herdr/client.js';
import type { RawAgent } from '../../src/server/herdr/types.js';
import { startFakeHerdr, type FakeHerdr } from '../helpers/fakeHerdr.js';
import { testConfig } from '../helpers/config.js';
import { authDeps, loginCookie, staticDir, ORIGIN } from '../helpers/auth.js';
import { edit, prompt, reply, toolUse, toolResult } from '../helpers/claudeGen.js';
import { agyLog, agyReply } from '../helpers/agyGen.js';
import { Readable } from 'node:stream';
import { UploadStore } from '../../src/server/uploads/store.js';
import { createErrorLog } from '../../src/server/errlog.js';

let app: FastifyInstance | null = null;
let fake: FakeHerdr | null = null;
afterEach(async () => {
  await app?.close();
  await fake?.close();
  app = null;
  fake = null;
});

const claudeScreen = readFileSync(resolve(import.meta.dirname, '../fixtures/screens/claude-bash.txt'), 'utf8');
const previewScreen = readFileSync(resolve(import.meta.dirname, '../fixtures/screens/question-preview.txt'), 'utf8');
/** 带预览的 Claude 单选题，光标停在 key 那一项。 */
const previewFocusedOn = (key: string) =>
  previewScreen.replace('❯ 3.', '  3.').replace(new RegExp(`^  ${key}\\.`, 'm'), `❯ ${key}.`);
const pin = (text: string) => ({ id: dialogId(readDialog(text)!) });
const PREVIEW_DIALOG = pin(previewScreen);

function agent(p: Partial<RawAgent> & { pane_id: string }): RawAgent {
  return {
    workspace_id: 'w1', tab_id: 'w1:t1', agent: 'claude', agent_status: 'idle', cwd: '/repo/p',
    revision: 1, state_change_seq: 1, ...p,
  };
}

async function setup(agents: RawAgent[], extra: Record<string, (p: any) => unknown> = {}, timeoutMs = 1000, usage?: ApiDeps['usage']) {
  const config = testConfig();
  const projects = mkdtempSync(join(tmpdir(), 'hw-proj-'));
  mkdirSync(join(projects, '-repo-p'));
  writeFileSync(join(projects, '-repo-p', 'sess-1.jsonl'), [prompt('你好'), reply('你好！')].join('\n') + '\n');
  config.paths.claudeProjects = projects;
  config.paths.codexSessions = mkdtempSync(join(tmpdir(), 'hw-codex-'));
  const state = { agents, pid: 3000 };
  fake = await startFakeHerdr({
    'session.snapshot': () => ({ type: 'session_snapshot', snapshot: { version: '0.9.5', protocol: 22 } }),
    'workspace.list': () => ({ type: 'workspace_list', workspaces: [{ workspace_id: 'w1', number: 1, label: 'p' }] }),
    'agent.list': () => ({ type: 'agent_list', agents: state.agents }),
    'pane.read': (p: { source: string }) => ({
      type: 'pane_read',
      read: { text: p.source === 'visible' ? claudeScreen : '\u001b[31mred\u001b[0m', revision: 7, truncated: false },
    }),
    'pane.process_info': () => ({ process_info: { foreground_process_group_id: state.pid, foreground_processes: [] } }),
    'agent.prompt': () => ({ type: 'agent_prompt' }),
    'agent.send_keys': () => ({ type: 'agent_send_keys' }),
    'pane.send_text': () => ({ type: 'pane_send_text' }),
    'agent.wait': () => ({ type: 'agent_wait', agent_status: 'idle' }),
    ...extra,
  });
  const herdr = new HerdrClient({ socketPath: fake.socketPath, timeoutMs });
  const auth = authDeps(config);
  const agentsSvc = new AgentService({ herdr, config, procStart: async (pid) => pid * 100 });
  const uploads = new UploadStore({ root: config.paths.uploadDir });
  app = await buildApp({
    config,
    staticDir: staticDir(),
    plugins: [apiRoutes({ agents: agentsSvc, herdr, audit: auth.audit, config, sessions: auth.sessions, devices: auth.devices, usage, uploads, choiceWaitMs: 300, errorLog: createErrorLog({ write: (l) => logged.push(l) }) })],
  });
  const cookie = loginCookie(auth);
  return { app, state, cookie, config, uploads, agentsSvc };
}

const W = (cookie: string) => ({ ...ORIGIN, cookie });
const P = '/herdr/api/agents/w1%3Ap1';
const pixelPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
// 标题只显示前 29 个字符，合成 ID 要在这一段里就不同
const CODEX_ID = (n: number) => `0190aaaa-bbbb-7ccc-8ddd-${String(n).padStart(4, '0')}eeeeeeee`;
const titled = (name: string, n: number) => `${name ? `${name} | ` : ''}p | ${CODEX_ID(n).slice(0, 29)}...`;
type CodexThread = { id: string; reply: string; users?: string[]; cwd?: string; file?: string; source?: string; parent?: string };
/** 合成的 Codex 主目录：每个线程一份对话文件，加一张 threads 表。 */
async function codexThreads(config: ReturnType<typeof testConfig>, threads: CodexThread[]) {
  const { DatabaseSync } = await import('node:sqlite');
  const home = mkdtempSync(join(tmpdir(), 'hw-codexid-'));
  const root = config.paths.codexSessions = join(home, 'sessions');
  mkdirSync(root, { recursive: true });
  const db = new DatabaseSync(join(home, 'state_9.sqlite'));
  db.exec('CREATE TABLE threads (id, cwd, name, rollout_path, archived, thread_source, recency_at_ms, attached_thread_parent_id)');
  const add = (t: CodexThread) => {
    const file = t.file ?? join(root, `rollout-${t.id}.jsonl`);
    const cwd = t.cwd ?? '/repo/p';
    const message = (role: string, text: string) => ({ type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
    writeFileSync(file, [{ type: 'session_meta', payload: { id: t.id, cwd, thread_source: t.source ?? 'user' } },
      ...(t.users ?? []).map((u) => message('user', u)), message('assistant', t.reply)].map((r) => JSON.stringify(r)).join('\n') + '\n');
    db.prepare("INSERT INTO threads VALUES (?, ?, 'Task', ?, 0, ?, 1, ?)").run(t.id, cwd, file, t.source ?? 'user', t.parent ?? null);
  };
  threads.forEach(add);
  return { add, db, root, home };
}
const NO_CONVERSATION = 'noConversation';
const NO_ID = 'codexNoId';

async function writeHeaders(app: FastifyInstance, cookie: string) {
  const page = await app.inject({ url: `${P}/chat`, headers: W(cookie) });
  const { agentId } = page.json();
  expect(agentId).toMatch(/^[a-f0-9]{64}$/);
  return { ...W(cookie), 'x-herdr-agent': agentId as string };
}
const audit = (stateDir: string) =>
  readFileSync(join(stateDir, 'audit.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const sent = (method: string) => fake!.calls.filter((c) => c.method === method);
const logged: string[] = [];
afterEach(() => { logged.length = 0; });

describe('agent api', () => {
  it('checks session and pane identity before querying usage, without typing in the agent', async () => {
    const calls: string[] = [];
    const { app, state, cookie } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'working' })], {}, 1000, {
      async read(raw, refresh) {
        calls.push(raw.agent + (refresh ? ' refresh' : ''));
        return { groups: [{ label: '', weekly: { remaining: 72, resetsAt: null } }], updatedAt: 1000 };
      },
    });
    const url = `${P}/usage?refresh=1`;
    const headers = await writeHeaders(app, cookie);
    expect((await app.inject({ url, headers: ORIGIN })).statusCode).toBe(401);
    expect((await app.inject({ url, headers: W(cookie) })).statusCode).toBe(409);
    const response = await app.inject({ url, headers });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json().groups[0].weekly.remaining).toBe(72);
    state.pid++;
    expect((await app.inject({ url, headers })).statusCode).toBe(409);
    expect(calls).toEqual(['claude refresh']);
    expect(sent('agent.prompt')).toEqual([]);
    expect(sent('agent.send_keys')).toEqual([]);
  });

  it.each([['claude', '/clear'], ['agy', '/clear'], ['codex', '/new']])('protects %s quick commands when the pane becomes busy', async (kind, text) => {
    const raw = agent({ pane_id: 'w1:p1', agent: kind });
    const { app, cookie } = await setup([raw], { 'pane.read': () => ({ read: { text: '› Ask Codex to do anything', revision: 1 } }) });
    const headers = await writeHeaders(app, cookie);
    const run = () => app.inject({ url: `${P}/prompt`, method: 'POST', headers, payload: { text } });
    for (const status of ['working', 'blocked', 'unknown'] as const) {
      raw.agent_status = status;
      expect((await run()).statusCode).toBe(409);
    }
    expect(sent('agent.prompt')).toHaveLength(0);
    raw.agent_status = 'done';
    expect((await run()).statusCode).toBe(200);
    expect(sent('agent.prompt').map((call) => call.params.text)).toEqual([text]);
  });

  it('requires session', async () => {
    const { app } = await setup([agent({ pane_id: 'w1:p1' })]);
    const r = await app.inject({ url: '/herdr/api/agents', headers: { host: 'example.com' } });
    expect(r.statusCode).toBe(401);
    expect(r.headers['cache-control']).toBe('no-store');
  });

  it('requires origin on writes', async () => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    const r = await app.inject({ method: 'POST', url: `${P}/prompt`, payload: { text: 'x' }, headers: { host: 'example.com', cookie } });
    expect(r.statusCode).toBe(403);
  });

  it('lists agents', async () => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent_session: { agent: 'claude', kind: 'id', value: 'sess-1' } })]);
    const r = await app.inject({ url: '/herdr/api/agents', headers: W(cookie) });
    expect(r.json().herdr).toBe('ok');
    expect(r.json().groups[0].agents[0]).toMatchObject({ paneId: 'w1:p1', chatMode: 'chat', preview: '你好！' });
  });

  it('still serves images once the transcript has grown past 100 MB', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'hw-image-long-'));
    const session = { agent: 'claude', kind: 'id' as const, value: 'sess-1' };
    const { app, cookie, config } = await setup([agent({ pane_id: 'w1:p1', agent_session: session, cwd })]);
    const bytes = Buffer.from(pixelPng, 'base64');
    writeFileSync(join(cwd, 'late.png'), bytes);
    // 稀疏文件：前面 100 MB 不占磁盘
    const transcript = join(config.paths.claudeProjects, '-repo-p', 'sess-1.jsonl');
    truncateSync(transcript, 100_000_000);
    appendFileSync(transcript, `\n${reply('![晚到的图](./late.png)')}\n`);

    const page = await app.inject({ url: `${P}/chat`, headers: W(cookie) });
    const { id } = page.json().items.at(-1).images[0] as { id: string };
    expect(id).toMatch(/^100000001\./);
    for (const suffix of ['', '?preview=1']) {
      const image = await app.inject({ url: `${P}/images/${id}${suffix}`, headers: W(cookie) });
      expect(image.statusCode).toBe(200);
      expect(image.rawPayload).toEqual(bytes);
    }
    // 放宽长度不放宽校验：改动编号仍然打不开
    expect((await app.inject({ url: `${P}/images/${id.replace(/^1/, '2')}`, headers: W(cookie) })).statusCode).toBe(404);
  });

  it('serves referenced local images to a signed-in phone and confines file access', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'hw-image-project-'));
    const other = mkdtempSync(join(tmpdir(), 'hw-image-external-'));
    const session = { agent: 'claude', kind: 'id' as const, value: 'sess-1' };
    const { app, cookie, config, state } = await setup([
      agent({ pane_id: 'w1:p1', agent_session: session, cwd }),
      agent({ pane_id: 'w1:p2', agent_session: session, cwd }),
    ]);
    const bytes = Buffer.from(pixelPng, 'base64');
    writeFileSync(join(cwd, 'test preview.png'), bytes);
    writeFileSync(join(other, 'outside.png'), bytes);
    symlinkSync(join(other, 'outside.png'), join(cwd, 'link.png'));
    writeFileSync(join(cwd, 'invalid.png'), '<html>Not an image</html>');
    const largeHeader = Buffer.from(bytes);
    largeHeader.writeUInt32BE(100_000, 16);
    largeHeader.writeUInt32BE(100_000, 20);
    writeFileSync(join(cwd, 'too-many-pixels.png'), largeHeader);
    writeFileSync(join(cwd, 'large.png'), Buffer.concat([bytes, Buffer.alloc(2 * 1024 * 1024)]));
    // 超过缩略图像素预算（>16MP）且超过 2 MiB 的合法 PNG：无法缩略，回退 413 提示点「打开原图」
    const hugeHeader = Buffer.from(bytes);
    hugeHeader.writeUInt32BE(5000, 16);
    hugeHeader.writeUInt32BE(4000, 20);
    writeFileSync(join(cwd, 'huge-pixels.png'), Buffer.concat([hugeHeader, Buffer.alloc(2 * 1024 * 1024)]));
    writeFileSync(join(config.paths.claudeProjects, '-repo-p', 'sess-1.jsonl'), reply([
      '![预览](./test%20preview.png)', '![符号链接](./link.png)', '![格式错误](./invalid.png)',
      '![超大尺寸](./too-many-pixels.png)', `![外部产物](${join(other, 'outside.png')})`, '![大图](./large.png)',
      '![超像素大图](./huge-pixels.png)',
      '![远程图](https://example.com/remote.png)',
    ].join('\n')) + '\n');

    const page = await app.inject({ url: `${P}/chat`, headers: W(cookie) });
    const images = page.json().items[0].images as Array<{ label: string; id: string }>;
    expect(images.map((image) => image.label)).toEqual(['预览', '符号链接', '格式错误', '超大尺寸', '外部产物', '大图', '超像素大图']);
    expect(JSON.stringify(images)).not.toContain(cwd);
    const url = `${P}/images/${images[0]!.id}`;
    expect((await app.inject({ url, headers: ORIGIN })).statusCode).toBe(401);
    const image = await app.inject({ url, headers: W(cookie) });
    expect(image.statusCode).toBe(200);
    expect(image.headers['content-type']).toBe('image/png');
    expect(image.headers['cache-control']).toBe('no-store');
    expect(image.rawPayload).toEqual(bytes);
    expect((await app.inject({ url: url.replace('w1%3Ap1', 'w1%3Ap2'), headers: W(cookie) })).statusCode).toBe(404);
    expect((await app.inject({ url: `${url}0`, headers: W(cookie) })).statusCode).toBe(404);
    for (const entry of images.slice(1, 5)) {
      expect((await app.inject({ url: `${P}/images/${entry.id}`, headers: W(cookie) })).statusCode).toBe(404);
    }
    const largeUrl = `${P}/images/${images[5]!.id}`;
    const preview = await app.inject({ url: `${largeUrl}?preview=1`, headers: W(cookie) });
    expect(preview.statusCode).toBe(200);
    expect(preview.headers['content-type']).toBe('image/webp');
    expect(preview.rawPayload.length).toBeLessThan(1024);
    expect((await app.inject({ url: largeUrl, headers: W(cookie) })).statusCode).toBe(200);
    const hugeUrl = `${P}/images/${images[6]!.id}`;
    expect((await app.inject({ url: `${hugeUrl}?preview=1`, headers: W(cookie) })).statusCode).toBe(413);
    expect((await app.inject({ url: hugeUrl, headers: W(cookie) })).statusCode).toBe(200);
    // 多张图片同时请求时排队处理，不直接返回 503
    const burst = await Promise.all(Array.from({ length: 8 }, () => app.inject({ url: `${url}?preview=1`, headers: W(cookie) })));
    expect(burst.every((r) => r.statusCode === 200)).toBe(true);
    config.paths.imageRoots = [other];
    expect((await app.inject({ url: `${P}/images/${images[4]!.id}`, headers: W(cookie) })).rawPayload).toEqual(bytes);
    state.agents[0] = agent({ pane_id: 'w1:p1', cwd, agent_session: { ...session, value: 'sess-changed' } });
    expect((await app.inject({ url, headers: W(cookie) })).statusCode).toBe(404);
  });

  it('treats image paths in tool output as text unless the image can be opened', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'hw-image-output-'));
    const { app, cookie, config } = await setup([
      agent({ pane_id: 'w1:p1', agent_session: { agent: 'claude', kind: 'id' as const, value: 'sess-1' }, cwd }),
    ]);
    writeFileSync(join(cwd, 'real.png'), Buffer.from(pixelPng, 'base64'));
    const call = (id: string, output: string) => [
      JSON.stringify({ type: 'assistant', uuid: `a-${id}`, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'cat' } }] } }),
      JSON.stringify({ type: 'user', uuid: `u-${id}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: output }] } }),
    ];
    writeFileSync(join(config.paths.claudeProjects, '-repo-p', 'sess-1.jsonl'), [
      ...call('t1', '![说明图](docs/missing.png)\n![截图](./real.png)'),
      ...call('t2', `![示例](./missing.png)\n${join(tmpdir(), 'hw-no-such-file.png')}`),
      reply('![回复里的图](./missing.png)'),
    ].join('\n') + '\n');
    const labels = async (headers: Record<string, string>) => {
      const page = (await app.inject({ url: `${P}/chat`, headers: { ...W(cookie), ...headers } })).json();
      return page.items.map((item: { kind: string; images?: Array<{ label: string }> }) => [item.kind, item.images?.map((image) => image.label)]);
    };
    const want = [['tool', ['截图']], ['tool', undefined], ['assistant', ['回复里的图']]];
    expect(await labels({})).toEqual(want);
    expect(await labels({ 'x-herdr-compact': '1' })).toEqual(want);
  });

  it('discovers Codex output saved under the current session and inline tool images', async () => {
    const home = mkdtempSync(join(tmpdir(), 'hw-image-codex-'));
    const cwd = mkdtempSync(join(tmpdir(), 'hw-image-fixture-'));
    const id = '11111111-0000-4000-8000-000000000001';
    const { app, cookie, config } = await setup([agent({ pane_id: 'w1:p1', agent: 'codex', cwd, terminal_title_stripped: `p | ${id}` })]);
    config.paths.codexSessions = join(home, 'sessions');
    const today = new Date();
    const day = join(config.paths.codexSessions, String(today.getFullYear()), String(today.getMonth() + 1).padStart(2, '0'),
      String(today.getDate()).padStart(2, '0'));
    mkdirSync(day, { recursive: true });
    const output = join(home, 'generated_images', id);
    mkdirSync(output, { recursive: true });
    const file = join(output, 'fixture.png');
    writeFileSync(file, Buffer.from(pixelPng, 'base64'));
    const response = (payload: object) => ({ type: 'response_item', payload });
    const rollout = join(day, `rollout-fixture-${id}_0190cccc-dddd-7eee-8fff-000000000009.jsonl`);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(home, 'state_9.sqlite'));
    db.exec('CREATE TABLE threads (id, cwd, name, rollout_path, archived, thread_source, recency_at_ms)');
    db.prepare("INSERT INTO threads VALUES (?, ?, 'Task', ?, 0, 'user', 1)").run(id, cwd, rollout);
    db.close();
    writeFileSync(rollout, [
      { type: 'session_meta', payload: { id, cwd } },
      response({ type: 'image_generation_call', id: 'fixture-image-call', saved_path: file }),
      { type: 'event_msg', payload: { type: 'image_generation_end', call_id: 'fixture-image-call', saved_path: file, image: { result: pixelPng } } },
      response({ type: 'function_call', call_id: 'fixture-tool', name: 'screenshot', arguments: '{}' }),
      response({ type: 'function_call_output', call_id: 'fixture-tool', output: [{ type: 'input_image', image_url: `data:image/png;base64,${pixelPng}` }] }),
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
    const chat = await app.inject({ url: `${P}/chat`, headers: W(cookie) });
    const { items } = chat.json();
    expect(items).toMatchObject([
      { kind: 'assistant', images: [{ label: 'fixture.png' }] },
      { kind: 'tool', images: [{ label: '工具图片' }] },
    ]);
    expect(chat.body).not.toContain(pixelPng);
    for (const item of items) {
      const image = await app.inject({ url: `${P}/images/${item.images[0].id}`, headers: W(cookie) });
      expect(image.statusCode).toBe(200);
      expect(image.rawPayload.toString('base64')).toBe(pixelPng);
    }
  });

  it('opens the exact AGY conversation and rejects writes and pagination from the previous session', async () => {
    const first = '11111111-0000-4000-8000-000000000001';
    const second = '22222222-0000-4000-8000-000000000002';
    const pane = agent({ pane_id: 'w1:p1', agent: 'agy' });
    const { app, cookie, config, state } = await setup([pane]);
    agyLog(config.paths.agyBrain, first, agyReply(0, '第一份合成记录'));
    const secondImage = join(config.paths.agyBrain, second, 'fixture-screenshot.png');
    const secondPath = agyLog(config.paths.agyBrain, second, agyReply(0, `第二份合成记录\n![会话截图](${secondImage})`));
    writeFileSync(secondImage, Buffer.from(pixelPng, 'base64'));
    const chat = async (query = '') => (await app.inject({ url: `${P}/chat${query}`, headers: W(cookie) })).json();

    expect(await chat()).toMatchObject({ mode: 'terminal' });
    state.agents = [{ ...pane, agent_session: { agent: 'agy', kind: 'id', value: first } }];
    const old = await chat();
    expect(old).toMatchObject({ mode: 'chat', items: [{ kind: 'assistant', markdown: '第一份合成记录' }] });
    const list = await app.inject({ url: '/herdr/api/agents', headers: W(cookie) });
    expect(list.json().groups[0].agents[0]).toMatchObject({ chatMode: 'chat', preview: '第一份合成记录' });

    state.agents = [{ ...pane, agent_session: { agent: 'agy', kind: 'path', value: secondPath } }];
    const switched = await chat();
    expect(switched.items).toMatchObject([{ kind: 'assistant', images: [{ label: '会话截图' }] }]);
    const image = await app.inject({ url: `${P}/images/${switched.items[0].images[0].id}`, headers: W(cookie) });
    expect(image.rawPayload.toString('base64')).toBe(pixelPng);
    expect(await chat(`?before=${old.end}&transcriptId=${old.transcriptId}`)).toEqual({ error: 'transcript_changed' });
    const write = await app.inject({ method: 'POST', url: `${P}/prompt`, headers: { ...W(cookie), 'x-herdr-agent': old.agentId }, payload: { text: '合成请求' } });
    expect(write.json()).toEqual({ error: 'agent_changed' });
    expect(sent('agent.prompt')).toHaveLength(0);

    const link = '33333333-0000-4000-8000-000000000003';
    symlinkSync(join(config.paths.agyBrain, first), join(config.paths.agyBrain, link));
    state.agents = [{ ...pane, agent_session: { agent: 'agy', kind: 'id', value: link } }];
    expect(await chat()).toMatchObject({ mode: 'terminal' });
  });

  it('prompt sends agent.prompt', async () => {
    const { app, cookie, config } = await setup([agent({ pane_id: 'w1:p1' })]);
    const r = await app.inject({ method: 'POST', url: `${P}/prompt`, payload: { text: '继续' }, headers: await writeHeaders(app, cookie) });
    expect(r.json()).toEqual({ ok: true });
    expect(sent('agent.prompt')[0]!.params).toEqual({ target: 'w1:p1', text: '继续' });
    const record = audit(config.paths.stateDir).at(-1);
    expect(record).toMatchObject({ action: 'prompt', paneId: 'w1:p1', outcome: 'done' });
    expect(record).not.toHaveProperty('detail');
  });

  it('appends one attachment line per upload, in the phone language', async () => {
    const { app, cookie, config, uploads } = await setup([agent({ pane_id: 'w1:p1' })]);
    const save = (name: string) => uploads.save(Readable.from([Buffer.from('log line\n')]), { name, kind: 'file', size: 9, deviceId: 'cred-我的手机' });
    const [a, b] = [await save('build.log'), await save('test.log')];
    const path = async (id: string) => (await uploads.resolve(id, 'cred-我的手机'))!.path;
    const headers = await writeHeaders(app, cookie);
    const r = await app.inject({ method: 'POST', url: `${P}/prompt`, headers, payload: { text: '看一下这两个日志', attachments: [a.id, b.id], lang: 'zh' } });
    expect(r.json()).toEqual({ ok: true });
    expect(sent('agent.prompt')[0]!.params).toEqual({ target: 'w1:p1', text: `看一下这两个日志\n\n附件：${await path(a.id)}\n附件：${await path(b.id)}` });
    expect(audit(config.paths.stateDir).at(-1)).toMatchObject({ action: 'prompt', outcome: 'done', attachments: 2 });

    const only = await app.inject({ method: 'POST', url: `${P}/prompt`, headers, payload: { text: '', attachments: [a.id], lang: 'en' } });
    expect(only.json()).toEqual({ ok: true });
    expect(sent('agent.prompt')[1]!.params).toEqual({ target: 'w1:p1', text: `Attachment: ${await path(a.id)}` });
  });

  it('shows attachments in the user message and serves attached images only while the upload exists', async () => {
    const session = { agent: 'claude', kind: 'id' as const, value: 'sess-1' };
    const { app, cookie, config, uploads } = await setup([agent({ pane_id: 'w1:p1', agent_session: session })]);
    const dev = 'cred-我的手机';
    const png = Buffer.from(pixelPng, 'base64');
    const shot = await uploads.save(Readable.from([png]), { name: 'shot.png', kind: 'image', size: png.length, deviceId: dev });
    const log = await uploads.save(Readable.from([Buffer.from('x')]), { name: 'build.log', kind: 'file', size: 1, deviceId: dev });
    const shotPath = (await uploads.resolve(shot.id, dev))!.path;
    const logPath = (await uploads.resolve(log.id, dev))!.path;
    appendFileSync(join(config.paths.claudeProjects, '-repo-p', 'sess-1.jsonl'), prompt(`看一下\n\n附件：${shotPath}\nAttachment: ${logPath}`) + '\n');
    const page = (await app.inject({ url: `${P}/chat`, headers: W(cookie) })).json();
    const user = page.items.at(-1);
    expect(user).toMatchObject({ kind: 'user', text: '看一下', files: [{ name: 'build.log' }], images: [{ label: 'shot.png', attachment: true }] });
    expect(JSON.stringify(page)).not.toContain(config.paths.uploadDir);
    const image = (id: string) => app.inject({ url: `${P}/images/${id}`, headers: W(cookie) });
    expect((await image(user.images[0].id)).rawPayload.toString('base64')).toBe(pixelPng);
    const tampered = user.images[0].id.replace(/.$/, (c: string) => (c === '0' ? '1' : '0'));
    expect((await image(tampered)).statusCode).toBe(404);
    utimesSync(dirname(shotPath), 1, 1);
    const expired = await app.inject({ method: 'HEAD', url: P + '/images/' + user.images[0].id, headers: W(cookie) });
    expect(expired.statusCode).toBe(410);
    rmSync(dirname(shotPath), { recursive: true });
    expect((await image(user.images[0].id)).statusCode).toBe(410);
  });

  it('refuses attachments that are unknown, belong to another phone, too many, or sent with a command', async () => {
    const { app, cookie, uploads } = await setup([agent({ pane_id: 'w1:p1' })]);
    const save = (deviceId: string) => uploads.save(Readable.from([Buffer.from('x')]), { name: 'a.txt', kind: 'file', size: 1, deviceId });
    const mine = await save('cred-我的手机');
    const theirs = await save('cred-别人的手机');
    const headers = await writeHeaders(app, cookie);
    const post = (payload: object) => app.inject({ method: 'POST', url: `${P}/prompt`, headers, payload });
    const cases: Array<[object, number, string]> = [
      [{ text: '看', attachments: [theirs.id] }, 410, 'attachment_expired'],
      [{ text: '看', attachments: [`${'0'.repeat(24)}.${'0'.repeat(32)}`] }, 410, 'attachment_expired'],
      [{ text: '看', attachments: [mine.id, mine.id, mine.id, mine.id, mine.id] }, 400, 'bad_request'],
      [{ text: '看', attachments: 'nope' }, 400, 'bad_request'],
      [{ text: '/model', attachments: [mine.id] }, 400, 'bad_request'],
      [{ text: '', attachments: [] }, 400, 'bad_request'],
    ];
    for (const [payload, status, error] of cases) {
      const r = await post(payload);
      expect([r.statusCode, r.json().error]).toEqual([status, error]);
    }
    expect(sent('agent.prompt')).toHaveLength(0);
  });

  it('reaches the Codex model picker from Hooks without submitting Enter in either Hooks view', async () => {
    const views = [
      'PreToolUse hooks\nTurn hooks on or off. Your changes are saved automatically.\nesc back',
      'Hooks\nLifecycle hooks from config and enabled plugins.\n› PreToolUse\nenter details · esc close',
      '────────\n› Ask Codex to do anything\n────────\n  fixture medium · /repo/p',
      'Select Model and Effort\n› 1. Fixture A\nenter select · esc back',
    ];
    let view = 0;
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent: 'codex' })], {
      'pane.read': () => ({ read: { text: views[view], revision: view, truncated: false } }),
      'agent.send_keys': () => { view++; return { type: 'agent_send_keys' }; },
      'agent.prompt': () => { view++; return { type: 'agent_prompt' }; },
    });
    const headers = await writeHeaders(app, cookie);
    const sendModel = () => app.inject({ method: 'POST', url: `${P}/prompt`, payload: { text: '/model' }, headers });
    expect((await sendModel()).statusCode).toBe(200);
    expect((await sendModel()).statusCode).toBe(200);
    expect(sent('agent.send_keys').map((call) => call.params.keys)).toEqual([['esc'], ['esc']]);
    expect(sent('agent.prompt').map((call) => call.params.text)).toEqual(['/model']);
  });

  it.each([
    'Confirm this action\n› 1. Yes\nesc cancel',
    '────────\n› Existing draft\n────────\nfixture medium',
  ])('leaves Codex input alone when the empty prompt is unavailable', async (text) => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent: 'codex' })], {
      'pane.read': () => ({ read: { text, revision: 1, truncated: false } }),
    });
    const r = await app.inject({ method: 'POST', url: `${P}/prompt`, payload: { text: '/model' }, headers: await writeHeaders(app, cookie) });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: 'agent_command_needs_input' });
    expect(sent('agent.prompt')).toHaveLength(0);
    expect(sent('agent.send_keys')).toHaveLength(0);
  });

  it('accepts the follow-up placeholder as an empty Codex input', async () => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent: 'codex' })], {
      'pane.read': () => ({ read: { text: '────────\n› Ask a follow-up question\n────────\n  fixture medium · /repo/p', revision: 1, truncated: false } }),
    });
    const r = await app.inject({ method: 'POST', url: `${P}/prompt`, payload: { text: '/status' }, headers: await writeHeaders(app, cookie) });
    expect(r.statusCode).toBe(200);
    expect(sent('agent.prompt').map((call) => call.params.text)).toEqual(['/status']);
  });

  it('waits for a slow Codex redraw after leaving Hooks before giving up', async () => {
    const hooks = 'PreToolUse hooks\nTurn hooks on or off. Your changes are saved automatically.\nesc back';
    const composer = '────────\n› Ask Codex to do anything\n────────\n  fixture medium · /repo/p';
    let readsAfterEsc = -1;
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent: 'codex' })], {
      'pane.read': () => {
        if (readsAfterEsc >= 0) readsAfterEsc++;
        return { read: { text: readsAfterEsc >= 8 ? composer : hooks, revision: 1, truncated: false } };
      },
      'agent.send_keys': () => { readsAfterEsc = 0; return { type: 'agent_send_keys' }; },
    });
    const r = await app.inject({ method: 'POST', url: `${P}/prompt`, payload: { text: '/model' }, headers: await writeHeaders(app, cookie) });
    expect(r.statusCode).toBe(200);
    expect(sent('agent.send_keys').map((call) => call.params.keys)).toEqual([['esc']]);
    expect(sent('agent.prompt').map((call) => call.params.text)).toEqual(['/model']);
  });

  it('audits a /model request that found the picker already open as skipped', async () => {
    const { app, cookie, config } = await setup([agent({ pane_id: 'w1:p1', agent: 'codex' })], {
      'pane.read': () => ({ read: { text: 'Select Model and Effort\n› 1. Fixture A\nenter select · esc back', revision: 1, truncated: false } }),
    });
    const r = await app.inject({ method: 'POST', url: `${P}/prompt`, payload: { text: '/model' }, headers: await writeHeaders(app, cookie) });
    expect(r.statusCode).toBe(200);
    expect(sent('agent.prompt')).toHaveLength(0);
    expect(audit(config.paths.stateDir).at(-1)).toMatchObject({ action: 'prompt', paneId: 'w1:p1', outcome: 'skipped' });
  });

  it('reuses one receipt for concurrent retries and rejects a changed request', async () => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    const headers = { ...await writeHeaders(app, cookie), 'x-herdr-operation': 'aabbccdd-10aa-40bb-8c00-aabbccddeeff' };
    const send = (text: string) => app.inject({ method: 'POST', url: `${P}/prompt`, payload: { text }, headers });
    const [first, retry] = await Promise.all([send('合成消息'), send('合成消息')]);
    expect(first.statusCode).toBe(200);
    expect(retry.statusCode).toBe(200);
    expect(sent('agent.prompt')).toHaveLength(1);
    expect((await send('不同的合成消息')).json()).toEqual({ error: 'operation_id_reused' });
    expect(sent('agent.prompt')).toHaveLength(1);
  });

  it('releases the receipt on pre-input failure and retains it once /model has sent Esc', async () => {
    let ready = false;
    const pre = await setup([agent({ pane_id: 'w1:p1' })], {
      'agent.prompt': () => ready ? { type: 'agent_prompt' } : { error: { code: 'agent_not_ready', message: 'busy' } },
    });
    const preHeaders = { ...await writeHeaders(pre.app, pre.cookie), 'x-herdr-operation': '11111111-10aa-40bb-8c00-aabbccddeeff' };
    expect((await pre.app.inject({ method: 'POST', url: `${P}/prompt`, payload: { text: '合成消息' }, headers: preHeaders })).statusCode).toBe(409);
    ready = true;
    expect((await pre.app.inject({ method: 'POST', url: `${P}/prompt`, payload: { text: '合成消息' }, headers: preHeaders })).statusCode).toBe(200);
    await pre.app.close();
    await fake!.close();

    const hooks = 'Hooks\nLifecycle hooks from config and enabled plugins.\n› PreToolUse\nenter details · esc close';
    let escSent = false;
    const mid = await setup([agent({ pane_id: 'w1:p1', agent: 'codex' })], {
      'pane.read': () => {
        if (escSent) return { error: { code: 'pane_not_found', message: 'gone' } };
        return { read: { text: hooks, revision: 1, truncated: false } };
      },
      'agent.send_keys': () => { escSent = true; return { type: 'agent_send_keys' }; },
    });
    const midHeaders = { ...await writeHeaders(mid.app, mid.cookie), 'x-herdr-operation': '22222222-10aa-40bb-8c00-aabbccddeeff' };
    const firstTry = await mid.app.inject({ method: 'POST', url: `${P}/prompt`, payload: { text: '/model' }, headers: midHeaders });
    expect(firstTry.statusCode).toBe(409);
    expect(firstTry.json()).toEqual({ error: 'not_agent_pane' });
    expect(audit(mid.config.paths.stateDir).at(-1)).toMatchObject({ action: 'prompt', paneId: 'w1:p1', outcome: 'partial' });
    escSent = false;
    const secondTry = await mid.app.inject({ method: 'POST', url: `${P}/prompt`, payload: { text: '/model' }, headers: midHeaders });
    expect(secondTry.statusCode).toBe(409);
    expect(secondTry.json()).toEqual({ error: 'not_agent_pane' });
    expect(sent('agent.send_keys')).toHaveLength(1);
    expect(sent('agent.prompt')).toHaveLength(0);
  });

  it('reports a successful write even when the audit log is unavailable', async () => {
    const { app, cookie, config } = await setup([agent({ pane_id: 'w1:p1' })]);
    mkdirSync(join(config.paths.stateDir, 'audit.log'), { recursive: true });
    const response = await app.inject({
      method: 'POST', url: `${P}/prompt`, payload: { text: '合成消息' }, headers: await writeHeaders(app, cookie),
    });
    expect(response.json()).toEqual({ ok: true });
    expect(sent('agent.prompt')).toHaveLength(1);
  });

  it('preserves an unknown outcome when a write reaches Herdr but its reply times out', async () => {
    let finish!: () => void;
    const response = new Promise<{ type: string }>((resolve) => { finish = () => resolve({ type: 'agent_prompt' }); });
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1' })], { 'agent.prompt': () => response }, 500);
    const headers = { ...await writeHeaders(app, cookie), 'x-herdr-operation': 'aabbccdd-10aa-40bb-8c00-aabbccddeeff' };
    try {
      const send = () => app.inject({ method: 'POST', url: `${P}/prompt`, payload: { text: '合成消息' }, headers });
      expect((await send()).json()).toEqual({ error: 'agent_outcome_unknown' });
      expect((await send()).json()).toEqual({ error: 'agent_outcome_unknown' });
      expect(sent('agent.prompt')).toHaveLength(1);
    } finally {
      finish();
    }
  });

  it('audits an unconfirmed follow-up after Esc as unknown', async () => {
    let finish!: () => void;
    const response = new Promise<{ type: string }>((resolve) => { finish = () => resolve({ type: 'agent_prompt' }); });
    const { app, cookie, config } = await setup([agent({ pane_id: 'w1:p1' })], { 'agent.prompt': () => response }, 500);
    try {
      const r = await app.inject({ method: 'POST', url: `${P}/reject`, payload: { text: '换个做法' }, headers: await writeHeaders(app, cookie) });
      expect(r.json()).toEqual({ error: 'agent_reject_followup_unknown' });
      expect(audit(config.paths.stateDir).at(-1)).toMatchObject({ action: 'reject', paneId: 'w1:p1', outcome: 'unknown' });
    } finally {
      finish();
    }
  });

  it.each(['keys', 'reject'])('checks that the pane belongs to an agent before reading its dialog (%s)', async (route) => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    const r = await app.inject({
      method: 'POST', url: `/herdr/api/agents/w1%3Ap9/${route}`, headers: W(cookie),
      payload: route === 'keys' ? { keys: ['1'], dialog: { title: 'x', detail: 'y' } } : { text: 'x', dialog: { title: 'x', detail: 'y' } },
    });
    expect(r.json()).toEqual({ error: 'not_agent_pane' });
    expect(sent('pane.read')).toHaveLength(0);
  });

  it('rejects non-agent pane', async () => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    const r = await app.inject({ method: 'POST', url: '/herdr/api/agents/w1%3Ap9/text', payload: { text: 'ls' }, headers: W(cookie) });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: 'not_agent_pane' });
    expect(sent('pane.send_text')).toHaveLength(0);
  });

  it('re-checks occupancy at write time', async () => {
    const { app, cookie, state } = await setup([agent({ pane_id: 'w1:p1' })]);
    const headers = await writeHeaders(app, cookie);
    state.agents = [];
    const r = await app.inject({ method: 'POST', url: `${P}/text`, payload: { text: '合成输入' }, headers });
    expect(r.statusCode).toBe(409);
    expect(sent('pane.send_text')).toHaveLength(0);
  });

  it('requires confirmation of the same agent instance for every write', async () => {
    const { app, cookie, state } = await setup([agent({ pane_id: 'w1:p1' })]);
    const headers = await writeHeaders(app, cookie);
    state.pid++;
    for (const [path, payload] of [
      ['prompt', { text: '继续' }], ['text', { text: '确认' }], ['keys', { keys: ['Esc'] }], ['reject', { text: '换一种做法' }],
    ] as const) {
      const r = await app.inject({ method: 'POST', url: `${P}/${path}`, payload, headers });
      expect(r.statusCode).toBe(409);
      expect(r.json()).toEqual({ error: 'agent_changed' });
    }
    const unbound = await app.inject({ method: 'POST', url: `${P}/keys`, payload: { keys: ['Esc'] }, headers: W(cookie) });
    expect(unbound.json()).toEqual({ error: 'agent_changed' });
    for (const method of ['agent.prompt', 'pane.send_text', 'agent.send_keys']) expect(sent(method)).toHaveLength(0);
  });

  it('bad key', async () => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    const bad = await app.inject({ method: 'POST', url: `${P}/keys`, payload: { keys: ['F12'] }, headers: W(cookie) });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: 'bad_key' });
    const ok = await app.inject({ method: 'POST', url: `${P}/keys`, payload: { keys: ['ShiftTab', '1', 'Backspace'] }, headers: await writeHeaders(app, cookie) });
    expect(ok.json()).toEqual({ ok: true });
    expect(sent('agent.send_keys')[0]!.params).toEqual({ target: 'w1:p1', keys: ['shift+tab', '1', 'backspace'] });
  });

  it('blocked prompt', async () => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1' })], {
      'agent.prompt': () => ({ error: { code: 'agent_blocked', message: 'blocked' } }),
    });
    const r = await app.inject({ method: 'POST', url: `${P}/prompt`, payload: { text: 'x' }, headers: await writeHeaders(app, cookie) });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: 'agent_blocked' });
  });

  it('reject sequence', async () => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'blocked' })]);
    const r = await app.inject({ method: 'POST', url: `${P}/reject`, payload: { text: '换成 git clean' }, headers: await writeHeaders(app, cookie) });
    expect(r.json()).toEqual({ ok: true });
    const seq = fake!.calls.map((c) => c.method).filter((m) => m.startsWith('agent.') && m !== 'agent.list');
    expect(seq).toEqual(['agent.send_keys', 'agent.wait', 'agent.prompt']);
    expect(sent('agent.send_keys')[0]!.params.keys).toEqual(['esc']);
    expect(sent('agent.wait')[0]!.params).toEqual({ target: 'w1:p1', until: ['idle', 'done'], timeout_ms: 10000 });
  });

  it('reject timeout', async () => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'blocked' })], {
      'agent.wait': () => ({ error: { code: 'timeout', message: 'timed out' } }),
    });
    const r = await app.inject({ method: 'POST', url: `${P}/reject`, payload: { text: 'x' }, headers: await writeHeaders(app, cookie) });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: 'agent_reject_partial' });
    expect(sent('agent.prompt')).toHaveLength(0);
  });

  it('revalidates the target when the agent finishes waiting', async () => {
    let replace = () => {};
    const { app, cookie, state } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'blocked' })], {
      'agent.wait': () => { replace(); return { type: 'agent_wait', agent_status: 'idle' }; },
    });
    replace = () => { state.pid++; };
    const r = await app.inject({ method: 'POST', url: `${P}/reject`, payload: { text: '请继续' }, headers: await writeHeaders(app, cookie) });
    expect(r.json()).toEqual({ error: 'agent_reject_partial' });
    expect(sent('agent.prompt')).toHaveLength(0);
  });

  it('defers large tool results only for compact clients and verifies session, pane, signature and content', async () => {
    const session = { agent: 'claude', kind: 'id' as const, value: 'sess-1' };
    const { app, cookie, config, state } = await setup(['w1:p1', 'w1:p2'].map((pane_id) => agent({ pane_id, agent_session: session })));
    const file = join(config.paths.claudeProjects, '-repo-p', 'sess-1.jsonl');
    const output = 'large output '.repeat(400);
    const lines = [prompt('test'), toolUse('a', 'echo hi'), toolResult('a', 'hi'), toolUse('b', 'npm test'), toolResult('b', output)];
    writeFileSync(file, lines.join('\n') + '\n');
    const full = (await app.inject({ url: P + '/chat', headers: W(cookie) })).json();
    const compact = (await app.inject({ url: P + '/chat', headers: { ...W(cookie), 'x-herdr-compact': '1' } })).json();
    expect(compact.items[1]).toEqual(full.items[1]);
    expect(compact.items[2]).toMatchObject({ id: 'b', status: 'ok', input: '', output: null, detailToken: expect.any(String) });
    expect(JSON.stringify(compact)).not.toContain('large output');
    expect(full.items[2].output).toBe(output);
    const token = compact.items[2].detailToken;
    const get = (key: string, base = P) => app.inject({ url: base + '/tool', headers: { ...W(cookie), 'x-herdr-tool': key } });
    expect((await app.inject({ url: P + '/tool', headers: { ...ORIGIN, 'x-herdr-tool': token } })).statusCode).toBe(401);
    expect((await get(token, '/herdr/api/agents/w1%3Ap2')).statusCode).toBe(409);
    expect((await get(token.replace(/.$/, (x: string) => x === '0' ? '1' : '0'))).statusCode).toBe(409);
    appendFileSync(file, reply('more') + '\n');
    const details = await get(token);
    expect(details.headers['cache-control']).toBe('no-store');
    expect(details.json()).toEqual({ input: full.items[2].input, output });
    writeFileSync(file, lines.join('\n').replace('large output', 'other output') + '\n');
    expect((await get(token)).statusCode).toBe(409);
    const other = join(dirname(file), 'sess-2.jsonl');
    writeFileSync(other, lines.join('\n') + '\n');
    state.agents[0]!.agent_session = { ...session, value: 'sess-2' };
    expect((await get(token)).statusCode).toBe(409);
  });

  it('sends the start of a long message to compact clients and the rest on request', async () => {
    const session = { agent: 'claude', kind: 'id' as const, value: 'sess-1' };
    const { app, cookie, config } = await setup(['w1:p1', 'w1:p2'].map((pane_id) => agent({ pane_id, agent_session: session })));
    const file = join(config.paths.claudeProjects, '-repo-p', 'sess-1.jsonl');
    const long = Array.from({ length: 600 }, (_, i) => `合成日志 ${i}`).join('\n');
    writeFileSync(file, [prompt(long), reply('好')].join('\n') + '\n');
    const compact = (await app.inject({ url: P + '/chat', headers: { ...W(cookie), 'x-herdr-compact': '1' } })).json();
    const msg = compact.items[0];
    expect(msg).toMatchObject({ kind: 'user', textToken: expect.any(String) });
    expect(long.startsWith(msg.text) && msg.text.length < long.length).toBe(true);
    // 不要求精简页面的客户端照旧拿到整条消息
    const whole = (await app.inject({ url: P + '/chat', headers: W(cookie) })).json();
    expect(whole.items[0]).toMatchObject({ kind: 'user', text: long });
    expect(whole.items[0]).not.toHaveProperty('textToken');

    const get = (key: string, base = P) => app.inject({ url: base + '/message', headers: { ...W(cookie), 'x-herdr-message': key } });
    expect((await app.inject({ url: P + '/message', headers: { ...ORIGIN, 'x-herdr-message': msg.textToken } })).statusCode).toBe(401);
    expect((await get(msg.textToken, '/herdr/api/agents/w1%3Ap2')).statusCode).toBe(409);
    expect((await get('x'.repeat(300))).statusCode).toBe(400);
    expect((await app.inject({ url: P + '/message', headers: W(cookie) })).statusCode).toBe(400);
    const full = await get(msg.textToken);
    expect(full.headers['cache-control']).toBe('no-store');
    expect(full.json()).toEqual({ text: long });
    writeFileSync(file, [prompt(long.replace('合成日志 1\n', '改过的日志\n')), reply('好')].join('\n') + '\n');
    const stale = await get(msg.textToken);
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({ error: 'transcript_changed' });
  });

  it('chat page and terminal-only', async () => {
    const { app, cookie } = await setup([
      agent({ pane_id: 'w1:p1', agent_session: { agent: 'claude', kind: 'id', value: 'sess-1' } }),
      agent({ pane_id: 'w1:p2', agent: 'codex' }),
      agent({ pane_id: 'w1:p3', agent: 'codex' }),
    ]);
    const chat = await app.inject({ url: `${P}/chat`, headers: W(cookie) });
    expect(chat.json()).toMatchObject({ mode: 'chat', before: null });
    expect(chat.json().items.map((i: { kind: string }) => i.kind)).toEqual(['user', 'assistant']);
    const term = await app.inject({ url: '/herdr/api/agents/w1%3Ap2/chat', headers: W(cookie) });
    expect(term.json()).toMatchObject({ mode: 'terminal', reason: NO_ID, agentId: expect.any(String) });
    const bad = await app.inject({ url: `${P}/chat?before=abc`, headers: W(cookie) });
    expect(bad.statusCode).toBe(400);
    const older = await app.inject({ url: `${P}/chat?before=${chat.json().end}&transcriptId=${chat.json().transcriptId}`, headers: W(cookie) });
    expect(older.statusCode).toBe(200);
    const stale = await app.inject({ url: `${P}/chat?before=1&transcriptId=${'a'.repeat(64)}`, headers: W(cookie) });
    expect(stale.json()).toEqual({ error: 'transcript_changed' });
  });

  it('lists this turn\'s changes from the transcript, and nothing for a pane without one', async () => {
    const { app, cookie, config } = await setup([
      agent({ pane_id: 'w1:p1', agent_session: { agent: 'claude', kind: 'id', value: 'sess-1' } }),
      agent({ pane_id: 'w1:p2', agent: 'codex' }),
    ]);
    writeFileSync(join(config.paths.claudeProjects, '-repo-p', 'sess-1.jsonl'),
      [prompt('改一下'), reply('先改配置。'), ...edit('e1', '/repo/p/src/app.ts', [' a', '-b', '+B']), ...edit('e2', '/etc/hosts', ['+x'])].join('\n') + '\n');
    const r = await app.inject({ url: `${P}/changes`, headers: W(cookie) });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      mode: 'changes', complete: true, files: 2, added: 2, removed: 1, checks: [],
      groups: [{ why: '先改配置。', edits: [{ path: '/repo/p/src/app.ts', risks: [] }, { path: '/etc/hosts', risks: ['outside'] }] }],
    });
    expect((await app.inject({ url: '/herdr/api/agents/w1%3Ap2/changes', headers: W(cookie) })).json()).toEqual({ mode: 'unsupported' });
    const missing = await app.inject({ url: '/herdr/api/agents/w9%3Ap9/changes', headers: W(cookie) });
    expect(missing.statusCode).toBe((await app.inject({ url: '/herdr/api/agents/w9%3Ap9/chat', headers: W(cookie) })).statusCode);
    expect((await app.inject({ url: `${P}/changes`, headers: ORIGIN })).statusCode).toBe(401);
  });

  it('shows what is uncommitted in the folder the agent works in, and nowhere else', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'hw-repo-')));
    execFileSync('git', ['init', '-q', '-b', 'main', root]);
    writeFileSync(join(root, 'new.txt'), 'hello\n');
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', cwd: root }), agent({ pane_id: 'w1:p2', cwd: '/nonexistent/fixture' })]);
    const r = await app.inject({ url: `${P}/uncommitted?cwd=/etc`, headers: W(cookie) });
    expect(r.json()).toMatchObject({ mode: 'uncommitted', root, branch: 'main', files: 1, added: 1, edits: [{ path: join(root, 'new.txt'), op: 'add' }] });
    expect((await app.inject({ url: '/herdr/api/agents/w1%3Ap2/uncommitted', headers: W(cookie) })).json()).toEqual({ mode: 'none' });
    expect((await app.inject({ url: '/herdr/api/agents/w9%3Ap9/uncommitted', headers: W(cookie) })).statusCode).toBe(409);
    expect((await app.inject({ url: `${P}/uncommitted`, headers: ORIGIN })).statusCode).toBe(401);
  });

  it('lists Antigravity edits from its complete log, and nothing when there is none', async () => {
    const id = '11111111-2222-4333-8444-555555555555';
    const { app, cookie, config } = await setup([agent({ pane_id: 'w1:p1', agent: 'agy', agent_session: { agent: 'agy', kind: 'id', value: id } })]);
    const path = agyLog(config.paths.agyBrain, id, agyReply(0, '合成回复'));
    expect((await app.inject({ url: `${P}/changes`, headers: W(cookie) })).json()).toEqual({ mode: 'unsupported' });
    writeFileSync(join(path, '..', 'transcript_full.jsonl'), [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '改一下' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '新建文件。', tool_calls: [{ name: 'write_file', args: { Path: '/repo/p/a.ts', Content: 'x\n' } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created file.' },
    ].map((r) => `${JSON.stringify(r)}\n`).join(''));
    expect((await app.inject({ url: `${P}/changes`, headers: W(cookie) })).json()).toMatchObject({
      mode: 'changes', complete: true, files: 1, groups: [{ why: '新建文件。', edits: [{ path: '/repo/p/a.ts', op: 'add', added: 1 }] }],
    });
  });

  it('returns a readable chat page when a single record exceeds the response budget', async () => {
    const { app, cookie, config } = await setup([
      agent({ pane_id: 'w1:p1', agent_session: { agent: 'claude', kind: 'id', value: 'sess-1' } }),
    ]);
    const path = join(config.paths.claudeProjects, '-repo-p', 'sess-1.jsonl');
    writeFileSync(path, [prompt('合成问题'), reply('合成回复 ' + '字'.repeat(260_000))].join('\n') + '\n');
    const response = await app.inject({ url: `${P}/chat`, headers: W(cookie) });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      mode: 'chat', limited: true, items: [{ kind: 'user', text: '合成问题' }, { markdown: expect.stringContaining('合成回复') }],
    });
    expect(Buffer.byteLength(response.body)).toBeLessThan(512 * 1024);
  });

  it('identifies each Codex pane by the thread ID in its own title and ignores the hook report', async () => {
    const first = agent({ pane_id: 'w1:p1', agent: 'codex', terminal_title_stripped: titled('First task', 1),
      agent_session: { agent: 'codex', kind: 'id', value: CODEX_ID(2) } });
    const second = agent({ pane_id: 'w1:p2', agent: 'codex', terminal_title_stripped: `⠋ ${titled('Second task', 2)}` });
    const { app, cookie, config } = await setup([first, second]);
    const codex = await codexThreads(config, [{ id: CODEX_ID(1), reply: '第一个合成回复' }, { id: CODEX_ID(2), reply: '第二个合成回复' }]);
    try {
      const chat = async (url: string) => (await app.inject({ url: url + '/chat', headers: W(cookie) })).json();
      const page = await chat(P);
      expect(page.items.at(-1).markdown).toBe('第一个合成回复');
      expect((await chat('/herdr/api/agents/w1%3Ap2')).items.at(-1).markdown).toBe('第二个合成回复');
      const list = await app.inject({ url: '/herdr/api/agents', headers: W(cookie) });
      expect(list.body).not.toContain(CODEX_ID(1).slice(0, 23));
      expect(list.json().groups[0].agents.map((a: { title: string }) => a.title).sort()).toEqual(['First task | p', '⠋ Second task | p']);
      first.terminal_title_stripped = titled('', 3);
      expect(await chat(P)).toMatchObject({ mode: 'terminal', reason: NO_CONVERSATION, agentId: expect.stringMatching(/^[a-f0-9]{64}$/) });
      codex.add({ id: CODEX_ID(3), reply: '新对话的合成回复' });
      await new Promise((r) => setTimeout(r, 1550));
      const changed = await chat(P);
      expect(changed.items.at(-1).markdown).toBe('新对话的合成回复');
      expect(changed.agentId).not.toBe(page.agentId);
      expect(changed.transcriptId).not.toBe(page.transcriptId);
    } finally {
      codex.db.close();
    }
  });

  it('follows the active side chat, isolates writes, and never serves automatic review history', async () => {
    const raw = agent({ pane_id: 'w1:p1', agent: 'codex', terminal_title_stripped: titled('Main', 1) });
    const { app, cookie, config, agentsSvc } = await setup([raw]);
    const codex = await codexThreads(config, [
      { id: CODEX_ID(1), reply: 'main reply' },
      { id: CODEX_ID(2), reply: 'side reply', source: 'tui_side_chat', parent: CODEX_ID(1) },
      { id: CODEX_ID(3), reply: 'internal review', source: 'guardian_review' },
    ]);
    const chat = async () => (await app.inject({ url: P + '/chat', headers: W(cookie) })).json();
    const list = async () => (await app.inject({ url: '/herdr/api/agents', headers: W(cookie) })).json().groups[0].agents;
    const post = (agentId: string, action: string, payload: object) =>
      app.inject({ url: P + '/' + action, method: 'POST', headers: { ...W(cookie), 'x-herdr-agent': agentId }, payload });
    try {
      const main = await chat();
      raw.terminal_title_stripped = titled('Side', 2);
      expect(await list()).toMatchObject([{ chatMode: 'chat', codexThread: 'side' }]);
      const side = await chat();
      expect(side).toMatchObject({ mode: 'chat', codexThread: 'side', items: [{ markdown: 'side reply' }] });
      expect(side.agentId).not.toBe(main.agentId);
      expect(JSON.stringify(side)).not.toContain(CODEX_ID(2));
      expect((await agentsSvc.liveTranscripts()).running.size).toBe(2);
      expect((await post(main.agentId, 'prompt', { text: 'old' })).statusCode).toBe(409);
      expect((await post(side.agentId, 'prompt', { text: 'new' })).statusCode).toBe(200);
      raw.terminal_title_stripped = titled('internal review', 3);
      const before = sent('pane.read').length;
      const cards = await list();
      expect(cards).toMatchObject([{ codexThread: 'review', preview: '' }]);
      expect(JSON.stringify(cards)).not.toContain('internal review');
      expect(await chat()).toEqual({ mode: 'terminal', reason: 'codexReview', agentId: null });
      expect((await app.inject({ url: P + '/screen', headers: W(cookie) })).statusCode).toBe(409);
      expect(sent('pane.read')).toHaveLength(before);
      expect((await post(side.agentId, 'prompt', { text: 'wrong' })).statusCode).toBe(409);
      raw.agent_status = 'blocked';
      const review = await chat();
      expect(review.agentId).toBeTruthy();
      expect((await post(review.agentId, 'prompt', { text: 'wrong' })).statusCode).toBe(409);
      expect((await post(review.agentId, 'keys', { keys: ['Enter'] })).statusCode).toBe(409);
      const screen = await app.inject({ url: P + '/screen?view=visible', headers: W(cookie) });
      expect((await post(review.agentId, 'dialog-input', { key: 'Down', frameId: screen.json().frameId })).statusCode).toBe(200);
      expect(sent('agent.prompt').map((call) => call.params.text)).toEqual(['new']);
    } finally {
      codex.db.close();
    }
  });

  it('opens and navigates pinned async questions during a running Codex turn without sending a normal prompt', async () => {
    const queue = '• Queued follow-up inputs\n\n';
    const pending = queue + '? 2 questions\nshift+← to answer\n› Ask Codex to do anything';
    const active = queue + '1 of 2\nExample?\n\n› 1. A\n  2. B\n  3. Other\n\nenter submit   ^] skip   shift+→ main prompt   shift+← next question';
    const other = active.replace('› 1.', '1.').replace('3. Other', '› 3. Other');
    const pane = agent({ pane_id: 'w1:p1', agent: 'codex', agent_status: 'working', terminal_title_stripped: titled('Example', 1) });
    let text = pending;
    const { app, cookie, config } = await setup([pane], {
      'pane.read': () => ({ read: { text: '• Working (4s)\n' + text, revision: 3 } }),
      'agent.send_keys': ({ keys }) => {
        if (keys[0] === '3') text = other;
        return { type: 'agent_send_keys' };
      },
      'pane.send_text': ({ text: typed }) => { text = other.replace('Other', typed); return { type: 'pane_send_text' }; },
    });
    const codex = await codexThreads(config, [{ id: CODEX_ID(1), reply: 'fixture' }]);
    try {
      const headers = await writeHeaders(app, cookie);
      const question = async () => (await app.inject({ url: P + '/screen', headers: { ...headers, 'x-herdr-compact': '1' } })).json().question;
      const submit = (id: string, action: string, extra: object = {}) =>
        app.inject({ method: 'POST', url: P + '/question', headers, payload: { id, action, ...extra } });
      const closed = await question();
      expect(closed).toMatchObject({ current: 0, total: 2 });
      expect((await submit(closed.id, 'choose', { key: '1' })).statusCode).toBe(400);
      expect((await submit(closed.id, 'open')).statusCode).toBe(200);
      text = active;
      expect((await submit(closed.id, 'open')).json().error).toBe('dialog_changed');
      const q = await question();
      expect((await submit(q.id, 'next')).statusCode).toBe(200);
      expect((await submit(q.id, 'previous')).statusCode).toBe(200);
      expect((await submit(q.id, 'choose', { key: 'ctrl+c' })).statusCode).toBe(400);
      expect((await submit(q.id, 'choose', { key: '2' })).statusCode).toBe(200);
      expect((await submit(q.id, 'answer', { text: 'bad\ninput' })).statusCode).toBe(400);
      text = active.replace('Example?', 'Changed?');
      expect((await submit(q.id, 'choose', { key: '2' })).json().error).toBe('dialog_changed');
      text = active;
      expect((await submit(q.id, 'answer', { text: 'Custom' })).statusCode).toBe(200);
      expect(sent('agent.send_keys').map((c) => c.params.keys)).toEqual([
        ['shift+left'], ['shift+left'], ['shift+right'], ['2'], ['3'], ['enter'],
      ]);
      expect(sent('pane.send_text').map((c) => c.params.text)).toEqual(['Custom']);
      expect(sent('agent.prompt')).toHaveLength(0);
      text = '› Ask Codex to do anything';
      expect((await submit(q.id, 'skip')).statusCode).toBe(409);
    } finally { codex.db.close(); }
  });

  it('only offers a recovery shortcut for a blocked empty Codex prompt and checks the result before answering', async () => {
    const pane = agent({ pane_id: 'w1:p1', agent: 'codex', agent_status: 'blocked', terminal_title_stripped: titled('Example', 1) });
    const empty = '› Ask Codex to do anything │›\nFixture · Working · Main │ Fixture\n[default] │ Ready\n← for agents · ? for shortcuts · ^/ for side │';
    const active = '• Queued follow-up inputs\n\nSelect a theme\n\n› 1. Light\n  2. Dark\n  3. Other\n\nenter submit   ^] skip   shift+→ main prompt';
    let text = empty;
    const { app, cookie, config } = await setup([pane], {
      'pane.read': () => ({ read: { text, revision: 3 } }),
      'agent.send_keys': () => { text = active; return { type: 'agent_send_keys' }; },
    });
    const codex = await codexThreads(config, [{ id: CODEX_ID(1), reply: 'fixture' }]);
    try {
      const headers = await writeHeaders(app, cookie);
      const read = async (query = '') => (await app.inject({ url: P + '/screen' + query, headers: { ...headers, 'x-herdr-compact': '1' } })).json();
      const id = (await read()).questionShortcut;
      expect(id).toEqual(expect.any(String));
      const submit = (action: string) => app.inject({ method: 'POST', url: P + '/question', headers, payload: { id, action, key: '1' } });
      expect((await submit('choose')).statusCode).toBe(409);
      pane.agent_status = 'working';
      expect((await submit('open')).statusCode).toBe(409);
      pane.agent_status = 'blocked';
      text = empty.replace('Ask Codex to do anything', 'draft');
      expect((await submit('open')).statusCode).toBe(409);
      expect(sent('agent.send_keys')).toHaveLength(0);
      text = empty;
      expect((await submit('open')).statusCode).toBe(200);
      const snap = await read('?view=visible');
      expect(snap).toMatchObject({ dialog: null, question: { current: 1, title: 'Select a theme' } });
      expect(snap.frameId).toBeUndefined();
      expect((await submit('open')).statusCode).toBe(409);
      expect(sent('agent.send_keys').map((c) => c.params.keys)).toEqual([['shift+left']]);
    } finally { codex.db.close(); }
  });

  it('requires an unchanged visible prompt and one explicit action for inline controls', async () => {
    let text = 'Pick one\n› Fast\n  Slow';
    const raw = agent({ pane_id: 'w1:p1', agent_status: 'blocked' });
    const { app, cookie } = await setup([raw], { 'pane.read': () => ({ read: { text, revision: 2 } }) });
    const headers = await writeHeaders(app, cookie);
    const frame = async () => (await app.inject({ url: P + '/screen?view=visible', headers })).json().frameId;
    const frameId = await frame();
    const input = (body: object) => app.inject({ method: 'POST', url: P + '/dialog-input', headers, payload: { frameId, ...body } });
    expect((await input({ key: 'Down' })).statusCode).toBe(200);
    expect((await input({ key: 'CtrlC' })).statusCode).toBe(400);
    expect((await input({ key: 'Enter', text: 'typed' })).statusCode).toBe(400);
    expect((await input({ text: 'hidden\nenter' })).statusCode).toBe(400);
    text = 'Pick one\n  Fast\n› Slow';
    expect((await input({ key: 'Enter' })).json().error).toBe('dialog_changed');
    const next = await frame();
    expect(next).not.toBe(frameId);
    expect((await input({ frameId: next, text: 'example' })).statusCode).toBe(200);
    expect(sent('pane.send_text').map(c => c.params.text)).toEqual(['example']);
    expect((await input({ frameId: next, key: 'Enter' })).statusCode).toBe(200);
    raw.agent_status = 'idle';
    expect((await input({ frameId: next, key: 'Enter' })).statusCode).toBe(409);
    expect(sent('agent.send_keys').map(c => c.params.keys)).toEqual([['down'], ['enter']]);
    expect(sent('pane.read').every((c) => c.params.source === 'visible')).toBe(true);
  });

  it('keeps both Codex turns running and re-enters the side chat without starting another one', async () => {
    const raw = agent({ pane_id: 'w1:p1', agent: 'codex', terminal_title_stripped: titled('Main', 1), agent_status: 'working' });
    let text = '──────────────\n› Ask Codex to do anything\n──────────────\n  demo · Ready\n  Context 10% used · Working\n  ? for shortcuts';
    let reads = 0;
    const sideFrame = '◦ Working (1s • esc to interrupt)\n› Ask a follow-up question\n──────────────\n  demo\n  ← for agents · Side 1/1 from main · ^/ to cycle · ^c to stop & leave';
    const { app, cookie, config } = await setup([raw], {
      'pane.read': () => ({ read: { text: ++reads === 1 ? '' : text, revision: reads, truncated: false } }),
      'agent.prompt': () => {
        raw.terminal_title_stripped = titled('Side', 2);
        text = sideFrame;
        return { type: 'agent_prompt' };
      },
      'agent.send_keys': () => {
        const returning = raw.terminal_title_stripped === titled('Side', 2);
        raw.terminal_title_stripped = returning ? titled('Main', 1) : titled('Side', 2);
        text = returning ? '◦ Working (4s • esc to interrupt)\n› Ask Codex to do anything\n──────────────\n  demo\n  ? for shortcuts · ^/ for side' : sideFrame;
        return { type: 'agent_send_keys' };
      },
    });
    const codex = await codexThreads(config, [
      { id: CODEX_ID(1), reply: 'main' },
      { id: CODEX_ID(2), reply: 'side', source: 'tui_side_chat', parent: CODEX_ID(1) },
    ]);
    const request = (target: string, headers: Record<string, string>) => app.inject({
      method: 'POST', url: P + '/side-chat', headers, payload: { target },
    });
    try {
      const main = await writeHeaders(app, cookie);
      expect((await request('main', main)).statusCode).toBe(409);
      expect((await request('arbitrary', main)).statusCode).toBe(400);
      expect((await request('side', main)).statusCode).toBe(200);
      expect(reads).toBe(2);
      expect(sent('agent.prompt').map((c) => c.params)).toEqual([{ target: 'w1:p1', text: '/side' }]);
      const side = await writeHeaders(app, cookie);
      expect((await request('main', main)).statusCode).toBe(409);
      expect((await request('side', side)).statusCode).toBe(409);
      expect(sent('agent.send_keys')).toHaveLength(0);
      const once = { ...side, 'x-herdr-operation': 'aaaaaaaa-1111-4444-8222-bbbbbbbbbbbb' };
      const replies = await Promise.all([request('main', once), request('main', once)]);
      expect(replies.map((r) => r.statusCode)).toEqual([200, 200]);
      expect((await request('main', once)).statusCode).toBe(200);
      expect((await request('main', side)).statusCode).toBe(409);
      expect(sent('agent.send_keys')).toHaveLength(1);
      expect((await request('side', main)).statusCode).toBe(200);
      expect(await writeHeaders(app, cookie)).toEqual(side);
      expect(sent('agent.prompt')).toHaveLength(1);
      expect(sent('agent.send_keys').map((c) => c.params)).toEqual([
        { target: 'w1:p1', keys: ['ctrl+/'] }, { target: 'w1:p1', keys: ['ctrl+/'] },
      ]);
      expect(sent('pane.read').every((c) => c.params.source === 'visible')).toBe(true);
    } finally {
      codex.db.close();
    }
  });

  it('returns through other attached side chats and resumes the same running one', async () => {
    let index = 2;
    const raw = agent({ pane_id: 'w1:p1', agent: 'codex', terminal_title_stripped: titled('Chat', 3), agent_status: 'working' });
    const { app, cookie, config } = await setup([raw], {
      'pane.read': () => ({ read: { revision: 1, text: index
        ? `› Ask a follow-up question\nSide ${index}/3 from main · ^/ to cycle · ^c to stop & leave`
        : '› Ask Codex to do anything\n^/ for side' } }),
      'agent.send_keys': () => {
        index = (index + 1) % 4;
        raw.terminal_title_stripped = titled('Chat', index + 1);
        return { type: 'agent_send_keys' };
      },
    });
    const codex = await codexThreads(config, [
      { id: CODEX_ID(1), reply: 'main' },
      ...[2, 3, 4].map((i) => ({ id: CODEX_ID(i), reply: 'side', source: 'tui_side_chat', parent: CODEX_ID(1) })),
    ]);
    const request = async (target: string) => app.inject({
      method: 'POST', url: P + '/side-chat', headers: await writeHeaders(app, cookie), payload: { target },
    });
    try {
      expect((await request('main')).statusCode).toBe(200);
      expect(index).toBe(0);
      expect((await request('side')).statusCode).toBe(200);
      expect(index).toBe(2);
      expect(sent('agent.prompt')).toHaveLength(0);
      expect(sent('agent.send_keys').map((c) => c.params.keys)).toEqual(Array(4).fill(['ctrl+/']));
    } finally {
      codex.db.close();
    }
  });

  it('rejects drafts, an unrecognized shortcut, changed threads and blocked side chats', async () => {
    const raw = agent({ pane_id: 'w1:p1', agent: 'codex', terminal_title_stripped: titled('Side', 2) });
    const valid = '› Ask a follow-up question\n──────────────\n  Side from main thread · Ctrl+/ to switch · Ctrl+C to archive';
    let text = valid;
    let changed = false;
    const { app, cookie, config } = await setup([raw], {
      'pane.read': () => {
        if (changed) raw.terminal_title_stripped = titled('Main', 1);
        return { read: { text, revision: 3, truncated: false } };
      },
    });
    const codex = await codexThreads(config, [
      { id: CODEX_ID(1), reply: 'main' },
      { id: CODEX_ID(2), reply: 'side', source: 'tui_side_chat', parent: CODEX_ID(1) },
    ]);
    try {
      const headers = await writeHeaders(app, cookie);
      const back = () => app.inject({ method: 'POST', url: P + '/side-chat', headers, payload: { target: 'main' } });
      for (const candidate of [
        valid.replace('Ask a follow-up question', 'unsent text'),
        '› Ask a follow-up question\n  ? for shortcuts',
        valid + '\n› Ask Codex to do anything\n  ? for shortcuts',
        '› Ask a follow-up question\n  Side from main thread · Ctrl+C to return',
        valid.replace('Ctrl+/', 'Ctrl+D'),
      ]) {
        text = candidate;
        expect((await back()).json().error).toBe('side_return_unavailable');
      }
      text = valid;
      for (const state of ['unknown', 'blocked'] as const) {
        raw.agent_status = state;
        expect((await back()).statusCode).toBe(409);
      }
      raw.agent_status = 'idle';
      changed = true;
      expect((await back()).json().error).toBe('agent_changed');
      expect(sent('agent.send_keys')).toHaveLength(0);
      expect(sent('agent.prompt')).toHaveLength(0);
    } finally {
      codex.db.close();
    }
  });

  it('does not assume an unrelated switch is a successful return or repeat an unconfirmed shortcut', async () => {
    const raw = agent({ pane_id: 'w1:p1', agent: 'codex', terminal_title_stripped: titled('Side', 2) });
    const { app, cookie, config } = await setup([raw], {
      'pane.read': () => ({ read: { text: '› Ask a follow-up question\nSide from main thread · Ctrl+/ to switch · Ctrl+C to archive', revision: 2 } }),
      'agent.send_keys': () => {
        raw.terminal_title_stripped = titled('Other', 3);
        return { type: 'agent_send_keys' };
      },
    });
    const codex = await codexThreads(config, [
      { id: CODEX_ID(1), reply: 'main' },
      { id: CODEX_ID(2), reply: 'side', source: 'tui_side_chat', parent: CODEX_ID(1) },
      { id: CODEX_ID(3), reply: 'unrelated' },
    ]);
    try {
      const headers = { ...await writeHeaders(app, cookie), 'x-herdr-operation': 'aaaaaaaa-1111-4444-8222-bbbbbbbbbbbb' };
      const back = () => app.inject({ url: P + '/side-chat', method: 'POST', headers, payload: { target: 'main' } });
      expect((await back()).json().error).toBe('side_switch_unknown');
      raw.terminal_title_stripped = titled('Side', 2);
      expect((await back()).json().error).toBe('side_switch_unknown');
      expect(sent('agent.send_keys')).toHaveLength(1);
    } finally {
      codex.db.close();
    }
  });

  it('keeps the Codex write target when its thread is renamed', async () => {
    const pane = agent({ pane_id: 'w1:p1', agent: 'codex', terminal_title_stripped: titled('First task', 1) });
    const { app, cookie, config } = await setup([pane]);
    const codex = await codexThreads(config, [{ id: CODEX_ID(1), reply: '合成回复' }]);
    try {
      const headers = await writeHeaders(app, cookie);
      pane.terminal_title_stripped = titled('Renamed task', 1);
      const r = await app.inject({ method: 'POST', url: `${P}/prompt`, payload: { text: '继续' }, headers });
      expect(r.json()).toEqual({ ok: true });
      expect(sent('agent.prompt')).toHaveLength(1);
    } finally {
      codex.db.close();
    }
  });

  it('shows a writable terminal while the Codex state database is locked, then the conversation', async () => {
    const pane = agent({ pane_id: 'w1:p1', agent: 'codex', terminal_title_stripped: titled('Locked task', 1) });
    const { app, cookie, config } = await setup([pane]);
    const codex = await codexThreads(config, [{ id: CODEX_ID(1), reply: '解锁后的对话' }]);
    try {
      codex.db.exec('BEGIN EXCLUSIVE');
      const busy = (await app.inject({ url: `${P}/chat`, headers: W(cookie) })).json();
      expect(busy).toEqual({ mode: 'terminal', reason: 'codexBusy', agentId: expect.stringMatching(/^[a-f0-9]{64}$/) });
      const r = await app.inject({ method: 'POST', url: `${P}/prompt`, payload: { text: '继续' }, headers: { ...W(cookie), 'x-herdr-agent': busy.agentId } });
      expect(r.json()).toEqual({ ok: true });
      codex.db.exec('ROLLBACK');
      await new Promise((r) => setTimeout(r, 1550));
      const recovered = (await app.inject({ url: `${P}/chat`, headers: W(cookie) })).json();
      expect(recovered).toMatchObject({ mode: 'chat', items: [{ markdown: '解锁后的对话' }] });
    } finally {
      codex.db.close();
    }
  });

  it('matches a Codex pane without a thread ID by the messages on its screen', async () => {
    const sentMessages = ['Explain the fixture parser in plain words', 'Now add a test for the empty file case', 'Rename the helper to something clearer'];
    let screen = [...sentMessages.flatMap((m) => [`› ${m}`, '', '• 合成回复', '']), '› Ask Codex to do anything', '', '  fixture-model · Ready'].join('\n');
    const pane = agent({ pane_id: 'w1:p1', agent: 'codex', terminal_title_stripped: 'Legacy task | p' });
    const { app, cookie, config } = await setup([pane], {
      'pane.read': (p: { source: string; format: string }) => ({
        type: 'pane_read', read: { text: p.format === 'text' && p.source === 'recent_unwrapped' ? screen : 'plain', revision: 7, truncated: false },
      }),
    });
    const codex = await codexThreads(config, [
      { id: CODEX_ID(1), users: sentMessages, reply: '旧窗格的合成对话' },
      { id: CODEX_ID(2), users: [sentMessages[0]!], reply: '另一个对话' },
    ]);
    try {
      const matched = (await app.inject({ url: `${P}/chat`, headers: W(cookie) })).json();
      expect(matched.mode).toBe('chat');
      expect(matched.items.at(-1).markdown).toBe('旧窗格的合成对话');
      screen = '› Ask Codex to do anything\n\n  fixture-model · Ready';
      pane.revision = 2;
      expect((await app.inject({ url: `${P}/chat`, headers: W(cookie) })).json()).toMatchObject({ mode: 'terminal', reason: NO_ID });
    } finally {
      codex.db.close();
    }
  });

  it('reads Claude path references only inside the configured projects directory', async () => {
    const { app, cookie, config, state } = await setup([agent({ pane_id: 'w1:p1' })]);
    const valid = join(config.paths.claudeProjects, '-repo-p', 'sess-1.jsonl');
    const other = join(mkdtempSync(join(tmpdir(), 'hw-other-')), 'sample.jsonl');
    writeFileSync(other, reply('合成的目录外记录') + '\n');
    const link = join(config.paths.claudeProjects, '-repo-p', 'linked.jsonl');
    symlinkSync(other, link);
    for (const [kind, value, mode] of [
      ['path', valid, 'chat'], ['path', other, 'terminal'], ['path', link, 'terminal'], ['id', 'linked', 'terminal'],
    ] as const) {
      state.agents = [agent({ pane_id: 'w1:p1', agent_session: { agent: 'claude', kind, value } })];
      const result = await app.inject({ url: `${P}/chat`, headers: W(cookie) });
      expect(result.json().mode).toBe(mode);
    }
  });

  it('returns a dialog without reading ANSI history in compact chat mode', async () => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'blocked' })]);
    const headers = { ...W(cookie), 'x-herdr-compact': '1' };
    const card = await app.inject({ url: P + '/screen', headers });
    expect(card.json()).toMatchObject({ dialogOnly: true, text: '', dialog: { id: pin(claudeScreen).id } });
    expect(sent('pane.read').map((c) => c.params.source)).toEqual(['visible']);
    const menu = await app.inject({ url: P + '/screen?view=visible', headers });
    expect(menu.json().viewport).toBe(true);
    expect(menu.json().text).not.toBe('');
  });

  it('screen with dialog', async () => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'blocked' })]);
    const r = await app.inject({ url: `${P}/screen`, headers: W(cookie) });
    expect(r.json()).toMatchObject({ paneId: 'w1:p1', revision: 7, text: '\u001b[31mred\u001b[0m' });
    expect(r.json().dialog.options).toHaveLength(3);
    const read = sent('pane.read').find((c) => c.params.source === 'recent_unwrapped')!;
    expect(read.params).toEqual({ pane_id: 'w1:p1', source: 'recent_unwrapped', format: 'ansi', strip_ansi: false, lines: 400 });
  });

  it('reads the visible ANSI screen for an interactive command', async () => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    const r = await app.inject({ url: `${P}/screen?view=visible`, headers: W(cookie) });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ paneId: 'w1:p1', text: claudeScreen, revision: 7, dialog: null, viewport: true });
    expect(sent('pane.read').filter((call) => call.params.format === 'ansi').map((call) => call.params)).toEqual([
      { pane_id: 'w1:p1', source: 'visible', format: 'ansi', strip_ansi: false },
    ]);
  });

  it('herdr down', async () => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    await fake!.close();
    fake = null;
    const list = await app.inject({ url: '/herdr/api/agents', headers: W(cookie) });
    expect(list.statusCode).toBe(200);
    expect(list.json().herdr).toBe('unavailable');
    const r = await app.inject({ method: 'POST', url: `${P}/prompt`, payload: { text: 'x' }, headers: W(cookie) });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({ error: 'herdr_unavailable' });
  });

  it('never focuses', async () => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'blocked' })]);
    await app.inject({ url: '/herdr/api/agents', headers: W(cookie) });
    await app.inject({ url: `${P}/screen`, headers: W(cookie) });
    await app.inject({ url: `${P}/chat`, headers: W(cookie) });
    await app.inject({ method: 'POST', url: `${P}/keys`, payload: { keys: ['1'] }, headers: await writeHeaders(app, cookie) });
    expect(fake!.calls.some((c) => c.method.endsWith('.focus'))).toBe(false);
  });

  it('rejects control characters', async () => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1' })]);
    const eot = String.fromCharCode(4);
    const esc = String.fromCharCode(27);
    for (const [path, text] of [
      ['text', `${eot}${eot}rm -rf ~\r`],
      ['text', 'ls\n'],
      ['prompt', `hi${eot}`],
      ['prompt', `a${esc}[A`],
      ['reject', `no${String.fromCharCode(127)}`],
    ] as const) {
      const r = await app.inject({ method: 'POST', url: `${P}/${path}`, payload: { text }, headers: W(cookie) });
      expect(r.statusCode, `${path} ${JSON.stringify(text)}`).toBe(400);
    }
    const ok = await app.inject({ method: 'POST', url: `${P}/prompt`, payload: { text: '第一行\n第二行\t缩进' }, headers: await writeHeaders(app, cookie) });
    expect(ok.statusCode).toBe(200);
    expect(sent('pane.send_text')).toHaveLength(0);
  });

  it('refuses writes to a pane whose agent is null', async () => {
    const { app, cookie } = await setup([{ ...agent({ pane_id: 'w1:p1' }), agent: null } as unknown as RawAgent]);
    const r = await app.inject({ method: 'POST', url: `${P}/text`, payload: { text: 'ls' }, headers: W(cookie) });
    expect(r.statusCode).toBe(409);
  });

  it('logs an unexpected herdr failure by route, without pane ids', async () => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1' })], {
      'pane.read': () => ({ error: { code: 'unexpected_fixture', message: 'fixture' } }),
    });
    const r = await app.inject({ url: `${P}/screen`, headers: W(cookie) });
    expect(r.statusCode).toBe(502);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/^herdr-web: GET \/herdr\/api\/agents\/:paneId\/screen failed: HerdrError unexpected_fixture( at \S+:\d+)?$/);
    expect(logged[0]).not.toContain('w1:p1');
  });

  it('screen falls back to a raw card when the dialog cannot be parsed', async () => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'blocked' })], {
      'pane.read': (p: { source: string }) => ({
        type: 'pane_read',
        read: { text: p.source === 'visible' ? 'something new\n\nPick a mode:\n  [a] fast  [b] slow\n' : 'x', revision: 2, truncated: false },
      }),
    });
    const r = await app.inject({ url: `${P}/screen`, headers: W(cookie) });
    expect(r.json().dialog).toEqual({ title: '需要你确认', detail: 'something new\nPick a mode:\n[a] fast  [b] slow', options: [] });
  });

  it('rejects reordered options even if the question, description and revision are identical', async () => {
    let visible = 'Which one?\n1. Alpha\n2. Beta\n';
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'blocked' })], {
      'pane.read': () => ({ read: { text: visible, revision: 7, truncated: false } }),
    });
    const headers = await writeHeaders(app, cookie);
    const { dialog } = (await app.inject({ url: P + '/screen', headers })).json();
    expect(dialog.id).toMatch(/^[0-9a-f]{64}$/);
    visible = 'Which one?\n1. Beta\n2. Alpha\n';
    for (const pin of [{ id: dialog.id }, { title: dialog.title, detail: dialog.detail }]) {
      const r = await app.inject({ method: 'POST', url: P + '/keys', headers, payload: { keys: ['1'], dialog: pin } });
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toBe('dialog_changed');
    }
    expect(sent('agent.send_keys')).toEqual([]);
  });

  it('digit keys can be pinned to the dialog the user saw', async () => {
    let visible = claudeScreen;
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'blocked' })], {
      'pane.read': (p: { source: string }) => ({ type: 'pane_read', read: { text: p.source === 'visible' ? visible : 'x', revision: 1, truncated: false } }),
      'agent.send_keys': () => { visible = '● Removed dist.\n'; return { type: 'agent_send_keys' }; },
    });
    const headers = await writeHeaders(app, cookie);
    const stale = await app.inject({
      method: 'POST', url: `${P}/keys`, headers,
      payload: { keys: ['1'], dialog: { title: 'Do you want to proceed?', detail: 'git push --force' } },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({ error: 'dialog_changed' });
    expect(sent('agent.send_keys')).toHaveLength(0);
    const fresh = await app.inject({
      method: 'POST', url: `${P}/keys`, headers,
      payload: { keys: ['1'], dialog: pin(claudeScreen) },
    });
    expect(fresh.json()).toEqual({ ok: true });
    expect(sent('agent.send_keys').map((call) => call.params.keys)).toEqual([['1']]);
  });

  /** 带预览的单选题：数字键只移动光标，画面在下一次读取时才重绘。 */
  function previewQuestion(afterDigit?: (key: string) => string, afterEnter?: string) {
    const screen = { text: previewFocusedOn('3'), next: null as string | null, enterOn: null as string | null };
    const handlers = {
      'pane.read': (p: { source: string }) => {
        const text = p.source === 'visible' ? screen.text : 'x';
        if (screen.next !== null) {
          screen.text = screen.next;
          screen.next = null;
        }
        return { type: 'pane_read', read: { text, revision: 1, truncated: false } };
      },
      'agent.send_keys': (p: { keys: string[] }) => {
        const [key] = p.keys;
        if (key === 'enter') {
          screen.enterOn = screen.text;
          screen.next = afterEnter ?? '● Using Postgres.\n';
        }
        else if (key && /^[1-9]$/.test(key)) screen.next = afterDigit ? afterDigit(key) : previewFocusedOn(key);
        return { type: 'agent_send_keys' };
      },
    };
    return { screen, handlers };
  }

  it('a choice in a Claude question with a preview waits for the cursor, then presses Enter', async () => {
    const { screen, handlers } = previewQuestion();
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'blocked' })], handlers);
    const r = await app.inject({
      method: 'POST', url: `${P}/keys`, headers: await writeHeaders(app, cookie), payload: { keys: ['1'], dialog: PREVIEW_DIALOG },
    });
    expect(r.json()).toEqual({ ok: true });
    expect(sent('agent.send_keys').map((call) => call.params.keys)).toEqual([['1'], ['enter']]);
    expect(screen.enterOn).toBe(previewFocusedOn('1'));
  });

  it('does not press Enter when the digit already answered the question', async () => {
    const { handlers } = previewQuestion(() => '● Using Postgres.\n');
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'blocked' })], handlers);
    const r = await app.inject({
      method: 'POST', url: `${P}/keys`, headers: await writeHeaders(app, cookie), payload: { keys: ['1'], dialog: PREVIEW_DIALOG },
    });
    expect(r.json()).toEqual({ ok: true });
    expect(sent('agent.send_keys').map((call) => call.params.keys)).toEqual([['1']]);
  });

  it('does not press Enter when the cursor never reaches the choice', async () => {
    const { handlers } = previewQuestion(() => previewFocusedOn('3'));
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'blocked' })], handlers);
    const r = await app.inject({
      method: 'POST', url: `${P}/keys`, headers: await writeHeaders(app, cookie), payload: { keys: ['1'], dialog: PREVIEW_DIALOG },
    });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: 'dialog_choice_incomplete' });
    expect(sent('agent.send_keys').map((call) => call.params.keys)).toEqual([['1']]);
  });

  it('reports a preview choice that Enter did not answer', async () => {
    const { handlers } = previewQuestion(undefined, previewFocusedOn('1'));
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'blocked' })], handlers);
    const r = await app.inject({
      method: 'POST', url: `${P}/keys`, headers: await writeHeaders(app, cookie), payload: { keys: ['1'], dialog: PREVIEW_DIALOG },
    });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: 'dialog_choice_incomplete' });
    expect(sent('agent.send_keys').map((call) => call.params.keys)).toEqual([['1'], ['enter']]);
  });

  /** 普通选择题：按数字后画面在下一次读取时变成 afterDigit 的样子。 */
  function plainQuestion(screenText: string, afterDigit: (key: string) => string) {
    let visible = screenText;
    let next: string | null = null;
    return {
      'pane.read': (p: { source: string }) => {
        const text = p.source === 'visible' ? visible : 'x';
        if (next !== null) {
          visible = next;
          next = null;
        }
        return { type: 'pane_read', read: { text, revision: 1, truncated: false } };
      },
      'agent.send_keys': (p: { keys: string[] }) => {
        next = afterDigit(p.keys[0]!);
        return { type: 'agent_send_keys' };
      },
    };
  }

  const QUESTION = ' Which database should the app use?\n ❯ 1. Postgres\n   2. SQLite\n   3. Type something.\n';

  it('a choice counts once the question leaves the screen', async () => {
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'blocked' })], plainQuestion(QUESTION, () => '● Using SQLite.\n'));
    const r = await app.inject({
      method: 'POST', url: `${P}/keys`, headers: await writeHeaders(app, cookie),
      payload: { keys: ['2'], dialog: pin(QUESTION) },
    });
    expect(r.json()).toEqual({ ok: true });
    expect(sent('agent.send_keys').map((call) => call.params.keys)).toEqual([['2']]);
  });

  it('reports a choice that left the question on screen (the cursor moved into the text box)', async () => {
    const after = ' Which database should the app use?\n   1. Postgres\n   2. SQLite\n ❯ 3. Type something.\n';
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'blocked' })], plainQuestion(QUESTION, () => after));
    const r = await app.inject({
      method: 'POST', url: `${P}/keys`, headers: await writeHeaders(app, cookie),
      payload: { keys: ['1'], dialog: pin(QUESTION) },
    });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: 'dialog_choice_incomplete' });
    expect(sent('agent.send_keys').map((call) => call.params.keys)).toEqual([['1']]);
  });

  const plainFixture = readFileSync(resolve(import.meta.dirname, '../fixtures/screens/question-plain.txt'), 'utf8');
  const multiFixture = readFileSync(resolve(import.meta.dirname, '../fixtures/screens/question-multi.txt'), 'utf8');
  const reviewFixture = readFileSync(resolve(import.meta.dirname, '../fixtures/screens/question-review.txt'), 'utf8');
  const COLOR = pin(plainFixture);
  const FRUIT = pin(multiFixture);

  /**
   * 模拟 Claude 的选择题：按键改变状态，画面在下一次读取时才重绘。
   * stuck：按键不起作用（画面一直不变）。
   */
  function claudeQuestion(kind: 'plain' | 'multi', opts: { checked?: string; stuck?: boolean; afterSubmit?: 'review' | 'next' } = {}) {
    // 和 Claude Code 2.1.337 实测一致：单选题按数字移动光标；多选题按数字只切换勾选、光标不动，
    // 打的字只进光标所在的「Type something」行（并自动勾上）；Submit 行回车后出现确认步骤
    const q = { focus: '1', typed: '', checked: new Set<string>(opts.checked ? [opts.checked] : []), stage: 'question' as 'question' | 'review' | 'next' | 'done', enterOn: '', log: [] as string[] };
    const fruit: Record<string, string> = { '1': 'Apple', '2': 'Pear' };
    const render = () => {
      if (q.stage === 'done') return `● Answered: ${kind === 'plain' ? q.typed : [...q.checked].sort().map((k) => fruit[k] ?? q.typed).join(', ')}\n`;
      if (q.stage === 'next') return plainFixture;
      if (q.stage === 'review') {
        const answers = [...q.checked].sort().map((k) => fruit[k] ?? q.typed).join(', ');
        return reviewFixture.replace('→ Apple', `→ ${answers}`);
      }
      let text = (kind === 'plain' ? plainFixture : multiFixture).replace('❯ 1.', '  1.');
      if (q.typed) text = text.replace(kind === 'plain' ? '3. Type something.' : '3. [ ] Type something', kind === 'plain' ? `3. ${q.typed}` : `3. [ ] ${q.typed}`);
      for (const k of q.checked) text = text.replace(`${k}. [ ]`, `${k}. [✔]`);
      if (q.checked.size) text = text.replace('☐ Fruit', '☒ Fruit');
      return q.focus === 'submit' ? text.replace('     Submit', '❯    Submit') : text.replace(`  ${q.focus}.`, `❯ ${q.focus}.`);
    };
    let shown = render();
    const later = () => { if (!opts.stuck) setImmediate(() => { shown = render(); }); };
    const rows = ['1', '2', '3', 'submit', '4'];
    return {
      q,
      initial: pin(shown),
      handlers: {
        'pane.read': (p: { source: string }) => ({ type: 'pane_read', read: { text: p.source === 'visible' ? shown : 'x', revision: 1, truncated: false } }),
        'agent.send_keys': (p: { keys: string[] }) => {
          const [key] = p.keys;
          q.log.push(key!);
          if (opts.stuck) return { type: 'agent_send_keys' };
          if (q.stage === 'review') {
            if (key === '1') q.stage = 'done';
          } else if (key === 'enter') {
            q.enterOn = shown;
            if (kind === 'plain') q.stage = 'done';
            else if (q.focus === 'submit') q.stage = opts.afterSubmit ?? 'review';
          } else if (key === 'down' || key === 'up') {
            q.focus = rows[Math.max(0, Math.min(rows.length - 1, rows.indexOf(q.focus) + (key === 'down' ? 1 : -1)))]!;
          } else if (key && /^[1-9]$/.test(key)) {
            if (kind === 'plain') q.focus = key;
            else if (key !== '4') {
              if (q.checked.has(key)) q.checked.delete(key);
              else q.checked.add(key);
            }
          }
          later();
          return { type: 'agent_send_keys' };
        },
        'pane.send_text': (p: { text: string }) => {
          q.log.push(`text:${p.text}`);
          if (!opts.stuck && q.focus === '3') {
            q.typed += p.text;
            if (kind === 'multi') q.checked.add('3');
          }
          later();
          return { type: 'pane_send_text' };
        },
      },
    };
  }

  /** 多选题提交后 Claude 收到的回答。 */
  const render = (q: { checked: Set<string>; typed: string }) => [...q.checked].sort().map((k) => ({ '1': 'Apple', '2': 'Pear' } as Record<string, string>)[k] ?? q.typed).join(', ');

  const blockedClaude = () => [agent({ pane_id: 'w1:p1', agent_status: 'blocked' })];
  const keysSent = () => sent('agent.send_keys').map((call) => call.params.keys);

  it('answers a question in the user\'s own words through its typed-answer option', async () => {
    const { q, handlers } = claudeQuestion('plain');
    const { app, cookie } = await setup(blockedClaude(), handlers);
    const r = await app.inject({
      method: 'POST', url: `${P}/answer`, headers: await writeHeaders(app, cookie), payload: { key: '3', text: 'Green please', dialog: COLOR },
    });
    expect(r.json()).toEqual({ ok: true });
    expect(keysSent()).toEqual([['3'], ['enter']]);
    expect(sent('pane.send_text').map((call) => call.params.text)).toEqual(['Green please']);
    expect(q.enterOn).toContain('❯ 3. Green please');
  });

  it('does not type the answer when the cursor never reaches the typed-answer option', async () => {
    const { handlers } = claudeQuestion('plain', { stuck: true });
    const { app, cookie } = await setup(blockedClaude(), handlers);
    const r = await app.inject({
      method: 'POST', url: `${P}/answer`, headers: await writeHeaders(app, cookie), payload: { key: '3', text: 'Green please', dialog: COLOR },
    });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: 'dialog_choice_incomplete' });
    expect(sent('pane.send_text')).toHaveLength(0);
  });

  it.each([
    ['an option that takes no text', { key: '1', text: 'Green please' }],
    ['text over several lines', { key: '3', text: 'Green\nplease' }],
  ])('refuses to answer with %s', async (_case, body) => {
    const { handlers } = claudeQuestion('plain');
    const { app, cookie } = await setup(blockedClaude(), handlers);
    const r = await app.inject({ method: 'POST', url: `${P}/answer`, headers: await writeHeaders(app, cookie), payload: { ...body, dialog: COLOR } });
    expect(r.statusCode).toBe(400);
    expect(keysSent()).toEqual([]);
  });

  it('ticks a box in a multi-select question without submitting it', async () => {
    const { q, handlers } = claudeQuestion('multi');
    const { app, cookie } = await setup(blockedClaude(), handlers);
    const r = await app.inject({ method: 'POST', url: `${P}/keys`, headers: await writeHeaders(app, cookie), payload: { keys: ['2'], dialog: FRUIT } });
    expect(r.json()).toEqual({ ok: true });
    expect(keysSent()).toEqual([['2']]);
    expect([...q.checked]).toEqual(['2']);
  });

  it('does not submit when the checked answers changed on the workstation', async () => {
    const { app, cookie } = await setup(blockedClaude(), plainQuestion(multiFixture.replace('2. [ ]', '2. [✔]'), () => ''));
    const r = await app.inject({ method: 'POST', url: P + '/submit', headers: await writeHeaders(app, cookie), payload: { dialog: FRUIT } });
    expect(r.json()).toEqual({ error: 'dialog_changed' });
    expect(keysSent()).toEqual([]);
  });

  it('reports a tick that did not show on screen', async () => {
    const { handlers } = claudeQuestion('multi', { stuck: true });
    const { app, cookie } = await setup(blockedClaude(), handlers);
    const r = await app.inject({ method: 'POST', url: `${P}/keys`, headers: await writeHeaders(app, cookie), payload: { keys: ['2'], dialog: FRUIT } });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: 'dialog_choice_incomplete' });
  });

  it('stops moving the cursor if an answer changes during submission', async () => {
    const { q, handlers, initial } = claudeQuestion('multi');
    // 模拟终端的勾选状态在手机拿到卡片后变化，首次移动光标时才重绘。
    q.checked.add('1');
    const { app, cookie } = await setup(blockedClaude(), handlers);
    const r = await app.inject({ method: 'POST', url: P + '/submit', headers: await writeHeaders(app, cookie), payload: { dialog: initial } });
    expect(r.json()).toEqual({ error: 'dialog_changed' });
    expect(q.log).toEqual(['down']);
  });

  it('submits a multi-select question and confirms its review step for you', async () => {
    const { q, handlers, initial } = claudeQuestion('multi', { checked: '1' });
    const { app, cookie } = await setup(blockedClaude(), handlers);
    const r = await app.inject({ method: 'POST', url: `${P}/submit`, headers: await writeHeaders(app, cookie), payload: { dialog: initial } });
    expect(r.json()).toEqual({ ok: true });
    expect(q.log).toEqual(['down', 'down', 'down', 'enter', '1']);
    expect(q.enterOn).toContain('❯    Submit');
    expect(q.stage).toBe('done');
  });

  it('adds typed text to a multi-select answer through its Type something row', async () => {
    const { q, handlers, initial } = claudeQuestion('multi', { checked: '1' });
    const { app, cookie } = await setup(blockedClaude(), handlers);
    const r = await app.inject({
      method: 'POST', url: `${P}/submit`, headers: await writeHeaders(app, cookie), payload: { dialog: initial, text: 'Kiwi too' },
    });
    expect(r.json()).toEqual({ ok: true });
    expect(q.log).toEqual(['down', 'down', 'text:Kiwi too', 'down', 'enter', '1']);
    expect(q.stage).toBe('done');
    expect(render(q)).toBe('Apple, Kiwi too');
  });

  it('does not confirm a screen after Submit that is not the review step', async () => {
    const { q, handlers, initial } = claudeQuestion('multi', { checked: '2', afterSubmit: 'next' });
    const { app, cookie } = await setup(blockedClaude(), handlers);
    const r = await app.inject({ method: 'POST', url: `${P}/submit`, headers: await writeHeaders(app, cookie), payload: { dialog: initial } });
    expect(r.json()).toEqual({ ok: true });
    expect(q.log).toEqual(['down', 'down', 'down', 'enter']);
    expect(q.stage).toBe('next');
  });

  it('refuses typed text over several lines in a multi-select answer', async () => {
    const { q, handlers } = claudeQuestion('multi');
    const { app, cookie } = await setup(blockedClaude(), handlers);
    const r = await app.inject({
      method: 'POST', url: `${P}/submit`, headers: await writeHeaders(app, cookie), payload: { dialog: FRUIT, text: 'Kiwi\ntoo' },
    });
    expect(r.statusCode).toBe(400);
    expect(q.log).toEqual([]);
  });

  it('submit only applies to a multi-select question', async () => {
    const { handlers } = claudeQuestion('plain');
    const { app, cookie } = await setup(blockedClaude(), handlers);
    const r = await app.inject({ method: 'POST', url: `${P}/submit`, headers: await writeHeaders(app, cookie), payload: { dialog: COLOR } });
    expect(r.statusCode).toBe(400);
    expect(keysSent()).toEqual([]);
  });

  it('terminal keys without a pinned dialog are sent as they are', async () => {
    const { handlers } = previewQuestion();
    const { app, cookie } = await setup([agent({ pane_id: 'w1:p1', agent_status: 'blocked' })], handlers);
    const r = await app.inject({ method: 'POST', url: `${P}/keys`, headers: await writeHeaders(app, cookie), payload: { keys: ['2'] } });
    expect(r.json()).toEqual({ ok: true });
    expect(sent('agent.send_keys').map((call) => call.params.keys)).toEqual([['2']]);
  });

  it.each([['chat', 8], ['changes', 4]])('limits how many %s reads run at once and recovers afterwards', async (route, max) => {
    let release: () => void = () => {};
    let gate: Promise<void> | null = null;
    const list = { type: 'agent_list', agents: [agent({ pane_id: 'w1:p1', agent_session: { agent: 'claude', kind: 'id', value: 'sess-1' } })] };
    const { app, cookie } = await setup([], { 'agent.list': async () => { await gate; return list; } });
    const get = () => app.inject({ url: `${P}/${route}`, headers: W(cookie) });
    gate = new Promise((r) => { release = r; });
    const held = Array.from({ length: max }, get);
    await new Promise((r) => setTimeout(r, 50));
    const refused = await get();
    expect([refused.statusCode, refused.json()]).toEqual([503, { error: `${route}_busy` }]);
    release();
    expect((await Promise.all(held)).map((r) => r.statusCode)).toEqual(Array(max).fill(200));
    expect((await get()).statusCode).toBe(200);
  });
});
