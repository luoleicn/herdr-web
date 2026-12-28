// 远程机器上的窗格和工作区：登录和来源检查通过后，把请求原样交给那台机器的助手进程，
// 只在进出时换一下 ID（手机上带机器名，那台机器上不带）。
import type { Readable } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { MACHINE_NAME, localId, machineOf, withMachine } from '../../shared/machines.js';
import type { AuditEntry, AuditLog } from '../audit.js';
import type { MachineFleet } from './fleet.js';
import { MachineUnavailable, deviceHeader, readBody } from './link.js';

/** 没有窗格或工作区 ID 的请求（选目录、上传、新建工作区）用这个请求头指明机器。 */
export const MACHINE_HEADER = 'x-herdr-machine';

const ID_PARAMS = ['paneId', 'workspaceId'];
/** 请求正文里的 ID。 */
const BODY_IDS = ['rootPaneId'];
/** 回答里的 ID。只有下面 REWRITTEN 列出的接口会带。 */
const ANSWER_IDS = new Set(['paneId', 'workspaceId', 'rootPaneId', 'runningPaneId', 'maybeRunningPaneId']);
const REWRITTEN = /\/api\/(?:launch\/|agents\/:paneId\/screen$)/;
const FORWARDED_HEADERS = [
  'content-type', 'content-length', 'x-herdr-agent', 'x-herdr-operation', 'x-herdr-compact', 'x-herdr-tool', 'x-herdr-upload-name',
];
const JSON_MAX_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120_000;
/** 上传时这么久没有数据往来才放弃，和手机端的上限一致。 */
const UPLOAD_TIMEOUT_MS = 10 * 60_000;

const isStream = (v: unknown): v is Readable => typeof (v as Readable | null)?.pipe === 'function';

function prefixIds(value: unknown, machine: string): unknown {
  if (Array.isArray(value)) return value.map((v) => prefixIds(v, machine));
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    out[key] = ANSWER_IDS.has(key) && typeof v === 'string' && v ? withMachine(machine, v) : prefixIds(v, machine);
  }
  return out;
}

/** 审计里记的动作名：和本机的写操作用同一套。 */
function auditAction(route: string, method: string): string {
  if (route.endsWith('/api/launch/workspaces')) return 'create_workspace';
  if (route.endsWith('/api/launch/workspaces/:workspaceId/agents')) return 'start_agent';
  if (route.endsWith('/api/uploads')) return 'upload';
  return route.slice(route.lastIndexOf('/') + 1) || method.toLowerCase();
}

export interface ProxyDeps {
  machines?: MachineFleet;
  audit: AuditLog;
}

/**
 * 挂在各组接口的登录和来源检查之后。请求指向远程机器时在这里答复，不再进本机的处理函数；
 * 指向本机的请求什么都不做。
 */
export function machineProxy(d: ProxyDeps) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const fleet = d.machines;
    if (!fleet) return;
    const params = (req.params ?? {}) as Record<string, string>;
    const named = req.headers[MACHINE_HEADER];
    const targets = new Set<string>();
    for (const key of ID_PARAMS) {
      const machine = typeof params[key] === 'string' ? machineOf(params[key]) : null;
      if (machine) targets.add(machine);
    }
    if (named !== undefined) {
      if (typeof named !== 'string' || !MACHINE_NAME.test(named)) return reply.code(400).send({ error: 'bad_request' });
      targets.add(named);
    }
    if (targets.size === 0) return;
    const [machine] = targets;
    // 不认识的机器名：多半是配置里已经去掉的机器留下的旧链接
    if (targets.size > 1 || !fleet.has(machine!)) return reply.code(404).send({ error: 'machine_unknown' });
    return forward(d, fleet, machine!, req, reply, params);
  };
}

async function forward(
  d: ProxyDeps, fleet: MachineFleet, machine: string, req: FastifyRequest, reply: FastifyReply, params: Record<string, string>,
) {
  const route = req.routeOptions.url ?? '';
  const write = req.method !== 'GET' && req.method !== 'HEAD';
  const query = req.raw.url?.includes('?') ? req.raw.url.slice(req.raw.url.indexOf('?')) : '';
  const path = route.replace(/:(\w+)/g, (_, name: string) => {
    const value = params[name] ?? '';
    return encodeURIComponent(ID_PARAMS.includes(name) ? localId(value) : value);
  }) + query;
  const headers = deviceHeader(req.deviceId ?? '');
  for (const name of FORWARDED_HEADERS) {
    const value = req.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }

  let body: Buffer | Readable | undefined;
  const upload = isStream(req.body);
  if (upload) body = req.body as Readable;
  else if (write) {
    let payload = req.body ?? {};
    if (typeof payload === 'object' && payload !== null && !Array.isArray(payload)) {
      const copy = { ...(payload as Record<string, unknown>) };
      for (const key of BODY_IDS) {
        const value = copy[key];
        if (typeof value !== 'string') continue;
        if (machineOf(value) !== machine) return reply.code(400).send({ error: 'bad_request' });
        copy[key] = localId(value);
      }
      payload = copy;
    }
    body = Buffer.from(JSON.stringify(payload));
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(body.length);
  }

  const audit = (outcome: NonNullable<AuditEntry['outcome']>) => {
    if (!write) return;
    d.audit.write({
      deviceId: req.deviceId ?? null, action: auditAction(route, req.method), machine, outcome,
      ...(params.paneId ? { paneId: params.paneId } : {}), ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
    });
  };

  const abort = new AbortController();
  // 手机放弃这个请求时，远程机器那边也不用再等
  reply.raw.once('close', () => { if (!reply.raw.writableEnded) abort.abort(); });
  try {
    const res = await fleet.request(machine, {
      method: req.method, path, headers, body, timeoutMs: upload ? UPLOAD_TIMEOUT_MS : REQUEST_TIMEOUT_MS, signal: abort.signal,
    });
    // 登录是网关管的。助手进程答 401 只能是两边没对上，不能让手机以为自己的登录失效了
    if (res.status === 401) {
      res.body.resume();
      audit('failed');
      return reply.code(503).send({ error: 'machine_unavailable' });
    }
    reply.code(res.status);
    const type = res.headers['content-type'] ?? '';
    if (!type.startsWith('application/json')) {
      audit(res.status < 400 ? 'done' : 'failed');
      if (res.headers['content-length']) reply.header('content-length', res.headers['content-length']);
      if (type) reply.type(type);
      if (req.method === 'HEAD') {
        res.body.resume();
        return reply.send();
      }
      return reply.send(res.body);
    }
    const text = (await readBody(res.body, JSON_MAX_BYTES)).toString('utf8');
    audit(res.status < 400 ? 'done' : 'failed');
    reply.type('application/json; charset=utf-8');
    // 以字符串答复，较大的回答会和本机的一样压缩后再进隧道
    return reply.send(REWRITTEN.test(route) ? JSON.stringify(prefixIds(JSON.parse(text), machine)) : text);
  } catch (err) {
    if (reply.sent) return reply;
    if (err instanceof MachineUnavailable) {
      audit('failed');
      return reply.code(503).send({ error: 'machine_unavailable' });
    }
    // 已经发出去的写操作可能做了也可能没做，和本机「结果未知」同样处理：手机带着同一个操作 ID 重试
    audit('unknown');
    return write ? reply.code(504).send({ error: 'agent_outcome_unknown' }) : reply.code(503).send({ error: 'machine_unavailable' });
  }
}
