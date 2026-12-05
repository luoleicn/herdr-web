import type { FastifyPluginAsync } from 'fastify';
import type { Config } from '../config.js';
import type { AuditLog } from '../audit.js';
import type { AgentService } from '../agents/service.js';
import type { DeviceStore } from '../auth/devices.js';
import type { SessionStore } from '../auth/sessions.js';
import { HerdrError, HerdrUnavailableError, type HerdrClient } from '../herdr/client.js';
import { PolicyError, assertAgentPane, assertAgentTarget, textParam, toHerdrKeys } from '../policy.js';
import { currentDialog, readScreen } from '../screen.js';
import { FORMATS, TranscriptChangedError, readPage } from '../transcripts/paging.js';
import { isIdentity } from '../identity.js';
import { requireSameOrigin, requireSession } from './guard.js';

export interface ApiDeps {
  agents: AgentService;
  herdr: HerdrClient;
  audit: AuditLog;
  config: Config;
  sessions: SessionStore;
  devices: DeviceStore;
}

type PaneParams = { Params: { paneId: string } };

const REJECT_WAIT_MS = 10_000;

export function apiRoutes(d: ApiDeps): FastifyPluginAsync {
  return async (app) => {
    app.addHook('preHandler', requireSession(d));
    app.addHook('preHandler', requireSameOrigin(d.config));

    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof PolicyError) {
        return reply.code(err.code === 'not_agent_pane' || err.code === 'agent_changed' ? 409 : 400).send({ error: err.code });
      }
      if (err instanceof TranscriptChangedError) return reply.code(409).send({ error: 'transcript_changed' });
      if (err instanceof HerdrUnavailableError) return reply.code(503).send({ error: 'herdr_unavailable' });
      if (err instanceof HerdrError) {
        if (err.code === 'agent_blocked') return reply.code(409).send({ error: 'agent_blocked' });
        if (err.code === 'agent_not_ready') return reply.code(409).send({ error: 'agent_not_ready' });
        if (err.code === 'pane_not_found' || err.code === 'agent_not_found') {
          return reply.code(409).send({ error: 'not_agent_pane' });
        }
        return reply.code(502).send({ error: 'herdr_error', code: err.code });
      }
      const status = (err as { statusCode?: number }).statusCode;
      if (status && status >= 400 && status < 500) return reply.code(status).send({ error: 'bad_request' });
      return reply.code(500).send({ error: 'internal' });
    });

    const audit = (deviceId: string | undefined, action: string, paneId: string, detail: string) =>
      d.audit.write({ deviceId: deviceId ?? null, action, paneId, detail });

    app.get('/api/agents', async () => d.agents.list());

    app.get<PaneParams & { Querystring: { before?: string; transcriptId?: string } }>('/api/agents/:paneId/chat', async (req) => {
      const raw = req.query.before;
      const before = raw === undefined ? undefined : Number(raw);
      if (raw !== undefined && (!/^\d+$/.test(raw) || !Number.isSafeInteger(before))) throw new PolicyError('bad_request');
      const { transcriptId } = req.query;
      if (raw !== undefined && !isIdentity(transcriptId)) throw new TranscriptChangedError();
      const r = await d.agents.resolve(req.params.paneId, before === undefined);
      if (!r) throw new PolicyError('not_agent_pane');
      d.agents.markSeen(req.params.paneId);
      if (!r.transcript.format) {
        if (before !== undefined) throw new TranscriptChangedError();
        return { mode: 'terminal', reason: r.transcript.reason, agentId: r.agentId };
      }
      const page = await readPage(r.transcript, FORMATS[r.transcript.format], { before, transcriptId });
      return { ...page, agentId: r.agentId };
    });

    app.get<PaneParams>('/api/agents/:paneId/screen', async (req) => {
      const raw = await assertAgentPane(d.agents, req.params.paneId);
      return readScreen(d.herdr, raw);
    });

    app.post<PaneParams & { Body: { text?: unknown } }>('/api/agents/:paneId/prompt', async (req) => {
      const text = textParam(req.body?.text, 8000, { multiline: true });
      const raw = await assertAgentTarget(d.agents, req.params.paneId, req.headers['x-herdr-agent']);
      await d.herdr.request('agent.prompt', { target: raw.pane_id, text });
      audit(req.deviceId, 'prompt', raw.pane_id, text);
      return { ok: true };
    });

    app.post<PaneParams & { Body: { keys?: unknown; dialog?: { title?: unknown; detail?: unknown } } }>(
      '/api/agents/:paneId/keys',
      async (req, reply) => {
      const keys = toHerdrKeys(req.body?.keys);
      const expected = req.headers['x-herdr-agent'];
      const raw = await assertAgentTarget(d.agents, req.params.paneId, expected);
      const seen = req.body?.dialog;
      if (seen !== undefined) {
        // 选项按钮绑定用户看到的那个确认框：画面已换成别的确认框就拒绝，避免误批准
        const now = await currentDialog(d.herdr, raw.pane_id);
        if (!now || now.title !== seen?.title || now.detail !== seen?.detail) {
          return reply.code(409).send({ error: 'dialog_changed' });
        }
        await assertAgentTarget(d.agents, raw.pane_id, expected);
      }
      await d.herdr.request('agent.send_keys', { target: raw.pane_id, keys });
      audit(req.deviceId, 'keys', raw.pane_id, keys.join(' '));
      return { ok: true };
      },
    );

    app.post<PaneParams & { Body: { text?: unknown } }>('/api/agents/:paneId/text', async (req) => {
      const text = textParam(req.body?.text, 4000, { multiline: false });
      const raw = await assertAgentTarget(d.agents, req.params.paneId, req.headers['x-herdr-agent']);
      await d.herdr.request('pane.send_text', { pane_id: raw.pane_id, text });
      audit(req.deviceId, 'text', raw.pane_id, text);
      return { ok: true };
    });

    app.post<PaneParams & { Body: { text?: unknown } }>('/api/agents/:paneId/reject', async (req, reply) => {
      const text = textParam(req.body?.text, 8000, { multiline: true });
      const expected = req.headers['x-herdr-agent'];
      const raw = await assertAgentTarget(d.agents, req.params.paneId, expected);
      await d.herdr.request('agent.send_keys', { target: raw.pane_id, keys: ['esc'] });
      try {
        await d.herdr.request(
          'agent.wait',
          { target: raw.pane_id, until: ['idle', 'done'], timeout_ms: REJECT_WAIT_MS },
          { timeoutMs: REJECT_WAIT_MS + 2000 },
        );
      } catch (e) {
        if (e instanceof HerdrError || e instanceof HerdrUnavailableError) {
          audit(req.deviceId, 'reject', raw.pane_id, `(not ready) ${text}`);
          return reply.code(504).send({ error: 'agent_not_ready' });
        }
        throw e;
      }
      await assertAgentTarget(d.agents, raw.pane_id, expected);
      await d.herdr.request('agent.prompt', { target: raw.pane_id, text });
      audit(req.deviceId, 'reject', raw.pane_id, text);
      return { ok: true };
    });
  };
}
