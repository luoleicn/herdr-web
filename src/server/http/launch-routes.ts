import { UNTITLED_SESSION_EN } from '../../shared/generated-copy.js';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import {
  LAUNCH_KINDS, type DirInfo, type LaunchKind, type LaunchOptions, type SessionItem, type SessionList, type StartResponse,
  type WorkspaceLaunchInfo,
} from '../../shared/types.js';
import { HerdrError, HerdrUnavailableError } from '../herdr/client.js';
import { HerdrShapeError } from '../herdr/types.js';
import { opaqueIdentity, isIdentity } from '../identity.js';
import { AgentDetector, LAUNCHABLE } from '../launch/agents.js';
import { mapLimited, READ_CONCURRENCY } from '../bounded-fs.js';
import { DirError, browseDir, gitRoot, inspectDir, mainDirectory } from '../launch/dirs.js';
import { LaunchError, type Launcher } from '../launch/launcher.js';
import type { SessionCatalog, SessionRecord } from '../launch/sessions.js';
import { PolicyError, textParam } from '../policy.js';
import type { ApiDeps } from './api-routes.js';
import { requireSameOrigin, requireSession } from './guard.js';
import { OperationError, OperationReceipts } from './operations.js';
import { errorLog } from '../errlog.js';
import { machineProxy } from '../machines/proxy.js';

const LABEL_MAX = 40;
const SESSIONS_PER_GROUP = 50;
const QUERY_MAX = 100;
const WORKSPACE_ID = /^[A-Za-z0-9:_-]{1,64}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

export interface LaunchDeps {
  home?: string;
  detector: AgentDetector;
  catalog: SessionCatalog;
  launcher: Launcher;
}

type WsParams = { Params: { workspaceId: string } };
type StartBody = { kind?: unknown; cwd?: unknown; session?: unknown; firstMessage?: unknown; rootPaneId?: unknown };

function workspaceParam(v: unknown): string {
  if (typeof v !== 'string' || !WORKSPACE_ID.test(v)) throw new PolicyError('bad_request');
  return v;
}

function labelParam(v: unknown): string {
  const label = typeof v === 'string' ? v.trim() : '';
  if (label.length < 1 || label.length > LABEL_MAX || CONTROL.test(label)) throw new PolicyError('bad_request');
  return label;
}

/** 手机上新建工作区和 agent 的接口，挂在 /herdr/api/launch/ 下。 */
export function launchRoutes(d: ApiDeps & { launch: LaunchDeps }): FastifyPluginAsync {
  const { detector, catalog, launcher } = d.launch;
  const home = d.launch.home ?? homedir();

  return async (app) => {
    // 单独的回执文件：和 api-routes 的回执互不覆盖
    const receipts = new OperationReceipts({ file: join(d.config.paths.dataDir, 'launch-receipts.json') });
    app.addHook('onClose', async () => receipts.flush());
    app.addHook('preHandler', requireSession(d));
    app.addHook('preHandler', requireSameOrigin(d.config));
    app.addHook('preHandler', machineProxy(d));

    const log = d.errorLog ?? errorLog;
    app.setErrorHandler((err, req, reply) => {
      if (err instanceof LaunchError) return reply.code(err.status).send(err.detail ? { error: err.code, detail: err.detail } : { error: err.code });
      if (err instanceof OperationError) return reply.code(err.status).send({ error: err.code });
      if (err instanceof DirError) return reply.code(400).send({ error: err.code });
      if (err instanceof PolicyError) return reply.code(400).send({ error: err.code });
      if (err instanceof HerdrUnavailableError) return reply.code(503).send({ error: 'herdr_unavailable' });
      const status = (err as { statusCode?: number }).statusCode;
      if (!(err instanceof HerdrError || err instanceof HerdrShapeError) && status && status >= 400 && status < 500) {
        return reply.code(status).send({ error: 'bad_request' });
      }
      log.report(`${req.method} ${req.routeOptions.url}`, err);
      if (err instanceof HerdrError) return reply.code(502).send({ error: 'herdr_error', code: err.code });
      if (err instanceof HerdrShapeError) return reply.code(502).send({ error: 'herdr_incompatible' });
      return reply.code(500).send({ error: 'internal' });
    });

    const realHome = async () => realpath(home).catch(() => home);
    const tryInspect = (path: string) => inspectDir(path, home).catch(() => null);

    async function requireWorkspace(workspaceId: string) {
      const ws = (await launcher.workspaces()).find((w) => w.workspace_id === workspaceId);
      if (!ws) throw new LaunchError('workspace_not_found', 404);
      return ws;
    }

    /** 带操作 ID 去重的写操作；同一个工作区和同一个待恢复会话同时只允许一个新建。 */
    function write<T extends object>(req: FastifyRequest, lockKey: string | string[], route: string, workspaceId: string | null, run: () => Promise<T>) {
      const id = req.headers['x-herdr-operation'];
      if (id !== undefined && (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id))) throw new PolicyError('bad_request');
      const key = id ? `${req.deviceId}:${id}` : null;
      const fingerprint = key ? opaqueIdentity('launch', [route, workspaceId, req.body]) : '';
      return receipts.run(lockKey, key, fingerprint, run);
    }

    app.get('/api/launch/options', async (): Promise<LaunchOptions> => {
      const [kinds, panes, workspaces] = await Promise.all([detector.available(), launcher.panes(), launcher.workspaces()]);
      const recent = await catalog.recentDirs(panes.map((p) => p.cwd));
      const recentDirs = (await mapLimited(recent, READ_CONCURRENCY, async (r) => {
        const info = await tryInspect(r.path);
        return info && { ...info, lastUsedAt: r.lastUsedAt };
      })).filter((r): r is DirInfo & { lastUsedAt: number } => r !== null);
      return {
        home: await realHome(),
        agents: kinds.map((kind) => ({ kind, label: LAUNCHABLE[kind].label, resumable: LAUNCHABLE[kind].resumeArgs !== null })),
        recentDirs,
        workspaces: await mapLimited(workspaces, READ_CONCURRENCY, async (w) => {
          const main = mainDirectory(panes, w.workspace_id);
          return { workspaceId: w.workspace_id, label: w.label, mainDir: main ? (await tryInspect(main))?.path ?? null : null };
        }),
      };
    });

    app.get<{ Querystring: { path?: string } }>('/api/launch/dirs', async (req) => browseDir(req.query.path ?? home, home));

    app.get<WsParams>('/api/launch/workspaces/:workspaceId', async (req): Promise<WorkspaceLaunchInfo> => {
      const workspaceId = workspaceParam(req.params.workspaceId);
      const ws = await requireWorkspace(workspaceId);
      const panes = (await launcher.panes()).filter((p) => p.workspace_id === workspaceId);
      const used = (await mapLimited([...new Set(panes.map((p) => p.cwd).filter(Boolean))], READ_CONCURRENCY, tryInspect))
        .filter((x): x is DirInfo => x !== null);
      const usedDirs = [...new Map(used.map((u) => [u.path, u])).values()];
      const main = mainDirectory(panes, workspaceId);
      const defaultDir = (main && await tryInspect(main)) || await inspectDir(home, home);
      return { workspaceId, label: ws.label, defaultDir, usedDirs };
    });

    app.get<WsParams & { Querystring: { q?: string } }>('/api/launch/workspaces/:workspaceId/sessions', async (req): Promise<SessionList> => {
      const workspaceId = workspaceParam(req.params.workspaceId);
      const q = req.query.q;
      if (q !== undefined && (typeof q !== 'string' || q.length > QUERY_MAX)) throw new PolicyError('bad_request');
      await requireWorkspace(workspaceId);
      const [all, live, panes] = await Promise.all([catalog.all(), d.agents.liveTranscripts(), launcher.panes()]);
      // 会话目录和工作区窗格目录相同，或在同一个 git 仓库里，算"这个工作区的目录"
      const roots = new Map<string, Promise<string | null>>();
      const rootOf = (dir: string) => {
        if (!roots.has(dir)) roots.set(dir, realpath(dir).then((r) => gitRoot(r, home), () => null));
        return roots.get(dir)!;
      };
      const wsDirs = [...new Set(panes.filter((p) => p.workspace_id === workspaceId && p.cwd).map((p) => p.cwd))];
      const paths = new Map<string, Promise<string>>();
      const resolvePath = (p: string) => {
        if (!paths.has(p)) paths.set(p, realpath(p).catch(() => p));
        return paths.get(p)!;
      };
      const wsReal = new Set(await mapLimited(wsDirs, READ_CONCURRENCY, resolvePath));
      const wsRoots = new Set((await mapLimited(wsDirs, READ_CONCURRENCY, rootOf)).filter((r): r is string => r !== null));
      const needle = q?.trim().toLowerCase();
      const here: SessionItem[] = [];
      const other: SessionItem[] = [];
      let truncated = catalog.truncated;
      for (const r of all) {
        const cwdName = basename(r.cwd) || r.cwd;
        if (needle && !r.title.toLowerCase().includes(needle) && !cwdName.toLowerCase().includes(needle) &&
            !(r.untitled && UNTITLED_SESSION_EN.toLowerCase().includes(needle))) continue;
        const group = wsDirs.includes(r.cwd) || wsReal.has(await resolvePath(r.cwd)) ||
          (wsRoots.size > 0 && wsRoots.has((await rootOf(r.cwd)) ?? '')) ? here : other;
        if (group.length >= SESSIONS_PER_GROUP) {
          truncated = true;
          if (here.length >= SESSIONS_PER_GROUP && other.length >= SESSIONS_PER_GROUP) break;
          continue;
        }
        const runningPaneId = live.running.get(r.path) ?? null;
        const maybe = runningPaneId ? undefined : live.unconfirmed.find((u) => u.kind === r.agent && u.cwd === r.cwd);
        group.push({
          token: catalog.token(r), agent: r.agent, title: r.title, untitled: r.untitled, cwd: r.cwd, cwdName, lastActiveAt: r.lastActiveAt,
          runningPaneId, maybeRunningPaneId: maybe?.paneId ?? null,
        });
      }
      return { here, other, ...(truncated ? { truncated: true } : {}) };
    });

    app.get<{ Params: { token: string } }>('/api/launch/sessions/:token', async (req) => {
      const record = await catalog.find(req.params.token);
      if (!record) throw new LaunchError('session_not_found', 404);
      return { lastMessage: await catalog.lastMessage(record) };
    });

    app.post<{ Body: { cwd?: unknown; label?: unknown } }>('/api/launch/workspaces', async (req) => {
      const label = labelParam(req.body?.label);
      const dir = await inspectDir(typeof req.body?.cwd === 'string' ? req.body.cwd : '', home);
      return write(req, 'ws:new', 'create_workspace', null, async () => {
        try {
          const created = await launcher.createWorkspace(dir.path, label);
          d.audit.write({ deviceId: req.deviceId ?? null, action: 'create_workspace', workspaceId: created.workspaceId, outcome: 'done' });
          return created;
        } catch (err) {
          const unknown = err instanceof LaunchError && err.code === 'launch_outcome_unknown';
          d.audit.write({ deviceId: req.deviceId ?? null, action: 'create_workspace', outcome: unknown ? 'unknown' : 'failed' });
          throw err;
        }
      });
    });

    app.post<WsParams & { Body: { before?: unknown } }>('/api/launch/workspaces/:workspaceId/move', async (req) => {
      const workspaceId = workspaceParam(req.params.workspaceId);
      const before = req.body?.before === null ? null : workspaceParam(req.body?.before);
      if (before === workspaceId) throw new PolicyError('bad_request');
      return write(req, 'ws:order', 'move_workspace', workspaceId, async () => {
        const audit = (outcome: 'done' | 'failed') => d.audit.write({ deviceId: req.deviceId ?? null, action: 'move_workspace', workspaceId, outcome });
        try {
          await launcher.moveWorkspace(workspaceId, before);
        } catch (err) {
          audit('failed');
          throw err;
        }
        audit('done');
        return { ok: true as const };
      });
    });

    app.post<WsParams & { Body: StartBody }>('/api/launch/workspaces/:workspaceId/agents', async (req): Promise<StartResponse> => {
      const workspaceId = workspaceParam(req.params.workspaceId);
      const body = req.body ?? {};
      const kind = body.kind;
      if (typeof kind !== 'string' || !(LAUNCH_KINDS as readonly string[]).includes(kind) || !(await detector.available()).includes(kind as LaunchKind)) {
        throw new LaunchError('agent_unavailable', 409);
      }
      const launchKind = kind as LaunchKind;
      const firstMessage = typeof body.firstMessage === 'string' && body.firstMessage.trim()
        ? textParam(body.firstMessage, 8000, { multiline: true })
        : null;
      if (body.firstMessage !== undefined && typeof body.firstMessage !== 'string') throw new PolicyError('bad_request');
      const rootPaneId = body.rootPaneId === undefined ? null : workspaceParam(body.rootPaneId);

      let cwd: string;
      let args: string[] = [];
      let record: SessionRecord | null = null;
      if (body.session !== undefined) {
        if (typeof body.session !== 'string' || !isIdentity(body.session)) throw new PolicyError('bad_request');
        record = await catalog.find(body.session);
        if (!record) throw new LaunchError('session_not_found', 404);
        const resumeArgs = LAUNCHABLE[launchKind].resumeArgs;
        if (record.agent !== launchKind || !resumeArgs) throw new PolicyError('bad_request');
        const dir = await inspectDir(record.cwd, home).catch(() => null);
        if (!dir) throw new LaunchError('session_dir_missing', 409);
        cwd = dir.path;
        args = resumeArgs(record.id);
      } else {
        if (typeof body.cwd !== 'string') throw new PolicyError('bad_request');
        cwd = (await inspectDir(body.cwd, home)).path;
      }

      const resume = record !== null;
      const lockKeys = record ? [`ws:${workspaceId}`, `resume:${record.path}`] : `ws:${workspaceId}`;
      return write<StartResponse>(req, lockKeys, 'start_agent', workspaceId, async () => {
        if (record) {
          // 在工作区与会话互斥锁内再查一次：会话已经开着就直接打开那个窗格，绝不开第二个
          const running = (await d.agents.liveTranscripts()).running.get(record.path);
          if (running) return { state: 'running', paneId: running };
        }
        try {
          const result = await launcher.startAgent({
            workspaceId, kind: launchKind, cwd, args: [...LAUNCHABLE[launchKind].startArgs, ...args], firstMessage, rootPaneId,
          });
          d.audit.write({ deviceId: req.deviceId ?? null, action: 'start_agent', workspaceId, paneId: result.paneId, kind: launchKind, resume, outcome: 'done' });
          return result;
        } catch (err) {
          const unknown = err instanceof LaunchError && err.code === 'launch_outcome_unknown';
          d.audit.write({ deviceId: req.deviceId ?? null, action: 'start_agent', workspaceId, paneId: undefined, kind: launchKind, resume, outcome: unknown ? 'unknown' : 'failed' });
          throw err;
        }
      });
    });
  };
}
