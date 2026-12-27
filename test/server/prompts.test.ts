import { describe, it, expect, afterEach } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { clearPromptIndexCache, readPromptIndex } from '../../src/server/transcripts/prompts.js';
import { FORMATS, TranscriptChangedError, readPage, readPageFrom, readSince } from '../../src/server/transcripts/paging.js';
import { buildApp } from '../../src/server/http/app.js';
import { apiRoutes } from '../../src/server/http/api-routes.js';
import { AgentService } from '../../src/server/agents/service.js';
import { HerdrClient } from '../../src/server/herdr/client.js';
import { UploadStore } from '../../src/server/uploads/store.js';
import { attachmentLine } from '../../src/server/uploads/lines.js';
import { startFakeHerdr, type FakeHerdr } from '../helpers/fakeHerdr.js';
import { testConfig } from '../helpers/config.js';
import { authDeps, loginCookie, ORIGIN, staticDir } from '../helpers/auth.js';
import { hidden, prompt, reply, toolUse, toolResult, turns } from '../helpers/claudeGen.js';
import { agyLog, agyReply } from '../helpers/agyGen.js';

const tempDirs: string[] = [];
let app: FastifyInstance | null = null;
let fake: FakeHerdr | null = null;

afterEach(async () => {
  clearPromptIndexCache();
  await app?.close();
  await fake?.close();
  app = null;
  fake = null;
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'hw-prompts-'));
  tempDirs.push(dir);
  const f = join(dir, 'session.jsonl');
  writeFileSync(f, content);
  return f;
}

describe('readPromptIndex', () => {
  it('indexes Claude turn-start prompts with matching ChatItem IDs and filters non-turn noise', async () => {
    const uploadRoot = '/var/herdr-uploads';
    const imgLine = attachmentLine('zh', `${uploadRoot}/0123456789abcdef01234567/shot.png`);
    const fileLine = attachmentLine('en', `${uploadRoot}/fedcba9876543210fedcba98/trace.log`);
    const records = [
      prompt('第一轮提问\n补充说明'),
      reply('第一轮回答'),
      // 中断标记不开启新一轮
      prompt('[Request interrupted by user for tool use]'),
      // 压缩摘要不计入用户提问
      JSON.stringify({
        type: 'user', uuid: 'compact-1', timestamp: '2026-12-05T06:10:00Z',
        isSidechain: false, isCompactSummary: true, message: { role: 'user', content: '摘要文本' },
      }),
      // 工具调用与工具结果不计入用户提问
      toolUse('t-1', 'pwd'),
      toolResult('t-1', '/repo'),
      // 带图片和文件的提问
      prompt(`检查一下这个报错\n\n${imgLine}\n${fileLine}`),
      reply('已查看附件'),
      // 仅发图片无文字
      prompt(imgLine),
      reply('收到截图'),
    ];
    const f = makeFile(records.join('\n') + '\n');

    const index = await readPromptIndex(f, 'claude', { uploadRoot });
    expect(index.mode).toBe('prompts');
    expect(index.truncated).toBeUndefined();
    expect(index.items).toHaveLength(3);
    expect(index.items[0]).toMatchObject({ preview: '第一轮提问 补充说明' });
    expect(index.items[1]).toMatchObject({ preview: '检查一下这个报错', images: 1, files: 1 });
    expect(index.items[2]).toMatchObject({ preview: '', images: 1 });

    // 验证每条索引的 id 与 readPage 解析出的 ChatItem.id 完全一致
    const page = await readPage(f, FORMATS.claude, { minItems: 50 });
    const chatIds = new Set(page.items.filter((i) => i.kind === 'user').map((i) => i.id));
    for (const item of index.items) {
      expect(chatIds.has(item.id)).toBe(true);
    }
  });

  it('indexes Codex and AGY prompts and skips wrapper/question-reply records', async () => {
    const codexFile = makeFile([
      JSON.stringify({
        type: 'response_item', timestamp: '2026-12-05T06:00:00Z',
        payload: { type: 'message', role: 'user', id: 'env-1', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] },
      }),
      JSON.stringify({
        type: 'response_item', timestamp: '2026-12-05T06:01:00Z',
        payload: { type: 'message', role: 'user', id: 'cx-1', content: [{ type: 'input_text', text: 'Codex 第一问' }] },
      }),
      JSON.stringify({
        type: 'response_item', timestamp: '2026-12-05T06:01:10Z',
        payload: { type: 'message', role: 'user', id: 'cx-reply', content: [{ type: 'input_text', text: '<send_user_message_question_reply>[{"answer":"A"}]</send_user_message_question_reply>' }] },
      }),
      JSON.stringify({
        type: 'response_item', timestamp: '2026-12-05T06:02:00Z',
        payload: { type: 'message', role: 'user', id: 'cx-2', content: [{ type: 'input_text', text: 'Codex 第二问' }] },
      }),
    ].join('\n') + '\n');

    const codexIdx = await readPromptIndex(codexFile, 'codex');
    expect(codexIdx.items.map((i) => [i.id, i.preview])).toEqual([
      ['cx-1', 'Codex 第一问'],
      ['cx-2', 'Codex 第二问'],
    ]);

    const agyRoot = mkdtempSync(join(tmpdir(), 'hw-agy-'));
    tempDirs.push(agyRoot);
    const agyFile = agyLog(
      agyRoot,
      'conv-1',
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-05T06:00:00Z', content: '<USER_REQUEST>\nAGY 提问 1\n</USER_REQUEST>' }),
      agyReply(1, 'AGY 回答 1'),
      JSON.stringify({ step_index: 2, type: 'USER_INPUT', source: 'SYSTEM', created_at: '2026-12-05T06:01:00Z', content: 'system note' }),
      JSON.stringify({ step_index: 3, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-05T06:02:00Z', content: '<USER_REQUEST>\nAGY 提问 2\n</USER_REQUEST>' }),
    );
    const agyIdx = await readPromptIndex(agyFile, 'agy');
    expect(agyIdx.items.map((i) => [i.id, i.preview])).toEqual([
      ['agy-step-0', 'AGY 提问 1'],
      ['agy-step-3', 'AGY 提问 2'],
    ]);
  });

  it('reuses cache and incrementally appends newly written prompts', async () => {
    const f = makeFile(turns(3));
    const first = await readPromptIndex(f, 'claude');
    expect(first.items).toHaveLength(3);

    // 同一文件再次读取直接命中缓存
    const cached = await readPromptIndex(f, 'claude');
    expect(cached.items).toEqual(first.items);

    // 文件追加新提问（含未写完尾行应被忽略）
    const partial = prompt('第 4 个问题');
    appendFileSync(f, partial.slice(0, 20));
    const mid = await readPromptIndex(f, 'claude');
    expect(mid.items).toHaveLength(3);

    appendFileSync(f, partial.slice(20) + '\n' + reply('第 4 个回答') + '\n');
    const updated = await readPromptIndex(f, 'claude');
    expect(updated.items).toHaveLength(4);
    expect(updated.items.at(-1)?.preview).toBe('第 4 个问题');
  });

  it('lists every prompt of a long conversation, and keeps doing so after it grows a lot', async () => {
    const bulk = (mib: number) => Array.from({ length: mib }, () => hidden(1024 * 1024)).join('\n');
    const f = makeFile([prompt('最早的提问'), bulk(18), turns(250).trimEnd()].join('\n') + '\n');
    const index = await readPromptIndex(f, 'claude');
    expect(index.truncated).toBeUndefined();
    expect(index.items).toHaveLength(251);
    expect(index.items[0]!.preview).toBe('最早的提问');

    appendFileSync(f, [bulk(18), prompt('最新的提问')].join('\n') + '\n');
    const grown = await readPromptIndex(f, 'claude');
    expect(grown.truncated).toBeUndefined();
    expect(grown.items).toHaveLength(252);
    expect([grown.items[0]!.preview, grown.items.at(-1)!.preview]).toEqual(['最早的提问', '最新的提问']);
  });

  it('bounds scan by maxItems / maxBytes and skips oversized non-prompt lines cleanly', async () => {
    const f = makeFile(turns(15));
    const limited = await readPromptIndex(f, 'claude', { maxItems: 5 });
    expect(limited.truncated).toBe(true);
    expect(limited.items).toHaveLength(5);
    expect(limited.items.map((i) => i.preview)).toEqual(['问题 11', '问题 12', '问题 13', '问题 14', '问题 15']);

    // 超过 2 MiB 的单行非提问记录不破坏前后提问的偏移计算
    const withHuge = makeFile([
      prompt('大行之前'),
      reply('正常回答'),
      hidden(2_300_000),
      prompt('大行之后'),
      reply('后续回答'),
    ].join('\n') + '\n');
    const hugeIdx = await readPromptIndex(withHuge, 'claude');
    expect(hugeIdx.items.map((i) => i.preview)).toEqual(['大行之前', '大行之后']);
    for (const item of hugeIdx.items) {
      const page = await readPageFrom(withHuge, FORMATS.claude, { from: item.offset, transcriptId: hugeIdx.transcriptId });
      expect(page.items[0]).toMatchObject({ kind: 'user', id: item.id });
    }
  });
});

describe('readPageFrom (anchor paging)', () => {
  it('loads from an earlier prompt offset with before/hasNewer/tailEnd and composes with readPage & readSince', async () => {
    const f = makeFile(turns(80, ' ' + 'x'.repeat(200)));
    const idx = await readPromptIndex(f, 'claude');
    expect(idx.items).toHaveLength(80);

    // 跳到第 5 轮（远早于首屏窗口）
    const target = idx.items[4]!;
    const anchored = await readPageFrom(f, FORMATS.claude, { from: target.offset, transcriptId: idx.transcriptId });
    expect(anchored.items[0]).toMatchObject({ kind: 'user', id: target.id, text: '问题 5' });
    expect(anchored.before).toBe(target.offset);
    expect(anchored.hasNewer).toBe(true);

    // end 指向文件真实末尾，后续 readSince 不会重放中间历史
    const delta = await readSince(f, FORMATS.claude, anchored.end, anchored.transcriptId);
    expect(delta).toEqual({ reset: false, items: [], end: anchored.end });

    // 从 anchored.before 向上翻页可无缝读到第 1..4 轮
    const earlier = await readPage(f, FORMATS.claude, { before: anchored.before!, transcriptId: anchored.transcriptId });
    expect(earlier.items.some((i) => i.kind === 'user' && i.text === '问题 4')).toBe(true);
    expect(earlier.items.some((i) => i.kind === 'user' && i.text === '问题 1')).toBe(true);

    // 跳到第 1 轮（offset = 0）时 before 为 null
    const firstTarget = idx.items[0]!;
    expect(firstTarget.offset).toBe(0);
    const fromStart = await readPageFrom(f, FORMATS.claude, { from: 0, transcriptId: idx.transcriptId });
    expect(fromStart.before).toBeNull();
    expect(fromStart.items[0]).toMatchObject({ kind: 'user', id: firstTarget.id });

    // 跳到最后一轮时 hasNewer 不置位
    const lastTarget = idx.items.at(-1)!;
    const atTail = await readPageFrom(f, FORMATS.claude, { from: lastTarget.offset, transcriptId: idx.transcriptId });
    expect(atTail.hasNewer).toBeUndefined();
    expect(atTail.items[0]).toMatchObject({ kind: 'user', id: lastTarget.id });
  });

  it('rejects misaligned offset, out-of-bounds offset, and mismatched transcriptId', async () => {
    const f = makeFile(turns(3));
    const idx = await readPromptIndex(f, 'claude');
    await expect(readPageFrom(f, FORMATS.claude, { from: 5, transcriptId: idx.transcriptId })).rejects.toThrow(TranscriptChangedError);
    await expect(readPageFrom(f, FORMATS.claude, { from: 999999, transcriptId: idx.transcriptId })).rejects.toThrow(TranscriptChangedError);
    await expect(readPageFrom(f, FORMATS.claude, { from: 0, transcriptId: 'wrong-id' })).rejects.toThrow(TranscriptChangedError);
  });
});

describe('prompt index & anchor HTTP routes', () => {
  it('serves /prompts and /chat?from= and rejects invalid query combinations', async () => {
    const config = testConfig();
    const projects = mkdtempSync(join(tmpdir(), 'hw-route-proj-'));
    tempDirs.push(projects);
    mkdirSync(join(projects, '-repo-p'));
    writeFileSync(join(projects, '-repo-p', 'sess-idx.jsonl'), turns(80, ' ' + 'y'.repeat(180)));
    config.paths.claudeProjects = projects;
    config.paths.codexSessions = mkdtempSync(join(tmpdir(), 'hw-route-codex-'));
    tempDirs.push(config.paths.codexSessions);

    fake = await startFakeHerdr({
      'session.snapshot': () => ({ type: 'session_snapshot', snapshot: { version: '0.9.5', protocol: 22 } }),
      'workspace.list': () => ({ type: 'workspace_list', workspaces: [{ workspace_id: 'w1', number: 1, label: 'p' }] }),
      'agent.list': () => ({
        type: 'agent_list',
        agents: [
          {
            pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', agent: 'claude', agent_status: 'idle', cwd: '/repo/p',
            revision: 1, state_change_seq: 1, agent_session: { kind: 'id', value: 'sess-idx' },
          },
          {
            pane_id: 'w1:p2', workspace_id: 'w1', tab_id: 'w1:t1', agent: 'gemini', agent_status: 'idle', cwd: '/repo/p',
            revision: 1, state_change_seq: 1,
          },
        ],
      }),
    });

    const herdr = new HerdrClient({ socketPath: fake.socketPath, timeoutMs: 1000 });
    const agents = new AgentService({ herdr, config });
    const auth = authDeps(config);
    const cookie = loginCookie(auth, 'dev-1');
    const headers = { ...ORIGIN, cookie };
    app = await buildApp({
      config,
      staticDir: staticDir(),
      plugins: [apiRoutes({
        agents, herdr, config, uploads: new UploadStore({ root: config.paths.uploadDir }),
        audit: auth.audit, sessions: auth.sessions, devices: auth.devices,
      })],
    });

    const res = await app.inject({ method: 'GET', url: '/herdr/api/agents/w1%3Ap1/prompts', headers });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.mode).toBe('prompts');
    expect(body.items).toHaveLength(80);

    const third = body.items[2];
    const jumped = await app.inject({
      method: 'GET',
      url: `/herdr/api/agents/w1%3Ap1/chat?from=${third.offset}&transcriptId=${encodeURIComponent(body.transcriptId)}`,
      headers: { ...headers, 'x-herdr-compact': '1' },
    });
    expect(jumped.statusCode).toBe(200);
    const jumpedBody = jumped.json();
    expect(jumpedBody.mode).toBe('chat');
    expect(jumpedBody.items[0]).toMatchObject({ kind: 'user', id: third.id, text: '问题 3' });
    expect(jumpedBody.hasNewer).toBe(true);

    // before 与 from 同时传返回 400
    const bad = await app.inject({
      method: 'GET',
      url: `/herdr/api/agents/w1%3Ap1/chat?before=10&from=0&transcriptId=${encodeURIComponent(body.transcriptId)}`,
      headers,
    });
    expect(bad.statusCode).toBe(400);

    // 不支持对话记录的 agent 返回 unsupported
    const unsup = await app.inject({ method: 'GET', url: '/herdr/api/agents/w1%3Ap2/prompts', headers });
    expect(unsup.statusCode).toBe(200);
    expect(unsup.json()).toEqual({ mode: 'unsupported' });
  });
});
