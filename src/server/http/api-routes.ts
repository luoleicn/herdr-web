import { agentWrites } from './agent-writes.js';
import { homedir } from 'node:os';
import { attachmentLine, MAX_ATTACHMENTS, type UploadStore } from '../uploads/store.js';
import type { FastifyPluginAsync } from 'fastify';
import { DIALOG_KEYS, isLaunchKind, type PendingAttachment } from '../../shared/types.js';
import type { ModelCatalog } from '../models/catalog.js';
import { UsageService } from '../usage/service.js';
import { usageStore } from '../usage/last.js';
import { recentUsage } from '../usage/recent.js';
import { queryUserTask } from '../usage/user-task.js';
import { slashCommand } from '../../shared/slash-command.js';
import type { Config } from '../config.js';
import type { AuditLog } from '../audit.js';
import type { AgentService } from '../agents/service.js';
import type { PendingInputTracker } from '../pending/tracker.js';
import { HerdrError, HerdrUnavailableError, type HerdrClient } from '../herdr/client.js';
import { PolicyError, assertAgentPane, assertAgentTarget, textParam, toHerdrKeys } from '../policy.js';
import { dialogActions } from './dialog-actions.js';
import { modelActions } from './model-actions.js';
import { questionActions, type QuestionBody } from './question-actions.js';
import { sideQuestionActions } from './side-question.js';
import { dialogFrameId, readDialogScreen, readPromptFrame, readScreen } from '../screen.js';
import { FORMATS, TranscriptChangedError, readPage, readPageFrom } from '../transcripts/paging.js';
import { readPromptIndex } from '../transcripts/prompts.js';
import { UploadExpired } from '../uploads/files.js';
import { dropMissingToolImages, openImage } from '../transcripts/image-files.js';
import { MAX_PREVIEW_BYTES, ThumbnailCache, shouldThumbnail } from '../transcripts/image-thumbs.js';
import { imageMime } from '../transcripts/images.js';
import { readToolDetails } from '../transcripts/tool-details.js';
import { readMessageText } from '../transcripts/message-details.js';
import { agyFullTranscript, readChanges } from '../transcripts/changes.js';
import { readUncommitted } from '../uncommitted.js';
import { isIdentity } from '../identity.js';
import { requireSameOrigin, requireSession, type SessionDeps } from './guard.js';
import { knownError, limitConcurrency } from './errors.js';
import { OperationError } from './operations.js';
import { errorLog, type ErrorLog } from '../errlog.js';
import { listAgents, type MachineFleet } from '../machines/fleet.js';
import { machineProxy } from '../machines/proxy.js';

export interface ApiDeps extends SessionDeps {
  agents: AgentService;
  pending?: PendingInputTracker;
  usage?: Pick<UsageService, 'read'>;
  models?: Pick<ModelCatalog, 'list'>;
  uploads: UploadStore;
  herdr: HerdrClient;
  audit: AuditLog;
  config: Config;
  /** 远程机器；没有配置时省略。 */
  machines?: MachineFleet;
  /** 缩略图缓存；测试可替换。 */
  thumbs?: ThumbnailCache;
  /** 图片并发与排队上限；测试可替换。 */
  imageLimit?: { max: number; queue: number };
  /** 选择后等画面确认的最长时间（测试可缩短）。 */
  choiceWaitMs?: number;
  /** 切换模型后等画面给出结果的最长时间（测试可缩短）。 */
  modelWaitMs?: number;
  errorLog?: ErrorLog;
}

type PaneParams = { Params: { paneId: string } };

/** 附件 id 列表：数量受 MAX_ATTACHMENTS 限制、不重复，每个都是短字符串；其余由上传存储校验签名。 */
function attachmentIds(v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > MAX_ATTACHMENTS || new Set(v).size !== v.length) throw new PolicyError('bad_request');
  if (!v.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 80)) throw new PolicyError('bad_request');
  return v as string[];
}

const REJECT_WAIT_MS = 10_000;
const ANSWER_MAX = 2000;
const IMAGE_CONCURRENCY = 4;
const IMAGE_QUEUE_MAX = 32;

export function apiRoutes(d: ApiDeps): FastifyPluginAsync {
  return async (app) => {
    // 翻页和跳转可能连着来，对话读取放宽一些；图片允许短排队，避免一屏多图直接 503
    const imageLimit = d.imageLimit ?? { max: IMAGE_CONCURRENCY, queue: IMAGE_QUEUE_MAX };
    const thumbs = d.thumbs ?? new ThumbnailCache();
    const limited = {
      chat: limitConcurrency(8, 'chat'), changes: limitConcurrency(4, 'changes'), prompts: limitConcurrency(4, 'prompts'),
      tool: limitConcurrency(4, 'tool'), image: limitConcurrency(imageLimit.max, 'image', imageLimit.queue), usage: limitConcurrency(4, 'usage'),
      model: limitConcurrency(4, 'model'), side: limitConcurrency(4, 'side'), git: limitConcurrency(2, 'git'),
    };
    const usage = d.usage ?? new UsageService(
      d.config.usage.runner === 'systemd-user' ? queryUserTask : undefined, undefined, undefined, usageStore(),
      recentUsage(d.config.paths.codexSessions, () => d.agents.liveTranscripts()),
    );
    app.addHook('preHandler', requireSession(d));
    app.addHook('preHandler', requireSameOrigin(d.config));
    app.addHook('preHandler', machineProxy(d));

    const log = d.errorLog ?? errorLog;
    app.setErrorHandler((err, req, reply) => {
      const known = knownError(err);
      if (known?.code === 'herdr_error' && err instanceof HerdrError) {
        log.report(`${req.method} ${req.routeOptions.url}`, err);
        return reply.code(known.status).send({ error: known.code, code: err.code });
      }
      if (known) return reply.code(known.status).send({ error: known.code });
      const status = (err as { statusCode?: number }).statusCode;
      if (status && status >= 400 && status < 500) return reply.code(status).send({ error: 'bad_request' });
      log.report(`${req.method} ${req.routeOptions.url}`, err);
      return reply.code(500).send({ error: 'internal' });
    });

    const { write, dispatch, focusMain, prepareSlashInput, switchCodexChat, flush } = agentWrites(d);
    const { checkDialog, choose, answer, submit } = dialogActions(d.herdr, dispatch, d.choiceWaitMs);
    const answerQuestion = questionActions(d, dispatch);
    const models = modelActions(d, { dispatch, focusMain, prepareSlashInput });
    const sideQuestions = sideQuestionActions(d, dispatch);
    app.addHook('onClose', async () => flush());

    app.get('/api/agents', async () => listAgents(d));

    app.get<PaneParams & { Querystring: { refresh?: string } }>('/api/agents/:paneId/usage', (req) => limited.usage(async () => {
      const raw = await assertAgentTarget(d.agents, req.params.paneId, req.headers['x-herdr-agent']);
      if (!isLaunchKind(raw.agent)) throw new PolicyError('bad_request');
      return await usage.read(raw, req.query.refresh === '1');
    }));

    app.get<PaneParams>('/api/agents/:paneId/model', (req) =>
      limited.model(() => models.info(req.params.paneId, req.headers['x-herdr-agent'])));

    app.post<PaneParams & { Body: { model?: unknown; effort?: unknown } }>('/api/agents/:paneId/model', (req) =>
      write(req, 'model', (markTouched) => models.change(req.params.paneId, req.headers['x-herdr-agent'], req.body, markTouched)));

    app.get<PaneParams & { Querystring: { before?: string; from?: string; transcriptId?: string } }>('/api/agents/:paneId/chat', (req) => limited.chat(async () => {
      const rawBefore = req.query.before;
      const rawFrom = req.query.from;
      if (rawBefore !== undefined && rawFrom !== undefined) throw new PolicyError('bad_request');
      const before = rawBefore === undefined ? undefined : Number(rawBefore);
      if (rawBefore !== undefined && (!/^\d+$/.test(rawBefore) || !Number.isSafeInteger(before))) throw new PolicyError('bad_request');
      const from = rawFrom === undefined ? undefined : Number(rawFrom);
      if (rawFrom !== undefined && (!/^\d+$/.test(rawFrom) || !Number.isSafeInteger(from))) throw new PolicyError('bad_request');
      const { transcriptId } = req.query;
      const paged = rawBefore !== undefined || rawFrom !== undefined;
      if (paged && !isIdentity(transcriptId)) throw new TranscriptChangedError();
      const r = await d.agents.resolve(req.params.paneId, !paged);
      if (!r) throw new PolicyError('not_agent_pane');
      if (!r.transcript.format) {
        if (paged) throw new TranscriptChangedError();
        return { mode: 'terminal', reason: r.transcript.reason, agentId: r.agentId };
      }
      const images = { paneId: r.raw.pane_id, cwd: r.raw.cwd, format: r.transcript.format, uploadRoot: d.config.paths.uploadDir };
      const tools = req.headers['x-herdr-compact'] === '1' ? images : undefined;
      const page = from !== undefined
        ? await readPageFrom(r.transcript, FORMATS[r.transcript.format], { from, transcriptId, images, tools })
        : await readPage(r.transcript, FORMATS[r.transcript.format], { before, transcriptId, images, tools });
      const items = await dropMissingToolImages(d.config, r.raw.cwd, r.transcript, page.items);
      return { ...page, items, agentId: r.agentId, ...(r.transcript.sideParentPath ? { codexThread: 'side' } : {}) };
    }));

    app.get<PaneParams>('/api/agents/:paneId/prompts', (req) => limited.prompts(async () => {
      const r = await d.agents.resolve(req.params.paneId);
      if (!r) throw new PolicyError('not_agent_pane');
      if (!r.transcript.format) return { mode: 'unsupported' };
      return await readPromptIndex(r.transcript, r.transcript.format, { uploadRoot: d.config.paths.uploadDir });
    }));

    // 标识放在请求头，避免在访问日志中出现。只从当前窗格已确认的对话读取。
    app.get<PaneParams>('/api/agents/:paneId/tool', (req) => limited.tool(async () => {
      const token = req.headers['x-herdr-tool'];
      if (typeof token !== 'string' || !token || token.length > 200) throw new PolicyError('bad_request');
      const r = await d.agents.resolve(req.params.paneId);
      if (!r?.transcript.format) throw new TranscriptChangedError();
      const scope = { paneId: r.raw.pane_id, cwd: r.raw.cwd, format: r.transcript.format };
      const details = await readToolDetails(r.transcript, scope, token).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return null;
        throw err;
      });
      if (!details) throw new TranscriptChangedError();
      return details;
    }));

    // 很长的消息的全文：和工具详情共用并发上限，标识同样放在请求头
    app.get<PaneParams>('/api/agents/:paneId/message', (req) => limited.tool(async () => {
      const token = req.headers['x-herdr-message'];
      if (typeof token !== 'string' || !token || token.length > 200) throw new PolicyError('bad_request');
      const r = await d.agents.resolve(req.params.paneId);
      if (!r?.transcript.format) throw new TranscriptChangedError();
      const scope = { paneId: r.raw.pane_id, cwd: r.raw.cwd, format: r.transcript.format };
      const images = { ...scope, uploadRoot: d.config.paths.uploadDir };
      const text = await readMessageText(r.transcript, scope, token, images).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return null;
        throw err;
      });
      if (text === null) throw new TranscriptChangedError();
      return { text };
    }));

    // 这一轮用编辑工具改了什么：只读对话记录，不读项目文件
    app.get<PaneParams>('/api/agents/:paneId/changes', (req) => limited.changes(async () => {
      const r = await d.agents.resolve(req.params.paneId);
      if (!r) throw new PolicyError('not_agent_pane');
      const { transcript } = r;
      if (!transcript.format) return { mode: 'unsupported' };
      const source = transcript.format === 'agy' ? agyFullTranscript(transcript) : transcript;
      return await readChanges(source, transcript.format, { cwd: r.raw.cwd, home: homedir() }).catch((err: NodeJS.ErrnoException) => {
        if (transcript.format === 'agy' && err.code === 'ENOENT') return { mode: 'unsupported' };
        throw err;
      });
    }));

    // agent 所在的 git 仓库里还没提交的改动：只在点开时读，目录取自窗格
    app.get<PaneParams>('/api/agents/:paneId/uncommitted', (req) => limited.git(async () => {
      const r = await d.agents.resolve(req.params.paneId);
      if (!r) throw new PolicyError('not_agent_pane');
      return await readUncommitted(r.raw.cwd, homedir());
    }));

    app.get<{ Params: { paneId: string; imageId: string }; Querystring: { preview?: string } }>('/api/agents/:paneId/images/:imageId', async (req, reply) => {
      const abort = new AbortController();
      const onClose = () => { if (!reply.raw.writableEnded) abort.abort(); };
      reply.raw.once('close', onClose);
      try {
        return await limited.image(async () => {
          const { paneId, imageId } = req.params;
          const agent = await d.agents.resolve(paneId);
          const image = agent?.transcript.format ? await openImage(d.config, agent.raw, agent.transcript, imageId).catch((err) => {
            if (err instanceof UploadExpired) throw err;
            return null;
          }) : null;
          if (!image) return reply.code(404).send({ error: 'image_unavailable' });

          let fileClosed = false;
          const closeFile = async () => {
            if ('file' in image && !fileClosed) {
              fileClosed = true;
              await image.file.close();
            }
          };

          try {
            if (req.query.preview === '1') {
              const cached = thumbs.get(image.cacheKey);
              if (cached) {
                await closeFile();
                reply.header('Content-Length', cached.bytes.length).type(cached.mime);
                return req.method === 'HEAD' ? reply.send() : reply.send(cached.bytes);
              }
              if (req.method === 'HEAD') {
                await closeFile();
                if (shouldThumbnail(image)) {
                  reply.type('image/webp');
                  return reply.send();
                }
                if (image.size > MAX_PREVIEW_BYTES) return reply.code(413).send({ error: 'image_preview_too_large' });
                reply.header('Content-Length', image.size).type(image.mime);
                return reply.send();
              }
              if (shouldThumbnail(image)) {
                let rawBytes: Buffer | null = 'bytes' in image ? image.bytes : null;
                const loadBytes = async (): Promise<Buffer> => {
                  if (rawBytes) return rawBytes;
                  if (!('file' in image)) throw new Error('missing file');
                  const buf = Buffer.allocUnsafe(image.size);
                  let offset = 0;
                  while (offset < image.size) {
                    const { bytesRead } = await image.file.read(buf, offset, image.size - offset, offset);
                    if (bytesRead === 0) throw new Error('truncated image');
                    offset += bytesRead;
                  }
                  rawBytes = buf;
                  await closeFile();
                  return buf;
                };
                const thumb = await thumbs.getOrCreate(image.cacheKey, loadBytes, image);
                if (thumb) {
                  await closeFile();
                  reply.header('Content-Length', thumb.bytes.length).type(thumb.mime);
                  return reply.send(thumb.bytes);
                }
                if (image.size > MAX_PREVIEW_BYTES) {
                  await closeFile();
                  return reply.code(413).send({ error: 'image_preview_too_large' });
                }
                if (rawBytes) {
                  await closeFile();
                  reply.header('Content-Length', rawBytes.length).type(image.mime);
                  return reply.send(rawBytes);
                }
              } else if (image.size > MAX_PREVIEW_BYTES) {
                await closeFile();
                return reply.code(413).send({ error: 'image_preview_too_large' });
              }
            }

            reply.header('Content-Length', image.size).type(image.mime);
            if (req.method === 'HEAD') {
              await closeFile();
              return reply.send();
            }
            if ('file' in image) {
              fileClosed = true;
              await reply.send(image.file.createReadStream({ start: 0, end: image.size - 1 }));
            } else {
              await reply.send(image.bytes);
            }
          } finally {
            await closeFile();
          }
        }, abort.signal);
      } catch (err) {
        if (abort.signal.aborted && (reply.raw.destroyed || reply.raw.writableEnded)) return;
        throw err;
      } finally {
        reply.raw.off('close', onClose);
      }
    });

    app.get<PaneParams & { Querystring: { view?: string } }>('/api/agents/:paneId/screen', async (req) => {
      const raw = await assertAgentPane(d.agents, req.params.paneId);
      if (await d.agents.isReview(raw) && (raw.agent_status !== 'blocked' ||
          (req.query.view !== 'visible' && req.headers['x-herdr-compact'] !== '1'))) throw new PolicyError('agent_changed');
      const ref = d.agents.cachedTranscript(raw.pane_id);
      const side = !!(ref?.format && ref.sideParentPath);
      if (req.headers['x-herdr-compact'] === '1' && req.query.view !== 'visible') {
        return readDialogScreen(d.herdr, raw, undefined, side);
      }
      return readScreen(d.herdr, raw, req.query.view === 'visible', undefined, side);
    });

    app.post<PaneParams & { Body: { target?: unknown } }>('/api/agents/:paneId/side-chat', (req) => {
      const target = req.body?.target;
      if (target !== 'main' && target !== 'side') throw new PolicyError('bad_request');
      return write(req, 'side-chat', (markTouched) =>
        switchCodexChat(req.params.paneId, req.headers['x-herdr-agent'], target, markTouched));
    });

    // Claude 的侧边对话（/btw）。面板开着时手机会反复读，没有变化就只答一个标记。
    app.get<PaneParams & { Querystring: { known?: string } }>('/api/agents/:paneId/side-question', (req) => limited.side(() =>
      sideQuestions.list(req.params.paneId, req.headers['x-herdr-agent'], req.query.known)));

    app.post<PaneParams & { Body: { text?: unknown; fresh?: unknown; leave?: unknown } }>('/api/agents/:paneId/side-question', (req) =>
      write(req, 'side-question', async (markTouched) => {
        const expected = req.headers['x-herdr-agent'];
        if (req.body?.leave === true) {
          await focusMain(await assertAgentTarget(d.agents, req.params.paneId, expected), markTouched);
          return;
        }
        const text = textParam(req.body?.text, 8000, { multiline: true });
        if (!text.trim()) throw new PolicyError('bad_request');
        await sideQuestions.ask(req.params.paneId, expected, text.trim(), req.body?.fresh === true, markTouched);
      }));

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
        const attachments: PendingAttachment[] = [];
        for (const id of ids) {
          const found = await d.uploads.resolve(id, req.deviceId!);
          if (!found) throw new OperationError('attachment_expired', 410);
          lines.push(attachmentLine(req.body?.lang === 'en' ? 'en' : 'zh', found.path));
          attachments.push({ kind: imageMime(found.name) ? 'image' : 'file', name: found.name });
        }
        const full = lines.length ? [text, lines.join('\n')].filter(Boolean).join('\n\n') : text;
        // 文件名已去掉控制字符；整条消息再按终端输入的规则检查一次
        textParam(full, 8000 + MAX_ATTACHMENTS * 400, { multiline: true });
        await focusMain(raw, markTouched);
        if (!lines.length && !(await prepareSlashInput(raw, expected, text, markTouched))) return 'skipped';
        const startedAt = Date.now();
        // 用户没有处理切换模型的确认就继续对话：不再接着设 effort
        models.forget(raw.pane_id);
        await dispatch(markTouched, 'agent.prompt', { target: raw.pane_id, text: full });
        if (d.pending && raw.agent_status === 'working' && (raw.agent === 'claude' || raw.agent === 'codex' || raw.agent === 'agy') && !slashCommand(full)) {
          const scope = d.agents.scopeOf(raw);
          const opId = req.headers['x-herdr-operation'];
          const opKey = typeof opId === 'string' ? `${req.deviceId ?? ''}:${opId}` : null;
          d.pending.recordSubmitted(raw.pane_id, {
            scopeKey: scope.scopeKey,
            agent: raw.agent,
            opKey,
            text,
            ...(attachments.length ? { attachments } : {}),
            startedAt,
          });
        }
      }, ids.length ? { attachments: ids.length } : {});
    });

    app.post<PaneParams & { Body: QuestionBody }>('/api/agents/:paneId/question', (req) =>
      write(req, 'question', (markTouched) => answerQuestion(req.params.paneId, req.headers['x-herdr-agent'], req.body, markTouched)));

    // 不能还原成标准选项的提问：每次只传一个动作，按键前核对用户所见的完整画面（含高亮）。
    app.post<PaneParams & { Body: { frameId?: unknown; key?: unknown; text?: unknown } }>(
      '/api/agents/:paneId/dialog-input',
      (req) => write(req, 'dialog-input', async (markTouched) => {
        const { frameId, key, text } = req.body ?? {};
        if (!isIdentity(frameId) || (text === undefined) === (key === undefined)) throw new PolicyError('bad_request');
        if (key !== undefined && !DIALOG_KEYS.some((k) => k === key)) throw new PolicyError('bad_key');
        const input = text === undefined ? null : textParam(text, ANSWER_MAX, { multiline: false });
        const raw = await assertAgentTarget(d.agents, req.params.paneId, req.headers['x-herdr-agent'], true);
        if (raw.agent_status !== 'blocked') throw new OperationError('dialog_changed', 409);
        const frame = await readPromptFrame(d.herdr, raw.pane_id);
        if (!frame.text.trim() || frameId !== dialogFrameId(raw.pane_id, frame.text)) throw new OperationError('dialog_changed', 409);
        if (input !== null) {
          await dispatch(markTouched, 'pane.send_text', { pane_id: raw.pane_id, text: input });
        } else {
          await dispatch(markTouched, 'agent.send_keys', { target: raw.pane_id, keys: toHerdrKeys([key]) });
        }
      }),
    );

    app.post<PaneParams & { Body: { keys?: unknown; main?: unknown; dialog?: { id?: unknown } } }>(
      '/api/agents/:paneId/keys',
      (req) => write(req, 'keys', async (markTouched) => {
        const keys = toHerdrKeys(req.body?.keys);
        const paneId = req.params.paneId;
        // 先确认是 agent 的 pane，再读它的画面
        const seen = req.body?.dialog;
        const raw = await assertAgentTarget(d.agents, paneId, req.headers['x-herdr-agent'], seen !== undefined);
        const now = await checkDialog(raw, seen);
        const [key] = keys;
        if (now) {
          if (keys.length !== 1 || !now.dialog.options.some((o) => o.key === key)) throw new PolicyError('bad_request');
          await choose(markTouched, raw.pane_id, key!, now);
          await models.afterChoice(raw.pane_id, now.dialog, key!, markTouched);
          return;
        }
        // 「停止」针对主对话：焦点在侧边对话里时，Esc 停不了它
        if (req.body?.main === true) await focusMain(raw, markTouched, true);
        await dispatch(markTouched, 'agent.send_keys', { target: raw.pane_id, keys });
      }),
    );

    app.post<PaneParams & { Body: { key?: unknown; text?: unknown; dialog?: { id?: unknown } } }>(
      '/api/agents/:paneId/answer',
      (req) => write(req, 'answer', async (markTouched) => {
        const key = req.body?.key;
        if (typeof key !== 'string' || !/^[1-9]$/.test(key) || req.body?.dialog === undefined) throw new PolicyError('bad_request');
        // 选择题的输入框只有一行：换行会被当成提交
        const text = textParam(req.body?.text, ANSWER_MAX, { multiline: false });
        const raw = await assertAgentTarget(d.agents, req.params.paneId, req.headers['x-herdr-agent'], true);
        const now = (await checkDialog(raw, req.body.dialog))!;
        if (now.dialog.multiSelect || !now.dialog.options.some((o) => o.key === key && o.role === 'input')) throw new PolicyError('bad_request');
        await answer(markTouched, raw.pane_id, key, text, now);
      }),
    );

    app.post<PaneParams & { Body: { text?: unknown; dialog?: { id?: unknown } } }>(
      '/api/agents/:paneId/submit',
      (req) => write(req, 'submit', async (markTouched) => {
        if (req.body?.dialog === undefined) throw new PolicyError('bad_request');
        // 可选的补充回答：填进「Type something」行，和勾选一起提交；那一行只有一行
        const text = req.body.text === undefined ? null : textParam(req.body.text, ANSWER_MAX, { multiline: false });
        const raw = await assertAgentTarget(d.agents, req.params.paneId, req.headers['x-herdr-agent'], true);
        const now = (await checkDialog(raw, req.body.dialog))!;
        if (!now.dialog.multiSelect) throw new PolicyError('bad_request');
        await submit(markTouched, raw.pane_id, now, text, async () => {
          const current = await assertAgentTarget(d.agents, raw.pane_id, req.headers['x-herdr-agent'], true);
          if (current.agent_status !== 'blocked') throw new OperationError('dialog_changed', 409);
        });
      }),
    );

    app.post<PaneParams & { Body: { text?: unknown } }>('/api/agents/:paneId/text', (req) => write(req, 'text', async (markTouched) => {
      const text = textParam(req.body?.text, 4000, { multiline: false });
      const expected = req.headers['x-herdr-agent'];
      const raw = await assertAgentTarget(d.agents, req.params.paneId, expected);
      if (text === '/') await prepareSlashInput(raw, expected, text, markTouched);
      await dispatch(markTouched, 'pane.send_text', { pane_id: raw.pane_id, text });
    }));

    app.post<PaneParams & { Body: { text?: unknown; dialog?: { id?: unknown } } }>(
      '/api/agents/:paneId/reject', (req) => write(req, 'reject', async (markTouched) => {
      const text = textParam(req.body?.text, 8000, { multiline: true });
      const expected = req.headers['x-herdr-agent'];
      const raw = await assertAgentTarget(d.agents, req.params.paneId, expected);
      await checkDialog(raw, req.body?.dialog);
      models.forget(raw.pane_id);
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
