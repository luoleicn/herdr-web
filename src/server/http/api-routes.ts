import { join } from 'node:path';
import { homedir } from 'node:os';
import { attachmentLine, MAX_ATTACHMENTS, type UploadStore } from '../uploads/store.js';
import type { AuditEntry } from '../audit.js';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { slashCommand } from '../../shared/slash-command.js';
import type { Config } from '../config.js';
import type { AuditLog } from '../audit.js';
import type { AgentService } from '../agents/service.js';
import { codexScreen } from '../agents/codex-screen.js';
import type { DeviceStore } from '../auth/devices.js';
import type { SessionStore } from '../auth/sessions.js';
import { HerdrError, HerdrUnavailableError, type HerdrClient } from '../herdr/client.js';
import type { RawAgent } from '../herdr/types.js';
import { PolicyError, assertAgentPane, assertAgentTarget, textParam, toHerdrKeys } from '../policy.js';
import { readDialog, type ScreenDialog } from '../dialog.js';
import { readScreen, readVisible } from '../screen.js';
import { FORMATS, TranscriptChangedError, readPage } from '../transcripts/paging.js';
import { openImage } from '../transcripts/image-files.js';
import { readChanges } from '../transcripts/changes.js';
import { isIdentity, opaqueIdentity } from '../identity.js';
import { requireSameOrigin, requireSession } from './guard.js';
import { OperationError, OperationReceipts } from './operations.js';
import { errorLog, type ErrorLog } from '../errlog.js';

export interface ApiDeps {
  agents: AgentService;
  uploads: UploadStore;
  herdr: HerdrClient;
  audit: AuditLog;
  config: Config;
  sessions: SessionStore;
  devices: DeviceStore;
  /** 选择后等画面确认的最长时间（测试可缩短）。 */
  choiceWaitMs?: number;
  errorLog?: ErrorLog;
}

type PaneParams = { Params: { paneId: string } };

/** 附件 id 列表：最多 4 个、不重复，每个都是短字符串；其余由上传存储校验签名。 */
function attachmentIds(v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > MAX_ATTACHMENTS || new Set(v).size !== v.length) throw new PolicyError('bad_request');
  if (!v.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 80)) throw new PolicyError('bad_request');
  return v as string[];
}

const REJECT_WAIT_MS = 10_000;
// 离开 Codex 的 Hooks 界面后等它重绘：慢终端上可能要超过半秒
const HOOKS_EXIT_WAIT_MS = 1500;
const HOOKS_EXIT_POLL_MS = 75;
// 选择后读画面确认：光标到位、题目离开画面
const CHOICE_WAIT_MS = 1500;
const CHOICE_POLL_MS = 100;
// 多选题从光标处走到 Submit 行最多按几下
const MAX_SUBMIT_STEPS = 12;
const ANSWER_MAX = 2000;
const MAX_IMAGE_REQUESTS = 4;
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;

export function apiRoutes(d: ApiDeps): FastifyPluginAsync {
  return async (app) => {
    const receipts = new OperationReceipts({ file: join(d.config.paths.dataDir, 'receipts.json') });
    let imageRequests = 0;
    app.addHook('preHandler', requireSession(d));
    app.addHook('preHandler', requireSameOrigin(d.config));

    const log = d.errorLog ?? errorLog;
    app.setErrorHandler((err, req, reply) => {
      if (err instanceof PolicyError) {
        return reply.code(err.code === 'not_agent_pane' || err.code === 'agent_changed' ? 409 : 400).send({ error: err.code });
      }
      if (err instanceof TranscriptChangedError) return reply.code(409).send({ error: 'transcript_changed' });
      if (err instanceof OperationError) return reply.code(err.status).send({ error: err.code });
      if (err instanceof HerdrUnavailableError) return reply.code(503).send({ error: 'herdr_unavailable' });
      if (err instanceof HerdrError) {
        if (err.code === 'agent_blocked') return reply.code(409).send({ error: 'agent_blocked' });
        if (err.code === 'agent_not_ready') return reply.code(409).send({ error: 'agent_not_ready' });
        if (err.code === 'pane_not_found' || err.code === 'agent_not_found') {
          return reply.code(409).send({ error: 'not_agent_pane' });
        }
        log.report(`${req.method} ${req.routeOptions.url}`, err);
        return reply.code(502).send({ error: 'herdr_error', code: err.code });
      }
      const status = (err as { statusCode?: number }).statusCode;
      if (status && status >= 400 && status < 500) return reply.code(status).send({ error: 'bad_request' });
      log.report(`${req.method} ${req.routeOptions.url}`, err);
      return reply.code(500).send({ error: 'internal' });
    });

    function toTouchedError(err: unknown): OperationError {
      if (err instanceof OperationError) return err;
      if (err instanceof PolicyError) {
        return new OperationError(err.code, err.code === 'not_agent_pane' || err.code === 'agent_changed' ? 409 : 400);
      }
      if (err instanceof HerdrUnavailableError) {
        return new OperationError(err.possiblySent ? 'agent_outcome_unknown' : 'herdr_unavailable', err.possiblySent ? 504 : 503);
      }
      if (err instanceof HerdrError) {
        if (err.code === 'agent_blocked' || err.code === 'agent_not_ready') return new OperationError(err.code, 409);
        if (err.code === 'pane_not_found' || err.code === 'agent_not_found') return new OperationError('not_agent_pane', 409);
        return new OperationError('herdr_error', 502);
      }
      return new OperationError('internal', 500);
    }

    function write(
      req: FastifyRequest<PaneParams>, action: string, run: (markTouched: () => void) => Promise<void | 'skipped'>,
      extra: Pick<AuditEntry, 'attachments'> = {},
    ) {
      const id = req.headers['x-herdr-operation'];
      if (id !== undefined && (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id))) throw new PolicyError('bad_request');
      const key = id ? `${req.deviceId}:${id}` : null;
      const paneId = req.params.paneId;
      const fingerprint = key ? opaqueIdentity('operation', [paneId, action, req.headers['x-herdr-agent'], req.body]) : '';
      return receipts.run(paneId, key, fingerprint, async () => {
        let touched = false;
        const markTouched = () => { touched = true; };
        let result: void | 'skipped';
        try {
          result = await run(markTouched);
        } catch (rawErr) {
          // 一旦已经向终端发出过输入（例如 /model 退出 Hooks 已按 Esc），后续报错必须保留回执，防止同 ID 重试重复按键
          const err = touched ? toTouchedError(rawErr) : rawErr;
          // 先判断"结果未知"：agent_reject_followup_unknown 也以 agent_reject_ 开头，但不是 partial
          if (err instanceof OperationError && err.code.endsWith('_unknown')) {
            d.audit.write({ deviceId: req.deviceId ?? null, action, paneId, ...extra, outcome: 'unknown' });
          } else if (touched || (err instanceof OperationError && err.code.startsWith('agent_reject_'))) {
            d.audit.write({ deviceId: req.deviceId ?? null, action, paneId, ...extra, outcome: 'partial' });
          }
          throw err;
        }
        // 实际没有发给 agent 的请求（例如模型菜单已经打开）记为 skipped，不记 done
        d.audit.write({ deviceId: req.deviceId ?? null, action, paneId, ...extra, outcome: result === 'skipped' ? 'skipped' : 'done' });
        return { ok: true };
      });
    }

    async function dispatch(
      markTouched: () => void,
      method: 'agent.prompt' | 'agent.send_keys' | 'pane.send_text',
      params: Record<string, unknown>,
    ) {
      try {
        await d.herdr.request(method, params);
        markTouched();
      } catch (err) {
        if (err instanceof HerdrUnavailableError && err.possiblySent) {
          markTouched();
          throw new OperationError('agent_outcome_unknown', 504);
        }
        throw err;
      }
    }

    async function prepareSlashInput(raw: RawAgent, expected: unknown, text: string, markTouched: () => void): Promise<boolean> {
      if (raw.agent !== 'codex' || !slashCommand(text)) return true;
      const paneId = raw.pane_id;
      const read = async () => codexScreen(await readVisible(d.herdr, paneId));
      if (raw.agent_status === 'blocked') throw new OperationError('agent_blocked', 409);
      let view = await read();
      if (text.trim() === '/model') {
        // Esc is a documented back action on these two Hooks screens. Never submit Enter there.
        for (const hooksView of ['hook-detail', 'hooks'] as const) {
          if (view !== hooksView) continue;
          const current = await assertAgentTarget(d.agents, paneId, expected);
          if (current.agent_status === 'working' || current.agent_status === 'blocked') break;
          await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: ['esc'] });
          for (let waited = 0; waited < HOOKS_EXIT_WAIT_MS; waited += HOOKS_EXIT_POLL_MS) {
            await delay(HOOKS_EXIT_POLL_MS);
            view = await read();
            if (view !== hooksView && view !== 'other') break;
          }
        }
        if (view === 'model') return false;
      }
      if (view !== 'input') throw new OperationError('agent_command_needs_input', 409);
      await assertAgentTarget(d.agents, paneId, expected);
      return true;
    }

    const sameDialog = (now: ScreenDialog | null, seen: { title?: unknown; detail?: unknown } | undefined) =>
      !!now && now.dialog.title === seen?.title && now.dialog.detail === seen?.detail;

    /** 同一道题：标题、说明和选项文字都没变（不看光标位置和勾选状态）。 */
    const sameQuestion = (now: ScreenDialog | null, before: ScreenDialog) =>
      sameDialog(now, before.dialog) && now!.dialog.options.length === before.dialog.options.length &&
      now!.dialog.options.every((o, i) => o.key === before.dialog.options[i]!.key && o.label === before.dialog.options[i]!.label);

    const incomplete = () => new OperationError('dialog_choice_incomplete', 409);

    /**
     * 用自己的话回答 Claude 的选择题：按数字把光标移到「Type something.」，打字，等画面显示出来再按回车，
     * 跟在电脑上作答一样。每一步都等画面确认，不把几个键一起发。
     */
    async function answer(markTouched: () => void, paneId: string, key: string, text: string, before: ScreenDialog) {
      const original = before.dialog.options.find((o) => o.key === key)!.label;
      await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: [key] });
      const focus = await watchDialog(paneId, (now) => !sameDialog(now, before.dialog) ? 'left' : now!.focused === key ? 'focused' : undefined);
      if (focus !== 'focused') throw incomplete();
      await dispatch(markTouched, 'pane.send_text', { pane_id: paneId, text });
      // 打的字显示在这一项上（替换掉「Type something.」）才按回车
      const typed = await watchDialog(paneId, (now) => !sameDialog(now, before.dialog) ? false
        : (now!.focused === key && now!.dialog.options.find((o) => o.key === key)?.label !== original) || undefined);
      if (!typed) throw incomplete();
      await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: ['enter'] });
      if (!await watchDialog(paneId, (now) => !sameDialog(now, before.dialog) || undefined)) throw incomplete();
    }

    /** 多选题里光标所在的行：选项编号，或 Submit 行。 */
    const rowAt = (s: ScreenDialog) => (s.submitFocused ? 'submit' : s.focused);

    /**
     * 在多选题里把光标一步步移到某一行（选项编号或 'submit'），每一步等画面确认。
     * 行的顺序：勾选框选项、Submit 行、其余选项（如 Chat about this）。多选题按数字只切换勾选、光标不动，所以只能用方向键。
     */
    async function moveTo(markTouched: () => void, paneId: string, before: ScreenDialog, from: ScreenDialog, target: string): Promise<ScreenDialog> {
      const boxes = before.dialog.options.filter((o) => o.checked !== undefined).map((o) => o.key);
      const rest = before.dialog.options.filter((o) => o.checked === undefined).map((o) => o.key);
      const order = [...boxes, 'submit', ...rest];
      let now = from;
      for (let step = 0; step < MAX_SUBMIT_STEPS && rowAt(now) !== target; step++) {
        const at = rowAt(now);
        const i = order.indexOf(at ?? '');
        await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: [i < order.indexOf(target) ? 'down' : 'up'] });
        const moved = await watchDialog(paneId, (s) => !sameDialog(s, before.dialog) ? null : rowAt(s!) !== at ? s : undefined);
        if (!moved) throw incomplete();
        now = moved;
      }
      if (rowAt(now) !== target) throw incomplete();
      return now;
    }

    /**
     * 提交多选题，跟在电脑上一样：有补充的文字就先把光标移到「Type something」行打进去（会自动勾上），
     * 再移到 Submit 行按回车。接着出现的「Review your answers」替用户点「Submit answers」，手机上不用再确认一次。
     */
    async function submit(markTouched: () => void, paneId: string, before: ScreenDialog, text: string | null) {
      let now = before;
      if (text !== null) {
        const input = before.dialog.options.find((o) => o.role === 'input' && o.checked !== undefined);
        if (!input) throw new PolicyError('bad_request');
        now = await moveTo(markTouched, paneId, before, now, input.key);
        await dispatch(markTouched, 'pane.send_text', { pane_id: paneId, text });
        const typed = await watchDialog(paneId, (s) => {
          if (!sameDialog(s, before.dialog)) return null;
          const o = s!.dialog.options.find((x) => x.key === input.key);
          return o?.checked && o.label !== input.label ? s : undefined;
        });
        if (!typed) throw incomplete();
        now = typed;
      }
      now = await moveTo(markTouched, paneId, before, now, 'submit');
      await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: ['enter'] });
      const after = await watchDialog(paneId, (s) => (!sameDialog(s, before.dialog) ? { s } : undefined));
      if (!after) throw incomplete();
      const review = after.s?.dialog.options.find((o) => /^Submit answers$/i.test(o.label));
      if (after.s && review) {
        const shown = after.s.dialog;
        await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: [review.key] });
        if (!await watchDialog(paneId, (s) => !sameDialog(s, shown) || undefined)) throw incomplete();
      }
    }

    async function checkDialog(paneId: string, seen: { title?: unknown; detail?: unknown } | undefined) {
      if (seen === undefined) return null;
      const now = readDialog(await readVisible(d.herdr, paneId));
      if (!sameDialog(now, seen)) throw new OperationError('dialog_changed', 409);
      return now;
    }

    /** 反复读画面，直到 test 给出结论；超时返回 undefined。 */
    async function watchDialog<T>(paneId: string, test: (now: ScreenDialog | null) => T | undefined): Promise<T | undefined> {
      const waitMs = d.choiceWaitMs ?? CHOICE_WAIT_MS;
      for (let waited = 0; ; waited += CHOICE_POLL_MS) {
        const verdict = test(readDialog(await readVisible(d.herdr, paneId)));
        if (verdict !== undefined || waited >= waitMs) return verdict;
        await delay(CHOICE_POLL_MS);
      }
    }

    /**
     * 选中一项，并从画面确认题目已经答完。多数确认框按数字键就选中；Claude 带预览的单选题按数字键只移动光标，
     * 要等画面显示光标到了这一项再按回车（两个键一起发，回车可能落在旧光标上）。
     * 按完以后题目还在（例如多选题只勾上了一项，或光标进了「自己输入」的文本框），告诉手机没有选完。
     */
    async function choose(markTouched: () => void, paneId: string, key: string, before: ScreenDialog) {
      await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: [key] });
      // 多选题：数字只切换这一项的勾选，勾选状态变了就算成功；提交走 /submit
      const was = before.dialog.multiSelect ? before.dialog.options.find((o) => o.key === key)?.checked : undefined;
      if (was !== undefined) {
        const ticked = await watchDialog(paneId, (now) =>
          !sameDialog(now, before.dialog) || now!.dialog.options.find((o) => o.key === key)?.checked !== was || undefined);
        if (!ticked) throw new OperationError('dialog_choice_incomplete', 409);
        return;
      }
      if (before.digitOnlyFocuses) {
        const focus = await watchDialog(paneId, (now) => !sameQuestion(now, before) ? 'left' : now!.focused === key ? 'focused' : undefined);
        if (focus === 'left') return;
        if (focus !== 'focused') throw new OperationError('dialog_choice_incomplete', 409);
        await dispatch(markTouched, 'agent.send_keys', { target: paneId, keys: ['enter'] });
      }
      const answered = await watchDialog(paneId, (now) => !sameQuestion(now, before) || undefined);
      if (!answered) throw new OperationError('dialog_choice_incomplete', 409);
    }

    app.get('/api/agents', async () => d.agents.list());

    app.get<PaneParams & { Querystring: { before?: string; transcriptId?: string } }>('/api/agents/:paneId/chat', async (req) => {
      const raw = req.query.before;
      const before = raw === undefined ? undefined : Number(raw);
      if (raw !== undefined && (!/^\d+$/.test(raw) || !Number.isSafeInteger(before))) throw new PolicyError('bad_request');
      const { transcriptId } = req.query;
      if (raw !== undefined && !isIdentity(transcriptId)) throw new TranscriptChangedError();
      const r = await d.agents.resolve(req.params.paneId, before === undefined);
      if (!r) throw new PolicyError('not_agent_pane');
      d.agents.markSeen(req.params.paneId, r.raw);
      if (!r.transcript.format) {
        if (before !== undefined) throw new TranscriptChangedError();
        return { mode: 'terminal', reason: r.transcript.reason, agentId: r.agentId };
      }
      const images = { paneId: r.raw.pane_id, cwd: r.raw.cwd, format: r.transcript.format, uploadRoot: d.config.paths.uploadDir };
      const page = await readPage(r.transcript, FORMATS[r.transcript.format], { before, transcriptId, images });
      return { ...page, agentId: r.agentId };
    });

    // 这一轮用编辑工具改了什么：只读对话记录，不读项目文件
    app.get<PaneParams>('/api/agents/:paneId/changes', async (req) => {
      const r = await d.agents.resolve(req.params.paneId);
      if (!r) throw new PolicyError('not_agent_pane');
      const { transcript } = r;
      if (transcript.format !== 'claude' && transcript.format !== 'codex') return { mode: 'unsupported' };
      return readChanges(transcript, transcript.format, { cwd: r.raw.cwd, home: homedir() });
    });

    app.get<{ Params: { paneId: string; imageId: string }; Querystring: { preview?: string } }>('/api/agents/:paneId/images/:imageId', async (req, reply) => {
      const { paneId, imageId } = req.params;
      if (imageRequests >= MAX_IMAGE_REQUESTS) return reply.code(503).send({ error: 'image_busy' });
      imageRequests++;
      try {
        const agent = await d.agents.resolve(paneId);
        const image = agent?.transcript.format ? await openImage(d.config, agent.raw, agent.transcript, imageId).catch(() => null) : null;
        if (!image) return reply.code(404).send({ error: 'image_unavailable' });
        if (req.query.preview === '1' && image.size > MAX_PREVIEW_BYTES) {
          if ('file' in image) await image.file.close();
          return reply.code(413).send({ error: 'image_preview_too_large' });
        }

        reply.header('Content-Length', image.size).type(image.mime);
        await reply.send('file' in image ? image.file.createReadStream({ start: 0, end: image.size - 1 }) : image.bytes);
      } finally {
        imageRequests--;
      }
    });

    app.get<PaneParams & { Querystring: { view?: string } }>('/api/agents/:paneId/screen', async (req) => {
      const raw = await assertAgentPane(d.agents, req.params.paneId);
      return readScreen(d.herdr, raw, req.query.view === 'visible');
    });

    app.post<PaneParams & { Body: { text?: unknown; attachments?: unknown; lang?: unknown } }>('/api/agents/:paneId/prompt', (req) => {
      const ids = attachmentIds(req.body?.attachments);
      return write(req, 'prompt', async (markTouched) => {
        const typed = req.body?.text;
        // 只有附件时文字可以为空；带附件时不能是 / 开头的指令
        const text = ids.length && typed === '' ? '' : textParam(typed, 8000, { multiline: true });
        if (ids.length && text.trimStart().startsWith('/')) throw new PolicyError('bad_request');
        const expected = req.headers['x-herdr-agent'];
        const raw = await assertAgentTarget(d.agents, req.params.paneId, expected);
        const lines: string[] = [];
        for (const id of ids) {
          const found = await d.uploads.resolve(id, req.deviceId!);
          if (!found) throw new OperationError('attachment_expired', 410);
          lines.push(attachmentLine(req.body?.lang === 'en' ? 'en' : 'zh', found.path));
        }
        const full = lines.length ? [text, lines.join('\n')].filter(Boolean).join('\n\n') : text;
        // 文件名已去掉控制字符；整条消息再按终端输入的规则检查一次
        textParam(full, 8000 + MAX_ATTACHMENTS * 400, { multiline: true });
        if (!lines.length && !(await prepareSlashInput(raw, expected, text, markTouched))) return 'skipped';
        await dispatch(markTouched, 'agent.prompt', { target: raw.pane_id, text: full });
      }, ids.length ? { attachments: ids.length } : {});
    });

    app.post<PaneParams & { Body: { keys?: unknown; dialog?: { title?: unknown; detail?: unknown } } }>(
      '/api/agents/:paneId/keys',
      (req) => write(req, 'keys', async (markTouched) => {
        const keys = toHerdrKeys(req.body?.keys);
        const paneId = req.params.paneId;
        // 先确认是 agent 的 pane，再读它的画面
        const raw = await assertAgentTarget(d.agents, paneId, req.headers['x-herdr-agent']);
        const seen = req.body?.dialog;
        const now = await checkDialog(raw.pane_id, seen);
        const [key] = keys;
        if (now && keys.length === 1 && now.dialog.options.some((o) => o.key === key)) {
          await choose(markTouched, raw.pane_id, key!, now);
          return;
        }
        await dispatch(markTouched, 'agent.send_keys', { target: raw.pane_id, keys });
      }),
    );

    app.post<PaneParams & { Body: { key?: unknown; text?: unknown; dialog?: { title?: unknown; detail?: unknown } } }>(
      '/api/agents/:paneId/answer',
      (req) => write(req, 'answer', async (markTouched) => {
        const key = req.body?.key;
        if (typeof key !== 'string' || !/^[1-9]$/.test(key) || req.body?.dialog === undefined) throw new PolicyError('bad_request');
        // 选择题的输入框只有一行：换行会被当成提交
        const text = textParam(req.body?.text, ANSWER_MAX, { multiline: false });
        const raw = await assertAgentTarget(d.agents, req.params.paneId, req.headers['x-herdr-agent']);
        const now = (await checkDialog(raw.pane_id, req.body.dialog))!;
        if (now.dialog.multiSelect || !now.dialog.options.some((o) => o.key === key && o.role === 'input')) throw new PolicyError('bad_request');
        await answer(markTouched, raw.pane_id, key, text, now);
      }),
    );

    app.post<PaneParams & { Body: { text?: unknown; dialog?: { title?: unknown; detail?: unknown } } }>(
      '/api/agents/:paneId/submit',
      (req) => write(req, 'submit', async (markTouched) => {
        if (req.body?.dialog === undefined) throw new PolicyError('bad_request');
        // 可选的补充回答：填进「Type something」行，和勾选一起提交；那一行只有一行
        const text = req.body.text === undefined ? null : textParam(req.body.text, ANSWER_MAX, { multiline: false });
        const raw = await assertAgentTarget(d.agents, req.params.paneId, req.headers['x-herdr-agent']);
        const now = (await checkDialog(raw.pane_id, req.body.dialog))!;
        if (!now.dialog.multiSelect) throw new PolicyError('bad_request');
        await submit(markTouched, raw.pane_id, now, text);
      }),
    );

    app.post<PaneParams & { Body: { text?: unknown } }>('/api/agents/:paneId/text', (req) => write(req, 'text', async (markTouched) => {
      const text = textParam(req.body?.text, 4000, { multiline: false });
      const expected = req.headers['x-herdr-agent'];
      const raw = await assertAgentTarget(d.agents, req.params.paneId, expected);
      if (text === '/') await prepareSlashInput(raw, expected, text, markTouched);
      await dispatch(markTouched, 'pane.send_text', { pane_id: raw.pane_id, text });
    }));

    app.post<PaneParams & { Body: { text?: unknown; dialog?: { title?: unknown; detail?: unknown } } }>(
      '/api/agents/:paneId/reject', (req) => write(req, 'reject', async (markTouched) => {
      const text = textParam(req.body?.text, 8000, { multiline: true });
      const expected = req.headers['x-herdr-agent'];
      const raw = await assertAgentTarget(d.agents, req.params.paneId, expected);
      await checkDialog(raw.pane_id, req.body?.dialog);
      await dispatch(markTouched, 'agent.send_keys', { target: raw.pane_id, keys: ['esc'] });
      try {
        await d.herdr.request(
          'agent.wait',
          { target: raw.pane_id, until: ['idle', 'done'], timeout_ms: REJECT_WAIT_MS },
          { timeoutMs: REJECT_WAIT_MS + 2000 },
        );
        await assertAgentTarget(d.agents, raw.pane_id, expected);
      } catch {
        throw new OperationError('agent_reject_partial', 409);
      }
      try {
        await d.herdr.request('agent.prompt', { target: raw.pane_id, text });
      } catch (e) {
        if (e instanceof HerdrUnavailableError && e.possiblySent) throw new OperationError('agent_reject_followup_unknown', 504);
        throw new OperationError('agent_reject_partial', 409);
      }
    }));
  };
}
